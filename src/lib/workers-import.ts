/**
 * Serviço de importação CSV de trabalhadores (modo local, admin/RH).
 *
 * Fluxo:
 * 1. `preview` (dry-run): descodifica/valida o CSV, resolve obras e conflitos
 *    com a BD e devolve a pré-visualização (sem escrever nada).
 * 2. `commit`: volta a validar contra o estado atual da BD e cria, linha a
 *    linha, contas worker com `external_ref` + obras via employees-admin
 *    (que usa `AuthService.provisionInvite` e o serviço de email). Contas
 *    existentes nunca são alteradas: devolvem erro individual. A operação é
 *    parcial (cada linha é independente) e idempotente (reenvios não duplicam
 *    contas; external_ref/email já existentes ficam em erro).
 *
 * Segurança: nunca associa contas por email (a ligação é `external_ref`),
 * nunca sobrescreve contas existentes, nunca regista tokens/URLs de convite em
 * `audit_log` nem em logs; os URLs de fallback só são devolvidos ao admin na
 * resposta (no-store).
 */
import { randomUUID } from "node:crypto";
import type { Database } from "@/lib/db";
import { getDb } from "@/lib/db";
import { profiles, users } from "@/lib/db/schema";
import { getBackend } from "@/lib/backend";
import { requireAdmin, type Actor } from "@/lib/backend/authz";
import {
  BackendError,
  PayloadTooLargeError,
  ValidationError,
  isBackendError,
} from "@/lib/backend/errors";
import type { Backend } from "@/lib/backend/types";
import { recordAudit } from "@/lib/audit";
import {
  getEmployeeAdminService,
  type EmployeeAdminService,
} from "@/lib/employees-admin";
import {
  CsvImportError,
  IMPORT_LIMITS,
  MAX_CSV_BYTES,
  PREVIEW_ROWS,
  buildProjectIndex,
  decodeCsvBytes,
  parseCsvText,
  parseMappingInput,
  resolveColumns,
  validateRowFields,
  type ImportColumnInfo,
  type ImportCommitResult,
  type ImportMapping,
  type ImportPreview,
  type ImportRowPreview,
  type ImportRowResult,
  type ProjectIndex,
  type ProjectReference,
  type ResolvedMapping,
} from "@/lib/csv-import";

export interface WorkersImportInput {
  csvBytes: Uint8Array;
  mapping?: ImportMapping;
  /** Nome do ficheiro (apenas para auditoria; sanitizado). */
  fileName?: string | null;
}

export interface WorkersImportService {
  preview(actor: Actor, input: WorkersImportInput): Promise<ImportPreview>;
  commit(actor: Actor, input: WorkersImportInput): Promise<ImportCommitResult>;
}

export interface WorkersImportDeps {
  db: Database;
  backend: Backend;
  employeeAdmin: EmployeeAdminService;
  now?: () => Date;
}

interface AnalysisRowContext {
  line: number;
  row_index: number;
  cells: string[];
}

interface AnalysisResult {
  delimiter: "," | ";";
  mapping: ResolvedMapping;
  columns: ImportColumnInfo[];
  ignored_columns: string[];
  warnings: string[];
  rows: ImportRowPreview[];
  error_rows: { line: number; row_index: number; errors: string[] }[];
  summary: ImportPreview["summary"];
}

function mapCsvError(error: unknown): never {
  if (error instanceof CsvImportError) {
    if (error.kind === "too_large") throw new PayloadTooLargeError(error.message);
    throw new ValidationError(error.message);
  }
  throw error;
}

function formatLines(lines: number[]): string {
  const unique = Array.from(new Set(lines)).sort((a, b) => a - b);
  if (unique.length <= 6) return unique.join(", ");
  return `${unique.slice(0, 6).join(", ")} e mais ${unique.length - 6}`;
}

function sanitizeFileName(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const base = value.replace(/[\u0000-\u001f\u007f]/g, " ").split(/[\\/]/).pop() ?? "";
  const trimmed = base.trim();
  return trimmed ? trimmed.slice(0, 200) : null;
}

function safeCreateErrorMessage(error: unknown): string {
  if (error instanceof BackendError) {
    if (error.code === "INTERNAL") return "Não foi possível criar a conta. Tente novamente.";
    return error.message;
  }
  return "Não foi possível criar a conta. Tente novamente.";
}

interface ExistingState {
  projects: ProjectIndex;
  existingExternalRefs: Map<string, string>;
  existingEmails: Map<string, string>;
}

