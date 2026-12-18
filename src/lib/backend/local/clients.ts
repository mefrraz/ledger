import { and, count, eq, inArray, sql } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { clients, projects, workerProjects } from "@/lib/db/schema";
import { isAdminRole, requireRead, requireWrite } from "../authz";
import type { Actor } from "../authz";
import { ConflictError, ForbiddenError, NotFoundError } from "../errors";
import type { ClientDTO, ClientInput, ListClientsFilter } from "../types";
import { optionalLogoUrl, requireString, requireUuid } from "../validation";
import { recordAudit } from "@/lib/audit";
import type { DbExecutor } from "./executor";
import { compareNullableDate, compareText, direction, formatCount, matchesSearch } from "./list-utils";
import { toClientDTO } from "./mappers";

type ClientSort = "name" | "created_at" | "updated_at";

function compareClients(a: ClientDTO, b: ClientDTO, sort: ClientSort, order: "asc" | "desc"): number {
  if (sort === "created_at" || sort === "updated_at") {
    const av = sort === "created_at" ? a.created_at : a.updated_at;
    const bv = sort === "created_at" ? b.created_at : b.updated_at;
    const diff = compareNullableDate(av, bv, order);
    if (diff !== 0) return diff;
  } else {
    const diff = compareText(a.name, b.name) * direction(order);
    if (diff !== 0) return diff;
  }
  return compareText(a.name, b.name) || a.id.localeCompare(b.id);
}

/**
 * Bloqueia (por transação) quaisquer escritas concorrentes com o mesmo nome
 * normalizado, para que a verificação de unicidade não tenha corridas.
 */
