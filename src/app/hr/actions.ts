"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import { getAuthService, requireActor, requireUser } from "@/lib/auth";
import { getBackend } from "@/lib/backend";
import { toBackendError } from "@/lib/backend/errors";
import type { Actor } from "@/lib/backend/authz";
import { isLocalMode } from "@/lib/config";
import { runManualCron, runScheduledCron } from "@/lib/cron/automation";
import type { EmailAutomationSettingsDTO } from "@/lib/backend/types";
import { getConfig } from "@/lib/config";
import { getEmailService } from "@/lib/email";
import { getEmployeeAdminService } from "@/lib/employees-admin";
import { validatePasswordPolicy } from "@/lib/auth/password";
import { passwordPolicyError } from "@/lib/password-policy";

export interface ActionResult {
  success?: boolean;
  error?: string;
  count?: number;
  key?: string;
  skipped?: boolean;
  ran?: boolean;
  warning?: string;
  reason?: string;
  settings?: EmailAutomationSettingsDTO;
  sent?: boolean;
  url?: string;
  verification?: { sent: boolean; url: string | null; error?: string };
}

async function localAction(fn: (actor: Actor) => Promise<ActionResult>): Promise<ActionResult> {
  try {
    const actor = await requireActor();
    return await fn(actor);
  } catch (error) {
    return { error: toBackendError(error).message };
  }
}

// ── Sheet actions ──
export async function markAsReviewed(sheetId: string): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().validateWorkSheet(actor, sheetId);
      revalidatePath("/hr", "layout");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase.from("work_sheets").update({ status: "reviewed" }).eq("id", sheetId);
  if (error) return { error: error.message };
  revalidatePath("/hr", "layout");
  return { success: true };
}

