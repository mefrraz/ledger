/**
 * Folhas de serviço e entradas diárias.
 *
 * Autorização:
 * - worker: só as suas folhas; cria/edita rascunhos/submetidas das suas obras
 *   atribuídas (aprovadas); não pode validar nem editar folhas validadas.
 * - hr/admin/API key admin/system: tudo.
 * - API key read: leitura.
 * - notificações de submissão são geradas por triggers na BD (on_sheet_inserted
 *   / on_sheet_submitted), tal como no Supabase.
 */
import { and, asc, count, desc, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import type { Database } from "@/lib/db";
import {
  clients,
  profiles,
  projects,
  workerProjects,
  workEntries,
  workSheets,
  type WorkEntryRow,
  type WorkSheetRow,
} from "@/lib/db/schema";
import { isUniqueViolation } from "@/lib/db/errors";
import type { SheetStatus } from "@/lib/types";
import { isAdminRole, requireRead, requireWrite } from "../authz";
import type { Actor } from "../authz";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import type {
  ListWorkSheetsFilter,
  ProjectSummaryDTO,
  SaveWorkSheetWithEntriesInput,
  SaveWorkSheetWithEntriesResult,
  UpdateWorkSheetPatch,
  WorkEntryDTO,
  WorkEntryInput,
  WorkSheetDTO,
  WorkSheetInput,
} from "../types";
import { optionalDate, optionalTime, optionalUuid, requireDate, requireString, requireUuid } from "../validation";
import { validateSheet } from "@/lib/utils";
import { recordAudit } from "@/lib/audit";
import type { DbExecutor } from "./executor";
import { toProjectSummary, toWorkEntryDTO, toWorkSheetDTO } from "./mappers";

const DAYS = new Set(["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"]);
const SHIFTS = new Set(["morning", "afternoon"]);
const WORK_TYPES = new Set([
  "",
  "new_installation",
  "installation_continuation",
  "preventive_maintenance",
  "corrective_maintenance",
]);
const STATUSES = new Set<SheetStatus>(["draft", "submitted", "reviewed"]);
const DAY_ORDER: Record<string, number> = {
  monday: 0,
  tuesday: 1,
  wednesday: 2,
  thursday: 3,
  friday: 4,
  saturday: 5,
};
const SHIFT_ORDER: Record<string, number> = { morning: 0, afternoon: 1 };

/** Ordena entradas por dia (2ª..sábado) e turno (manhã antes de tarde). */
function sortEntryRows(rows: WorkEntryRow[]): WorkEntryRow[] {
  return [...rows].sort((a, b) => {
    const dayDiff = (DAY_ORDER[a.day] ?? 99) - (DAY_ORDER[b.day] ?? 99);
    if (dayDiff !== 0) return dayDiff;
    const shiftDiff = (SHIFT_ORDER[a.shift] ?? 99) - (SHIFT_ORDER[b.shift] ?? 99);
    if (shiftDiff !== 0) return shiftDiff;
    return (a.createdAt?.getTime() ?? 0) - (b.createdAt?.getTime() ?? 0);
  });
}

/** Id do trabalhador se o ator for worker; null para hr/admin/API key/system. */
function workerActorId(actor: Actor): string | null {
  return actor.kind === "user" && !isAdminRole(actor.role) ? actor.userId : null;
}

function normalizeText(value: unknown): string {
  if (value === undefined || value === null) return "";
  return String(value);
}

function validateStatus(value: unknown): SheetStatus {
  if (typeof value !== "string" || !STATUSES.has(value as SheetStatus)) {
    throw new ValidationError("Estado de folha inválido (draft, submitted ou reviewed).");
  }
  return value as SheetStatus;
}

function normalizeDay(value: unknown): string {
  if (typeof value !== "string" || !DAYS.has(value)) {
    throw new ValidationError("Dia inválido (monday..saturday).");
  }
  return value;
}

function normalizeShift(value: unknown): string {
  if (value === undefined || value === null || value === "") return "morning";
  if (typeof value !== "string" || !SHIFTS.has(value)) {
    throw new ValidationError("Turno inválido (morning ou afternoon).");
  }
  return value;
}

function normalizeWorkType(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  if (typeof value !== "string" || !WORK_TYPES.has(value)) {
    throw new ValidationError("Tipo de trabalho inválido.");
  }
  return value;
}

interface NormalizedEntryFields {
  day?: string;
  shift?: string;
  work_description?: string;
  work_type?: string;
  date?: string | null;
  evaluation?: string;
  signature?: string;
  signature_url?: string | null;
  observations?: string;
  start_time?: string | null;
  end_time?: string | null;
}

function normalizeEntryInput(input: WorkEntryInput, mode: "insert" | "update"): NormalizedEntryFields {
  const out: NormalizedEntryFields = {};
  if (mode === "insert" || input.day !== undefined) out.day = normalizeDay(input.day);
  if (mode === "insert" || input.shift !== undefined) out.shift = normalizeShift(input.shift);
  if (input.work_description !== undefined) out.work_description = normalizeText(input.work_description);
  if (input.work_type !== undefined) out.work_type = normalizeWorkType(input.work_type);
  if (input.date !== undefined) out.date = optionalDate(input.date, "date");
  if (input.evaluation !== undefined) out.evaluation = normalizeText(input.evaluation);
  if (input.signature !== undefined) out.signature = normalizeText(input.signature);
  if (input.signature_url !== undefined) out.signature_url = input.signature_url === null || input.signature_url === "" ? null : String(input.signature_url);
  if (input.observations !== undefined) out.observations = normalizeText(input.observations);
  if (input.start_time !== undefined) out.start_time = optionalTime(input.start_time, "start_time");
  if (input.end_time !== undefined) out.end_time = optionalTime(input.end_time, "end_time");
  return out;
}

function entryInsertValues(sheetId: string, input: WorkEntryInput) {
  const f = normalizeEntryInput(input, "insert");
  return {
    sheetId,
    day: f.day!,
    shift: f.shift!,
    workDescription: f.work_description ?? "",
    workType: f.work_type ?? "",
    date: f.date ?? null,
    evaluation: f.evaluation ?? "",
    signature: f.signature ?? "",
    signatureUrl: f.signature_url ?? null,
    observations: f.observations ?? "",
    startTime: f.start_time ?? null,
    endTime: f.end_time ?? null,
  };
}

function entryUpdateValues(input: WorkEntryInput) {
  const f = normalizeEntryInput(input, "update");
  const values: Partial<typeof workEntries.$inferInsert> = {};
  if (f.day !== undefined) values.day = f.day;
  if (f.shift !== undefined) values.shift = f.shift;
  if (f.work_description !== undefined) values.workDescription = f.work_description;
  if (f.work_type !== undefined) values.workType = f.work_type;
  if (f.date !== undefined) values.date = f.date;
  if (f.evaluation !== undefined) values.evaluation = f.evaluation;
  if (f.signature !== undefined) values.signature = f.signature;
  if (f.signature_url !== undefined) values.signatureUrl = f.signature_url;
  if (f.observations !== undefined) values.observations = f.observations;
  if (f.start_time !== undefined) values.startTime = f.start_time;
  if (f.end_time !== undefined) values.endTime = f.end_time;
  return values;
}

/**
 * Validação server-side das entradas (regra partilhada com a UI em
 * `validateSheet`): start < end, sem horas em falta, sem duplicados
 * `(day, shift)` e sem sobreposição manhã/tarde. Deve ser chamada dentro da
 * transação depois de aplicar as alterações: em erro, a transação faz rollback.
 */
function assertValidSheetEntries(
  rows: { day: string; shift: string; startTime: string | null; endTime: string | null }[]
): void {
  const problem = validateSheet(
    rows.map((row) => ({
      day: row.day,
      shift: row.shift,
      start_time: row.startTime,
      end_time: row.endTime,
    }))
  );
  if (problem) throw new ValidationError(problem);
}

async function projectSummary(db: DbExecutor, projectId: string | null): Promise<ProjectSummaryDTO | null> {
  if (!projectId) return null;
  const rows = await db
    .select({ project: projects, clientName: clients.name })
    .from(projects)
    .leftJoin(clients, eq(clients.id, projects.clientId))
    .where(eq(projects.id, projectId))
    .limit(1);
  if (rows.length === 0) return null;
  return toProjectSummary(rows[0].project, rows[0].clientName ? { name: rows[0].clientName } : null);
}

async function attachSheetExtras(
  db: DbExecutor,
  rows: {
    sheet: WorkSheetRow;
    workerName?: string | null;
    workerEmail?: string | null;
    workerExternalRef?: string | null;
    project?: typeof projects.$inferSelect | null;
    clientName?: string | null;
  }[],
  options: { include_entries?: boolean; include_worker?: boolean; include_project?: boolean }
): Promise<WorkSheetDTO[]> {
  let entriesBySheet = new Map<string, WorkEntryRow[]>();
  if (options.include_entries && rows.length > 0) {
    const ids = rows.map((r) => r.sheet.id);
    const entries = await db
      .select()
      .from(workEntries)
      .where(inArray(workEntries.sheetId, ids));
    entriesBySheet = new Map();
    for (const e of sortEntryRows(entries)) {
      const list = entriesBySheet.get(e.sheetId) ?? [];
      list.push(e);
      entriesBySheet.set(e.sheetId, list);
    }
  }
  return rows.map((r) => {
    const extras: Parameters<typeof toWorkSheetDTO>[1] = {};
    if (options.include_worker) {
      extras.worker = r.workerName
        ? {
            id: r.sheet.workerId,
            full_name: r.workerName,
            email: r.workerEmail ?? null,
            external_ref: r.workerExternalRef ?? null,
          }
        : null;
    }
    if (options.include_project) {
      extras.project = r.project
        ? toProjectSummary(r.project, r.clientName ? { name: r.clientName } : null)
        : null;
    }
    if (options.include_entries) extras.entries = entriesBySheet.get(r.sheet.id) ?? [];
    return toWorkSheetDTO(r.sheet, extras);
  });
}

function sheetSelect(db: DbExecutor) {
  return db
    .select({
      sheet: workSheets,
      workerName: profiles.fullName,
      workerEmail: profiles.email,
      workerExternalRef: profiles.externalRef,
      project: projects,
      clientName: clients.name,
    })
    .from(workSheets)
    .leftJoin(profiles, eq(profiles.id, workSheets.workerId))
    .leftJoin(projects, eq(projects.id, workSheets.projectId))
    .leftJoin(clients, eq(clients.id, projects.clientId));
}

export async function listWorkSheets(
  db: DbExecutor,
  actor: Actor,
  filter: ListWorkSheetsFilter = {}
): Promise<WorkSheetDTO[]> {
  requireRead(actor);
  let workerFilter = filter.worker_id;
  const selfId = workerActorId(actor);
  if (selfId) {
    if (workerFilter && workerFilter !== selfId) throw new ForbiddenError("Sem acesso às folhas de outro trabalhador.");
    workerFilter = selfId;
  }
  if (workerFilter) requireUuid(workerFilter, "worker_id");
  if (filter.project_id) requireUuid(filter.project_id, "project_id");
  if (filter.week_start) requireDate(filter.week_start, "week_start");
  if (filter.week_start_from) requireDate(filter.week_start_from, "week_start_from");
  if (filter.week_start_to) requireDate(filter.week_start_to, "week_start_to");
  if (filter.status) validateStatus(filter.status);
  let since: Date | null = null;
  if (filter.since !== undefined && filter.since !== "") {
    const parsed = new Date(filter.since.trim());
    if (typeof filter.since !== "string" || Number.isNaN(parsed.getTime())) {
      throw new ValidationError("Parâmetro since inválido (ISO 8601 esperado).");
    }
    since = parsed;
  }
  const offset = filter.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new ValidationError("Parâmetro offset inválido (inteiro >= 0 esperado).");
  }

  const conditions = [];
  if (workerFilter) conditions.push(eq(workSheets.workerId, workerFilter));
  if (filter.project_id) conditions.push(eq(workSheets.projectId, filter.project_id));
  if (filter.week_start) conditions.push(eq(workSheets.weekStart, filter.week_start));
  if (filter.week_start_from) conditions.push(gte(workSheets.weekStart, filter.week_start_from));
  if (filter.week_start_to) conditions.push(lte(workSheets.weekStart, filter.week_start_to));
  if (filter.status) conditions.push(eq(workSheets.status, filter.status));
  if (since) {
    conditions.push(
      gte(sql`COALESCE(${workSheets.submittedAt}, ${workSheets.updatedAt}, ${workSheets.createdAt})`, since)
    );
  }

  const orderExpr =
    filter.order_by === "created_at"
      ? workSheets.createdAt
      : filter.order_by === "submitted_at"
        ? sql`COALESCE(${workSheets.submittedAt}, ${workSheets.updatedAt}, ${workSheets.createdAt})`
        : workSheets.weekStart;
  const orderDir = filter.order_dir === "asc" ? asc : desc;
  const limit = Math.min(Math.max(1, filter.limit ?? 500), 2000);

  const rows = await sheetSelect(db)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(orderDir(orderExpr), desc(workSheets.createdAt), desc(workSheets.id))
    .offset(offset)
    .limit(limit);

  return attachSheetExtras(db, rows, {
    include_entries: filter.include_entries,
    include_worker: filter.include_worker,
    include_project: filter.include_project,
  });
}

