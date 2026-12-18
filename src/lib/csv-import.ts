/**
 * Importação CSV de trabalhadores: constantes, parser RFC 4180 simples,
 * mapeamento de colunas, validação pura e template.
 *
 * Este módulo é puro (sem BD, sem rede) para poder ser usado no cliente
 * (tipos) e testado unitariamente. A criação de contas/convites e a leitura
 * da BD ficam em `src/lib/workers-import.ts`.
 *
 * Regras principais:
 * - UTF-8 (BOM opcional), separador `,` ou `;` detetado no cabeçalho;
 * - colunas `full_name`, `email`, `external_ref` obrigatórias e `projects`
 *   opcional (nomes de obras ou IDs separados por `|`);
 * - colunas desconhecidas são ignoradas; `role` não é importável (só worker);
 * - limite de 2 MB e 500 linhas de dados.
 */

export const MAX_CSV_BYTES = 2 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 500;
export const PREVIEW_ROWS = 50;
export const MAX_COLUMNS = 50;
export const MAX_NAME_LENGTH = 200;
export const MAX_EMAIL_LENGTH = 320;
export const MAX_EXTERNAL_REF_LENGTH = 200;
export const MAX_PROJECTS_CELL_LENGTH = 1000;
export const MAX_PROJECTS_PER_ROW = 50;

export type ImportField = "full_name" | "email" | "external_ref" | "projects";
export const IMPORT_FIELDS: readonly ImportField[] = [
  "full_name",
  "email",
  "external_ref",
  "projects",
];
export const REQUIRED_IMPORT_FIELDS: readonly ImportField[] = [
  "full_name",
  "email",
  "external_ref",
];

export const FIELD_LABELS: Record<ImportField, string> = {
  full_name: "Nome completo",
  email: "Email",
  external_ref: "external_ref",
  projects: "Obras",
};

/** Mapeamento enviado pelo chamador: índice da coluna (0-based), nome do cabeçalho ou null (ignorar). */
export type ImportMapping = Partial<Record<ImportField, number | string | null>>;

export interface ResolvedMapping {
  full_name: number | null;
  email: number | null;
  external_ref: number | null;
  projects: number | null;
}

export interface ImportColumnInfo {
  index: number;
  header: string;
  field: ImportField | null;
  ignored_reason: string | null;
}

export interface ResolvedColumns {
  mapping: ResolvedMapping;
  columns: ImportColumnInfo[];
  ignored_columns: string[];
  warnings: string[];
}

export interface ParsedCsvRecord {
  /** Linha física do ficheiro (1-based; o cabeçalho é a linha 1). */
  line: number;
  cells: string[];
}

export interface ParsedCsv {
  delimiter: "," | ";";
  headers: string[];
  records: ParsedCsvRecord[];
  warnings: string[];
}

export interface ProjectReference {
  id: string;
  name: string;
  number?: string | null;
}

export interface ProjectIndex {
  byId: Map<string, ProjectReference>;
  byName: Map<string, ProjectReference[]>;
}

export interface RowValidationContext {
  projects: ProjectIndex;
  /** external_ref normalizado (minúsculas) -> id do perfil existente. */
  existingExternalRefs: Map<string, string>;
  /** email normalizado (minúsculas) -> id do utilizador existente. */
  existingEmails: Map<string, string>;
}

export interface ImportRowPreview {
  line: number;
  row_index: number;
  full_name: string;
  email: string;
  external_ref: string;
  projects_raw: string[];
  project_ids: string[];
  projects: ProjectReference[];
  status: "valid" | "error";
  errors: string[];
  warnings: string[];
  duplicate_in_file: boolean;
}

export interface ImportPreviewSummary {
  total_rows: number;
  valid_rows: number;
  error_rows: number;
  warning_rows: number;
  duplicate_rows: number;
}

export interface ImportPreview {
  dry_run: true;
  delimiter: "," | ";";
  mapping: ResolvedMapping;
  columns: ImportColumnInfo[];
  ignored_columns: string[];
  warnings: string[];
  limits: {
    max_rows: number;
    max_bytes: number;
    preview_rows: number;
  };
  summary: ImportPreviewSummary;
  rows: ImportRowPreview[];
  error_rows: { line: number; row_index: number; errors: string[] }[];
}