export async function markManyAsReviewed(sheetIds: string[]): Promise<ActionResult> {
  if (!sheetIds?.length) return { error: "Nenhuma folha selecionada." };
  if (isLocalMode()) {
    return localAction(async (actor) => {
      const result = await getBackend().validateWorkSheets(actor, sheetIds);
      revalidatePath("/hr", "layout");
      return { success: true, count: result.count };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase
    .from("work_sheets")
    .update({ status: "reviewed" })
    .in("id", sheetIds)
    .eq("status", "submitted");
  if (error) return { error: error.message };
  revalidatePath("/hr", "layout");
  return { success: true, count: sheetIds.length };
}

export async function updateProfile(userId: string, data: { full_name?: string; company?: string }): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().updateProfile(actor, userId, data);
      revalidatePath("/hr", "layout");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase.from("profiles").update(data).eq("id", userId);
  if (error) return { error: error.message };
  revalidatePath("/hr", "layout");
  return { success: true };
}

export async function adminUpdateUser(userId: string, data: { email?: string; password?: string }): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      const backend = getBackend();
      const email = data.email?.trim();
      const password = data.password;
      if (!email && !password) return { success: true, skipped: true };
      if (password) validatePasswordPolicy(password);
      const before = await backend.getProfile(actor, userId);
      if (email) await backend.updateProfile(actor, userId, { email });
      if (password) await backend.adminSetPassword(actor, userId, password);
      let verification: ActionResult["verification"];
      const emailChanged =
        Boolean(email) && (before.email ?? "").trim().toLowerCase() !== email!.toLowerCase();
      if (emailChanged) {
        try {
          const delivery = await getEmployeeAdminService().sendEmailVerification(actor, userId);
          verification = { sent: delivery.sent, url: delivery.url, ...(delivery.error ? { error: delivery.error } : {}) };
        } catch (error) {
          verification = {
            sent: false,
            url: null,
            error: toBackendError(error).message,
          };
        }
      }
      revalidatePath("/hr", "layout");
      return { success: true, ...(verification ? { verification } : {}) };
    });
  }

  console.log("[adminUpdateUser] CALLED", { userId, hasEmail: !!data.email, hasPassword: !!data.password, passwordLen: data.password?.length });

  // Modo cloud (legado): Supabase Admin API.
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: "Não autenticado." };
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single();
  if (!profile || (profile.role !== "admin" && profile.role !== "hr")) {
    return { error: "Apenas administradores." };
  }

  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceRoleKey) {
    console.error("[adminUpdateUser] MISSING SUPABASE_SERVICE_ROLE_KEY");
    return { error: "SUPABASE_SERVICE_ROLE_KEY não configurada. Vercel → Settings → Environment Variables." };
  }

  const updateData: Record<string, string> = {};
  if (data.email) { updateData.email = data.email; }
  if (data.password) {
    const policyError = passwordPolicyError(data.password);
    if (policyError) return { error: policyError };
    updateData.password = data.password;
  }

  if (Object.keys(updateData).length === 0) {
    return { success: true, skipped: true };
  }

  try {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
    const apiUrl = `${supabaseUrl}/auth/v1/admin/users/${userId}`;
    const body = { ...updateData, email_confirm: true };
    const response = await fetch(apiUrl, {
      method: "PUT",
      headers: {
        "Authorization": `Bearer ${serviceRoleKey}`,
        "apikey": serviceRoleKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    const rawText = await response.text();
    let result: { msg?: string; message?: string } | null = null;
    try { result = JSON.parse(rawText); } catch { /* not JSON */ }
    if (!response.ok) {
      return { error: `HTTP ${response.status}: ${result?.msg || result?.message || response.statusText}` };
    }
  } catch (caught: unknown) {
    const message = caught instanceof Error ? caught.message : String(caught);
    console.error("[adminUpdateUser] FETCH EXCEPTION", { message });
    return { error: "Erro de rede: " + message };
  }

  revalidatePath("/hr", "layout");
  return { success: true };
}

/** Altera a password do próprio utilizador (exige a password atual). */
export async function changeOwnPassword(currentPassword: string, newPassword: string): Promise<ActionResult> {
  if (isLocalMode()) {
    try {
      const user = await requireUser();
      await getAuthService().changeOwnPassword({ userId: user.id, currentPassword, newPassword });
      return { success: true };
    } catch (error) {
      return { error: toBackendError(error).message };
    }
  }

  // Modo cloud (legado): reautentica com a password atual e atualiza.
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user?.email) return { error: "Não autenticado." };
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !anonKey) return { error: "Configuração Supabase em falta." };
    const anon = createSupabaseClient(url, anonKey);
    const { error: reauthError } = await anon.auth.signInWithPassword({ email: user.email, password: currentPassword });
    if (reauthError) return { error: "Password atual incorreta." };
    const policyError = passwordPolicyError(newPassword);
    if (policyError) return { error: policyError };
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) return { error: error.message };
    return { success: true };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Erro ao alterar password." };
  }
}

// ── Client actions ──
export async function addClient(clientData: { name: string; logo_url?: string }): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().createClient(actor, { name: clientData.name, logo_url: clientData.logo_url ?? null });
      revalidatePath("/hr/clients");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase.from("clients").insert(clientData);
  if (error) return { error: error.message };
  revalidatePath("/hr/clients");
  return { success: true };
}

export async function updateClient(id: string, data: { name?: string; logo_url?: string | null }): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().updateClient(actor, id, data);
      revalidatePath("/hr/clients", "layout");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase.from("clients").update(data).eq("id", id);
  if (error) return { error: error.message };
  revalidatePath("/hr/clients", "layout");
  return { success: true };
}

export async function deleteClient(id: string): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().deleteClient(actor, id);
      revalidatePath("/hr/clients", "layout");
      return { success: true };
    });
  }
  const supabase = await createClient();
  await supabase.from("projects").update({ client_id: null }).eq("client_id", id);
  const { error } = await supabase.from("clients").delete().eq("id", id);
  if (error) return { error: error.message };
  revalidatePath("/hr/clients", "layout");
  return { success: true };
}

// ── Project actions ──
export async function addProject(data: { name: string; number?: string; client_id?: string; location?: string }): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().createProject(actor, {
        name: data.name,
        number: data.number ?? null,
        client_id: data.client_id ?? null,
        location: data.location ?? null,
      });
      revalidatePath("/hr/projects");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase.from("projects").insert(data);
  if (error) return { error: error.message };
  revalidatePath("/hr/projects");
  return { success: true };
}