async function fetchSheetRow(db: DbExecutor, id: string): Promise<WorkSheetRow> {
  const rows = await db.select().from(workSheets).where(eq(workSheets.id, id)).limit(1);
  if (rows.length === 0) throw new NotFoundError("Folha de serviço não encontrada.");
  return rows[0];
}

function assertSheetAccess(actor: Actor, sheet: WorkSheetRow, mode: "read" | "write"): void {
  if (actor.kind === "system") return;
  if (actor.kind === "apiKey") {
    if (mode === "read") return;
    if (actor.role === "admin") return;
    throw new ForbiddenError("API key sem permissão de escrita.");
  }
  if (isAdminRole(actor.role)) return;
  if (actor.userId !== sheet.workerId) throw new ForbiddenError("Sem acesso a esta folha.");
  if (mode === "write" && sheet.status === "reviewed") {
    throw new ForbiddenError("Folha validada não pode ser alterada.");
  }
}

async function getSheetWithExtras(db: DbExecutor, id: string): Promise<WorkSheetDTO> {
  const rows = await sheetSelect(db).where(eq(workSheets.id, id)).limit(1);
  if (rows.length === 0) throw new NotFoundError("Folha de serviço não encontrada.");
  const dtos = await attachSheetExtras(db, rows, {
    include_entries: true,
    include_worker: true,
    include_project: true,
  });
  return dtos[0];
}

