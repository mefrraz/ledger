import { and, asc, eq, inArray } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { clients, projects, workerProjects } from "@/lib/db/schema";
import { isAdminRole, requireRead, requireWrite } from "../authz";
import type { Actor } from "../authz";
import { ForbiddenError, NotFoundError, ValidationError } from "../errors";
import type { ListProjectsFilter, ProjectDTO, ProjectInput, UpdateProjectPatch } from "../types";
import { optionalString, requireString, requireUuid } from "../validation";
import { recordAudit } from "@/lib/audit";
import type { DbExecutor } from "./executor";
import { toProjectDTO } from "./mappers";

async function clientName(db: DbExecutor, clientId: string | null): Promise<{ name: string } | null> {
  if (!clientId) return null;
  const rows = await db.select({ name: clients.name }).from(clients).where(eq(clients.id, clientId)).limit(1);
  return rows[0] ?? null;
}

export async function listProjects(
  db: DbExecutor,
  actor: Actor,
  filter: ListProjectsFilter = {}
): Promise<ProjectDTO[]> {
  requireRead(actor);
  const includeClient = filter.include_client !== false;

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

  return rows
    .map((r) => toProjectDTO(r.project, includeClient ? (r.clientName ? { name: r.clientName } : null) : undefined))
    .sort((a, b) => a.name.localeCompare(b.name, "pt"));
}

export async function getProject(db: DbExecutor, actor: Actor, id: string): Promise<ProjectDTO> {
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
  return toProjectDTO(rows[0].project, rows[0].clientName ? { name: rows[0].clientName } : null);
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

export async function deleteProject(db: Database, actor: Actor, id: string): Promise<void> {
  requireWrite(actor);
  const targetId = requireUuid(id, "id");
  const rows = await db
    .select({ id: projects.id, name: projects.name, number: projects.number })
    .from(projects)
    .where(eq(projects.id, targetId))
    .limit(1);
  if (rows.length === 0) throw new NotFoundError("Obra não encontrada.");
  // Remove atribuições; as folhas mantêm histórico e ficam com project_id NULL (FK SET NULL).
  await db.transaction(async (tx) => {
    await tx.delete(workerProjects).where(eq(workerProjects.projectId, targetId));
    await tx.delete(projects).where(eq(projects.id, targetId));
  });
  await recordAudit(db, {
    actor,
    action: "project.delete",
    entityType: "project",
    entityId: targetId,
    details: { name: rows[0].name, number: rows[0].number },
  });
}

/** Projetos por ids (uso interno de email/cron). */
export async function listProjectsByIds(db: DbExecutor, ids: string[]) {
  if (ids.length === 0) return [];
  return db.select().from(projects).where(inArray(projects.id, ids));
}