export interface ImportInviteResult {
  sent: boolean;
  url: string | null;
  error?: string;
}

export interface ImportRowResult extends Omit<ImportRowPreview, "status"> {
  status: "success" | "error";
  user_id: string | null;
  invite: ImportInviteResult | null;
}

export interface ImportCommitSummary {
  total_rows: number;
  created: number;
  failed: number;
  invite_sent: number;
  invite_fallback: number;
  warning_rows: number;
}

export interface ImportCommitResult {
  dry_run: false;
  batch_id: string;
  imported_at: string;
  delimiter: "," | ";";
  mapping: ResolvedMapping;
  columns: ImportColumnInfo[];
  ignored_columns: string[];
  warnings: string[];
  limits: {
    max_rows: number;
    max_bytes: number;
    preview_rows: number;
  };
  summary: ImportCommitSummary;
  rows: ImportRowResult[];
}

export type CsvImportErrorKind = "format" | "too_large";

/** Erro seguro (mensagem em PT-PT) do parser/validação de CSV. */
export class CsvImportError extends Error {
  readonly kind: CsvImportErrorKind;

  constructor(message: string, kind: CsvImportErrorKind = "format") {
    super(message);
    this.name = "CsvImportError";
    this.kind = kind;
  }
}

export const IMPORT_LIMITS = {
  max_rows: MAX_IMPORT_ROWS,
  max_bytes: MAX_CSV_BYTES,
  preview_rows: PREVIEW_ROWS,
} as const;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

export function isValidImportEmail(value: string): boolean {
  return EMAIL_RE.test(value);
}

/** Normaliza texto para comparação (sem acentos, minúsculas, espaços simples). */
export function normalizeComparable(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function normalizeHeaderKey(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

const HEADER_ALIASES: Record<ImportField, string[]> = {
  full_name: ["full_name", "nome", "nome_completo", "name"],
  email: ["email", "e_mail", "mail", "correio_eletronico"],
  external_ref: [
    "external_ref",
    "externalref",
    "external_id",
    "eqx_id",
    "eqxid",
    "id_externo",
    "ref_externa",
    "referencia_externa",
  ],
  projects: ["projects", "project", "obras", "obra", "projetos", "projeto"],
};

const NORMALIZED_ALIASES: Record<ImportField, Set<string>> = {
  full_name: new Set(HEADER_ALIASES.full_name.map(normalizeHeaderKey)),
  email: new Set(HEADER_ALIASES.email.map(normalizeHeaderKey)),
  external_ref: new Set(HEADER_ALIASES.external_ref.map(normalizeHeaderKey)),
  projects: new Set(HEADER_ALIASES.projects.map(normalizeHeaderKey)),
};

const ROLE_HEADER_KEYS = new Set(["role", "perfil"]);

/**
 * Descodifica o ficheiro como UTF-8 estrito. Rejeita bytes inválidos,
 * ficheiros vazios e ficheiros acima do limite de 2 MB.
 */
export function decodeCsvBytes(bytes: Uint8Array): string {
  if (bytes.byteLength > MAX_CSV_BYTES) {
    throw new CsvImportError("O ficheiro CSV excede o limite de 2 MB.", "too_large");
  }
  if (bytes.byteLength === 0) {
    throw new CsvImportError("O ficheiro CSV está vazio.", "format");
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new CsvImportError("O ficheiro não está em UTF-8 válido.", "format");
  }
  return text.startsWith("\uFEFF") ? text.slice(1) : text;
}

/** Deteção simples do separador: conta `,` e `;` fora de aspas no primeiro cabeçalho não vazio. */
export function detectDelimiter(text: string): "," | ";" {
  const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const firstLine =
    withoutBom
      .split(/\r\n|\n|\r/)
      .find((line) => line.trim().length > 0) ?? "";
  let commas = 0;
  let semicolons = 0;
  let inQuotes = false;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch === '"') {
      if (inQuotes && firstLine[i + 1] === '"') {
        i++;
        continue;
      }
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === ",") commas++;
    else if (ch === ";") semicolons++;
  }
  return semicolons > commas ? ";" : ",";
}

