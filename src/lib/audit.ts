/**
 * Auditoria central do Ledger (modo local).
 *
 * `recordAudit` é seguro por construção: nunca lança, nunca guarda
 * passwords/tokens (chaves sensíveis são redigidas) e limita o tamanho do
 * detalhe JSON. `listAuditLog` é apenas de leitura (admin/RH).
 *
 * Ações usam nomes estáveis (ex.: `auth.login.success`, `user.create`,
 * `user.email.change`, `project.update`, `settings.email_automation.update`,
 * `cron.run.manual`).
 */
import { and, count, desc, eq, gte, ilike, lte, or, sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { auditLog, type AuditLogRow } from "@/lib/db/schema";
import { requireAdmin, type Actor } from "@/lib/backend/authz";
import type { AuditLogDTO, AuditLogPage, ListAuditLogFilter } from "@/lib/backend/types";
import type { DbExecutor } from "@/lib/backend/local/executor";

const MAX_DETAILS_JSON = 6000;
const MAX_DETAIL_STRING = 500;
const MAX_ACTOR_EMAIL = 320;
const MAX_ACTOR_LABEL = 200;
const MAX_IP = 100;
const MAX_UA = 500;

export interface AuditEntryInput {
  actor?: Actor | null;
  /** Email tentado em ações anónimas (ex.: login falhado). */
  anonymousEmail?: string | null;
  action: string;
  entityType?: string | null;
  entityId?: string | null;
  details?: Record<string, unknown> | null;
  ip?: string | null;
  userAgent?: string | null;
  now?: Date;
}

function isSensitiveKey(key: string): boolean {
  const normalized = key.toLowerCase();
  if (normalized === "token_version") return false;
  return (
    normalized.includes("password") ||
    normalized.includes("passwd") ||
    normalized.includes("secret") ||
    normalized.includes("api_key") ||
    normalized.includes("apikey") ||
    normalized.includes("hash") ||
    normalized.includes("authorization") ||
    normalized.includes("cookie") ||
    normalized === "token" ||
    normalized.endsWith("_token")
  );
}

function sanitizeString(value: string): string {
  return value
    .replace(/(^|[?&\s])((?:token|password|secret|key|code)=)[^&\s#]+/gi, "$1$2[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .slice(0, MAX_DETAIL_STRING);
}

function sanitizeValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return sanitizeString(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (depth >= 3) return "[truncated]";
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(value as Record<string, unknown>).slice(0, 50)) {
      if (isSensitiveKey(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = sanitizeValue(raw, depth + 1);
      }
    }
    return out;
  }
  return sanitizeString(String(value));
}

/** Converte detalhe arbitrário em JSON limitado e sanitizado. */
export function sanitizeAuditDetails(
  details: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!details || typeof details !== "object") return null;
  const sanitized = sanitizeValue(details) as Record<string, unknown>;
  let json: string;
  try {
    json = JSON.stringify(sanitized);
  } catch {
    return { truncated: true };
  }
  if (json.length > MAX_DETAILS_JSON) {
    return { truncated: true, keys: Object.keys(sanitized).slice(0, 20) };
  }
  return sanitized;
}

function resolveDefaultDb(): DbExecutor | null {
  try {
    return getDb();
  } catch {
    return null;
  }
}

export interface ResolvedAuditActor {
  actorType: string;
  actorId: string | null;
  actorEmail: string | null;
  actorRole: string | null;
  actorLabel: string | null;
}

export function resolveAuditActor(
  actor: Actor | null | undefined,
  anonymousEmail?: string | null
): ResolvedAuditActor {
  if (!actor) {
    return {
      actorType: "anonymous",
      actorId: null,
      actorEmail: anonymousEmail ? anonymousEmail.trim().toLowerCase().slice(0, MAX_ACTOR_EMAIL) : null,
      actorRole: null,
      actorLabel: null,
    };
  }
  if (actor.kind === "system") {
    return {
      actorType: "system",
      actorId: null,
      actorEmail: null,
      actorRole: "system",
      actorLabel: "Sistema",
    };
  }
  if (actor.kind === "apiKey") {
    return {
      actorType: "apiKey",
      actorId: actor.keyId ?? null,
      actorEmail: null,
      actorRole: actor.role,
      actorLabel: actor.clientName ? `API key: ${actor.clientName}`.slice(0, MAX_ACTOR_LABEL) : "API key",
    };
  }
  return {
    actorType: "user",
    actorId: actor.userId,
    actorEmail: actor.email ? actor.email.trim().toLowerCase().slice(0, MAX_ACTOR_EMAIL) : null,
    actorRole: actor.role,
    actorLabel: (actor.fullName || actor.email || "").slice(0, MAX_ACTOR_LABEL) || null,
  };
}

/**
 * Regista um evento de auditoria. Nunca lança: falhas de auditoria são
 * registadas na consola e não interrompem a operação principal.
 */
export async function recordAudit(
  db: DbExecutor | null | undefined,
  input: AuditEntryInput
): Promise<void> {
  try {
    const target = db ?? resolveDefaultDb();
    if (!target) return;
    if (!input?.action) return;
    const actor = resolveAuditActor(input.actor, input.anonymousEmail);
    await target.insert(auditLog).values({
      actorType: actor.actorType,
      actorId: actor.actorId,
      actorEmail: actor.actorEmail,
      actorRole: actor.actorRole,
      actorLabel: actor.actorLabel,
      action: input.action.slice(0, 120),
      entityType: input.entityType ? input.entityType.slice(0, 80) : null,
      entityId: input.entityId ? String(input.entityId).slice(0, 200) : null,
      details: sanitizeAuditDetails(input.details ?? null),
      ip: input.ip ? input.ip.trim().slice(0, MAX_IP) || null : null,
      userAgent: input.userAgent
        ? input.userAgent.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, MAX_UA) || null
        : null,
      createdAt: input.now ?? new Date(),
    });
  } catch (error) {
    console.error(
      "[audit] falha ao registar evento:",
      error instanceof Error ? error.message : "erro"
    );
  }
}