export async function getWorkSheet(
  db: DbExecutor,
  actor: Actor,
  id: string,
  options: { include_entries?: boolean; include_worker?: boolean; include_project?: boolean } = {}
): Promise<WorkSheetDTO> {
  requireRead(actor);
  const targetId = requireUuid(id, "id");
  const rows = await sheetSelect(db).where(eq(workSheets.id, targetId)).limit(1);
  if (rows.length === 0) throw new NotFoundError("Folha de serviço não encontrada.");
  assertSheetAccess(actor, rows[0].sheet, "read");
  const dtos = await attachSheetExtras(db, rows, {
    include_entries: options.include_entries !== false,
    include_worker: options.include_worker !== false,
    include_project: options.include_project !== false,
  });
  return dtos[0];
}

export async function getWorkSheetByKey(
  db: DbExecutor,
  actor: Actor,
  key: { worker_id: string; week_start: string; project_id: string | null },
  options: { include_entries?: boolean } = {}
): Promise<WorkSheetDTO | null> {
  requireRead(actor);
  const workerId = requireUuid(key.worker_id, "worker_id");
  const weekStart = requireDate(key.week_start, "week_start");
  const projectId = key.project_id ? requireUuid(key.project_id, "project_id") : null;
  const selfId = workerActorId(actor);
  if (selfId && selfId !== workerId) throw new ForbiddenError("Sem acesso às folhas de outro trabalhador.");
  const conditions = [eq(workSheets.workerId, workerId), eq(workSheets.weekStart, weekStart)];
  conditions.push(projectId ? eq(workSheets.projectId, projectId) : isNull(workSheets.projectId));
  const rows = await sheetSelect(db).where(and(...conditions)).limit(1);
  if (rows.length === 0) return null;
  const dtos = await attachSheetExtras(db, rows, {
    include_entries: options.include_entries !== false,
    include_worker: false,
    include_project: true,
  });
  return dtos[0];
}