/**
 * Parser CSV (RFC 4180): aspas duplas, `""` como aspas literal, separadores e
 * quebras de linha dentro de campos citados, CRLF/LF/CR. Linhas totalmente
 * vazias são ignoradas. O cabeçalho é o primeiro registo não vazio.
 */
export function parseCsvText(text: string): ParsedCsv {
  const clean = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (!clean.trim()) throw new CsvImportError("O ficheiro CSV está vazio.", "format");
  const delimiter = detectDelimiter(clean);
  const records: ParsedCsvRecord[] = [];
  let cells: string[] = [];
  let field = "";
  let inQuotes = false;
  let line = 1;
  let recordStartLine = 1;
  let i = 0;

  const pushRecord = () => {
    cells.push(field);
    field = "";
    if (!cells.every((cell) => cell.trim() === "")) {
      records.push({ line: recordStartLine, cells });
    }
    cells = [];
  };

  while (i < clean.length) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      if (ch === "\r") {
        field += ch;
        if (clean[i + 1] === "\n") {
          field += "\n";
          i += 2;
        } else {
          i++;
        }
        line++;
        continue;
      }
      if (ch === "\n") {
        line++;
        field += ch;
        i++;
        continue;
      }
      field += ch;
      i++;
      continue;
    }

    if (ch === '"') {
      if (field.length === 0) {
        inQuotes = true;
        i++;
        continue;
      }
      throw new CsvImportError(
        `Aspas inválidas na linha ${line}. Use aspas duplas apenas no início de um campo.`,
        "format"
      );
    }
    if (ch === delimiter) {
      cells.push(field);
      field = "";
      i++;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && clean[i + 1] === "\n") i += 2;
      else i++;
      pushRecord();
      line++;
      recordStartLine = line;
      continue;
    }
    field += ch;
    i++;
  }

  if (inQuotes) {
    throw new CsvImportError(
      `Aspas não fechadas a partir da linha ${recordStartLine}.`,
      "format"
    );
  }
  if (field.length > 0 || cells.length > 0) pushRecord();

  if (records.length === 0) throw new CsvImportError("O ficheiro CSV está vazio.", "format");

  const headerCells = records[0].cells.map((cell) => cell.trim());
  if (headerCells.length > MAX_COLUMNS) {
    throw new CsvImportError(
      `O ficheiro tem demasiadas colunas (máximo ${MAX_COLUMNS}).`,
      "format"
    );
  }
  const dataRecords = records.slice(1);
  if (dataRecords.length === 0) {
    throw new CsvImportError("O ficheiro CSV não tem linhas de dados.", "format");
  }
  if (dataRecords.length > MAX_IMPORT_ROWS) {
    throw new CsvImportError(
      `O ficheiro tem ${dataRecords.length} linhas de dados; o máximo é ${MAX_IMPORT_ROWS}.`,
      "format"
    );
  }

  const warnings: string[] = [];
  const extraCells = dataRecords.filter((record) =>
    record.cells.slice(headerCells.length).some((cell) => cell.trim() !== "")
  ).length;
  if (extraCells > 0) {
    warnings.push(
      `${extraCells} linha(s) têm colunas adicionais além do cabeçalho; essas colunas foram ignoradas.`
    );
  }

  return { delimiter, headers: headerCells, records: dataRecords, warnings };
}

/** Converte o mapeamento recebido (JSON) num objeto validado. */
export function parseMappingInput(value: unknown): ImportMapping | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) {
    throw new CsvImportError("Campo mapping inválido (objeto esperado).", "format");
  }
  const input = value as Record<string, unknown>;
  const out: ImportMapping = {};
  for (const key of Object.keys(input)) {
    if (!(IMPORT_FIELDS as readonly string[]).includes(key)) {
      throw new CsvImportError(`Campo de mapeamento desconhecido: ${key}.`, "format");
    }
    const raw = input[key];
    if (raw === null || raw === undefined) {
      out[key as ImportField] = null;
    } else if (typeof raw === "number") {
      if (!Number.isInteger(raw) || raw < 0) {
        throw new CsvImportError(`Mapeamento inválido para ${key} (índice inteiro esperado).`, "format");
      }
      out[key as ImportField] = raw;
    } else if (typeof raw === "string") {
      out[key as ImportField] = raw;
    } else {
      throw new CsvImportError(`Mapeamento inválido para ${key}.`, "format");
    }
  }
  return out;
}

