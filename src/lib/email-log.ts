/**
 * Registo operacional de emails (`email_log`).
 *
 * O serviço de email chama o sink depois de cada tentativa (enviado, falhado
 * ou ignorado). Nunca são guardados tokens, links completos nem segredos:
 * `error` é sanitizado e `context` é limitado/redigido.
 */
import { and, count, desc, eq, gte, ilike, lte } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { emailLog, type EmailLogRow } from "@/lib/db/schema";
import { requireAdmin, type Actor } from "@/lib/backend/authz";
import { ValidationError } from "@/lib/backend/errors";
import type {
  EmailLogDTO,
  EmailLogPage,
  ListEmailLogFilter,
} from "@/lib/backend/types";
import type { DbExecutor } from "@/lib/backend/local/executor";
import type { EmailDeliveryStatus, EmailDeliveryType } from "@/lib/types";
import { parseAuditDateBoundary, resolveAuditActor, sanitizeAuditDetails } from "@/lib/audit";

const MAX_ERROR_LENGTH = 300;
const MAX_SUBJECT_LENGTH = 300;
const MAX_RECIPIENT_LENGTH = 320;

export interface EmailLogRecord {
  type: EmailDeliveryType;
  recipient: string;
  subject: string;
  status: EmailDeliveryStatus;
  error?: string | null;
  provider: string;
  messageId?: string | null;
  actor?: Actor | null;
  context?: Record<string, unknown> | null;
  now?: Date;
  /**
   * Id de um registo `pending` ja reservado (v10.13). Quando presente, o
   * registo e atualizado em vez de inserido (usado no envio nao bloqueante de
   * convites). Se o registo ja nao existir, e inserido de novo.
   */
  existingId?: string | null;
}

export type EmailLogSink = (record: EmailLogRecord) => void | Promise<void>;

/** Sanitiza a mensagem de erro de email: sem tokens/URLs completas, curta. */
export function sanitizeEmailError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : error
          ? String(error)
          : "";
  const cleaned = raw
    .replace(/(^|[?&\s])((?:token|password|secret|key|code)=)[^&\s#]+/gi, "$1$2[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_ERROR_LENGTH);
  return cleaned || "Erro desconhecido no envio de email.";
}

function resolveDefaultDb(): DbExecutor | null {
  try {
    return getDb();
  } catch {
    return null;
  }
}

function truncate(value: string | null | undefined, max: number): string {
  return (value ?? "").trim().slice(0, max);
}

/**
 * Grava uma tentativa de envio. Nunca lança (falha de log não afeta o envio).
 * Devolve o id do registo criado/atualizado (ou null em falha).
 */
export async function recordEmailLog(
  db: DbExecutor | null | undefined,
  record: EmailLogRecord
): Promise<string | null> {
  try {
    const target = db ?? resolveDefaultDb();
    if (!target) return null;
    const actor = resolveAuditActor(record.actor ?? null);
    const values = {
      type: record.type,
      recipient: truncate(record.recipient, MAX_RECIPIENT_LENGTH),
      subject: truncate(record.subject, MAX_SUBJECT_LENGTH),
      status: record.status,
      error: record.error ? sanitizeEmailError(record.error) : null,
      provider: truncate(record.provider, 20) || "unknown",
      messageId: record.messageId ? truncate(record.messageId, 300) : null,
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorEmail: actor.actorEmail,
      actorRole: actor.actorRole,
      context: record.context ? sanitizeAuditDetails(record.context) : null,
      createdAt: record.now ?? new Date(),
    };
    if (record.existingId) {
      const { createdAt: _createdAt, ...updateValues } = values;
      const updated = await target
        .update(emailLog)
        .set(updateValues)
        .where(eq(emailLog.id, record.existingId))
        .returning({ id: emailLog.id });
      if (updated.length > 0) return updated[0].id;
    }
    const [inserted] = await target.insert(emailLog).values(values).returning({ id: emailLog.id });
    return inserted?.id ?? null;
  } catch (error) {
    console.error(
      "[email-log] falha ao registar email:",
      error instanceof Error ? error.message : "erro"
    );
    return null;
  }
}

/**
 * Reserva um registo `pending` em `email_log` antes de entregar o email em
 * segundo plano (v10.13). O envio atualiza este mesmo registo para
 * `sent`/`failed`/`skipped` via `existingId` em `recordEmailLog`.
 */
export async function reservePendingEmailLog(
  db: DbExecutor | null | undefined,
  record: Omit<EmailLogRecord, "status" | "error" | "messageId" | "existingId">
): Promise<string | null> {
  return recordEmailLog(db, { ...record, status: "pending", error: null, messageId: null });
}

/** Sink para o serviço de email; usa a BD da aplicação se não for fornecida. */
export function createDbEmailLogSink(db?: DbExecutor): EmailLogSink {
  return async (record) => {
    await recordEmailLog(db, record);
  };
}

function toDTO(row: EmailLogRow): EmailLogDTO {
  return {
    id: row.id,
    type: row.type as EmailDeliveryType,
    recipient: row.recipient,
    subject: row.subject,
    status: row.status as EmailDeliveryStatus,
    error: row.error,
    provider: row.provider,
    message_id: row.messageId,
    actor_type: row.actorType,
    actor_id: row.actorId,
    actor_email: row.actorEmail,
    actor_role: row.actorRole,
    context: row.context ?? null,
    created_at: row.createdAt,
  };
}

const ALLOWED_STATUSES: EmailDeliveryStatus[] = ["pending", "sent", "failed", "skipped"];

/** Lista registos de email com filtros e paginação (admin/RH; leitura apenas). */
export async function listEmailLogs(
  db: DbExecutor,
  actor: Actor,
  filter: ListEmailLogFilter = {}
): Promise<EmailLogPage> {
  requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });

  const pageSize = Math.min(Math.max(1, Math.floor(filter.pageSize ?? 25)), 100);
  const page = Math.max(1, Math.floor(filter.page ?? 1));
  const conditions = [];

  if (filter.type?.trim()) conditions.push(eq(emailLog.type, filter.type.trim()));
  if (filter.status?.trim()) {
    const status = filter.status.trim() as EmailDeliveryStatus;
    if (!ALLOWED_STATUSES.includes(status)) {
      throw new ValidationError("Estado de email inválido.");
    }
    conditions.push(eq(emailLog.status, status));
  }
  if (filter.recipient?.trim()) conditions.push(ilike(emailLog.recipient, `%${filter.recipient.trim()}%`));
  const from = parseAuditDateBoundary(filter.from, false);
  if (from) conditions.push(gte(emailLog.createdAt, from));
  const to = parseAuditDateBoundary(filter.to, true);
  if (to) conditions.push(lte(emailLog.createdAt, to));

  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [totalRow, rows] = await Promise.all([
    db.select({ n: count() }).from(emailLog).where(where),
    db
      .select()
      .from(emailLog)
      .where(where)
      .orderBy(desc(emailLog.createdAt), desc(emailLog.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
  ]);

  return {
    entries: rows.map(toDTO),
    total: Number(totalRow[0]?.n ?? 0),
    page,
    pageSize,
  };
}