async function resolveWorkerIdForCreate(actor: Actor, inputWorkerId?: string): Promise<string> {
  const selfId = workerActorId(actor);
  if (selfId) {
    if (inputWorkerId && inputWorkerId !== selfId) throw new ForbiddenError("Só pode criar folhas para si.");
    return selfId;
  }
  requireWrite(actor);
  const workerId = inputWorkerId ?? (actor.kind === "user" ? actor.userId : undefined);
  if (!workerId) throw new ValidationError("Campo worker_id obrigatório.");
  return requireUuid(workerId, "worker_id");
}

async function assertWorkerHasApprovedProject(db: DbExecutor, workerId: string, projectId: string): Promise<void> {
  const rows = await db
    .select({ projectId: workerProjects.projectId })
    .from(workerProjects)
    .where(
      and(
        eq(workerProjects.workerId, workerId),
        eq(workerProjects.projectId, projectId),
        eq(workerProjects.status, "approved")
      )
    )
    .limit(1);
  if (rows.length === 0) throw new ForbiddenError("Obra não atribuída (ou ainda não aprovada) para este trabalhador.");
}

async function assertProjectExists(db: DbExecutor, projectId: string): Promise<void> {
  const rows = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).limit(1);
  if (rows.length === 0) throw new ValidationError("Obra indicada não existe.");
}

