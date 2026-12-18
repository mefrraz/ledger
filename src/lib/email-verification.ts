/**
 * Verificação de email: tokens de uso único (hash SHA-256 na BD) e estado
 * `users.email_verified_at`.
 *
 * Regras:
 * - o token está ligado ao email para o qual foi emitido; se o email mudar,
 *   o token antigo deixa de ser válido;
 * - emitir um novo token invalida os anteriores (uso único);
 * - consumir o token marca o email atual como verificado;
 * - login não é bloqueado por email não verificado (política v10.7: aviso e
 *   estado visível; funcionalidades sensíveis podem exigir verificação no
 *   futuro).
 */
import { and, eq, sql } from "drizzle-orm";
import type { DbExecutor } from "@/lib/backend/local/executor";
import type { Database } from "@/lib/db";
import { emailVerificationTokens, profiles, users } from "@/lib/db/schema";
import { generateOpaqueToken, hashToken, isExpired } from "@/lib/auth/tokens";
import { ForbiddenError, TokenInvalidError } from "@/lib/backend/errors";

export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

export interface CreatedEmailVerification {
  token: string;
  expiresAt: Date;
}

/** Marca como usados os tokens de verificação ainda ativos de um utilizador. */
export async function invalidateEmailVerificationTokens(
  db: DbExecutor,
  userId: string,
  now: Date = new Date()
): Promise<number> {
  const rows = await db
    .update(emailVerificationTokens)
    .set({ usedAt: now })
    .where(
      and(eq(emailVerificationTokens.userId, userId), sql`${emailVerificationTokens.usedAt} IS NULL`)
    )
    .returning({ id: emailVerificationTokens.id });
  return rows.length;
}

export async function createEmailVerificationToken(
  db: DbExecutor,
  input: { userId: string; email: string; now?: Date; ttlMs?: number }
): Promise<CreatedEmailVerification> {
  const now = input.now ?? new Date();
  const ttl = input.ttlMs ?? EMAIL_VERIFICATION_TTL_MS;
  await invalidateEmailVerificationTokens(db, input.userId, now);
  const rawToken = generateOpaqueToken(32);
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(now.getTime() + ttl);
  await db.insert(emailVerificationTokens).values({
    userId: input.userId,
    email: input.email.trim().toLowerCase(),
    tokenHash,
    expiresAt,
    createdAt: now,
  });
  return { token: rawToken, expiresAt };
}

/** Marca o email como verificado (ex.: set-password via convite ou reset). */
export async function markEmailVerified(
  db: DbExecutor,
  userId: string,
  now: Date = new Date()
): Promise<void> {
  await db.update(users).set({ emailVerifiedAt: now, updatedAt: now }).where(eq(users.id, userId));
  await invalidateEmailVerificationTokens(db, userId, now);
}

/** Marca o email como não verificado e invalida tokens pendentes (mudança de email). */
export async function markEmailUnverified(
  db: DbExecutor,
  userId: string,
  now: Date = new Date()
): Promise<void> {
  await db.update(users).set({ emailVerifiedAt: null, updatedAt: now }).where(eq(users.id, userId));
  await invalidateEmailVerificationTokens(db, userId, now);
}

export interface ConsumedEmailVerification {
  userId: string;
  email: string;
  fullName: string;
  role: string;
  verifiedAt: Date;
}

/**
 * Consome um token de verificação. Lança TokenInvalidError/TokenUsed/
 * TokenExpired/Forbidden. O token só confirma o email para o qual foi emitido.
 */
export async function consumeEmailVerificationToken(
  db: Database,
  rawToken: string,
  now: Date = new Date()
): Promise<ConsumedEmailVerification> {
  const token = typeof rawToken === "string" ? rawToken.trim() : "";
  if (!token) throw new TokenInvalidError("Token em falta.", "TOKEN_INVALID");
  const tokenHash = hashToken(token);
  const found = await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(emailVerificationTokens)
      .where(eq(emailVerificationTokens.tokenHash, tokenHash))
      .limit(1);
    if (rows.length === 0) throw new TokenInvalidError("Token inválido ou já utilizado.", "TOKEN_INVALID");
    const record = rows[0];
    if (record.usedAt) throw new TokenInvalidError("Token já utilizado.", "TOKEN_USED");
    if (isExpired(record.expiresAt, now)) {
      throw new TokenInvalidError("Este link expirou. Peça um novo email de verificação.", "TOKEN_EXPIRED");
    }
    const userRows = await tx.select().from(users).where(eq(users.id, record.userId)).limit(1);
    if (userRows.length === 0) throw new TokenInvalidError("Utilizador não encontrado.", "TOKEN_INVALID");
    const user = userRows[0];
    if (user.disabled) throw new ForbiddenError("Conta desativada. Contacte o administrador.");
    if (user.email.trim().toLowerCase() !== record.email.trim().toLowerCase()) {
      throw new TokenInvalidError("Este link já não corresponde ao email atual da conta.", "TOKEN_INVALID");
    }
    await tx
      .update(users)
      .set({ emailVerifiedAt: now, updatedAt: now })
      .where(eq(users.id, user.id));
    await tx
      .update(emailVerificationTokens)
      .set({ usedAt: now })
      .where(
        and(
          eq(emailVerificationTokens.userId, user.id),
          sql`${emailVerificationTokens.usedAt} IS NULL`
        )
      );
    const profileRows = await tx
      .select({ fullName: profiles.fullName, role: profiles.role })
      .from(profiles)
      .where(eq(profiles.id, user.id))
      .limit(1);
    const profile = profileRows[0];
    return {
      userId: user.id,
      email: user.email,
      fullName: profile?.fullName ?? user.email,
      role: profile?.role ?? "worker",
      verifiedAt: now,
    };
  });
  return found;
}