export async function updateProject(id: string, data: { name?: string; number?: string; client_id?: string | null; location?: string }): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().updateProject(actor, id, data);
      revalidatePath("/hr/projects", "layout");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase.from("projects").update(data).eq("id", id);
  if (error) return { error: error.message };
  revalidatePath("/hr/projects", "layout");
  return { success: true };
}

export async function deleteProject(id: string): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().deleteProject(actor, id);
      revalidatePath("/hr/projects", "layout");
      return { success: true };
    });
  }
  const supabase = await createClient();
  await supabase.from("worker_projects").delete().eq("project_id", id);
  const { error } = await supabase.from("projects").delete().eq("id", id);
  if (error) return { error: error.message };
  revalidatePath("/hr/projects", "layout");
  return { success: true };
}

// ── Invite actions ──
export async function createInvite(data: { code: string; label?: string; expires_at?: string | null; role?: string; requires_approval?: boolean; project_ids?: string[] }): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      const code = (data.code || "").trim().toUpperCase();
      if (!code) return { error: "Código é obrigatório." };
      await getBackend().createInvite(actor, {
        code,
        label: data.label?.trim() || null,
        expires_at: data.expires_at || null,
        role: data.role === "admin" ? "admin" : "worker",
        requires_approval: !!data.requires_approval,
        project_ids: data.project_ids || [],
      });
      revalidatePath("/hr/invites");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: "Não autenticado." };
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single();
  if (!profile || (profile.role !== "admin" && profile.role !== "hr")) {
    return { error: "Apenas administradores." };
  }
  const code = (data.code || "").trim().toUpperCase();
  if (!code) return { error: "Código é obrigatório." };
  const { error } = await supabase.from("invites").insert({
    code,
    label: data.label?.trim() || null,
    expires_at: data.expires_at || null,
    role: data.role === "admin" ? "admin" : "worker",
    requires_approval: !!data.requires_approval,
    project_ids: data.project_ids || [],
    created_by: user.id,
  });
  if (error) return { error: error.message };
  revalidatePath("/hr/invites");
  return { success: true };
}

export async function deleteInvite(id: string): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().deleteInvite(actor, id);
      revalidatePath("/hr/invites");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase.from("invites").delete().eq("id", id);
  if (error) return { error: error.message };
  revalidatePath("/hr/invites");
  return { success: true };
}

// ── Project request approval ──
export async function approveProjectRequest(workerId: string, projectId: string): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().setWorkerProjectStatus(actor, workerId, projectId, "approved");
      revalidatePath("/hr/projects/requests");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase
    .from("worker_projects")
    .update({ status: "approved" })
    .eq("worker_id", workerId)
    .eq("project_id", projectId);
  if (error) return { error: error.message };
  revalidatePath("/hr/projects/requests");
  return { success: true };
}

export async function rejectProjectRequest(workerId: string, projectId: string): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().removeWorkerProject(actor, workerId, projectId);
      revalidatePath("/hr/projects/requests");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase
    .from("worker_projects")
    .delete()
    .eq("worker_id", workerId)
    .eq("project_id", projectId);
  if (error) return { error: error.message };
  revalidatePath("/hr/projects/requests");
  return { success: true };
}

// ── Worker ↔ project assignments (admin/RH) ──
export async function assignWorkerProject(workerId: string, projectId: string): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().assignWorkerProject(actor, { worker_id: workerId, project_id: projectId, status: "approved" });
      revalidatePath("/hr", "layout");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase
    .from("worker_projects")
    .upsert({ worker_id: workerId, project_id: projectId, status: "approved" }, { onConflict: "worker_id,project_id" });
  if (error) return { error: error.message };
  revalidatePath("/hr", "layout");
  return { success: true };
}

export async function removeWorkerProject(workerId: string, projectId: string): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().removeWorkerProject(actor, workerId, projectId);
      revalidatePath("/hr", "layout");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase.from("worker_projects").delete().eq("worker_id", workerId).eq("project_id", projectId);
  if (error) return { error: error.message };
  revalidatePath("/hr", "layout");
  return { success: true };
}

