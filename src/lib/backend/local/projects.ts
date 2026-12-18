import { and, count, eq, inArray } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { clients, projects, workSheets, workerProjects } from "@/lib/db/schema";
import { isAdminRole, requireRead, requireWrite } from "../authz";
import type { Actor } from "../authz";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import type { ListProjectsFilter, ProjectDTO, ProjectInput, UpdateProjectPatch } from "../types";
import { optionalString, requireString, requireUuid } from "../validation";
import { recordAudit } from "@/lib/audit";
import type { DbExecutor } from "./executor";
import { compareNullableDate, compareText, direction, formatCount, matchesSearch } from "./list-utils";
import { toProjectDTO } from "./mappers";

type ProjectSort = "name" | "number" | "created_at" | "updated_at";

function compareProjects(
  a: ProjectDTO,
  b: ProjectDTO,
  sort: ProjectSort,
  order: "asc" | "desc"
): number {
  if (sort === "number") {
    if (a.number === null || b.number === null) {
      if (a.number !== null || b.number !== null) return a.number === null ? 1 : -1;
    } else {
      const diff = a.number.localeCompare(b.number, "pt", { numeric: true, sensitivity: "base" });
      if (diff !== 0) return diff * direction(order);
    }
  } else if (sort === "created_at" || sort === "updated_at") {
    const av = sort === "created_at" ? a.created_at : a.updated_at;
    const bv = sort === "created_at" ? b.created_at : b.updated_at;
    const diff = compareNullableDate(av, bv, order);
    if (diff !== 0) return diff;
  } else {
    const diff = compareText(a.name, b.name) * direction(order);
    if (diff !== 0) return diff;
  }
  return compareText(a.name, b.name) * direction(order) || a.id.localeCompare(b.id);
}

async function clientName(db: DbExecutor, clientId: string | null): Promise<{ name: string } | null> {
  if (!clientId) return null;
  const rows = await db.select({ name: clients.name }).from(clients).where(eq(clients.id, clientId)).limit(1);
  return rows[0] ?? null;
}

async function countSheetsByProject(
  db: DbExecutor,
  projectIds: string[]
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (projectIds.length === 0) return counts;
  const rows = await db
    .select({ projectId: workSheets.projectId, n: count() })
    .from(workSheets)
    .where(inArray(workSheets.projectId, projectIds))
    .groupBy(workSheets.projectId);
  for (const row of rows) {
    if (row.projectId) counts.set(row.projectId, Number(row.n));
  }
  return counts;
}

export async function listProjects(
  db: DbExecutor,
  actor: Actor,
  filter: ListProjectsFilter = {}
): Promise<ProjectDTO[]> {
  requireRead(actor);
  const includeClient = filter.include_client !== false;
  const includeSheetCount = filter.include_sheet_count === true;
  const query = typeof filter.q === "string" ? filter.q.trim() : "";
  const sort: ProjectSort =
    filter.sort === "number" || filter.sort === "created_at" || filter.sort === "updated_at"
      ? filter.sort
      : "name";
  const order: "asc" | "desc" = filter.order === "desc" ? "desc" : "asc";

  let workerFilter = filter.worker_id;
  let statusFilter = filter.status;
  if (actor.kind === "user" && !isAdminRole(actor.role)) {
    if (workerFilter && workerFilter !== actor.userId) throw new ForbiddenError("Sem acesso às obras de outro trabalhador.");
    workerFilter = actor.userId;
    statusFilter = "approved"; // worker só vê obras aprovadas
  }
  if (workerFilter) requireUuid(workerFilter, "worker_id");
  if (filter.client_id) requireUuid(filter.client_id, "client_id");

  const conditions = [];
  if (filter.client_id) conditions.push(eq(projects.clientId, filter.client_id));

  let rows: { project: typeof projects.$inferSelect; clientName: string | null }[];
  if (workerFilter) {
    const joinConditions = [eq(workerProjects.projectId, projects.id), eq(workerProjects.workerId, workerFilter)];
    if (statusFilter) joinConditions.push(eq(workerProjects.status, statusFilter));
    const base = db
      .select({ project: projects, clientName: clients.name })
      .from(projects)
      .innerJoin(workerProjects, and(...joinConditions))
      .leftJoin(clients, eq(clients.id, projects.clientId));
    rows = await (conditions.length ? base.where(and(...conditions)) : base);
  } else {
    const base = db
      .select({ project: projects, clientName: clients.name })
      .from(projects)
      .leftJoin(clients, eq(clients.id, projects.clientId));
    rows = await (conditions.length ? base.where(and(...conditions)) : base);
  }

  const filtered = query
    ? rows.filter((r) => matchesSearch(query, r.project.name, r.project.number, r.clientName))
    : rows;

  let dtos = filtered
    .map((r) => toProjectDTO(r.project, includeClient ? (r.clientName ? { name: r.clientName } : null) : undefined))
    .sort((a, b) => compareProjects(a, b, sort, order));

  if (includeSheetCount) {
    const counts = await countSheetsByProject(db, dtos.map((dto) => dto.id));
    dtos = dtos.map((dto) => ({ ...dto, sheets_count: counts.get(dto.id) ?? 0 }));
  }
  return dtos;
}

