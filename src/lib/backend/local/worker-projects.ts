import { and, asc, eq, inArray } from "drizzle-orm";
import type { Database } from "@/lib/db";
import { clients, profiles, projects, workerProjects } from "@/lib/db/schema";
import { isAdminRole, requireAdmin, requireRead, requireWrite } from "../authz";
import type { Actor } from "../authz";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import type {
  AssignWorkerProjectInput,
  ListWorkerProjectsFilter,
  ProjectSummaryDTO,
  WorkerProjectDTO,
} from "../types";
import { requireUuid } from "../validation";
import { recordAudit } from "@/lib/audit";
import type { DbExecutor } from "./executor";
import { toProjectSummary, toWorkerProjectDTO } from "./mappers";

async function loadProjectSummary(db: DbExecutor, projectId: string): Promise<ProjectSummaryDTO | null> {
  const rows = await db
    .select({ project: projects, clientName: clients.name })
    .from(projects)
    .leftJoin(clients, eq(clients.id, projects.clientId))
    .where(eq(projects.id, projectId))
    .limit(1);
  if (rows.length === 0) return null;
  return toProjectSummary(rows[0].project, rows[0].clientName ? { name: rows[0].clientName } : null);
}

export async function listWorkerProjects(
  db: DbExecutor,
  actor: Actor,
  filter: ListWorkerProjectsFilter = {}
): Promise<WorkerProjectDTO[]> {
  requireRead(actor);
  const includeProject = filter.include_project !== false;
  let workerFilter = filter.worker_id;
  if (actor.kind === "user" && !isAdminRole(actor.role)) {
    if (workerFilter && workerFilter !== actor.userId) throw new ForbiddenError("Sem acesso às obras de outro trabalhador.");
    workerFilter = actor.userId;
  }
  if (workerFilter) requireUuid(workerFilter, "worker_id");
  if (filter.project_id) requireUuid(filter.project_id, "project_id");

  const conditions = [];
  if (workerFilter) conditions.push(eq(workerProjects.workerId, workerFilter));
  if (filter.project_id) conditions.push(eq(workerProjects.projectId, filter.project_id));
  if (filter.status) conditions.push(eq(workerProjects.status, filter.status));

  const rows = await db
    .select({ assignment: workerProjects, project: projects, clientName: clients.name })
    .from(workerProjects)
    .innerJoin(projects, eq(projects.id, workerProjects.projectId))
    .leftJoin(clients, eq(clients.id, projects.clientId))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(asc(projects.name));

  return rows.map((r) =>
    toWorkerProjectDTO(r.assignment, {
      ...(includeProject
        ? { project: toProjectSummary(r.project, r.clientName ? { name: r.clientName } : null) }
        : {}),
    })
  );
}

export async function assignWorkerProject(
  db: DbExecutor,
  actor: Actor,
  input: AssignWorkerProjectInput
): Promise<WorkerProjectDTO> {
  const projectId = requireUuid(input.project_id, "project_id");
  let workerId: string;
  if (actor.kind === "user" && !isAdminRole(actor.role)) {
    workerId = actor.userId;
    if (input.worker_id && input.worker_id !== actor.userId) {
      throw new ForbiddenError("Só pode atribuir obras a si próprio.");
    }
    if (input.status && input.status !== "pending" && input.status !== "approved") {
      throw new ValidationError("Estado de atribuição inválido.");
    }
  } else {
    requireWrite(actor);
    if (!input.worker_id) throw new ValidationError("Campo worker_id obrigatório.");
    workerId = requireUuid(input.worker_id, "worker_id");
    if (input.status && input.status !== "pending" && input.status !== "approved") {
      throw new ValidationError("Estado de atribuição inválido.");
    }
  }

  const projectRows = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1);
  if (projectRows.length === 0) throw new NotFoundError("Obra não encontrada.");
  const workerRows = await db
    .select({ id: profiles.id, requiresApproval: profiles.requiresApproval })
    .from(profiles)
    .where(eq(profiles.id, workerId))
    .limit(1);
  if (workerRows.length === 0) throw new NotFoundError("Trabalhador não encontrado.");

  const isSelfWorker = actor.kind === "user" && !isAdminRole(actor.role);
  const existing = await db
    .select()
    .from(workerProjects)
    .where(and(eq(workerProjects.workerId, workerId), eq(workerProjects.projectId, projectId)))
    .limit(1);

  let status: "pending" | "approved";
  if (isSelfWorker) {
    // Regra atual: worker só pede obras; se o perfil exigir aprovação fica pending.
    if (existing.length > 0) {
      status = existing[0].status;
      if (input.status && input.status !== status) {
        if (!(input.status === "pending" && status === "approved")) {
          throw new ForbiddenError("Não pode aprovar as suas próprias atribuições.");
        }
      }
    } else {
      status = workerRows[0].requiresApproval ? "pending" : "approved";
    }
  } else {
    status = input.status ?? existing[0]?.status ?? "approved";
  }

  if (existing.length > 0) {
    if (existing[0].status === status) return toWorkerProjectDTO(existing[0]);
    const [updated] = await db
      .update(workerProjects)
      .set({ status })
      .where(and(eq(workerProjects.workerId, workerId), eq(workerProjects.projectId, projectId)))
      .returning();
    await recordAudit(db, {
      actor,
      action: "project.assignment.status",
      entityType: "worker_project",
      entityId: `${workerId}:${projectId}`,
      details: { worker_id: workerId, project_id: projectId, before: existing[0].status, after: status },
    });
    return toWorkerProjectDTO(updated);
  }

  const [inserted] = await db
    .insert(workerProjects)
    .values({ workerId, projectId, status })
    .returning();
  await recordAudit(db, {
    actor,
    action: "project.assign",
    entityType: "worker_project",
    entityId: `${workerId}:${projectId}`,
    details: { worker_id: workerId, project_id: projectId, status },
  });
  return toWorkerProjectDTO(inserted);
}

