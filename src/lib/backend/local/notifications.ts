import { and, asc, count, desc, eq, inArray, isNull } from "drizzle-orm";
import { notifications } from "@/lib/db/schema";
import { isAdminRole, requireRead, requireWrite } from "../authz";
import type { Actor } from "../authz";
import { ForbiddenError, NotFoundError } from "../errors";
import type { ListNotificationsFilter, NotificationDTO, NotificationInput } from "../types";
import { requireString, requireUuid } from "../validation";
import type { DbExecutor } from "./executor";
import { toNotificationDTO } from "./mappers";

/** Notificações são internas (admin/RH). Workers não têm acesso. */
function assertCanReadNotifications(actor: Actor): void {
  requireRead(actor);
  if (actor.kind === "user" && !isAdminRole(actor.role)) {
    throw new ForbiddenError("Sem acesso às notificações.");
  }
}

export async function listNotifications(
  db: DbExecutor,
  actor: Actor,
  filter: ListNotificationsFilter = {}
): Promise<NotificationDTO[]> {
  assertCanReadNotifications(actor);
  const conditions = [];
  if (filter.unread_only) conditions.push(eq(notifications.read, false));
  if (filter.unsent_only) conditions.push(isNull(notifications.emailedAt));
  const orderDir = filter.order === "asc" ? asc : desc;
  const limit = Math.min(Math.max(1, filter.limit ?? 100), 1000);
  const rows = await db
    .select()
    .from(notifications)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(orderDir(notifications.createdAt))
    .limit(limit);
  return rows.map(toNotificationDTO);
}

export async function countUnreadNotifications(db: DbExecutor, actor: Actor): Promise<number> {
  assertCanReadNotifications(actor);
  const rows = await db
    .select({ n: count() })
    .from(notifications)
    .where(eq(notifications.read, false));
  return Number(rows[0]?.n ?? 0);
}

export async function markNotificationRead(db: DbExecutor, actor: Actor, id: string): Promise<NotificationDTO> {
  requireWrite(actor);
  const targetId = requireUuid(id, "id");
  const [updated] = await db
    .update(notifications)
    .set({ read: true })
    .where(eq(notifications.id, targetId))
    .returning();
  if (!updated) throw new NotFoundError("Notificação não encontrada.");
  return toNotificationDTO(updated);
}

export async function markAllNotificationsRead(db: DbExecutor, actor: Actor): Promise<{ count: number }> {
  requireWrite(actor);
  const updated = await db
    .update(notifications)
    .set({ read: true })
    .where(eq(notifications.read, false))
    .returning({ id: notifications.id });
  return { count: updated.length };
}

export async function clearNotifications(db: DbExecutor, actor: Actor): Promise<{ count: number }> {
  requireWrite(actor);
  const deleted = await db.delete(notifications).returning({ id: notifications.id });
  return { count: deleted.length };
}

export async function markNotificationsEmailed(
  db: DbExecutor,
  actor: Actor,
  ids: string[]
): Promise<{ count: number }> {
  requireWrite(actor);
  if (!Array.isArray(ids) || ids.length === 0) return { count: 0 };
  const uniqueIds = Array.from(new Set(ids.map((id) => requireUuid(id, "ids[]"))));
  const updated = await db
    .update(notifications)
    .set({ emailedAt: new Date() })
    .where(inArray(notifications.id, uniqueIds))
    .returning({ id: notifications.id });
  return { count: updated.length };
}

export async function createNotification(
  db: DbExecutor,
  actor: Actor,
  input: NotificationInput
): Promise<NotificationDTO> {
  requireWrite(actor);
  const message = requireString(input.message, "message", { max: 2000 });
  const workerId = input.worker_id ? requireUuid(input.worker_id, "worker_id") : null;
  const sheetId = input.sheet_id ? requireUuid(input.sheet_id, "sheet_id") : null;
  const [row] = await db
    .insert(notifications)
    .values({
      type: input.type?.trim() || "sheet_submitted",
      message,
      workerId,
      sheetId,
    })
    .returning();
  return toNotificationDTO(row);
}