async function lockClientName(tx: DbExecutor, name: string): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(lower(btrim(CAST(${name} AS text))), 0))`
  );
}

async function findNameConflict(
  tx: DbExecutor,
  name: string,
  excludeId?: string
): Promise<{ id: string } | null> {
  const rows = await tx
    .select({ id: clients.id })
    .from(clients)
    .where(sql`lower(btrim(${clients.name})) = lower(btrim(CAST(${name} AS text)))`)
    .limit(2);
  return rows.find((row) => row.id !== excludeId) ?? null;
}

/**
 * Clientes. Leitura: worker apenas clientes de obras atribuídas (aprovadas);
 * hr/admin/API key/system todos. Escrita: hr/admin/API key admin/system.
 * O nome é obrigatório e único sem distinguir maiúsculas/minúsculas.
 */
export async function listClients(
  db: DbExecutor,
  actor: Actor,
  options: ListClientsFilter = {}
): Promise<ClientDTO[]> {
  requireRead(actor);
  const includeCount = options.include_project_count !== false;
  const query = typeof options.q === "string" ? options.q.trim() : "";
  const sort: ClientSort =
    options.sort === "created_at" || options.sort === "updated_at" ? options.sort : "name";
  const order: "asc" | "desc" = options.order === "desc" ? "desc" : "asc";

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

  const filtered = query ? rows.filter((r) => matchesSearch(query, r.client.name)) : rows;

  const counts = new Map<string, number>();
  if (includeCount && filtered.length > 0) {
    const countRows = await db
      .select({ clientId: projects.clientId, n: count() })
      .from(projects)
      .where(inArray(projects.clientId, filtered.map((r) => r.client.id)))
      .groupBy(projects.clientId);
    for (const row of countRows) {
      if (row.clientId) counts.set(row.clientId, Number(row.n));
    }
  }

  return filtered
    .map((r) => toClientDTO(r.client, includeCount ? counts.get(r.client.id) ?? 0 : undefined))
    .sort((a, b) => compareClients(a, b, sort, order));
}

export async function getClient(
  db: DbExecutor,
  actor: Actor,
  id: string,
  options: { include_project_count?: boolean } = {}
): Promise<ClientDTO> {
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

  let projectCount: number | undefined;
  if (options.include_project_count) {
    const countRows = await db
      .select({ n: count() })
      .from(projects)
      .where(eq(projects.clientId, targetId));
    projectCount = Number(countRows[0]?.n ?? 0);
  }
  return toClientDTO(rows[0], projectCount);
}

export async function createClient(db: Database, actor: Actor, input: ClientInput): Promise<ClientDTO> {
  requireWrite(actor);
  const name = requireString(input.name, "name", { max: 200 });
  const logoUrl = optionalLogoUrl(input.logo_url);

  const row = await db.transaction(async (tx) => {
    await lockClientName(tx, name);
    if (await findNameConflict(tx, name)) {
      throw new ConflictError(`Já existe um cliente com o nome "${name}".`);
    }
    const [inserted] = await tx.insert(clients).values({ name, logoUrl }).returning();
    return inserted;
  });

  await recordAudit(db, {
    actor,
    action: "client.create",
    entityType: "client",
    entityId: row.id,
    details: { name: row.name, logo_url: row.logoUrl },
  });
  return toClientDTO(row);
}

export async function updateClient(
  db: Database,
  actor: Actor,
  id: string,
  patch: Partial<ClientInput>
): Promise<ClientDTO> {
  requireWrite(actor);
  const targetId = requireUuid(id, "id");
  const updates: Partial<typeof clients.$inferInsert> = {};
  if (patch.name !== undefined) {
    updates.name = requireString(patch.name, "name", { max: 200 });
  }
  if (patch.logo_url !== undefined) updates.logoUrl = optionalLogoUrl(patch.logo_url);

  const result = await db.transaction(async (tx) => {
    const beforeRows = await tx
      .select()
      .from(clients)
      .where(eq(clients.id, targetId))
      .for("update")
      .limit(1);
    if (beforeRows.length === 0) throw new NotFoundError("Cliente não encontrado.");
    if (Object.keys(updates).length === 0) {
      return { before: beforeRows[0], row: beforeRows[0], changed: false };
    }
    if (updates.name !== undefined) {
      const newName = updates.name;
      await lockClientName(tx, newName);
      if (await findNameConflict(tx, newName, targetId)) {
        throw new ConflictError(`Já existe um cliente com o nome "${newName}".`);
      }
    }
    const rows = await tx.update(clients).set(updates).where(eq(clients.id, targetId)).returning();
    return { before: beforeRows[0], row: rows[0], changed: true };
  });

  if (result.changed) {
    await recordAudit(db, {
      actor,
      action: "client.update",
      entityType: "client",
      entityId: targetId,
      details: {
        before: { name: result.before.name, logo_url: result.before.logoUrl },
        after: { name: result.row.name, logo_url: result.row.logoUrl },
      },
    });
  }
  return toClientDTO(result.row);
}

/**
 * Apaga um cliente apenas se não tiver obras associadas (409 com indicação).
 * Nunca desassocia obras em silêncio, para não deixar registos órfãos.
 */
export async function deleteClient(db: Database, actor: Actor, id: string): Promise<void> {
  requireWrite(actor);
  const targetId = requireUuid(id, "id");

  const deleted = await db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: clients.id, name: clients.name })
      .from(clients)
      .where(eq(clients.id, targetId))
      .for("update")
      .limit(1);
    if (rows.length === 0) throw new NotFoundError("Cliente não encontrado.");

    const countRows = await tx
      .select({ n: count() })
      .from(projects)
      .where(eq(projects.clientId, targetId));
    const projectCount = Number(countRows[0]?.n ?? 0);
    if (projectCount > 0) {
      throw new ConflictError(
        `Cliente tem ${formatCount(projectCount, "obra associada", "obras associadas")}. Reatribua ou apague as obras antes de apagar o cliente.`
      );
    }

    await tx.delete(clients).where(eq(clients.id, targetId));
    return rows[0];
  });

  await recordAudit(db, {
    actor,
    action: "client.delete",
    entityType: "client",
    entityId: targetId,
    details: { name: deleted.name },
  });
}