// ── Notifications ──
export async function markNotificationRead(id: string): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().markNotificationRead(actor, id);
      revalidatePath("/hr", "layout");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase.from("notifications").update({ read: true }).eq("id", id);
  if (error) return { error: error.message };
  revalidatePath("/hr", "layout");
  return { success: true };
}

export async function markAllNotificationsRead(): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      const result = await getBackend().markAllNotificationsRead(actor);
      revalidatePath("/hr", "layout");
      return { success: true, count: result.count };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase.from("notifications").update({ read: true }).eq("read", false);
  if (error) return { error: error.message };
  revalidatePath("/hr", "layout");
  return { success: true };
}

// ── API keys (MCP / API pública) ──
export async function createApiKey(clientName: string, role: string): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      if (!clientName?.trim()) return { error: "Nome do cliente é obrigatório." };
      const result = await getBackend().createApiKey(actor, {
        client_name: clientName.trim(),
        role: role === "admin" ? "admin" : "read",
      });
      revalidatePath("/hr/api-keys");
      return { success: true, key: result.key };
    });
  }
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: "Não autenticado." };
  const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single();
  if (!profile || (profile.role !== "admin" && profile.role !== "hr")) {
    return { error: "Apenas administradores." };
  }
  if (!clientName?.trim()) return { error: "Nome do cliente é obrigatório." };

  const crypto = await import("crypto");
  const key = `ldg_${crypto.randomBytes(24).toString("hex")}`;
  const hash = crypto.createHash("sha256").update(key).digest("hex");

  const { error } = await supabase.from("api_keys").insert({
    client_name: clientName.trim(),
    key_hash: hash,
    role: role === "admin" ? "admin" : "read",
  });
  if (error) return { error: error.message };

  revalidatePath("/hr/api-keys");
  return { success: true, key };
}

export async function revokeApiKey(id: string): Promise<ActionResult> {
  if (isLocalMode()) {
    return localAction(async (actor) => {
      await getBackend().revokeApiKey(actor, id);
      revalidatePath("/hr/api-keys");
      return { success: true };
    });
  }
  const supabase = await createClient();
  const { error } = await supabase.from("api_keys").update({ revoked: true }).eq("id", id);
  if (error) return { error: error.message };
  revalidatePath("/hr/api-keys");
  return { success: true };
}

/**
 * Modo local: corre o cron de emails (notificações pendentes, lembretes)
 * com o backend/email locais. Usado pelo EmailTrigger da página de
 * notificações (sessão admin/RH; não expõe CRON_SECRET ao browser).
 * Idempotente: notificações enviadas ficam com emailed_at e os lembretes
 * semanais são deduplicados por weekly_email_log.
 */
export async function runCronNow(): Promise<ActionResult> {
  if (!isLocalMode()) {
    return { error: "Disponível apenas no modo local." };
  }
  return localAction(async (actor) => {
    const result = await runManualCron({ actor });
    revalidatePath("/hr/notifications");
    revalidatePath("/hr/settings");
    revalidatePath("/hr", "layout");
    const settings = await getBackend().getEmailAutomationSettings(actor);
    return {
      success: true,
      ran: true,
      skipped: Boolean(result.skipped),
      reason: result.reason,
      warning: result.warning,
      count: result.notifications?.sent ?? 0,
      settings,
    };
  });
}

/**
 * Modo local: executa o cron agendado apenas se o minuto atual corresponder
 * à agenda guardada e se os emails automáticos estiverem ativos. Usado pelo
 * EmailTrigger (envio automático), que assim respeita o ativar/desativar e a
 * agenda definidos no admin (ao contrário de `runCronNow`, que é manual).
 */
export async function runCronIfDue(): Promise<ActionResult> {
  if (!isLocalMode()) {
    return { error: "Disponível apenas no modo local." };
  }
  return localAction(async (actor) => {
    // A ação é acionada por admin/RH (página de notificações); executar o
    // agendado exige o mesmo papel.
    const result = await runScheduledCron({ actor });
    revalidatePath("/hr/notifications");
    revalidatePath("/hr/settings");
    revalidatePath("/hr", "layout");
    return {
      success: true,
      ran: result.ran,
      skipped: Boolean(result.skipped),
      reason: result.reason,
      count: result.notifications?.sent ?? 0,
    };
  });
}