export function createWorkersImportService(deps: WorkersImportDeps): WorkersImportService {
  const { db, backend, employeeAdmin } = deps;
  const now = deps.now ?? (() => new Date());

  async function loadExistingState(actor: Actor): Promise<ExistingState> {
    const [userRows, profileRows, projectRows] = await Promise.all([
      db.select({ id: users.id, email: users.email }).from(users),
      db.select({ id: profiles.id, email: profiles.email, externalRef: profiles.externalRef }).from(profiles),
      backend.listProjects(actor, { include_client: false }),
    ]);
    const existingEmails = new Map<string, string>();
    for (const row of userRows) {
      if (row.email) existingEmails.set(row.email.trim().toLowerCase(), row.id);
    }
    for (const row of profileRows) {
      if (row.email) {
        const key = row.email.trim().toLowerCase();
        if (!existingEmails.has(key)) existingEmails.set(key, row.id);
      }
    }
    const existingExternalRefs = new Map<string, string>();
    for (const row of profileRows) {
      if (row.externalRef) {
        existingExternalRefs.set(row.externalRef.trim().toLowerCase(), row.id);
      }
    }
    const projects: ProjectReference[] = projectRows.map((project) => ({
      id: project.id,
      name: project.name,
      number: project.number ?? null,
    }));
    return {
      projects: buildProjectIndex(projects),
      existingExternalRefs,
      existingEmails,
    };
  }

  async function analyze(actor: Actor, input: WorkersImportInput): Promise<AnalysisResult> {
    const { parsed, resolved } = (() => {
      try {
        if (input.csvBytes.byteLength > MAX_CSV_BYTES) {
          throw new CsvImportError("O ficheiro CSV excede o limite de 2 MB.", "too_large");
        }
        const text = decodeCsvBytes(input.csvBytes);
        const parsedCsv = parseCsvText(text);
        const mappingInput = parseMappingInput(input.mapping);
        return {
          parsed: parsedCsv,
          resolved: resolveColumns(parsedCsv.headers, mappingInput),
        };
      } catch (error) {
        mapCsvError(error);
      }
    })();

    const state = await loadExistingState(actor);
    const contexts: AnalysisRowContext[] = parsed.records.map((record, index) => ({
      line: record.line,
      row_index: index + 1,
      cells: record.cells,
    }));

    const uploaded = contexts.map((context) => ({
      context,
      fields: validateRowFields(context.cells, resolved.mapping, {
        projects: state.projects,
        existingExternalRefs: state.existingExternalRefs,
        existingEmails: state.existingEmails,
      }),
    }));

    // Duplicados dentro do ficheiro: todas as linhas envolvidas ficam erro.
    const emailLines = new Map<string, number[]>();
    const refLines = new Map<string, number[]>();
    for (const item of uploaded) {
      if (item.fields.email) {
        const list = emailLines.get(item.fields.email) ?? [];
        list.push(item.context.line);
        emailLines.set(item.fields.email, list);
      }
      if (item.fields.external_ref) {
        const key = item.fields.external_ref.toLowerCase();
        const list = refLines.get(key) ?? [];
        list.push(item.context.line);
        refLines.set(key, list);
      }
    }

    const rows: ImportRowPreview[] = uploaded.map((item) => {
      const { context, fields } = item;
      const errors = [...fields.errors];
      let duplicateInFile = false;
      if (fields.email) {
        const lines = emailLines.get(fields.email) ?? [];
        if (lines.length > 1) {
          duplicateInFile = true;
          errors.push(`Email duplicado no ficheiro (linhas ${formatLines(lines)}).`);
        }
      }
      if (fields.external_ref) {
        const lines = refLines.get(fields.external_ref.toLowerCase()) ?? [];
        if (lines.length > 1) {
          duplicateInFile = true;
          errors.push(`external_ref duplicado no ficheiro (linhas ${formatLines(lines)}).`);
        }
      }
      return {
        line: context.line,
        row_index: context.row_index,
        full_name: fields.full_name,
        email: fields.email,
        external_ref: fields.external_ref,
        projects_raw: fields.projects_raw,
        project_ids: fields.project_ids,
        projects: fields.projects,
        status: errors.length > 0 ? "error" : "valid",
        errors,
        warnings: fields.warnings,
        duplicate_in_file: duplicateInFile,
      };
    });

    const warnings = Array.from(new Set([...parsed.warnings, ...resolved.warnings]));
    const errorRows = rows
      .filter((row) => row.status === "error")
      .map((row) => ({ line: row.line, row_index: row.row_index, errors: row.errors }));
    const summary = {
      total_rows: rows.length,
      valid_rows: rows.filter((row) => row.status === "valid").length,
      error_rows: errorRows.length,
      warning_rows: rows.filter((row) => row.warnings.length > 0).length,
      duplicate_rows: rows.filter((row) => row.duplicate_in_file).length,
    };

    return {
      delimiter: parsed.delimiter,
      mapping: resolved.mapping,
      columns: resolved.columns,
      ignored_columns: resolved.ignored_columns,
      warnings,
      rows,
      error_rows: errorRows,
      summary,
    };
  }

  return {
    async preview(actor, input) {
      requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
      const analysis = await analyze(actor, input);
      return {
        dry_run: true,
        delimiter: analysis.delimiter,
        mapping: analysis.mapping,
        columns: analysis.columns,
        ignored_columns: analysis.ignored_columns,
        warnings: analysis.warnings,
        limits: { ...IMPORT_LIMITS },
        summary: analysis.summary,
        rows: analysis.rows.slice(0, PREVIEW_ROWS),
        error_rows: analysis.error_rows,
      };
    },

    async commit(actor, input) {
      requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
      const startedAt = Date.now();
      const analysis = await analyze(actor, input);
      const batchId = randomUUID();
      const at = now();
      const results: ImportRowResult[] = [];
      let created = 0;
      let failed = 0;
      let inviteSent = 0;
      let inviteFallback = 0;
      let warningRows = 0;

      for (const row of analysis.rows) {
        if (row.warnings.length > 0) warningRows++;
        if (row.status === "error") {
          failed++;
          results.push({ ...row, status: "error", user_id: null, invite: null });
          continue;
        }
        try {
          const result = await employeeAdmin.create(actor, {
            full_name: row.full_name,
            email: row.email,
            external_ref: row.external_ref,
            project_ids: row.project_ids,
          });
          created++;
          if (result.invite.sent) inviteSent++;
          else inviteFallback++;
          results.push({
            ...row,
            status: "success",
            projects: result.employee.projects ?? row.projects,
            user_id: result.employee.id,
            invite: {
              sent: result.invite.sent,
              url: result.invite.url ?? null,
              ...(result.invite.error ? { error: result.invite.error } : {}),
            },
          });
        } catch (error) {
          failed++;
          if (!isBackendError(error)) {
            console.error(
              "[import] erro ao criar conta:",
              error instanceof Error ? error.message : "erro"
            );
          }
          results.push({
            ...row,
            status: "error",
            errors: [...row.errors, safeCreateErrorMessage(error)],
            user_id: null,
            invite: null,
          });
        }
      }

      const summary = {
        total_rows: analysis.rows.length,
        created,
        failed,
        invite_sent: inviteSent,
        invite_fallback: inviteFallback,
        warning_rows: warningRows,
      };
      await recordAudit(db, {
        actor,
        action: "import.workers",
        entityType: "import",
        entityId: batchId,
        details: {
          batch_id: batchId,
          file_name: sanitizeFileName(input.fileName),
          file_size_bytes: input.csvBytes.byteLength,
          delimiter: analysis.delimiter,
          mapping: analysis.mapping,
          total_rows: summary.total_rows,
          created: summary.created,
          failed: summary.failed,
          invite_sent: summary.invite_sent,
          invite_fallback: summary.invite_fallback,
          warning_rows: summary.warning_rows,
          duplicate_rows: analysis.summary.duplicate_rows,
          duration_ms: Date.now() - startedAt,
        },
        now: at,
      });

      return {
        dry_run: false,
        batch_id: batchId,
        imported_at: at.toISOString(),
        delimiter: analysis.delimiter,
        mapping: analysis.mapping,
        columns: analysis.columns,
        ignored_columns: analysis.ignored_columns,
        warnings: analysis.warnings,
        limits: { ...IMPORT_LIMITS },
        summary,
        rows: results,
      };
    },
  };
}

let cachedService: { db: Database; service: WorkersImportService } | null = null;

/** Instância ligada à BD/config do pedido (modo local). */
export function getWorkersImportService(): WorkersImportService {
  const db = getDb();
  if (cachedService && cachedService.db === db) return cachedService.service;
  const service = createWorkersImportService({
    db,
    backend: getBackend(),
    employeeAdmin: getEmployeeAdminService(),
  });
  cachedService = { db, service };
  return service;
}