function toAuditLogDTO(row: AuditLogRow): AuditLogDTO {
  return {
    id: row.id,
    actor_type: row.actorType,
    actor_id: row.actorId,
    actor_email: row.actorEmail,
    actor_role: row.actorRole,
    actor_label: row.actorLabel,
    action: row.action,
    entity_type: row.entityType,
    entity_id: row.entityId,
    details: row.details ?? null,
    ip: row.ip,
    user_agent: row.userAgent,
    created_at: row.createdAt,
  };
}

function parseBoundary(value: Date | string | null | undefined, endOfDay: boolean): Date | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    const suffix = endOfDay ? "T23:59:59.999Z" : "T00:00:00.000Z";
    const parsed = new Date(`${text}${suffix}`);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const parsed = new Date(text);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function parseAuditDateBoundary(
  value: Date | string | null | undefined,
  endOfDay: boolean
): Date | null {
  return parseBoundary(value, endOfDay);
}

/**
 * Lista eventos de auditoria com filtros e paginação (leitura apenas).
 * `action` e `actor` fazem correspondência parcial sem distinção de
 * maiúsculas; `from`/`to` aceitam `YYYY-MM-DD` (limites em UTC).
 */
export async function listAuditLog(
  db: DbExecutor,
  actor: Actor,
  filter: ListAuditLogFilter = {}
): Promise<AuditLogPage> {
  requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });

  const pageSize = Math.min(Math.max(1, Math.floor(filter.pageSize ?? 25)), 100);
  const page = Math.max(1, Math.floor(filter.page ?? 1));
  const conditions = [];

  const action = (filter.action ?? "").trim();
  if (action) conditions.push(ilike(auditLog.action, `%${action}%`));
  const actorQuery = (filter.actor ?? "").trim();
  if (actorQuery) {
    const pattern = `%${actorQuery}%`;
    conditions.push(
      or(
        ilike(auditLog.actorEmail, pattern),
        ilike(auditLog.actorLabel, pattern),
        ilike(sql`CAST(${auditLog.actorId} AS text)`, pattern)
      )!
    );
  }
  if (filter.entityType?.trim()) conditions.push(eq(auditLog.entityType, filter.entityType.trim()));
  if (filter.entityId?.trim()) conditions.push(eq(auditLog.entityId, filter.entityId.trim()));
  const from = parseBoundary(filter.from, false);
  if (from) conditions.push(gte(auditLog.createdAt, from));
  const to = parseBoundary(filter.to, true);
  if (to) conditions.push(lte(auditLog.createdAt, to));

  const where = conditions.length > 0 ? and(...conditions) : undefined;
  const [totalRow, rows] = await Promise.all([
    db.select({ n: count() }).from(auditLog).where(where),
    db
      .select()
      .from(auditLog)
      .where(where)
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
  ]);

  return {
    entries: rows.map(toAuditLogDTO),
    total: Number(totalRow[0]?.n ?? 0),
    page,
    pageSize,
  };
}
