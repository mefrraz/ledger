/**
 * Retencao de dados operacionais (v10.13).
 *
 * Politica por omissao (alinhada com `scripts/prune-audit-log.mjs --all`):
 * - `audit_log`: 365 dias;
 * - `email_log`: 365 dias (inclui registos `pending` antigos);
 * - `user_sessions`: expiradas ou revogadas ha mais de 30 dias;
 * - `password_reset_tokens`, `email_verification_tokens` e `invite_tokens`:
 *   expirados ou usados ha mais de 30 dias.
 *
 * A execucao automatica e feita pelo endpoint de cron do sidecar
 * (`/api/cron/notify-emails`), no maximo uma vez por dia, registando
 * `retention.prune` em `audit_log`. A limpeza manual usa o script
 * `scripts/prune-audit-log.mjs` (simulacao por omissao; apaga com `--confirm`).
 */
import { and, desc, eq, isNotNull, lt, or } from "drizzle-orm";
import type { Database } from "@/lib/db";
import {
  auditLog,
  emailLog,
  emailVerificationTokens,
  inviteTokens,
  passwordResetTokens,
  userSessions,
} from "@/lib/db/schema";
import { recordAudit } from "@/lib/audit";
import { SYSTEM_ACTOR } from "@/lib/backend/authz";

export const RETENTION_DEFAULTS = {
  auditDays: 365,
  emailDays: 365,
  sessionGraceDays: 30,
  tokenGraceDays: 30,
  intervalHours: 24,
} as const;

export interface RetentionOptions {
  auditDays?: number;
  emailDays?: number;
  sessionGraceDays?: number;
  tokenGraceDays?: number;
  now?: Date;
}

export interface RetentionCounts {
  audit_log: number;
  email_log: number;
  user_sessions: number;
  password_reset_tokens: number;
  email_verification_tokens: number;
  invite_tokens: number;
}

export interface ScheduledRetentionResult {
  ran: boolean;
  reason?: string;
  counts?: RetentionCounts;
}

function nonNegativeDays(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} invalido (inteiro >= 0 esperado).`);
  }
  return value;
}

function daysAgo(now: Date, days: number): Date {
  return new Date(now.getTime() - days * 86_400_000);
}

/**
 * Executa a retencao de todas as tabelas abrangidas numa transacao.
 * Devolve as contagens apagadas; nao regista auditoria (ver
 * `maybeRunScheduledRetention`).
 */
export async function runRetention(
  db: Database,
  options: RetentionOptions = {}
): Promise<RetentionCounts> {
  const now = options.now ?? new Date();
  const auditDays = nonNegativeDays(options.auditDays, RETENTION_DEFAULTS.auditDays, "auditDays");
  const emailDays = nonNegativeDays(options.emailDays, RETENTION_DEFAULTS.emailDays, "emailDays");
  const sessionGraceDays = nonNegativeDays(
    options.sessionGraceDays,
    RETENTION_DEFAULTS.sessionGraceDays,
    "sessionGraceDays"
  );
  const tokenGraceDays = nonNegativeDays(
    options.tokenGraceDays,
    RETENTION_DEFAULTS.tokenGraceDays,
    "tokenGraceDays"
  );

  const auditCutoff = daysAgo(now, auditDays);
  const emailCutoff = daysAgo(now, emailDays);
  const sessionCutoff = daysAgo(now, sessionGraceDays);
  const tokenCutoff = daysAgo(now, tokenGraceDays);

  return db.transaction(async (tx) => {
    const deletedAudit = await tx
      .delete(auditLog)
      .where(lt(auditLog.createdAt, auditCutoff))
      .returning({ id: auditLog.id });
    const deletedEmail = await tx
      .delete(emailLog)
      .where(lt(emailLog.createdAt, emailCutoff))
      .returning({ id: emailLog.id });
    const deletedSessions = await tx
      .delete(userSessions)
      .where(
        or(
          lt(userSessions.expiresAt, sessionCutoff),
          and(isNotNull(userSessions.revokedAt), lt(userSessions.revokedAt, sessionCutoff))
        )
      )
      .returning({ id: userSessions.id });
    const deletedReset = await tx
      .delete(passwordResetTokens)
      .where(
        or(
          lt(passwordResetTokens.expiresAt, tokenCutoff),
          and(isNotNull(passwordResetTokens.usedAt), lt(passwordResetTokens.usedAt, tokenCutoff))
        )
      )
      .returning({ id: passwordResetTokens.id });
    const deletedVerification = await tx
      .delete(emailVerificationTokens)
      .where(
        or(
          lt(emailVerificationTokens.expiresAt, tokenCutoff),
          and(
            isNotNull(emailVerificationTokens.usedAt),
            lt(emailVerificationTokens.usedAt, tokenCutoff)
          )
        )
      )
      .returning({ id: emailVerificationTokens.id });
    const deletedInviteTokens = await tx
      .delete(inviteTokens)
      .where(
        or(
          lt(inviteTokens.expiresAt, tokenCutoff),
          and(isNotNull(inviteTokens.usedAt), lt(inviteTokens.usedAt, tokenCutoff))
        )
      )
      .returning({ id: inviteTokens.id });

    return {
      audit_log: deletedAudit.length,
      email_log: deletedEmail.length,
      user_sessions: deletedSessions.length,
      password_reset_tokens: deletedReset.length,
      email_verification_tokens: deletedVerification.length,
      invite_tokens: deletedInviteTokens.length,
    };
  });
}

/**
 * Execucao agendada da retencao (chamada pelo endpoint de cron do sidecar):
 * corre no maximo uma vez por `intervalHours` (24 h por omissao), com base no
 * ultimo evento `retention.prune` em `audit_log`. Nunca lanca em caso de
 * "ainda nao e devido"; erros de BD propagam-se para o chamador.
 */
export async function maybeRunScheduledRetention(
  db: Database,
  options: RetentionOptions & { intervalHours?: number } = {}
): Promise<ScheduledRetentionResult> {
  const now = options.now ?? new Date();
  const intervalHours =
    options.intervalHours !== undefined
      ? nonNegativeDays(options.intervalHours, RETENTION_DEFAULTS.intervalHours, "intervalHours")
      : RETENTION_DEFAULTS.intervalHours;
  const last = await db
    .select({ createdAt: auditLog.createdAt })
    .from(auditLog)
    .where(and(eq(auditLog.action, "retention.prune"), eq(auditLog.entityType, "retention")))
    .orderBy(desc(auditLog.createdAt))
    .limit(1);
  const lastRunAt = last[0]?.createdAt ? new Date(last[0].createdAt).getTime() : null;
  if (lastRunAt !== null && now.getTime() - lastRunAt < intervalHours * 3_600_000) {
    return { ran: false, reason: "retenção já executada nas últimas 24 horas" };
  }

  const counts = await runRetention(db, { ...options, now });
  await recordAudit(db, {
    actor: SYSTEM_ACTOR,
    action: "retention.prune",
    entityType: "retention",
    entityId: "scheduled",
    details: {
      ...counts,
      audit_days: options.auditDays ?? RETENTION_DEFAULTS.auditDays,
      email_days: options.emailDays ?? RETENTION_DEFAULTS.emailDays,
      session_grace_days: options.sessionGraceDays ?? RETENTION_DEFAULTS.sessionGraceDays,
      token_grace_days: options.tokenGraceDays ?? RETENTION_DEFAULTS.tokenGraceDays,
    },
    now,
  });
  return { ran: true, counts };
}