function describeHeaderMismatch(field: ImportField): string {
  return `${FIELD_LABELS[field]} (${field})`;
}

/**
 * Resolve as colunas do CSV para os campos da importação. Se `mappingInput`
 * for indicado, prevalece sobre a deteção automática (por cabeçalhos e
 * aliases); colunas desconhecidas são ignoradas.
 */
export function resolveColumns(headers: string[], mappingInput?: ImportMapping): ResolvedColumns {
  const safeMapping = parseMappingInput(mappingInput);
  const normalizedHeaders = headers.map((header) => normalizeHeaderKey(header));
  const mapping: ResolvedMapping = {
    full_name: null,
    email: null,
    external_ref: null,
    projects: null,
  };
  const claimed = new Map<number, ImportField>();
  const warnings: string[] = [];

  const claim = (field: ImportField, index: number) => {
    if (!Number.isInteger(index) || index < 0 || index >= headers.length) {
      throw new CsvImportError(
        `Mapeamento inválido para ${field}: a coluna ${index} não existe.`,
        "format"
      );
    }
    const existing = claimed.get(index);
    if (existing && existing !== field) {
      throw new CsvImportError(
        `A coluna ${index + 1} ("${headers[index]}") não pode ser usada em ${existing} e ${field}.`,
        "format"
      );
    }
    claimed.set(index, field);
    mapping[field] = index;
  };

  const resolveExplicit = (field: ImportField, raw: number | string): number => {
    if (typeof raw === "number") return raw;
    const wanted = raw.trim();
    if (!wanted) {
      throw new CsvImportError(`Mapeamento inválido para ${field}: coluna vazia.`, "format");
    }
    const wantedKey = normalizeHeaderKey(wanted);
    const matches: number[] = [];
    normalizedHeaders.forEach((key, index) => {
      if (key === wantedKey) matches.push(index);
    });
    if (matches.length === 0) {
      throw new CsvImportError(
        `Coluna "${wanted}" não encontrada para ${describeHeaderMismatch(field)}.`,
        "format"
      );
    }
    if (matches.length > 1) {
      throw new CsvImportError(
        `Coluna "${wanted}" ambígua (índices ${matches.map((i) => i + 1).join(", ")}); usa o índice.`,
        "format"
      );
    }
    return matches[0];
  };

  for (const field of IMPORT_FIELDS) {
    const provided = safeMapping && Object.prototype.hasOwnProperty.call(safeMapping, field);
    if (provided) {
      const raw = safeMapping![field];
      if (raw === null || raw === undefined || (typeof raw === "string" && !raw.trim())) {
        mapping[field] = null;
      } else {
        claim(field, resolveExplicit(field, raw));
      }
      continue;
    }

    // Deteção automática: primeira coluna cujo cabeçalho normalizado é alias.
    let foundIndex = -1;
    for (let index = 0; index < headers.length; index++) {
      if (claimed.has(index)) continue;
      if (!NORMALIZED_ALIASES[field].has(normalizedHeaders[index])) continue;
      if (foundIndex === -1) foundIndex = index;
    }
    if (foundIndex >= 0) {
      claim(field, foundIndex);
    }
  }

  // Avisos para cabeçalhos duplicados/ignorados.
  const reportedDuplicates = new Set<string>();
  for (let index = 0; index < headers.length; index++) {
    if (claimed.has(index)) continue;
    const key = normalizedHeaders[index];
    if (!key) continue;
    if (!reportedDuplicates.has(key)) {
      const previous = normalizedHeaders.findIndex((candidate) => candidate === key);
      if (previous !== -1 && previous < index) {
        reportedDuplicates.add(key);
        warnings.push(
          `Coluna duplicada ignorada: "${headers[index]}" (índice ${index + 1}).`
        );
      }
    }
  }

  const missing = REQUIRED_IMPORT_FIELDS.filter((field) => mapping[field] === null);
  if (missing.length > 0) {
    throw new CsvImportError(
      `Faltam colunas obrigatórias: ${missing
        .map((field) => `${field} (${FIELD_LABELS[field]})`)
        .join(", ")}. Cabeçalhos aceites: full_name, email, external_ref e, opcionalmente, projects.`,
      "format"
    );
  }

  // `role` é explicitamente não importável.
  const roleIndex = normalizedHeaders.findIndex((key) => ROLE_HEADER_KEYS.has(key));
  if (roleIndex !== -1 && !claimed.has(roleIndex)) {
    warnings.push(
      `A coluna "${headers[roleIndex]}" (role) foi ignorada: a importação cria apenas contas worker.`
    );
  }

  if (mapping.projects === null) {
    warnings.push(
      "Coluna projects não mapeada: as contas serão criadas sem obras associadas."
    );
  }

  const columns: ImportColumnInfo[] = headers.map((header, index) => {
    const field = claimed.get(index) ?? null;
    if (field) {
      return { index, header, field, ignored_reason: null };
    }
    const key = normalizedHeaders[index];
    let reason = "Coluna desconhecida (ignorada).";
    if (!key) reason = "Coluna sem nome (ignorada).";
    else if (ROLE_HEADER_KEYS.has(key)) {
      reason = "A importação cria apenas contas worker (role não é importável).";
    } else if (
      IMPORT_FIELDS.some((candidate) => NORMALIZED_ALIASES[candidate].has(key))
    ) {
      reason = "Coluna duplicada de um campo já mapeado (ignorada).";
    }
    return { index, header, field: null, ignored_reason: reason };
  });

  const ignoredColumns = columns
    .filter((column) => column.field === null && column.header.trim() !== "")
    .map((column) => column.header);
  if (ignoredColumns.length > 0) {
    const shown = ignoredColumns.slice(0, 10).join(", ");
    const suffix = ignoredColumns.length > 10 ? ` e mais ${ignoredColumns.length - 10}` : "";
    warnings.push(`Colunas ignoradas: ${shown}${suffix}.`);
  }

  return { mapping, columns, ignored_columns: ignoredColumns, warnings };
}

