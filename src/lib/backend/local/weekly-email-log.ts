import { and, desc, eq } from "drizzle-orm";
import { profiles, weeklyEmailLog } from "@/lib/db/schema";
import { isAdminRole, requireRead, requireWrite } from "../authz";
import type { Actor } from "../authz";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import type { WeeklyEmailLogDTO, WeeklyEmailLogFilter } from "../types";
import { requireDate, requireUuid } from "../validation";
import type { DbExecutor } from "./executor";
import { toWeeklyEmailLogDTO } from "./mappers";

const EMAIL_TYPES = new Set(["reminder", "stats", "reminder_friday"]);

function assertCanRead(actor: Actor): void {
  requireRead(actor);
  if (actor.kind === "user" && !isAdminRole(actor.role)) throw new ForbiddenError("Sem acesso ao registo de emails.");
}

export async function listWeeklyEmailLog(
  db: DbExecutor,
  actor: Actor,
  filter: WeeklyEmailLogFilter = {}
): Promise<WeeklyEmailLogDTO[]> {
  assertCanRead(actor);
  const conditions = [];
  if (filter.worker_id) conditions.push(eq(weeklyEmailLog.workerId, requireUuid(filter.worker_id, "worker_id")));
  if (filter.week_start) conditions.push(eq(weeklyEmailLog.weekStart, requireDate(filter.week_start, "week_start")));
  if (filter.email_type) {
    if (!EMAIL_TYPES.has(filter.email_type)) throw new ValidationError("email_type inválido.");
    conditions.push(eq(weeklyEmailLog.emailType, filter.email_type));
  }
  const rows = await db
    .select()
    .from(weeklyEmailLog)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(weeklyEmailLog.sentAt));
  return rows.map(toWeeklyEmailLogDTO);
}

/**
 * Registra o envio de um email semanal. Idempotente: o UNIQUE
 * (worker_id, week_start, email_type) garante que não há duplicados.
 * Devolve `{recorded:false}` se já existia (outro envio já o registou).
 */
export async function recordWeeklyEmail(
  db: DbExecutor,
  actor: Actor,
  input: { worker_id: string; week_start: string; email_type: string }
): Promise<{ recorded: boolean }> {
  requireWrite(actor);
  const workerId = requireUuid(input.worker_id, "worker_id");
  const weekStart = requireDate(input.week_start, "week_start");
  if (!EMAIL_TYPES.has(input.email_type)) throw new ValidationError("email_type inválido.");
  const workerRows = await db.select({ id: profiles.id }).from(profiles).where(eq(profiles.id, workerId)).limit(1);
  if (workerRows.length === 0) throw new NotFoundError("Trabalhador não encontrado.");
  const inserted = await db
    .insert(weeklyEmailLog)
    .values({
      workerId,
      weekStart,
      emailType: input.email_type as "reminder" | "stats" | "reminder_friday",
    })
    .onConflictDoNothing({
      target: [weeklyEmailLog.workerId, weeklyEmailLog.weekStart, weeklyEmailLog.emailType],
    })
    .returning({ id: weeklyEmailLog.id });
  return { recorded: inserted.length > 0 };
}