export async function setWorkerProjectStatus(
  db: DbExecutor,
  actor: Actor,
  workerId: string,
  projectId: string,
  status: "pending" | "approved"
): Promise<WorkerProjectDTO> {
  requireWrite(actor);
  const w = requireUuid(workerId, "worker_id");
  const p = requireUuid(projectId, "project_id");
  if (status !== "pending" && status !== "approved") throw new ValidationError("Estado de atribuição inválido.");
  const beforeRows = await db
    .select({ status: workerProjects.status })
    .from(workerProjects)
    .where(and(eq(workerProjects.workerId, w), eq(workerProjects.projectId, p)))
    .limit(1);
  const [updated] = await db
    .update(workerProjects)
    .set({ status })
    .where(and(eq(workerProjects.workerId, w), eq(workerProjects.projectId, p)))
    .returning();
  if (!updated) throw new NotFoundError("Atribuição não encontrada.");
  await recordAudit(db, {
    actor,
    action: "project.assignment.status",
    entityType: "worker_project",
    entityId: `${w}:${p}`,
    details: { worker_id: w, project_id: p, before: beforeRows[0]?.status ?? null, after: status },
  });
  return toWorkerProjectDTO(updated, { project: await loadProjectSummary(db, p) });
}

export async function removeWorkerProject(
  db: DbExecutor,
  actor: Actor,
  workerId: string,
  projectId: string
): Promise<void> {
  const w = requireUuid(workerId, "worker_id");
  const p = requireUuid(projectId, "project_id");
  const existing = await db
    .select()
    .from(workerProjects)
    .where(and(eq(workerProjects.workerId, w), eq(workerProjects.projectId, p)))
    .limit(1);
  if (existing.length === 0) throw new NotFoundError("Atribuição não encontrada.");

  if (actor.kind === "user" && !isAdminRole(actor.role)) {
    if (actor.userId !== w) throw new ForbiddenError("Sem acesso às obras de outro trabalhador.");
    if (existing[0].status === "approved") {
      throw new ForbiddenError("Não pode remover uma obra já aprovada. Contacte o administrador.");
    }
  } else {
    requireWrite(actor);
  }

  await db
    .delete(workerProjects)
    .where(and(eq(workerProjects.workerId, w), eq(workerProjects.projectId, p)));
  await recordAudit(db, {
    actor,
    action: "project.unassign",
    entityType: "worker_project",
    entityId: `${w}:${p}`,
    details: { worker_id: w, project_id: p, previous_status: existing[0].status },
  });
}

/**
 * Define a lista completa de obras de um trabalhador numa transacao:
 * - valida o trabalhador (404) e todas as obras indicadas (400);
 * - remove apenas as atribuicoes retiradas (nao toca nas restantes);
 * - adiciona as novas ja aprovadas (`approved`);
 * - atribuicoes existentes mantem o seu estado (ex.: `pending`).
 */