export function buildProjectIndex(projects: ProjectReference[]): ProjectIndex {
  const byId = new Map<string, ProjectReference>();
  const byName = new Map<string, ProjectReference[]>();
  for (const project of projects) {
    byId.set(project.id, project);
    const key = normalizeComparable(project.name);
    const list = byName.get(key) ?? [];
    list.push(project);
    byName.set(key, list);
  }
  return { byId, byName };
}

/** Divide a célula `projects` por `|`, ignorando espaços e tokens vazios. */
export function parseProjectsCell(cell: string): string[] {
  return cell
    .split("|")
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

export interface ProjectResolution {
  projectIds: string[];
  projects: ProjectReference[];
  errors: string[];
  warnings: string[];
}

/** Resolve nomes de obras (sem acentos/maiúsculas) ou IDs UUID. */
export function resolveProjectTokens(tokens: string[], index: ProjectIndex): ProjectResolution {
  const projectIds: string[] = [];
  const projects: ProjectReference[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  const seenNames = new Set<string>();

  if (tokens.length > MAX_PROJECTS_PER_ROW) {
    return {
      projectIds: [],
      projects: [],
      errors: [`Demasiadas obras na linha (máximo ${MAX_PROJECTS_PER_ROW}).`],
      warnings: [],
    };
  }

  for (const token of tokens) {
    let found: ProjectReference | undefined;
    if (UUID_RE.test(token)) {
      found = index.byId.get(token);
    }
    if (!found) {
      const key = normalizeComparable(token);
      const matches = index.byName.get(key) ?? [];
      if (matches.length === 1) {
        found = matches[0];
      } else if (matches.length > 1) {
        errors.push(
          `Obra ambígua: "${token}" corresponde a ${matches.length} obras; use o ID da obra.`
        );
        continue;
      }
    }
    if (!found) {
      errors.push(`Obra não encontrada: "${token}".`);
      continue;
    }
    if (seenNames.has(found.id)) {
      warnings.push(`Obra repetida ignorada: "${found.name}".`);
      continue;
    }
    seenNames.add(found.id);
    projectIds.push(found.id);
    projects.push({ id: found.id, name: found.name, number: found.number ?? null });
  }

  return { projectIds, projects, errors, warnings };
}

export interface NormalizedRowFields {
  full_name: string;
  email: string;
  external_ref: string;
  projects_raw: string[];
  projects: ProjectReference[];
  project_ids: string[];
  errors: string[];
  warnings: string[];
}

function cellAt(cells: string[], index: number | null): string {
  if (index === null || index < 0 || index >= cells.length) return "";
  return cells[index] ?? "";
}

/**
 * Valida os campos de uma linha: nome, email, external_ref, obras e conflitos
 * com a BD. Não verifica duplicados dentro do ficheiro (é feito na análise
 * global, que precisa de ver todas as linhas).
 */
export function validateRowFields(
  cells: string[],
  mapping: ResolvedMapping,
  context: RowValidationContext
): NormalizedRowFields {
  const errors: string[] = [];
  const warnings: string[] = [];

  const fullName = cellAt(cells, mapping.full_name).replace(/\s+/g, " ").trim();
  if (!fullName) {
    errors.push("Nome obrigatório.");
  } else if (fullName.length > MAX_NAME_LENGTH) {
    errors.push(`Nome excede ${MAX_NAME_LENGTH} caracteres.`);
  } else if (CONTROL_RE.test(fullName)) {
    errors.push("Nome contém caracteres inválidos.");
  }

  const emailRaw = cellAt(cells, mapping.email).trim();
  const email = emailRaw.toLowerCase();
  if (!email) {
    errors.push("Email obrigatório.");
  } else if (email.length > MAX_EMAIL_LENGTH) {
    errors.push(`Email excede ${MAX_EMAIL_LENGTH} caracteres.`);
  } else if (!isValidImportEmail(email)) {
    errors.push(`Email inválido: "${emailRaw.slice(0, 80)}".`);
  }

  const externalRef = cellAt(cells, mapping.external_ref).trim();
  if (!externalRef) {
    errors.push("external_ref obrigatório.");
  } else if (externalRef.length > MAX_EXTERNAL_REF_LENGTH) {
    errors.push(`external_ref excede ${MAX_EXTERNAL_REF_LENGTH} caracteres.`);
  } else if (CONTROL_RE.test(externalRef)) {
    errors.push("external_ref contém caracteres inválidos.");
  }

  const projectsCell = cellAt(cells, mapping.projects).trim();
  let parsedProjects: ProjectResolution = { projectIds: [], projects: [], errors: [], warnings: [] };
  if (mapping.projects !== null && projectsCell) {
    if (projectsCell.length > MAX_PROJECTS_CELL_LENGTH) {
      errors.push(`Campo projects excede ${MAX_PROJECTS_CELL_LENGTH} caracteres.`);
    } else {
      const tokens = parseProjectsCell(projectsCell);
      parsedProjects = resolveProjectTokens(tokens, context.projects);
      errors.push(...parsedProjects.errors);
      warnings.push(...parsedProjects.warnings);
    }
  }

  // Conflitos com a BD (nunca sobrescrever; a linha fica erro individual).
  if (externalRef && !CONTROL_RE.test(externalRef)) {
    if (context.existingExternalRefs.has(externalRef.toLowerCase())) {
      errors.push("O external_ref já está associado a outro perfil.");
    }
  }
  if (email && isValidImportEmail(email)) {
    if (context.existingEmails.has(email)) {
      errors.push("Já existe um utilizador com este email.");
    }
  }

  return {
    full_name: fullName,
    email,
    external_ref: externalRef,
    projects_raw: parseProjectsCell(projectsCell),
    projects: parsedProjects.projects,
    project_ids: parsedProjects.projectIds,
    errors,
    warnings,
  };
}

/** Template CSV (apenas cabeçalho; BOM para Excel). */
export function buildTemplateCsv(): string {
  return `\uFEFFfull_name,email,external_ref,projects\r\n`;
}
