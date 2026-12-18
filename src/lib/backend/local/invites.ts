import { and, desc, eq, sql } from "drizzle-orm";
import { invites, inviteTokens, projects, profiles } from "@/lib/db/schema";
import { isUniqueViolation } from "@/lib/db/errors";
import { getConfig, type AppConfig } from "@/lib/config";
import { generateInviteCode, generateOpaqueToken, hashToken, INVITE_TOKEN_TTL_MS, isExpired, normalizeInviteCode } from "@/lib/auth/tokens";
import { isAdminRole, requireAdmin, requireAdminUser } from "../authz";
import type { Actor } from "../authz";
import { ConflictError, ForbiddenError, InviteInvalidError, NotFoundError, ValidationError } from "../errors";
import type { InviteCheckResult, InviteDTO, InviteInput, InviteTokenDTO } from "../types";
import { normalizeEmail, optionalTimestamp, requireString, requireUuid } from "../validation";
import type { DbExecutor } from "./executor";
import { toInviteDTO, toInviteTokenDTO } from "./mappers";

const INVITE_CODE_RE = /^[A-Z0-9][A-Z0-9_-]{2,31}$/;

export async function listInvites(db: DbExecutor, actor: Actor): Promise<InviteDTO[]> {
  requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
  const rows = await db.select().from(invites).orderBy(desc(invites.createdAt));
  return rows.map(toInviteDTO);
}

export async function createInvite(db: DbExecutor, actor: Actor, input: InviteInput): Promise<InviteDTO> {
  requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
  const code = input.code?.trim() ? normalizeInviteCode(input.code) : generateInviteCode(8);
  if (!INVITE_CODE_RE.test(code)) {
    throw new ValidationError("Código de convite inválido (3 a 32 caracteres: A-Z, 0-9, _ ou -).");
  }
  const role = input.role === "admin" ? "admin" : "worker";
  const label = input.label?.trim() || null;
  const expiresAt = optionalTimestamp(input.expires_at, "expires_at");
  if (expiresAt && expiresAt.getTime() <= Date.now()) {
    throw new ValidationError("expires_at tem de estar no futuro.");
  }
  const projectIds = Array.from(new Set(input.project_ids ?? []));
  for (const pid of projectIds) requireUuid(pid, "project_ids[]");
  if (projectIds.length > 0) {
    const found = await db
      .select({ id: projects.id })
      .from(projects)
      .where(sql`${projects.id} IN (${sql.join(projectIds.map((id) => sql`${id}::uuid`), sql`, `)})`);
    if (found.length !== projectIds.length) {
      throw new ValidationError("Um ou mais project_ids não existem.");
    }
  }

  try {
    const [row] = await db
      .insert(invites)
      .values({
        code,
        label,
        expiresAt,
        createdBy: actor.kind === "user" ? actor.userId : null,
        role,
        requiresApproval: Boolean(input.requires_approval),
        projectIds,
      })
      .returning();
    return toInviteDTO(row);
  } catch (error) {
    if (isUniqueViolation(error, "invites_code_unique")) {
      throw new ConflictError("Já existe um convite com este código.");
    }
    throw error;
  }
}

export async function deleteInvite(db: DbExecutor, actor: Actor, id: string): Promise<void> {
  requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
  const targetId = requireUuid(id, "id");
  const deleted = await db.delete(invites).where(eq(invites.id, targetId)).returning({ id: invites.id });
  if (deleted.length === 0) throw new NotFoundError("Convite não encontrado.");
}

/**
 * Valida um código de convite sem consumir.
 * Aceita convites da BD (admin) e, em fallback, o código partilhado INVITE_CODE
 * (registo público controlado). Sem INVITE_CODE e sem convite na BD -> inválido.
 */