function assertSubmitRequirements(values: {
  status: SheetStatus | null;
  client: string;
  workNumber: string;
  projectId: string | null;
}): void {
  if (values.status !== "submitted") return;
  if (!values.projectId) throw new ValidationError("Para submeter é preciso indicar a obra (project_id).");
  if (!values.client.trim()) throw new ValidationError("Cliente é obrigatório para submeter.");
  if (!values.workNumber.trim()) throw new ValidationError("Nº Obra é obrigatório para submeter.");
}

async function createSheetInternal(
  db: DbExecutor,
  actor: Actor,
  input: WorkSheetInput
): Promise<{ sheet: WorkSheetRow; entries: WorkEntryRow[] }> {
  const workerId = await resolveWorkerIdForCreate(actor, input.worker_id);
  const workerRows = await db.select({ id: profiles.id }).from(profiles).where(eq(profiles.id, workerId)).limit(1);
  if (workerRows.length === 0) throw new NotFoundError("Trabalhador não encontrado.");

  const weekStart = requireDate(input.week_start, "week_start");
  const weekEnd = requireDate(input.week_end, "week_end");
  if (weekEnd < weekStart) throw new ValidationError("week_end não pode ser anterior a week_start.");
  const projectId = optionalUuid(input.project_id, "project_id");
  if (projectId) await assertProjectExists(db, projectId);
  const selfId = workerActorId(actor);
  if (selfId && projectId) await assertWorkerHasApprovedProject(db, selfId, projectId);

  const status: SheetStatus = input.status ? validateStatus(input.status) : "draft";
  if (selfId && status === "reviewed") {
    throw new ForbiddenError("Trabalhadores não podem validar folhas.");
  }
  const client = normalizeText(input.client);
  const workNumber = normalizeText(input.work_number);
  assertSubmitRequirements({ status, client, workNumber, projectId });

  try {
    const [sheet] = await db
      .insert(workSheets)
      .values({
        workerId,
        weekStart,
        weekEnd,
        client,
        workNumber,
        projectId,
        status,
        submittedAt: status === "submitted" ? new Date() : null,
        notes: input.notes ?? null,
      })
      .returning();

    const entries: WorkEntryRow[] = [];
    if (input.entries?.length) {
      for (const entry of input.entries) {
        const [row] = await db
          .insert(workEntries)
          .values(entryInsertValues(sheet.id, entry))
          .returning();
        entries.push(row);
      }
    }
    assertValidSheetEntries(entries);
    return { sheet, entries };
  } catch (error) {
    if (isUniqueViolation(error, "work_sheets_worker_week_project_unique")) {
      throw new ConflictError("Já existe uma folha para este trabalhador, semana e obra.");
    }
    throw error;
  }
}

