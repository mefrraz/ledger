import { and, count, eq, inArray } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { clients, projects, workerProjects } from "@/lib/db/schema";
import { isAdminRole, requireRead, requireWrite } from "../authz";
import type { Actor } from "../authz";
import { ForbiddenError, NotFoundError } from "../errors";
import type { ClientDTO, ClientInput } from "../types";
import { optionalString, requireString, requireUuid } from "../validation";
import { recordAudit } from "@/lib/audit";
import type { DbExecutor } from "./executor";
import { toClientDTO } from "./mappers";

/**
 * Clientes. Leitura: worker apenas clientes de obras atribuídas (aprovadas);
 * hr/admin/API key/system todos. Escrita: hr/admin/API key admin/system.
 */
export async function listClients(
  db: DbExecutor,
  actor: Actor,
  options: { include_project_count?: boolean } = {}
): Promise<ClientDTO[]> {
  requireRead(actor);
  const includeCount = options.include_project_count !== false;

  let rows: { client: typeof clients.$inferSelect }[];
  if (actor.kind === "user" && !isAdminRole(actor.role)) {
    const joined = await db
      .select({ client: clients })
      .from(clients)
      .innerJoin(projects, eq(projects.clientId, clients.id))
      .innerJoin(workerProjects, eq(workerProjects.projectId, projects.id))
      .where(and(eq(workerProjects.workerId, actor.userId), eq(workerProjects.status, "approved")));
    const seen = new Set<string>();
    rows = joined.filter((r) => {
      if (seen.has(r.client.id)) return false;
      seen.add(r.client.id);
      return true;
    });
  } else {
    rows = await db.select({ client: clients }).from(clients);
  }

  const counts = new Map<string, number>();
  if (includeCount && rows.length > 0) {
    const countRows = await db
      .select({ clientId: projects.clientId, n: count() })
      .from(projects)
      .where(inArray(projects.clientId, rows.map((r) => r.client.id)))
      .groupBy(projects.clientId);
    for (const row of countRows) {
      if (row.clientId) counts.set(row.clientId, Number(row.n));
    }
  }

  return rows
    .map((r) => toClientDTO(r.client, includeCount ? counts.get(r.client.id) ?? 0 : undefined))
    .sort((a, b) => a.name.localeCompare(b.name, "pt"));
}

export async function getClient(db: DbExecutor, actor: Actor, id: string): Promise<ClientDTO> {
  requireRead(actor);
  const targetId = requireUuid(id, "id");
  const rows = await db.select().from(clients).where(eq(clients.id, targetId)).limit(1);
  if (rows.length === 0) throw new NotFoundError("Cliente não encontrado.");

  if (actor.kind === "user" && !isAdminRole(actor.role)) {
    const assigned = await db
      .select({ projectId: projects.id })
      .from(projects)
      .innerJoin(workerProjects, eq(workerProjects.projectId, projects.id))
      .where(
        and(
          eq(projects.clientId, targetId),
          eq(workerProjects.workerId, actor.userId),
          eq(workerProjects.status, "approved")
        )
      )
      .limit(1);
    if (assigned.length === 0) throw new ForbiddenError("Sem acesso a este cliente.");
  }
  return toClientDTO(rows[0]);
}

export async function createClient(db: DbExecutor, actor: Actor, input: ClientInput): Promise<ClientDTO> {
  requireWrite(actor);
  const name = requireString(input.name, "name", { max: 200 });
  const logoUrl = optionalString(input.logo_url, "logo_url", { max: 2048 });
  const [row] = await db.insert(clients).values({ name, logoUrl }).returning();
  await recordAudit(db, {
    actor,
    action: "client.create",
    entityType: "client",
    entityId: row.id,
    details: { name: row.name },
  });
  return toClientDTO(row);
}

export async function updateClient(
  db: DbExecutor,
  actor: Actor,
  id: string,
  patch: Partial<ClientInput>
): Promise<ClientDTO> {
  requireWrite(actor);
  const targetId = requireUuid(id, "id");
  const updates: Partial<typeof clients.$inferInsert> = {};
  if (patch.name !== undefined) updates.name = requireString(patch.name, "name", { max: 200 });
  if (patch.logo_url !== undefined) updates.logoUrl = optionalString(patch.logo_url, "logo_url", { max: 2048 });
  if (Object.keys(updates).length === 0) {
    const rows = await db.select().from(clients).where(eq(clients.id, targetId)).limit(1);
    if (rows.length === 0) throw new NotFoundError("Cliente não encontrado.");
    return toClientDTO(rows[0]);
  }
  const beforeRows = await db.select().from(clients).where(eq(clients.id, targetId)).limit(1);
  if (beforeRows.length === 0) throw new NotFoundError("Cliente não encontrado.");
  const rows = await db.update(clients).set(updates).where(eq(clients.id, targetId)).returning();
  if (rows.length === 0) throw new NotFoundError("Cliente não encontrado.");
  await recordAudit(db, {
    actor,
    action: "client.update",
    entityType: "client",
    entityId: targetId,
    details: {
      before: { name: beforeRows[0].name, logo_url: beforeRows[0].logoUrl },
      after: { name: rows[0].name, logo_url: rows[0].logoUrl },
    },
  });
  return toClientDTO(rows[0]);
}

export async function deleteClient(db: Database, actor: Actor, id: string): Promise<void> {
  requireWrite(actor);
  const targetId = requireUuid(id, "id");
  const rows = await db.select({ id: clients.id, name: clients.name }).from(clients).where(eq(clients.id, targetId)).limit(1);
  if (rows.length === 0) throw new NotFoundError("Cliente não encontrado.");
  // As obras mantêm-se, ficam sem cliente (equivalente à action atual).
  await db.transaction(async (tx) => {
    await tx.update(projects).set({ clientId: null }).where(eq(projects.clientId, targetId));
    await tx.delete(clients).where(eq(clients.id, targetId));
  });
  await recordAudit(db, {
    actor,
    action: "client.delete",
    entityType: "client",
    entityId: targetId,
    details: { name: rows[0].name },
  });
}
