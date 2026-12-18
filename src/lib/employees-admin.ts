/**
 * Serviço de administração de colaboradores (contas worker) usado pela API
 * REST admin do modo local. Reutiliza o backend local, o AuthService e o
 * serviço de email; não acede diretamente à BD.
 *
 * Regras do contrato:
 * - `profiles.external_ref` é o identificador externo único (ex.: eqx_id);
 * - o email pode ser diferente do identificador externo;
 * - a criação passa por `provisionInvite` (conta worker + convite de uso único);
 * - os tokens/URLs só são devolvidos ao chamador admin em `invite.url`/`url`
 *   e nunca são registados em logs.
 */
import { getBackend } from "@/lib/backend";
import type {
  Backend,
  InviteStateDTO,
  ListProfilesFilter,
  ProfileDTO,
  UpdateProfilePatch,
} from "@/lib/backend/types";
import { requireAdmin, type Actor } from "@/lib/backend/authz";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/backend/errors";
import { normalizeEmail, requireString, requireUuid } from "@/lib/backend/validation";
import { getAuthService, type AuthService } from "@/lib/auth/service";
import { getConfig, type AppConfig } from "@/lib/config";
import { getDb, type Database } from "@/lib/db";
import { getEmailService, inviteEmail, type EmailService } from "@/lib/email";
import { recordEmailLog, reservePendingEmailLog } from "@/lib/email-log";
import { enqueueBackgroundTask } from "@/lib/background-queue";
import type { InviteStatus, UserRole } from "@/lib/types";

export interface EmployeeProject {
  id: string;
  name: string;
  client_id: string | null;
  client_name: string | null;
}

export interface EmployeeView {
  id: string;
  full_name: string;
  email: string | null;
  role: UserRole;
  external_ref: string | null;
  company: string | null;
  disabled: boolean;
  onboarded: boolean | null;
  last_login_at: Date | null;
  email_verified_at: Date | null;
  invite_status: InviteStatus;
  last_invite_at: Date | null;
  created_at: Date | null;
  projects?: EmployeeProject[];
}

export interface InviteDelivery {
  sent: boolean;
  url: string | null;
  error?: string;
  /**
   * v10.13: `true` quando o convite foi colocado em fila para entrega em
   * segundo plano (transporte configurado). A conta e o `url` ja existem; o
   * estado final fica em `email_log` (`pending` -> `sent`/`failed`/`skipped`).
   */
  pending?: boolean;
}

export interface CreateEmployeeOptions {
  /**
   * Quando `true` e o transporte de email esta configurado, a entrega do
   * convite e feita em segundo plano (nao bloqueia a resposta). Usado pelo
   * `POST /api/v1/trabalhadores`. A importacao CSV mantem a entrega sincrona.
   */
  asyncInvite?: boolean;
}

export interface EmployeeListQuery {
  filter?: ListProfilesFilter;
  externalRef?: string;
  email?: string;
  includeProjects?: boolean;
}

export interface CreateEmployeeInput {
  full_name?: unknown;
  email?: unknown;
  external_ref?: unknown;
  project_ids?: unknown;
  role?: unknown;
}

export interface UpdateEmployeeInput {
  email?: unknown;
  disabled?: unknown;
  external_ref?: unknown;
  role?: unknown;
}

export interface SetProjectsInput {
  project_ids?: unknown;
}

export interface EmployeeAdminService {
  list(actor: Actor, query?: EmployeeListQuery): Promise<EmployeeView[]>;
  getByExternalRef(
    actor: Actor,
    externalRef: string,
    options?: { includeProjects?: boolean }
  ): Promise<EmployeeView | null>;
  getById(actor: Actor, id: string, options?: { includeProjects?: boolean }): Promise<EmployeeView>;
  create(
    actor: Actor,
    input: CreateEmployeeInput,
    options?: CreateEmployeeOptions
  ): Promise<{ employee: EmployeeView; invite: InviteDelivery }>;
  update(
    actor: Actor,
    id: string,
    input: UpdateEmployeeInput
  ): Promise<{ employee: EmployeeView; verification?: InviteDelivery }>;
  resendInvite(actor: Actor, id: string): Promise<InviteDelivery>;
  resetPassword(actor: Actor, id: string): Promise<InviteDelivery>;
  inviteLink(actor: Actor, id: string): Promise<{ url: string }>;
  sendEmailVerification(actor: Actor, id: string): Promise<InviteDelivery>;
  setProjects(actor: Actor, id: string, input: SetProjectsInput): Promise<{ projects: EmployeeProject[] }>;
}