async function updateSheetInternal(
  db: DbExecutor,
  actor: Actor,
  id: string,
  patch: UpdateWorkSheetPatch
): Promise<WorkSheetRow> {
  const targetId = requireUuid(id, "id");
  const existing = await fetchSheetRow(db, targetId);
  assertSheetAccess(actor, existing, "write");

  const updates: Partial<typeof workSheets.$inferInsert> = {};
  let nextWeekStart = existing.weekStart;
  let nextWeekEnd = existing.weekEnd;
  let nextClient = existing.client;
  let nextWorkNumber = existing.workNumber;
  let nextProjectId = existing.projectId;
  let nextStatus = existing.status;

  if (patch.week_start !== undefined) {
    nextWeekStart = requireDate(patch.week_start, "week_start");
    updates.weekStart = nextWeekStart;
  }
  if (patch.week_end !== undefined) {
    nextWeekEnd = requireDate(patch.week_end, "week_end");
    updates.weekEnd = nextWeekEnd;
  }
  if (nextWeekEnd < nextWeekStart) throw new ValidationError("week_end não pode ser anterior a week_start.");

  if (patch.client !== undefined) {
    nextClient = normalizeText(patch.client);
    updates.client = nextClient;
  }
  if (patch.work_number !== undefined) {
    nextWorkNumber = normalizeText(patch.work_number);
    updates.workNumber = nextWorkNumber;
  }
  if (patch.project_id !== undefined) {
    nextProjectId = optionalUuid(patch.project_id, "project_id");
    if (nextProjectId) await assertProjectExists(db, nextProjectId);
    const selfIdForProject = workerActorId(actor);
    if (selfIdForProject && nextProjectId) await assertWorkerHasApprovedProject(db, selfIdForProject, nextProjectId);
    updates.projectId = nextProjectId;
  }
  if (patch.status !== undefined) {
    nextStatus = validateStatus(patch.status);
    if (workerActorId(actor) && nextStatus === "reviewed") {
      throw new ForbiddenError("Trabalhadores não podem validar folhas.");
    }
    updates.status = nextStatus;
  }
  if (patch.notes !== undefined) updates.notes = patch.notes;

  // v10.8: `submitted_at` preenche-se na transição para `submitted` e mantém-se
  // em edições subsequentes/submissões repetidas e em `reviewed`. Se a folha
  // voltar a rascunho, limpa-se para que uma nova submissão registe nova data.
  if (nextStatus === "submitted") {
    if (!existing.submittedAt) {
      updates.submittedAt = new Date();
    }
  } else if (nextStatus === "draft" && existing.submittedAt) {
    updates.submittedAt = null;
  }

  assertSubmitRequirements({
    status: nextStatus as SheetStatus | null,
    client: nextClient,
    workNumber: nextWorkNumber,
    projectId: nextProjectId,
  });

  if (Object.keys(updates).length === 0) return existing;
  try {
    const [updated] = await db.update(workSheets).set(updates).where(eq(workSheets.id, targetId)).returning();
    return updated;
  } catch (error) {
    if (isUniqueViolation(error, "work_sheets_worker_week_project_unique")) {
      throw new ConflictError("Já existe uma folha para este trabalhador, semana e obra.");
    }
    throw error;
  }
}

export async function createWorkSheet(db: Database, actor: Actor, input: WorkSheetInput): Promise<WorkSheetDTO> {
  const sheetId = await db.transaction(async (tx) => {
    const { sheet } = await createSheetInternal(tx, actor, input);
    return sheet.id;
  });
  return getSheetWithExtras(db, sheetId);
}

export async function updateWorkSheet(
  db: DbExecutor,
  actor: Actor,
  id: string,
  patch: UpdateWorkSheetPatch
): Promise<WorkSheetDTO> {
  const updated = await updateSheetInternal(db, actor, id, patch);
  return getSheetWithExtras(db, updated.id);
}

async function upsertEntriesInternal(
  db: DbExecutor,
  actor: Actor,
  sheet: WorkSheetRow,
  entries: WorkEntryInput[]
): Promise<WorkEntryRow[]> {
  assertSheetAccess(actor, sheet, "write");
  for (const input of entries) {
    if (input.id) {
      const entryId = requireUuid(input.id, "entries[].id");
      const existingRows = await db
        .select()
        .from(workEntries)
        .where(and(eq(workEntries.id, entryId), eq(workEntries.sheetId, sheet.id)))
        .limit(1);
      if (existingRows.length === 0) {
        throw new NotFoundError("Entrada não encontrada nesta folha.");
      }
      const values = entryUpdateValues(input);
      if (Object.keys(values).length > 0) {
        await db.update(workEntries).set(values).where(eq(workEntries.id, entryId));
      }
    } else {
      await db.insert(workEntries).values(entryInsertValues(sheet.id, input));
    }
  }
  const rows = await db.select().from(workEntries).where(eq(workEntries.sheetId, sheet.id));
  assertValidSheetEntries(rows);
  return sortEntryRows(rows);
}