export async function checkInvite(
  db: DbExecutor,
  code: string,
  appConfig?: AppConfig
): Promise<InviteCheckResult> {
  const normalized = normalizeInviteCode(typeof code === "string" ? code : "");
  if (!normalized) return { valid: false, reason: "not_found" };

  const rows = await db.select().from(invites).where(eq(invites.code, normalized)).limit(1);
  if (rows.length > 0) {
    const invite = rows[0];
    if (invite.usedAt) return { valid: false, reason: "used" };
    if (invite.expiresAt && isExpired(invite.expiresAt)) return { valid: false, reason: "expired" };
    return {
      valid: true,
      inviteId: invite.id,
      role: invite.role as "worker" | "admin",
      requiresApproval: invite.requiresApproval,
      projectIds: invite.projectIds ?? [],
      source: "db",
    };
  }

  const envCode = (appConfig ?? getConfig()).inviteCode;
  if (envCode && normalizeInviteCode(envCode) === normalized) {
    return { valid: true, role: "worker", requiresApproval: false, projectIds: [], source: "env" };
  }
  return { valid: false, reason: "not_found", ...(envCode ? {} : { disabled: true }) };
}

/** Marca um convite como usado de forma atómica (uso único). */
export async function consumeInvite(
  db: DbExecutor,
  actor: Actor,
  inviteId: string,
  userId: string
): Promise<InviteDTO | null> {
  requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
  const id = requireUuid(inviteId, "invite_id");
  const uid = requireUuid(userId, "user_id");
  const updated = await db
    .update(invites)
    .set({ usedBy: uid, usedAt: new Date() })
    .where(and(eq(invites.id, id), sql`${invites.usedAt} IS NULL`))
    .returning();
  return updated.length ? toInviteDTO(updated[0]) : null;
}

/** Emite um token de convite/set-password (hash na BD; token em claro só aqui). */
export async function createInviteToken(
  db: DbExecutor,
  actor: Actor,
  input: { email: string; full_name: string; ttl_ms?: number }
): Promise<{ token: string; record: InviteTokenDTO }> {
  requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
  const email = normalizeEmail(input.email);
  const fullName = requireString(input.full_name, "full_name", { max: 200 });
  const ttl = input.ttl_ms ?? INVITE_TOKEN_TTL_MS;
  if (!Number.isFinite(ttl) || ttl <= 0) throw new ValidationError("ttl_ms inválido.");
  const rawToken = generateOpaqueToken(32);
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + ttl);

  const [row] = await db
    .insert(inviteTokens)
    .values({
      email,
      fullName,
      token: tokenHash,
      createdBy: actor.kind === "user" ? actor.userId : null,
      expiresAt,
    })
    .returning();
  return { token: rawToken, record: toInviteTokenDTO(row) };
}

export async function listInviteTokens(
  db: DbExecutor,
  actor: Actor,
  filter: { email?: string; unused_only?: boolean } = {}
): Promise<InviteTokenDTO[]> {
  requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
  const conditions = [];
  if (filter.email) conditions.push(sql`lower(${inviteTokens.email}) = ${filter.email.trim().toLowerCase()}`);
  if (filter.unused_only) conditions.push(sql`${inviteTokens.usedAt} IS NULL`);
  const rows = await db
    .select()
    .from(inviteTokens)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(inviteTokens.createdAt));
  return rows.map(toInviteTokenDTO);
}

export async function revokeInviteToken(db: DbExecutor, actor: Actor, id: string): Promise<void> {
  requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
  const targetId = requireUuid(id, "id");
  const rows = await db
    .update(inviteTokens)
    .set({ usedAt: new Date() })
    .where(and(eq(inviteTokens.id, targetId), sql`${inviteTokens.usedAt} IS NULL`))
    .returning({ id: inviteTokens.id });
  if (rows.length === 0) throw new NotFoundError("Token de convite não encontrado ou já utilizado.");
}

/** Marca como usados todos os tokens de convite ativos de um email (revogação ao reenviar). */
export async function revokeActiveInviteTokensForEmail(
  db: DbExecutor,
  email: string
): Promise<number> {
  const rows = await db
    .update(inviteTokens)
    .set({ usedAt: new Date() })
    .where(and(sql`lower(${inviteTokens.email}) = ${email.trim().toLowerCase()}`, sql`${inviteTokens.usedAt} IS NULL`))
    .returning({ id: inviteTokens.id });
  return rows.length;
}

export { ForbiddenError, InviteInvalidError, isAdminRole, requireAdminUser, profiles };
