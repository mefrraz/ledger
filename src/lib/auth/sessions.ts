/**
 * Sessões de login registadas em `user_sessions`.
 *
 * - Cada login bem-sucedido cria uma linha; o JWT guarda o `id` (`sid`).
 * - `validateSessionRow` verifica existência, dono, revogação e expiração.
 * - `last_seen` é atualizado a cada revalidação bem-sucedida.
 * - A revogação total continua a usar `users.token_version` (bump) e marca
 *   também as linhas ativas como revogadas.
 */
import crypto from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { DbExecutor } from "@/lib/backend/local/executor";
import { userSessions, type UserSessionRow } from "@/lib/db/schema";
import type { UserSessionDTO } from "@/lib/backend/types";

/** TTL de sessão alinhado com `session.maxAge` do Auth.js (7 dias). */
export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_IP_LENGTH = 100;
const MAX_USER_AGENT_LENGTH = 500;

export function sanitizeIp(ip: string | null | undefined): string | null {
  if (typeof ip !== "string") return null;
  const value = ip.trim().slice(0, MAX_IP_LENGTH);
  return value || null;
}

export function sanitizeUserAgent(userAgent: string | null | undefined): string | null {
  if (typeof userAgent !== "string") return null;
  const value = userAgent.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_USER_AGENT_LENGTH);
  return value || null;
}

export function sessionStatus(row: UserSessionRow, now: Date = new Date()): UserSessionDTO["status"] {
  if (row.revokedAt) return "revoked";
  if (row.expiresAt.getTime() <= now.getTime()) return "expired";
  return "active";
}

export function toUserSessionDTO(row: UserSessionRow, now: Date = new Date()): UserSessionDTO {
  return {
    id: row.id,
    user_id: row.userId,
    created_at: row.createdAt,
    last_seen: row.lastSeen,
    expires_at: row.expiresAt,
    ip: row.ip,
    user_agent: row.userAgent,
    revoked_at: row.revokedAt,
    status: sessionStatus(row, now),
  };
}

export interface CreateUserSessionInput {
  userId: string;
  ip?: string | null;
  userAgent?: string | null;
  now?: Date;
  expiresAt?: Date;
}

export async function createUserSession(
  db: DbExecutor,
  input: CreateUserSessionInput
): Promise<UserSessionRow> {
  const now = input.now ?? new Date();
  const expiresAt = input.expiresAt ?? new Date(now.getTime() + SESSION_TTL_MS);
  const [row] = await db
    .insert(userSessions)
    .values({
      userId: input.userId,
      createdAt: now,
      lastSeen: now,
      expiresAt,
      ip: sanitizeIp(input.ip),
      userAgent: sanitizeUserAgent(input.userAgent),
    })
    .returning();
  return row;
}

export async function findUserSessionById(
  db: DbExecutor,
  sessionId: string
): Promise<UserSessionRow | null> {
  const rows = await db.select().from(userSessions).where(eq(userSessions.id, sessionId)).limit(1);
  return rows[0] ?? null;
}

/**
 * ID determinístico para um JWT legado sem `sid`: o mesmo cookie gera sempre o
 * mesmo `id` (derivado de `userId` + `jti` do JWT; fallback `iat`/`exp`). Assim
 * a sessão é adotada uma única vez, aparece na lista e pode ser revogada sem
 * depender de o cookie ser reescrito.
 */