/**
 * Guarda as definições dos emails automáticos (admin/RH, modo local).
 * Valida a agenda no servidor; nunca recebe nem devolve segredos.
 */
export async function saveEmailAutomationSettings(input: {
  enabled: boolean;
  cron_schedule: string;
}): Promise<ActionResult> {
  if (!isLocalMode()) {
    return { error: "Disponível apenas no modo local." };
  }
  return localAction(async (actor) => {
    const settings = await getBackend().updateEmailAutomationSettings(actor, {
      enabled: input?.enabled,
      cron_schedule: input?.cron_schedule,
    });
    revalidatePath("/hr/settings");
    revalidatePath("/hr", "layout");
    return { success: true, settings };
  });
}

// ── Sessões (admin/RH, modo local) ──────────────────────────────────────────

/** Desativa ou reativa uma conta (alternativa à eliminação; invalida sessões). */
export async function setUserDisabled(userId: string, disabled: boolean): Promise<ActionResult> {
  if (!isLocalMode()) return { error: "Disponível apenas no modo local." };
  return localAction(async (actor) => {
    await getBackend().setUserDisabled(actor, userId, disabled);
    revalidatePath("/hr", "layout");
    return { success: true };
  });
}

/** Revoga uma sessão específica de um utilizador. */
export async function revokeUserSession(userId: string, sessionId: string): Promise<ActionResult> {
  if (!isLocalMode()) return { error: "Disponível apenas no modo local." };
  return localAction(async (actor) => {
    await getAuthService().revokeSession(actor, userId, sessionId);
    revalidatePath("/hr", "layout");
    return { success: true };
  });
}

/** Termina todas as sessões do utilizador (revoga sessões + incrementa token_version). */
export async function revokeAllUserSessions(userId: string): Promise<ActionResult> {
  if (!isLocalMode()) return { error: "Disponível apenas no modo local." };
  return localAction(async (actor) => {
    const result = await getAuthService().revokeAllUserSessions(actor, userId);
    revalidatePath("/hr", "layout");
    return { success: true, count: result.revoked };
  });
}

// ── Verificação de email (modo local) ───────────────────────────────────────

/** Emite e envia um link de verificação para outro utilizador (admin/RH). */
export async function sendUserVerificationEmail(userId: string): Promise<ActionResult> {
  if (!isLocalMode()) return { error: "Disponível apenas no modo local." };
  return localAction(async (actor) => {
    const delivery = await getEmployeeAdminService().sendEmailVerification(actor, userId);
    revalidatePath("/hr", "layout");
    return {
      success: true,
      sent: delivery.sent,
      url: delivery.url ?? undefined,
      reason: delivery.error,
    };
  });
}

/** O próprio utilizador pede um novo link de verificação para o seu email. */
export async function sendOwnVerificationEmail(): Promise<ActionResult> {
  if (!isLocalMode()) return { error: "Disponível apenas no modo local." };
  try {
    const user = await requireUser();
    const actor: Actor = {
      kind: "user",
      userId: user.id,
      role: user.role,
      email: user.email,
      fullName: user.fullName,
    };
    const issued = await getAuthService().issueEmailVerification(actor, user.id);
    const url = `${getConfig().appUrl}/auth/verify-email?token=${encodeURIComponent(issued.token)}`;
    try {
      const mail = await getEmailService().sendEmailVerification(
        { to: issued.user.email, fullName: issued.profile.full_name, token: issued.token },
        { actor, context: { source: "self-service", kind: "email_verification", user_id: user.id } }
      );
      return {
        success: true,
        sent: mail.sent,
        url,
        reason: mail.sent ? undefined : mail.reason || "Email não configurado.",
      };
    } catch (error) {
      return {
        success: true,
        sent: false,
        url,
        reason: toBackendError(error).message,
      };
    }
  } catch (error) {
    return { error: toBackendError(error).message };
  }
}