export async function saveWorkSheetWithEntries(
  db: Database,
  actor: Actor,
  input: SaveWorkSheetWithEntriesInput
): Promise<SaveWorkSheetWithEntriesResult> {
  // Resolve o worker/obra antes de abrir a transação para validar permissões.
  const sheetInput: WorkSheetInput = { ...input.sheet };
  if (input.sheet_id) {
    const sheetId = requireUuid(input.sheet_id, "sheet_id");
    const result = await db.transaction(async (tx) => {
      const sheet = await fetchSheetRow(tx, sheetId);
      assertSheetAccess(actor, sheet, "write");
      const patch: UpdateWorkSheetPatch = {
        week_start: sheetInput.week_start,
        week_end: sheetInput.week_end,
        client: sheetInput.client,
        work_number: sheetInput.work_number,
        project_id: sheetInput.project_id,
        status: sheetInput.status,
        notes: sheetInput.notes,
      };
      const updated = await updateSheetInternal(tx, actor, sheetId, patch);
      const entries = await upsertEntriesInternal(tx, actor, updated, input.entries);
      return { sheet: updated, entries };
    });
    const dto = await getSheetWithExtras(db, result.sheet.id);
    return { sheet: dto, entries: result.entries.map(toWorkEntryDTO) };
  }

  const workerId = await resolveWorkerIdForCreate(actor, sheetInput.worker_id);
  const weekStart = requireDate(sheetInput.week_start, "week_start");
  const projectId = optionalUuid(sheetInput.project_id, "project_id");
  const existingRows = await db
    .select()
    .from(workSheets)
    .where(
      and(
        eq(workSheets.workerId, workerId),
        eq(workSheets.weekStart, weekStart),
        projectId ? eq(workSheets.projectId, projectId) : isNull(workSheets.projectId)
      )
    )
    .limit(1);

  const result = await db.transaction(async (tx) => {
    let sheet: WorkSheetRow;
    if (existingRows.length > 0) {
      sheet = existingRows[0];
      assertSheetAccess(actor, sheet, "write");
      sheet = await updateSheetInternal(tx, actor, sheet.id, {
        week_start: sheetInput.week_start,
        week_end: sheetInput.week_end,
        client: sheetInput.client,
        work_number: sheetInput.work_number,
        project_id: sheetInput.project_id,
        status: sheetInput.status,
        notes: sheetInput.notes,
      });
    } else {
      const created = await createSheetInternal(tx, actor, { ...sheetInput, worker_id: workerId, entries: [] });
      sheet = created.sheet;
    }
    const entries = await upsertEntriesInternal(tx, actor, sheet, input.entries);
    return { sheet, entries };
  });

  const dto = await getSheetWithExtras(db, result.sheet.id);
  return { sheet: dto, entries: result.entries.map(toWorkEntryDTO) };
}

export async function deleteWorkSheet(db: DbExecutor, actor: Actor, id: string): Promise<void> {
  const targetId = requireUuid(id, "id");
  const sheet = await fetchSheetRow(db, targetId);
  const selfId = workerActorId(actor);
  if (selfId) {
    if (selfId !== sheet.workerId) throw new ForbiddenError("Sem acesso a esta folha.");
    if (sheet.status !== "draft") throw new ForbiddenError("Só é possível apagar rascunhos.");
  } else {
    requireWrite(actor);
  }
  const [entriesCount] = await db
    .select({ n: count() })
    .from(workEntries)
    .where(eq(workEntries.sheetId, targetId));
  await db.delete(workSheets).where(eq(workSheets.id, targetId));
  await recordAudit(db, {
    actor,
    action: "sheet.delete",
    entityType: "work_sheet",
    entityId: targetId,
    details: {
      worker_id: sheet.workerId,
      week_start: sheet.weekStart,
      status: sheet.status,
      client: sheet.client,
      work_number: sheet.workNumber,
      entries_count: Number(entriesCount?.n ?? 0),
    },
  });
}