export function deriveLegacySessionId(
  userId: string,
  tokenJti?: string | null,
  tokenIssuedAt?: Date | null,
  tokenExpiresAt?: Date | null
): string {
  const material = tokenJti
    ? `jti:${tokenJti}`
    : `iat:${tokenIssuedAt ? Math.floor(tokenIssuedAt.getTime() / 1000) : ""}:exp:${
        tokenExpiresAt ? Math.floor(tokenExpiresAt.getTime() / 1000) : ""
      }`;
  const hex = crypto.createHash("sha256").update(`ledger-legacy-session:${userId}:${material}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Adota um JWT legado numa linha de `user_sessions` com ID determinístico.
 * Se a linha já existir e estiver revogada/expirada, devolve `null` (a
 * revogação passa a aplicar-se também ao token legado).
 */
export async function adoptLegacyUserSession(
  db: DbExecutor,
  input: {
    sessionId: string;
    userId: string;
    now?: Date;
    expiresAt: Date;
    ip?: string | null;
    userAgent?: string | null;
  }
): Promise<UserSessionRow | null> {
  const now = input.now ?? new Date();
  const existing = await findUserSessionById(db, input.sessionId);
  if (existing) {
    if (existing.userId !== input.userId) return null;
    if (existing.revokedAt) return null;
    if (existing.expiresAt.getTime() <= now.getTime()) return null;
    await db.update(userSessions).set({ lastSeen: now }).where(eq(userSessions.id, existing.id));
    return { ...existing, lastSeen: now };
  }
  const inserted = await db
    .insert(userSessions)
    .values({
      id: input.sessionId,
      userId: input.userId,
      createdAt: now,
      lastSeen: now,
      expiresAt: input.expiresAt,
      ip: sanitizeIp(input.ip),
      userAgent: sanitizeUserAgent(input.userAgent),
    })
    .onConflictDoNothing({ target: userSessions.id })
    .returning();
  if (inserted[0]) return inserted[0];
  // Corrida com outro pedido: relê e aplica as mesmas regras.
  const raced = await findUserSessionById(db, input.sessionId);
  if (!raced || raced.userId !== input.userId || raced.revokedAt) return null;
  if (raced.expiresAt.getTime() <= now.getTime()) return null;
  return raced;
}

/**
 * Devolve a sessão apenas se existir, pertencer ao utilizador, não estiver
 * revogada e não tiver expirado. Atualiza `last_seen`.
 */
export async function validateUserSessionRow(
  db: DbExecutor,
  input: { sessionId: string; userId: string; now?: Date }
): Promise<UserSessionRow | null> {
  const now = input.now ?? new Date();
  const row = await findUserSessionById(db, input.sessionId);
  if (!row) return null;
  if (row.userId !== input.userId) return null;
  if (row.revokedAt) return null;
  if (row.expiresAt.getTime() <= now.getTime()) return null;
  await db.update(userSessions).set({ lastSeen: now }).where(eq(userSessions.id, row.id));
  return { ...row, lastSeen: now };
}

/** Marca uma sessão como revogada. Devolve a linha atualizada ou null se não existir. */
export async function revokeUserSessionRow(
  db: DbExecutor,
  input: { sessionId: string; userId?: string; now?: Date }
): Promise<UserSessionRow | null> {
  const now = input.now ?? new Date();
  const conditions = [eq(userSessions.id, input.sessionId)];
  if (input.userId) conditions.push(eq(userSessions.userId, input.userId));
  const [row] = await db
    .update(userSessions)
    .set({ revokedAt: now })
    .where(and(...conditions, sql`${userSessions.revokedAt} IS NULL`))
    .returning();
  if (row) return row;
  return findUserSessionById(db, input.sessionId);
}

/** Revoga todas as sessões ativas de um utilizador. Devolve quantas foram marcadas. */
export async function revokeAllUserSessionRows(
  db: DbExecutor,
  input: { userId: string; now?: Date }
): Promise<number> {
  const now = input.now ?? new Date();
  const rows = await db
    .update(userSessions)
    .set({ revokedAt: now })
    .where(and(eq(userSessions.userId, input.userId), sql`${userSessions.revokedAt} IS NULL`))
    .returning({ id: userSessions.id });
  return rows.length;
}

export async function listUserSessions(
  db: DbExecutor,
  userId: string,
  now: Date = new Date()
): Promise<UserSessionDTO[]> {
  const rows = await db
    .select()
    .from(userSessions)
    .where(eq(userSessions.userId, userId))
    .orderBy(desc(userSessions.createdAt), desc(userSessions.id));
  return rows.map((row) => toUserSessionDTO(row, now));
}