export async function setWorkerProjects(
  db: Database,
  actor: Actor,
  workerId: string,
  projectIds: string[]
): Promise<WorkerProjectDTO[]> {
  requireWrite(actor);
  const w = requireUuid(workerId, "worker_id");
  if (!Array.isArray(projectIds)) {
    throw new ValidationError("Campo project_ids obrigatório (lista de IDs).");
  }
  const wanted: string[] = [];
  for (const raw of projectIds) {
    const id = requireUuid(raw, "project_ids[]");
    if (!wanted.includes(id)) wanted.push(id);
  }

  const workerRows = await db.select({ id: profiles.id }).from(profiles).where(eq(profiles.id, w)).limit(1);
  if (workerRows.length === 0) throw new NotFoundError("Trabalhador não encontrado.");

  if (wanted.length > 0) {
    const found = await db.select({ id: projects.id }).from(projects).where(inArray(projects.id, wanted));
    const foundIds = new Set(found.map((r) => r.id));
    const missing = wanted.filter((id) => !foundIds.has(id));
    if (missing.length > 0) {
      throw new ValidationError(`Obra(s) indicadas não existem: ${missing.join(", ")}.`);
    }
  }

  let auditDiff: { added: string[]; removed: string[] } = { added: [], removed: [] };
  const finalAssignments = await db.transaction(async (tx) => {
    const existing = await tx.select().from(workerProjects).where(eq(workerProjects.workerId, w));
    const existingIds = new Set(existing.map((r) => r.projectId));
    const wantedSet = new Set(wanted);
    const toRemove = existing.filter((r) => !wantedSet.has(r.projectId)).map((r) => r.projectId);
    auditDiff = { added: [], removed: toRemove };
    if (toRemove.length > 0) {
      await tx
        .delete(workerProjects)
        .where(and(eq(workerProjects.workerId, w), inArray(workerProjects.projectId, toRemove)));
    }
    const toAdd = wanted.filter((id) => !existingIds.has(id));
    auditDiff.added = toAdd;
    if (toAdd.length > 0) {
      await tx
        .insert(workerProjects)
        .values(toAdd.map((projectId) => ({ workerId: w, projectId, status: "approved" as const })))
        .onConflictDoNothing();
    }
    return tx.select().from(workerProjects).where(eq(workerProjects.workerId, w));
  });

  if (auditDiff.added.length > 0 || auditDiff.removed.length > 0) {
    await recordAudit(db, {
      actor,
      action: "project.set",
      entityType: "user",
      entityId: w,
      details: { worker_id: w, added: auditDiff.added, removed: auditDiff.removed },
    });
  }

  if (finalAssignments.length === 0) return [];
  const projectRows = await db
    .select({ project: projects, clientName: clients.name })
    .from(projects)
    .leftJoin(clients, eq(clients.id, projects.clientId))
    .where(inArray(projects.id, finalAssignments.map((r) => r.projectId)));
  const byId = new Map(projectRows.map((r) => [r.project.id, r]));
  return finalAssignments
    .map((assignment) => {
      const row = byId.get(assignment.projectId);
      return toWorkerProjectDTO(assignment, {
        project: row
          ? toProjectSummary(row.project, row.clientName ? { name: row.clientName } : null)
          : null,
      });
    })
    .sort((a, b) => (a.project?.name ?? "").localeCompare(b.project?.name ?? "", "pt"));
}

export async function listPendingProjectRequests(db: DbExecutor, actor: Actor): Promise<WorkerProjectDTO[]> {
  requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
  const rows = await db
    .select({
      assignment: workerProjects,
      project: projects,
      clientName: clients.name,
      workerName: profiles.fullName,
      workerEmail: profiles.email,
    })
    .from(workerProjects)
    .innerJoin(projects, eq(projects.id, workerProjects.projectId))
    .innerJoin(profiles, eq(profiles.id, workerProjects.workerId))
    .leftJoin(clients, eq(clients.id, projects.clientId))
    .where(eq(workerProjects.status, "pending"))
    .orderBy(asc(workerProjects.createdAt));

  return rows.map((r) =>
    toWorkerProjectDTO(r.assignment, {
      project: toProjectSummary(r.project, r.clientName ? { name: r.clientName } : null),
      worker: { full_name: r.workerName, email: r.workerEmail },
    })
  );
}

export { ConflictError };