export async function validateWorkSheet(db: DbExecutor, actor: Actor, id: string): Promise<WorkSheetDTO> {
  requireWrite(actor);
  const targetId = requireUuid(id, "id");
  const sheet = await fetchSheetRow(db, targetId);
  await db.update(workSheets).set({ status: "reviewed" }).where(eq(workSheets.id, targetId));
  await recordAudit(db, {
    actor,
    action: "sheet.validate",
    entityType: "work_sheet",
    entityId: targetId,
    details: {
      worker_id: sheet.workerId,
      week_start: sheet.weekStart,
      status_before: sheet.status,
      status_after: "reviewed",
      bulk: false,
    },
  });
  return getSheetWithExtras(db, targetId);
}

export async function validateWorkSheets(db: DbExecutor, actor: Actor, ids: string[]): Promise<{ count: number }> {
  requireWrite(actor);
  if (!Array.isArray(ids) || ids.length === 0) return { count: 0 };
  const uniqueIds = Array.from(new Set(ids.map((id) => requireUuid(id, "ids[]"))));
  const updated = await db
    .update(workSheets)
    .set({ status: "reviewed" })
    .where(and(inArray(workSheets.id, uniqueIds), eq(workSheets.status, "submitted")))
    .returning({ id: workSheets.id, workerId: workSheets.workerId, weekStart: workSheets.weekStart });
  for (const row of updated) {
    await recordAudit(db, {
      actor,
      action: "sheet.validate",
      entityType: "work_sheet",
      entityId: row.id,
      details: {
        worker_id: row.workerId,
        week_start: row.weekStart,
        status_before: "submitted",
        status_after: "reviewed",
        bulk: true,
      },
    });
  }
  return { count: updated.length };
}

export async function listWorkEntries(db: DbExecutor, actor: Actor, sheetId: string): Promise<WorkEntryDTO[]> {
  requireRead(actor);
  const id = requireUuid(sheetId, "sheet_id");
  const sheet = await fetchSheetRow(db, id);
  assertSheetAccess(actor, sheet, "read");
  const rows = await db.select().from(workEntries).where(eq(workEntries.sheetId, id));
  return sortEntryRows(rows).map(toWorkEntryDTO);
}

export async function upsertWorkEntries(
  db: Database,
  actor: Actor,
  sheetId: string,
  entries: WorkEntryInput[]
): Promise<WorkEntryDTO[]> {
  const id = requireUuid(sheetId, "sheet_id");
  const result = await db.transaction(async (tx) => {
    const sheet = await fetchSheetRow(tx, id);
    const rows = await upsertEntriesInternal(tx, actor, sheet, entries);
    return rows;
  });
  return result.map(toWorkEntryDTO);
}

export async function deleteWorkEntry(db: DbExecutor, actor: Actor, id: string): Promise<void> {
  const targetId = requireUuid(id, "id");
  const rows = await db
    .select({ entry: workEntries, sheet: workSheets })
    .from(workEntries)
    .innerJoin(workSheets, eq(workSheets.id, workEntries.sheetId))
    .where(eq(workEntries.id, targetId))
    .limit(1);
  if (rows.length === 0) throw new NotFoundError("Entrada não encontrada.");
  assertSheetAccess(actor, rows[0].sheet, "write");
  const { entry, sheet } = rows[0];
  await db.delete(workEntries).where(eq(workEntries.id, targetId));
  await recordAudit(db, {
    actor,
    action: "entry.delete",
    entityType: "work_entry",
    entityId: targetId,
    details: {
      sheet_id: sheet.id,
      worker_id: sheet.workerId,
      day: entry.day,
      shift: entry.shift,
      date: entry.date,
      work_type: entry.workType,
    },
  });
}

/** Utilizado por relatórios/exportações: todas as entradas de várias folhas. */
export async function listWorkSheetsByIds(db: DbExecutor, ids: string[]): Promise<WorkSheetRow[]> {
  if (ids.length === 0) return [];
  return db.select().from(workSheets).where(inArray(workSheets.id, ids));
}