export interface EmployeeAdminDeps {
  backend: Backend;
  auth: AuthService;
  email: EmailService;
  config: AppConfig;
  /** Executor da BD para o registo `pending` do convite assincrono. */
  db?: Database;
}

type InviteKind = "invite" | "resend" | "reset";

function sortProjects(projects: EmployeeProject[]): EmployeeProject[] {
  return [...projects].sort((a, b) => a.name.localeCompare(b.name, "pt"));
}

function inviteStatusFor(profile: ProfileDTO, state: InviteStateDTO | undefined): InviteStatus {
  if (profile.onboarded) return "ativo";
  return state?.status ?? "sem_convite";
}

function toEmployee(
  profile: ProfileDTO,
  state: InviteStateDTO | undefined,
  projects?: EmployeeProject[]
): EmployeeView {
  const view: EmployeeView = {
    id: profile.id,
    full_name: profile.full_name,
    email: profile.email,
    role: profile.role,
    external_ref: profile.external_ref,
    company: profile.company,
    disabled: profile.disabled ?? false,
    onboarded: profile.onboarded,
    last_login_at: profile.last_login_at ?? null,
    email_verified_at: profile.email_verified_at ?? null,
    invite_status: inviteStatusFor(profile, state),
    last_invite_at: state?.last_invite_at ?? null,
    created_at: profile.created_at,
  };
  if (projects !== undefined) view.projects = projects;
  return view;
}

