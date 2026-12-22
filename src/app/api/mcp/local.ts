/**
 * Execução das ferramentas MCP no modo local:
 * backend local (Postgres/Drizzle), AuthService e storage/email locais.
 * Sem Supabase. O modo cloud legado está em ./cloud.
 */
import { getBackend } from "@/lib/backend";
import { ForbiddenError, toBackendError } from "@/lib/backend/errors";
import type { Actor } from "@/lib/backend/authz";
import type { ListProfilesFilter } from "@/lib/backend/types";
import type { SheetStatus } from "@/lib/types";
import { getAuthService } from "@/lib/auth/service";
import { getEmailService } from "@/lib/email";
import { getConfig } from "@/lib/config";
import { checkAdminDeletePassword } from "@/lib/admin-delete";
import { calcMinutes } from "@/lib/utils";
import { buildWorkSheetDoc } from "@/lib/export/work-sheet-doc";
import { getEmployeeAdminService } from "@/lib/employees-admin";

function requireWritable(actor: Actor): void {
  if (actor.kind === "apiKey" && actor.role !== "admin") {
    throw new ForbiddenError("Permissão insuficiente (requer admin/RH).");
  }
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function currentMonday(): string {
  const now = new Date();
  const day = (now.getDay() + 6) % 7;
  const monday = new Date(now);
  monday.setDate(now.getDate() - day);
  const y = monday.getFullYear();
  const m = String(monday.getMonth() + 1).padStart(2, "0");
  const d = String(monday.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function formatHours(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

export async function callToolLocal(name: string, args: any, actor: Actor): Promise<string> {
  try {
    return await dispatch(name, args, actor);
  } catch (error) {
    return JSON.stringify({ error: toBackendError(error).message });
  }
}

async function dispatch(name: string, args: any, actor: Actor): Promise<string> {
  const backend = getBackend();

  switch (name) {
    case "listar_trabalhadores": {
      const filter: ListProfilesFilter = { orderBy: "full_name", orderDir: "asc" };
      if (args?.role === "worker" || args?.role === "admin" || args?.role === "hr") filter.role = args.role;
      const externalRef = str(args?.external_ref);
      const includeProjects = args?.include_projects === true || args?.include_projects === "true";
      const employees = await getEmployeeAdminService().list(actor, {
        filter,
        externalRef,
        includeProjects,
      });
      const mapped = employees.map((e) => ({
        id: e.id,
        full_name: e.full_name,
        email: e.email,
        role: e.role,
        external_ref: e.external_ref,
        company: e.company,
        disabled: e.disabled,
        created_at: e.created_at,
        ...(e.projects !== undefined ? { projects: e.projects } : {}),
      }));
      return JSON.stringify({ perfis: mapped, trabalhadores: mapped.filter((p) => p.role === "worker") });
    }

    case "listar_folhas": {
      const sheets = await backend.listWorkSheets(actor, {
        ...(str(args?.week_start) ? { week_start: str(args.week_start) } : {}),
        ...(str(args?.status) ? { status: str(args.status) as SheetStatus } : {}),
        include_worker: true,
        limit: 200,
      });
      return JSON.stringify({
        folhas: sheets.map((s) => ({
          id: s.id,
          worker_id: s.worker_id,
          week_start: s.week_start,
          week_end: s.week_end,
          client: s.client,
          work_number: s.work_number,
          status: s.status,
          created_at: s.created_at,
          worker: s.worker ?? null,
        })),
      });
    }

    case "detalhe_folha": {
      const folha = await backend.getWorkSheet(actor, str(args?.id), {
        include_entries: true,
        include_worker: true,
        include_project: true,
      });
      return JSON.stringify({ folha });
    }

    case "listar_clientes": {
      const clients = await backend.listClients(actor, { include_project_count: false });
      return JSON.stringify({
        clientes: clients.map((c) => ({ id: c.id, name: c.name, logo_url: c.logo_url, created_at: c.created_at })),
      });
    }

    case "listar_obras": {
      const projects = await backend.listProjects(actor, { include_client: true });
      return JSON.stringify({
        obras: projects.map((p) => ({
          id: p.id,
          name: p.name,
          number: p.number,
          location: p.location,
          client_id: p.client_id,
          client_name: p.client?.name ?? null,
          client: p.client ?? null,
        })),
      });
    }

    case "validar_folha": {
      requireWritable(actor);
      await backend.validateWorkSheet(actor, str(args?.id));
      return JSON.stringify({ success: true, message: "Folha validada." });
    }

    case "exportar_folha": {
      const sheet = await backend.getWorkSheet(actor, str(args?.id), {
        include_entries: true,
        include_worker: true,
        include_project: true,
      });
      const doc = await buildWorkSheetDoc(sheet);
      return JSON.stringify({
        success: true,
        filename: doc.filename,
        week_start: sheet.week_start,
        week_end: sheet.week_end,
        client: sheet.client,
        work_number: sheet.work_number,
        worker: sheet.worker?.full_name,
        entries: sheet.work_entries,
        html: doc.html,
      });
    }

    case "criar_obra": {
      requireWritable(actor);
      const nome = str(args?.nome);
      if (!nome) return JSON.stringify({ error: "Nome da obra é obrigatório." });
      const clienteId = str(args?.cliente_id ?? args?.client_id);
      if (!clienteId) {
        return JSON.stringify({
          error:
            "cliente_id é obrigatório: a obra tem de estar associada a um cliente existente (tal como na API REST).",
        });
      }
      const obra = await backend.createProject(actor, {
        name: nome,
        client_id: clienteId,
        number: str(args?.numero) || null,
        location: str(args?.localizacao) || null,
      });
      return JSON.stringify({
        success: true,
        obra: {
          id: obra.id,
          name: obra.name,
          number: obra.number,
          client_id: obra.client_id,
          location: obra.location,
        },
      });
    }

    case "apagar_obra": {
      requireWritable(actor);
      await backend.deleteProject(actor, str(args?.id));
      return JSON.stringify({ success: true, message: "Obra apagada." });
    }

    case "criar_cliente": {
      requireWritable(actor);
      const nome = str(args?.nome);
      if (!nome) return JSON.stringify({ error: "Nome do cliente é obrigatório." });
      const cliente = await backend.createClient(actor, { name: nome });
      return JSON.stringify({ success: true, cliente: { id: cliente.id, name: cliente.name } });
    }

    case "apagar_cliente": {
      requireWritable(actor);
      await backend.deleteClient(actor, str(args?.id));
      return JSON.stringify({ success: true, message: "Cliente apagado." });
    }

    case "apagar_trabalhador": {
      requireWritable(actor);
      const check = checkAdminDeletePassword(
        getConfig().adminDeletePassword,
        args?.password ?? args?.admin_delete_password
      );
      if (!check.ok) return JSON.stringify({ error: check.message, code: check.code });
      await backend.deleteUser(actor, str(args?.id));
      return JSON.stringify({ success: true, message: "Trabalhador apagado." });
    }

    case "atribuir_obra_folha": {
      requireWritable(actor);
      const folhaId = str(args?.folha_id);
      const obraId = str(args?.obra_id);
      if (!folhaId || !obraId) return JSON.stringify({ error: "folha_id e obra_id são obrigatórios." });
      const obra = await backend.getProject(actor, obraId);
      const obraClient = obra.client?.name || obra.name;
      await backend.updateWorkSheet(actor, folhaId, {
        project_id: obra.id,
        client: obraClient,
        work_number: str(args?.work_number) || obra.number || "",
      });
      return JSON.stringify({ success: true, message: "Obra atribuída à folha." });
    }

    case "atribuir_obra_trabalhador": {
      requireWritable(actor);
      const trabalhadorId = str(args?.trabalhador_id);
      const obraId = str(args?.obra_id);
      if (!trabalhadorId || !obraId) return JSON.stringify({ error: "trabalhador_id e obra_id são obrigatórios." });
      await backend.assignWorkerProject(actor, { worker_id: trabalhadorId, project_id: obraId, status: "approved" });
      return JSON.stringify({ success: true, message: "Obra atribuída ao trabalhador (aprovada de imediato)." });
    }

    case "apagar_trabalhadores_em_massa": {
      requireWritable(actor);
      const check = checkAdminDeletePassword(
        getConfig().adminDeletePassword,
        args?.password ?? args?.admin_delete_password
      );
      if (!check.ok) return JSON.stringify({ error: check.message, code: check.code });
      const ids: string[] = Array.isArray(args?.ids) ? args.ids.map(String) : [];
      if (ids.length === 0) return JSON.stringify({ error: "Lista de ids vazia." });
      let apagados = 0;
      let falhados = 0;
      const resultados: { id: string; success: boolean; error?: string }[] = [];
      for (const id of ids) {
        try {
          await backend.deleteUser(actor, id);
          apagados++;
          resultados.push({ id, success: true });
        } catch (error) {
          falhados++;
          resultados.push({ id, success: false, error: toBackendError(error).message });
        }
      }
      return JSON.stringify({
        success: falhados === 0,
        apagados,
        falhados,
        total: ids.length,
        resultados,
      });
    }

    case "criar_obras_em_massa": {
      requireWritable(actor);
      const clienteId = str(args?.cliente_id ?? args?.client_id);
      if (!clienteId) {
        return JSON.stringify({
          error:
            "cliente_id é obrigatório: as obras têm de estar associadas a um cliente existente (tal como na API REST).",
        });
      }
      const nomes: string[] = (Array.isArray(args?.nomes) ? args.nomes : []).map((n: unknown) => String(n).trim()).filter(Boolean);
      if (nomes.length === 0) return JSON.stringify({ error: "Lista de nomes vazia." });
      const obras: { id: string; name: string }[] = [];
      const falhadas: string[] = [];
      const resultados: { nome: string; success: boolean; id?: string; error?: string }[] = [];
      for (const nome of nomes) {
        try {
          const obra = await backend.createProject(actor, { name: nome, client_id: clienteId });
          obras.push({ id: obra.id, name: obra.name });
          resultados.push({ nome, success: true, id: obra.id });
        } catch (error) {
          falhadas.push(nome);
          resultados.push({ nome, success: false, error: toBackendError(error).message });
        }
      }
      return JSON.stringify({
        success: falhadas.length === 0,
        criadas: obras.length,
        obras,
        ...(falhadas.length ? { falhadas } : {}),
        resultados,
      });
    }

    case "resumo_semana": {
      const ws = str(args?.week_start) || currentMonday();
      const [workers, sheets] = await Promise.all([
        backend.listProfiles(actor, { role: "worker", orderBy: "full_name", orderDir: "asc" }),
        backend.listWorkSheets(actor, { week_start: ws, include_entries: true, include_worker: true, limit: 2000 }),
      ]);
      const byWorker = new Map<string, { nome: string; horas: string; status: string | null }>();
      for (const s of sheets) {
        const mins = calcMinutes(s.work_entries ?? []);
        byWorker.set(s.worker_id, {
          nome: s.worker?.full_name || "—",
          horas: formatHours(mins),
          status: s.status,
        });
      }
      const submeteram = workers
        .filter((w) => byWorker.has(w.id))
        .map((w) => ({ id: w.id, nome: w.full_name, ...(byWorker.get(w.id) || {}) }));
      const pendentes = workers
        .filter((w) => !byWorker.has(w.id))
        .map((w) => ({ id: w.id, nome: w.full_name, email: w.email }));
      return JSON.stringify({
        semana: ws,
        total_trabalhadores: workers.length,
        submeteram,
        pendentes,
        resumo: `${submeteram.length}/${workers.length} submeteram`,
      });
    }

    case "listar_convites": {
      const [invites, profiles] = await Promise.all([backend.listInvites(actor), backend.listProfiles(actor)]);
      const byId = new Map(profiles.map((p) => [p.id, p]));
      const mapped = invites.map((inv) => {
        const used = inv.used_by ? byId.get(inv.used_by) : null;
        return {
          id: inv.id,
          code: inv.code,
          label: inv.label,
          role: inv.role,
          requires_approval: inv.requires_approval,
          project_ids: inv.project_ids,
          expires_at: inv.expires_at,
          used_at: inv.used_at,
          used: used ? { full_name: used.full_name, email: used.email } : null,
          created_at: inv.created_at,
        };
      });
      return JSON.stringify({ convites: mapped });
    }

    case "criar_convite": {
      requireWritable(actor);
      const code = str(args?.code).toUpperCase();
      if (!code) return JSON.stringify({ error: "Código é obrigatório." });
      const obraIds: string[] = Array.isArray(args?.obra_ids) ? args.obra_ids.map(String) : [];
      const convite = await backend.createInvite(actor, {
        code,
        label: str(args?.label) || null,
        expires_at: str(args?.expires_at) || null,
        role: args?.role === "admin" ? "admin" : "worker",
        requires_approval: !!args?.requires_approval,
        project_ids: obraIds,
      });
      return JSON.stringify({
        success: true,
        convite: { id: convite.id, code: convite.code, role: convite.role, expires_at: convite.expires_at, project_ids: convite.project_ids },
        obras_atribuidas: obraIds.length,
      });
    }

    case "apagar_convite": {
      requireWritable(actor);
      await backend.deleteInvite(actor, str(args?.id));
      return JSON.stringify({ success: true, message: "Convite apagado." });
    }

    case "criar_trabalhador": {
      requireWritable(actor);
      const nome = str(args?.nome);
      const email = str(args?.email).toLowerCase();
      if (!nome || !email) return JSON.stringify({ error: "nome e email são obrigatórios." });
      const obraIds: string[] = Array.isArray(args?.obra_ids) ? args.obra_ids.map(String) : [];
      const result = await getAuthService().provisionInvite(actor, {
        email,
        full_name: nome,
        role: "worker",
        external_ref: str(args?.external_ref) || undefined,
        project_ids: obraIds,
      });
      let emailSent = false;
      try {
        const mail = await getEmailService().sendInvite({
          to: result.user.email,
          fullName: result.profile.full_name,
          token: result.token,
        }, { actor, context: { source: "mcp", kind: "invite", user_id: result.user.id } });
        emailSent = mail.sent;
      } catch (error) {
        console.error("[mcp] invite email error:", error instanceof Error ? error.message : error);
      }
      // Nunca devolver o token em claro na resposta da ferramenta.
      return JSON.stringify({
        success: true,
        id: result.user.id,
        email: result.user.email,
        external_ref: result.profile.external_ref ?? null,
        convite_link_definir_password: emailSent
          ? "enviado por email"
          : "email não configurado — use o fluxo de recuperação de password ou reenvie o convite quando o email estiver configurado",
        obras_atribuidas: obraIds.length,
      });
    }

    case "editar_obra": {
      requireWritable(actor);
      const id = str(args?.id);
      if (!id) return JSON.stringify({ error: "id é obrigatório." });
      const patch: Record<string, string | null> = {};
      if (args?.nome !== undefined) patch.name = str(args.nome);
      if (args?.numero !== undefined) patch.number = str(args.numero) || null;
      if (args?.cliente_id !== undefined) {
        const clienteId = str(args.cliente_id);
        if (!clienteId) {
          return JSON.stringify({
            error:
              "cliente_id não pode ser vazio: a obra tem de manter um cliente existente (omitir mantém o atual, tal como na API REST).",
          });
        }
        patch.client_id = clienteId;
      }
      if (args?.localizacao !== undefined) patch.location = str(args.localizacao) || null;
      if (Object.keys(patch).length === 0) return JSON.stringify({ error: "Nada para atualizar." });
      await backend.updateProject(actor, id, patch);
      return JSON.stringify({ success: true, message: "Obra atualizada." });
    }

    case "editar_cliente": {
      requireWritable(actor);
      const id = str(args?.id);
      if (!id) return JSON.stringify({ error: "id é obrigatório." });
      const patch: Record<string, string | null> = {};
      if (args?.nome !== undefined) patch.name = str(args.nome);
      if (args?.logo_url !== undefined) patch.logo_url = str(args.logo_url) || null;
      if (Object.keys(patch).length === 0) return JSON.stringify({ error: "Nada para atualizar." });
      await backend.updateClient(actor, id, patch);
      return JSON.stringify({ success: true, message: "Cliente atualizado." });
    }

    case "remover_obra_trabalhador": {
      requireWritable(actor);
      const trabalhadorId = str(args?.trabalhador_id);
      const obraId = str(args?.obra_id);
      if (!trabalhadorId || !obraId) return JSON.stringify({ error: "trabalhador_id e obra_id são obrigatórios." });
      await backend.removeWorkerProject(actor, trabalhadorId, obraId);
      return JSON.stringify({ success: true, message: "Atribuição removida." });
    }

    default:
      return JSON.stringify({ error: `Ferramenta desconhecida: ${name}` });
  }
}