export async function getProject(
  db: DbExecutor,
  actor: Actor,
  id: string,
  options: { include_sheet_count?: boolean } = {}
): Promise<ProjectDTO> {
  requireRead(actor);
  const targetId = requireUuid(id, "id");
  const rows = await db
    .select({ project: projects, clientName: clients.name })
    .from(projects)
    .leftJoin(clients, eq(clients.id, projects.clientId))
    .where(eq(projects.id, targetId))
    .limit(1);
  if (rows.length === 0) throw new NotFoundError("Obra não encontrada.");

  if (actor.kind === "user" && !isAdminRole(actor.role)) {
    const assigned = await db
      .select({ projectId: workerProjects.projectId })
      .from(workerProjects)
      .where(and(eq(workerProjects.workerId, actor.userId), eq(workerProjects.projectId, targetId)))
      .limit(1);
    if (assigned.length === 0) throw new ForbiddenError("Obra não atribuída.");
  }

  const dto = toProjectDTO(rows[0].project, rows[0].clientName ? { name: rows[0].clientName } : null);
  if (options.include_sheet_count) {
    const countRows = await db
      .select({ n: count() })
      .from(workSheets)
      .where(eq(workSheets.projectId, targetId));
    dto.sheets_count = Number(countRows[0]?.n ?? 0);
  }
  return dto;
}

async function assertClientExists(db: DbExecutor, clientId: string | null): Promise<void> {
  if (!clientId) return;
  const rows = await db.select({ id: clients.id }).from(clients).where(eq(clients.id, clientId)).limit(1);
  if (rows.length === 0) throw new ValidationError("Cliente indicado não existe.");
}

export async function createProject(db: DbExecutor, actor: Actor, input: ProjectInput): Promise<ProjectDTO> {
  requireWrite(actor);
  const name = requireString(input.name, "name", { max: 200 });
  const number = optionalString(input.number, "number", { max: 100 });
  const location = optionalString(input.location, "location", { max: 200 });
  const clientId = input.client_id ? requireUuid(input.client_id, "client_id") : null;
  await assertClientExists(db, clientId);
  const [row] = await db
    .insert(projects)
    .values({ name, number, location, clientId })
    .returning();
  await recordAudit(db, {
    actor,
    action: "project.create",
    entityType: "project",
    entityId: row.id,
    details: { name: row.name, number: row.number, client_id: row.clientId, location: row.location },
  });
  return toProjectDTO(row, await clientName(db, clientId));
}