export function createEmployeeAdminService(deps: EmployeeAdminDeps): EmployeeAdminService {
  const { backend, auth, email, config } = deps;

  function resolveDb(): Database | null {
    if (deps.db) return deps.db;
    try {
      return getDb();
    } catch {
      return null;
    }
  }

  function inviteUrl(token: string): string {
    return `${config.appUrl}/auth/set-password?token=${encodeURIComponent(token)}`;
  }

  function resetUrl(token: string): string {
    return `${config.appUrl}/auth/reset-password?token=${encodeURIComponent(token)}`;
  }

  function verificationUrl(token: string): string {
    return `${config.appUrl}/auth/verify-email?token=${encodeURIComponent(token)}`;
  }

  async function deliverInvite(args: {
    kind: InviteKind;
    token: string;
    to: string;
    fullName: string;
    actor: Actor;
    userId?: string;
  }): Promise<InviteDelivery> {
    const url = args.kind === "reset" ? resetUrl(args.token) : inviteUrl(args.token);
    const meta = {
      actor: args.actor,
      context: { source: "employees-admin", kind: args.kind, user_id: args.userId ?? null },
    };
    try {
      const mail =
        args.kind === "reset"
          ? await email.sendPasswordReset({ to: args.to, fullName: args.fullName, token: args.token }, meta)
          : args.kind === "resend"
            ? await email.sendResendInvite({ to: args.to, fullName: args.fullName, token: args.token }, meta)
            : await email.sendInvite({ to: args.to, fullName: args.fullName, token: args.token }, meta);
      if (mail.sent) return { sent: true, url };
      const reason = mail.reason && mail.reason.trim() ? mail.reason.trim() : "Email não configurado.";
      return { sent: false, url, error: reason };
    } catch (error) {
      // Nunca registar o token nem o URL; apenas a mensagem de erro do envio.
      console.error(
        `[employees-admin] falha ao enviar email (${args.kind}):`,
        error instanceof Error ? error.message : "erro"
      );
      return { sent: false, url, error: "Falha ao enviar email. Use o link para copiar." };
    }
  }

  /**
   * Entrega nao bloqueante do convite de criacao (v10.13):
   * 1. reserva um registo `pending` em `email_log` (se houver BD);
   * 2. enfileira o envio numa fila FIFO em processo;
   * 3. devolve imediatamente `{ sent:false, pending:true, url }`.
   * O envio atualiza o mesmo registo para `sent`/`failed`/`skipped`.
   */
  async function queueInviteDelivery(args: {
    token: string;
    to: string;
    fullName: string;
    actor: Actor;
    userId: string;
  }): Promise<InviteDelivery> {
    const url = inviteUrl(args.token);
    const db = resolveDb();
    const context = { source: "employees-admin", kind: "invite", user_id: args.userId };
    const rendered = inviteEmail(config, { fullName: args.fullName, link: url });
    let pendingId: string | null = null;
    if (db) {
      pendingId = await reservePendingEmailLog(db, {
        type: "invite",
        recipient: args.to,
        subject: rendered.subject,
        provider: email.kind,
        actor: args.actor,
        context,
      });
    }
    enqueueBackgroundTask("employee-invite-email", async () => {
      const meta = { actor: args.actor, context, emailLogId: pendingId };
      try {
        await email.sendInvite(
          { to: args.to, fullName: args.fullName, token: args.token },
          meta
        );
      } catch (error) {
        // O servico de email ja registou `failed` quando tem sink; se nao
        // atualizou o registo pending (ex.: sink ausente), garante-se aqui o
        // estado final sem nunca registar o token nem o URL.
        console.error(
          "[employees-admin] falha ao enviar convite em segundo plano:",
          error instanceof Error ? error.message : "erro"
        );
        if (db && pendingId) {
          await recordEmailLog(db, {
            type: "invite",
            recipient: args.to,
            subject: rendered.subject,
            status: "failed",
            error: error instanceof Error ? error.message : String(error),
            provider: email.kind,
            actor: args.actor,
            context,
            existingId: pendingId,
          });
        }
      }
    });
    return { sent: false, pending: true, url };
  }

  async function loadInviteStates(
    actor: Actor,
    profiles: ProfileDTO[]
  ): Promise<Map<string, InviteStateDTO>> {
    const emails = profiles
      .map((profile) => (profile.email ?? "").trim().toLowerCase())
      .filter(Boolean);
    if (emails.length === 0) return new Map();
    const states = await backend.listInviteStates(actor, emails);
    return new Map(states.map((state) => [state.email.trim().toLowerCase(), state]));
  }

  function stateFor(profile: ProfileDTO, states: Map<string, InviteStateDTO>): InviteStateDTO | undefined {
    const email = (profile.email ?? "").trim().toLowerCase();
    return email ? states.get(email) : undefined;
  }

  async function buildEmployee(
    actor: Actor,
    profile: ProfileDTO,
    projects?: EmployeeProject[]
  ): Promise<EmployeeView> {
    const states = await loadInviteStates(actor, [profile]);
    return toEmployee(profile, stateFor(profile, states), projects);
  }

  async function sendVerificationEmail(actor: Actor, id: string): Promise<InviteDelivery> {
    requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
    const issued = await auth.issueEmailVerification(actor, id);
    const url = verificationUrl(issued.token);
    try {
      const mail = await email.sendEmailVerification(
        {
          to: issued.user.email,
          fullName: issued.profile.full_name,
          token: issued.token,
        },
        {
          actor,
          context: { source: "employees-admin", kind: "email_verification", user_id: id },
        }
      );
      if (mail.sent) return { sent: true, url };
      const reason = mail.reason && mail.reason.trim() ? mail.reason.trim() : "Email não configurado.";
      return { sent: false, url, error: reason };
    } catch (error) {
      console.error(
        "[employees-admin] falha ao enviar email de verificação:",
        error instanceof Error ? error.message : "erro"
      );
      return { sent: false, url, error: "Falha ao enviar email. Use o link para copiar." };
    }
  }

  async function loadProfile(actor: Actor, id: string): Promise<ProfileDTO> {
    try {
      return await backend.getProfile(actor, id);
    } catch (error) {
      if (error instanceof NotFoundError) throw new NotFoundError("Trabalhador não encontrado.");
      throw error;
    }
  }

  async function loadProjectsMap(actor: Actor): Promise<Map<string, EmployeeProject>> {
    const projects = await backend.listProjects(actor, { include_client: true });
    const map = new Map<string, EmployeeProject>();
    for (const project of projects) {
      map.set(project.id, {
        id: project.id,
        name: project.name,
        client_id: project.client_id,
        client_name: project.client?.name ?? null,
      });
    }
    return map;
  }

  async function loadProjectsForWorkers(
    actor: Actor,
    workerIds: string[]
  ): Promise<Map<string, EmployeeProject[]>> {
    const result = new Map<string, EmployeeProject[]>();
    if (workerIds.length === 0) return result;
    const [projectsMap, assignments] = await Promise.all([
      loadProjectsMap(actor),
      backend.listWorkerProjects(actor, { include_project: false }),
    ]);
    const wanted = new Set(workerIds);
    for (const assignment of assignments) {
      if (!wanted.has(assignment.worker_id)) continue;
      const project = projectsMap.get(assignment.project_id);
      if (!project) continue;
      const list = result.get(assignment.worker_id) ?? [];
      list.push(project);
      result.set(assignment.worker_id, list);
    }
    result.forEach((list, workerId) => {
      result.set(workerId, sortProjects(list));
    });
    return result;
  }

  return {
    async list(actor, query = {}) {
      const profiles = await backend.listProfiles(actor, query.filter ?? {});
      const externalRef = (query.externalRef ?? "").trim();
      const emailFilter = (query.email ?? "").trim().toLowerCase();
      let filtered = profiles;
      if (externalRef) filtered = filtered.filter((p) => p.external_ref === externalRef);
      if (emailFilter) filtered = filtered.filter((p) => (p.email ?? "").toLowerCase() === emailFilter);
      const projectsByWorker = query.includeProjects
        ? await loadProjectsForWorkers(
            actor,
            filtered.map((p) => p.id)
          )
        : null;
      const states = await loadInviteStates(actor, filtered);
      return filtered.map((profile) =>
        toEmployee(
          profile,
          stateFor(profile, states),
          query.includeProjects ? projectsByWorker?.get(profile.id) ?? [] : undefined
        )
      );
    },

    async getByExternalRef(actor, externalRef, options = {}) {
      const employees = await this.list(actor, {
        externalRef,
        includeProjects: options.includeProjects,
      });
      return employees[0] ?? null;
    },

    async getById(actor, id, options = {}) {
      const profile = await loadProfile(actor, id);
      const projects = options.includeProjects
        ? (await loadProjectsForWorkers(actor, [profile.id])).get(profile.id) ?? []
        : undefined;
      return buildEmployee(actor, profile, projects);
    },

    async create(actor, input, options = {}) {
      requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
      const body = input as Record<string, unknown>;
      const fullName = requireString(body.full_name, "full_name", { max: 200 });
      const emailValue = normalizeEmail(body.email);
      const externalRef = requireString(body.external_ref, "external_ref", { max: 200 });
      if (body.role !== undefined && body.role !== "worker") {
        throw new ValidationError("Role inválido: este endpoint cria apenas contas worker.");
      }

      const projectIds: string[] = [];
      if (body.project_ids !== undefined && body.project_ids !== null) {
        if (!Array.isArray(body.project_ids)) {
          throw new ValidationError("Campo project_ids inválido (lista de UUIDs esperada).");
        }
        for (const raw of body.project_ids) {
          const projectId = requireUuid(raw, "project_ids[]");
          if (!projectIds.includes(projectId)) projectIds.push(projectId);
        }
      }

      const result = await auth.provisionInvite(actor, {
        email: emailValue,
        full_name: fullName,
        role: "worker",
        external_ref: externalRef,
        project_ids: projectIds,
        reuse_existing: false,
      });
      const delivery =
        options.asyncInvite && email.configured
          ? await queueInviteDelivery({
              token: result.token,
              to: result.user.email,
              fullName: result.profile.full_name,
              actor,
              userId: result.user.id,
            })
          : await deliverInvite({
              kind: "invite",
              token: result.token,
              to: result.user.email,
              fullName: result.profile.full_name,
              actor,
              userId: result.user.id,
            });
      const projectsMap = await loadProjectsMap(actor);
      const projects = sortProjects(
        projectIds
          .map((projectId) => projectsMap.get(projectId))
          .filter((project): project is EmployeeProject => Boolean(project))
      );
      const fresh = await loadProfile(actor, result.user.id);
      const employee = await buildEmployee(
        actor,
        { ...fresh, disabled: result.user.disabled },
        projects
      );
      return { employee, invite: delivery };
    },

    async update(actor, id, input) {
      requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
      const existing = await loadProfile(actor, id);
      const body = input as Record<string, unknown>;
      if (body.role !== undefined && body.role !== existing.role) {
        throw new ValidationError("Role não pode ser alterado por este endpoint.");
      }

      const patch: UpdateProfilePatch = {};
      if (body.email !== undefined) {
        patch.email = normalizeEmail(body.email);
      }
      if (body.external_ref !== undefined) {
        if (body.external_ref === null) {
          patch.external_ref = null;
        } else if (typeof body.external_ref !== "string" || !body.external_ref.trim()) {
          throw new ValidationError("Campo external_ref obrigatório e não pode ser vazio.");
        } else {
          patch.external_ref = requireString(body.external_ref, "external_ref", { max: 200 });
        }
      }
      if (body.disabled !== undefined) {
        if (typeof body.disabled !== "boolean") {
          throw new ValidationError("Campo disabled inválido (booleano esperado).");
        }
        patch.disabled = body.disabled;
      }
      if (Object.keys(patch).length === 0) {
        throw new ValidationError("Nada para atualizar.");
      }

      const updated = await backend.updateProfile(actor, id, patch);
      const projects = (await loadProjectsForWorkers(actor, [id])).get(id) ?? [];
      const emailChanged =
        patch.email !== undefined &&
        (existing.email ?? "").trim().toLowerCase() !== (updated.email ?? "").trim().toLowerCase();
      let verification: InviteDelivery | undefined;
      if (emailChanged) {
        try {
          verification = await sendVerificationEmail(actor, id);
        } catch (error) {
          console.error(
            "[employees-admin] falha ao emitir verificação de email:",
            error instanceof Error ? error.message : "erro"
          );
        }
      }
      const employee = await buildEmployee(
        actor,
        { ...updated, disabled: updated.disabled ?? patch.disabled ?? existing.disabled ?? false },
        projects
      );
      return {
        employee,
        ...(verification ? { verification } : {}),
      };
    },

    async resendInvite(actor, id) {
      requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
      const profile = await loadProfile(actor, id);
      if (profile.disabled) {
        throw new ConflictError("Conta desativada. Reative o utilizador antes de reenviar.");
      }
      if (profile.onboarded) {
        const reset = await auth.createPasswordResetForUser(actor, id);
        return deliverInvite({
          kind: "reset",
          token: reset.token,
          to: reset.user.email,
          fullName: reset.profile.full_name,
          actor,
          userId: id,
        });
      }
      const resent = await auth.resendInvite(actor, id);
      return deliverInvite({
        kind: "resend",
        token: resent.token,
        to: resent.user.email,
        fullName: resent.profile.full_name,
        actor,
        userId: id,
      });
    },

    async resetPassword(actor, id) {
      requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
      const profile = await loadProfile(actor, id);
      if (profile.disabled) {
        throw new ConflictError("Conta desativada. Reative o utilizador antes de redefinir a password.");
      }
      if (!profile.onboarded) {
        throw new ConflictError("Conta ainda não ativada. Use o reenvio de convite.");
      }
      const reset = await auth.createPasswordResetForUser(actor, id);
      return deliverInvite({
        kind: "reset",
        token: reset.token,
        to: reset.user.email,
        fullName: reset.profile.full_name,
        actor,
        userId: id,
      });
    },

    async inviteLink(actor, id) {
      requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
      const profile = await loadProfile(actor, id);
      if (profile.disabled) {
        throw new ConflictError("Conta desativada. Reative o utilizador antes de gerar o link.");
      }
      if (profile.onboarded) {
        const reset = await auth.createPasswordResetForUser(actor, id);
        return { url: resetUrl(reset.token) };
      }
      const resent = await auth.resendInvite(actor, id);
      return { url: inviteUrl(resent.token) };
    },

    sendEmailVerification: sendVerificationEmail,

    async setProjects(actor, id, input) {
      requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
      const body = input as Record<string, unknown>;
      if (!Array.isArray(body.project_ids)) {
        throw new ValidationError("Campo project_ids obrigatório (lista de IDs).");
      }
      const projectIds: string[] = [];
      for (const raw of body.project_ids) {
        const projectId = requireUuid(raw, "project_ids[]");
        if (!projectIds.includes(projectId)) projectIds.push(projectId);
      }
      const assignments = await backend.setWorkerProjects(actor, id, projectIds);
      const projectsMap = await loadProjectsMap(actor);
      const projects = sortProjects(
        assignments
          .map((assignment) => projectsMap.get(assignment.project_id))
          .filter((project): project is EmployeeProject => Boolean(project))
      );
      return { projects };
    },
  };
}

/** Instância ligada à BD/config do pedido (modo local). */
export function getEmployeeAdminService(): EmployeeAdminService {
  return createEmployeeAdminService({
    backend: getBackend(),
    auth: getAuthService(),
    email: getEmailService(),
    config: getConfig(),
  });
}