export async function updateProject(
  db: DbExecutor,
  actor: Actor,
  id: string,
  patch: UpdateProjectPatch
): Promise<ProjectDTO> {
  requireWrite(actor);
  const targetId = requireUuid(id, "id");
  const updates: Partial<typeof projects.$inferInsert> = {};
  if (patch.name !== undefined) updates.name = requireString(patch.name, "name", { max: 200 });
  if (patch.number !== undefined) updates.number = optionalString(patch.number, "number", { max: 100 });
  if (patch.location !== undefined) updates.location = optionalString(patch.location, "location", { max: 200 });
  if (patch.client_id !== undefined) {
    const clientId = patch.client_id ? requireUuid(patch.client_id, "client_id") : null;
    await assertClientExists(db, clientId);
    updates.clientId = clientId;
  }
  const beforeRows = await db.select().from(projects).where(eq(projects.id, targetId)).limit(1);
  if (beforeRows.length === 0) throw new NotFoundError("Obra não encontrada.");
  const rows = Object.keys(updates).length
    ? await db.update(projects).set(updates).where(eq(projects.id, targetId)).returning()
    : await db.select().from(projects).where(eq(projects.id, targetId)).limit(1);
  if (rows.length === 0) throw new NotFoundError("Obra não encontrada.");
  if (Object.keys(updates).length > 0) {
    await recordAudit(db, {
      actor,
      action: "project.update",
      entityType: "project",
      entityId: targetId,
      details: {
        before: {
          name: beforeRows[0].name,
          number: beforeRows[0].number,
          client_id: beforeRows[0].clientId,
          location: beforeRows[0].location,
        },
        after: {
          name: rows[0].name,
          number: rows[0].number,
          client_id: rows[0].clientId,
          location: rows[0].location,
        },
      },
    });
  }
  return toProjectDTO(rows[0], await clientName(db, rows[0].clientId));
}

/**
 * Apaga uma obra apenas se não tiver folhas de serviço nem atribuições de
 * trabalhadores (409 com indicação), preservando o histórico e as atribuições.
 */
export async function deleteProject(db: Database, actor: Actor, id: string): Promise<void> {
  requireWrite(actor);
  const targetId = requireUuid(id, "id");

  const deleted = await db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: projects.id, name: projects.name, number: projects.number })
      .from(projects)
      .where(eq(projects.id, targetId))
      .for("update")
      .limit(1);
    if (rows.length === 0) throw new NotFoundError("Obra não encontrada.");

    const [sheetCountRows, assignmentCountRows] = await Promise.all([
      tx.select({ n: count() }).from(workSheets).where(eq(workSheets.projectId, targetId)),
      tx.select({ n: count() }).from(workerProjects).where(eq(workerProjects.projectId, targetId)),
    ]);
    const sheets = Number(sheetCountRows[0]?.n ?? 0);
    const assignments = Number(assignmentCountRows[0]?.n ?? 0);
    if (sheets > 0 || assignments > 0) {
      const parts: string[] = [];
      if (sheets > 0) parts.push(formatCount(sheets, "folha de serviço", "folhas de serviço"));
      if (assignments > 0) {
        parts.push(formatCount(assignments, "atribuição a trabalhador", "atribuições a trabalhadores"));
      }
      let message: string;
      if (sheets > 0 && assignments > 0) {
        message = `Obra tem ${parts.join(" e ")}; não pode ser apagada para preservar o histórico. Remova as atribuições e elimine as folhas antes de tentar novamente.`;
      } else if (sheets > 0) {
        message = `Obra tem ${parts[0]}; não pode ser apagada para preservar o histórico. Elimine as folhas antes de tentar novamente.`;
      } else {
        message = `Obra tem ${parts[0]}; remova as atribuições antes de apagar a obra.`;
      }
      throw new ConflictError(message);
    }

    await tx.delete(projects).where(eq(projects.id, targetId));
    return rows[0];
  });

  await recordAudit(db, {
    actor,
    action: "project.delete",
    entityType: "project",
    entityId: targetId,
    details: { name: deleted.name, number: deleted.number },
  });
}

/** Projetos por ids (uso interno de email/cron). */
export async function listProjectsByIds(db: DbExecutor, ids: string[]) {
  if (ids.length === 0) return [];
  return db.select().from(projects).where(inArray(projects.id, ids));
}
