/**
 * Leitura segura dos pedidos de importação CSV (UI admin e API v1):
 * - multipart/form-data (campo `file`, usado pela UI) ou JSON (`csv`, usado
 *   pela API v1);
 * - limite de 2 MB para o CSV e de 6 MB para o corpo do pedido;
 * - `dry_run` (por omissão true) / `commit` / `mode=preview|commit`;
 * - mapeamento opcional (`mapping`).
 */
import {
  CsvImportError,
  MAX_CSV_BYTES,
  parseMappingInput,
  type ImportMapping,
} from "@/lib/csv-import";
import { PayloadTooLargeError, ValidationError } from "@/lib/backend/errors";

export const MAX_IMPORT_REQUEST_BYTES = 6 * 1024 * 1024;

export interface ParsedImportRequest {
  csvBytes: Uint8Array;
  fileName: string | null;
  mapping?: ImportMapping;
  dryRun: boolean;
}

function boolFromInput(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "on"].includes(normalized)) return true;
    if (["false", "0", "no", "off"].includes(normalized)) return false;
  }
  throw new ValidationError(`Campo ${field} inválido (booleano esperado).`);
}

/**
 * Resolve `dry_run` a partir de `dry_run`, `commit` ou `mode`
 * (`preview`/`commit`). Por omissão é pré-visualização (dry-run): confirmar
 * exige `dry_run: false`, `commit: true` ou `mode: "commit"`.
 */
export function resolveDryRunInput(input: {
  dry_run?: unknown;
  commit?: unknown;
  mode?: unknown;
}): boolean {
  let resolved: boolean | undefined;
  const apply = (value: boolean | undefined, label: string) => {
    if (value === undefined) return;
    if (resolved !== undefined && resolved !== value) {
      throw new ValidationError(`Parâmetros dry_run/commit/mode contraditórios (${label}).`);
    }
    resolved = value;
  };
  apply(boolFromInput(input.dry_run, "dry_run"), "dry_run");
  const commit = boolFromInput(input.commit, "commit");
  apply(commit === undefined ? undefined : !commit, "commit");
  if (input.mode !== undefined && input.mode !== null && input.mode !== "") {
    if (typeof input.mode !== "string") {
      throw new ValidationError("Campo mode inválido (preview ou commit).");
    }
    const mode = input.mode.trim().toLowerCase();
    if (mode === "preview" || mode === "dry_run" || mode === "dry-run") apply(true, "mode");
    else if (mode === "commit" || mode === "import") apply(false, "mode");
    else throw new ValidationError('Campo mode inválido (use "preview" ou "commit").');
  }
  return resolved ?? true;
}

function mappingFromValue(value: unknown): ImportMapping | undefined {
  let raw = value;
  if (typeof raw === "string") {
    const text = raw.trim();
    if (!text) return undefined;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new ValidationError("Campo mapping inválido (JSON válido esperado).");
    }
  }
  try {
    return parseMappingInput(raw);
  } catch (error) {
    if (error instanceof CsvImportError) throw new ValidationError(error.message);
    throw error;
  }
}

function sanitizeFileName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const base = value.replace(/[\u0000-\u001f\u007f]/g, " ").split(/[\\/]/).pop() ?? "";
  const trimmed = base.trim();
  return trimmed ? trimmed.slice(0, 200) : null;
}

/** Lê o corpo em texto com limite de bytes (sem confiar apenas no Content-Length). */
export async function readRequestTextLimited(request: Request, maxBytes: number): Promise<string> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new PayloadTooLargeError("Pedido demasiado grande.");
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignorar erro de cancelamento
        }
        throw new PayloadTooLargeError("Pedido demasiado grande.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(merged);
  } catch {
    throw new ValidationError("O pedido não está em UTF-8 válido.");
  }
}

async function parseJsonRequest(request: Request): Promise<ParsedImportRequest> {
  const text = await readRequestTextLimited(request, MAX_IMPORT_REQUEST_BYTES);
  if (!text.trim()) throw new ValidationError("Corpo JSON obrigatório.");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new ValidationError("JSON inválido.");
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ValidationError("Corpo JSON inválido (objeto esperado).");
  }
  const body = raw as Record<string, unknown>;
  if (typeof body.csv !== "string" || body.csv.length === 0) {
    throw new ValidationError("Campo csv obrigatório (texto CSV em UTF-8).");
  }
  const csvBytes = new TextEncoder().encode(body.csv);
  if (csvBytes.byteLength > MAX_CSV_BYTES) {
    throw new PayloadTooLargeError("O ficheiro CSV excede o limite de 2 MB.");
  }
  return {
    csvBytes,
    fileName: sanitizeFileName(body.file_name),
    mapping: mappingFromValue(body.mapping),
    dryRun: resolveDryRunInput({ dry_run: body.dry_run, commit: body.commit, mode: body.mode }),
  };
}

async function parseFormRequest(request: Request): Promise<ParsedImportRequest> {
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number(contentLength) > MAX_IMPORT_REQUEST_BYTES) {
    throw new PayloadTooLargeError("Pedido demasiado grande.");
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new ValidationError("Formulário inválido.");
  }
  const file = form.get("file");
  if (!file || typeof file === "string") {
    throw new ValidationError("Ficheiro CSV obrigatório (campo file).");
  }
  const fileLike = file as File;
  if (typeof fileLike.size === "number" && fileLike.size > MAX_CSV_BYTES) {
    throw new PayloadTooLargeError("O ficheiro CSV excede o limite de 2 MB.");
  }
  if (typeof fileLike.size === "number" && fileLike.size === 0) {
    throw new ValidationError("O ficheiro CSV está vazio.");
  }
  let buffer: ArrayBuffer;
  try {
    buffer = await fileLike.arrayBuffer();
  } catch {
    throw new ValidationError("Não foi possível ler o ficheiro CSV.");
  }
  const csvBytes = new Uint8Array(buffer);
  if (csvBytes.byteLength > MAX_CSV_BYTES) {
    throw new PayloadTooLargeError("O ficheiro CSV excede o limite de 2 MB.");
  }
  if (csvBytes.byteLength === 0) {
    throw new ValidationError("O ficheiro CSV está vazio.");
  }
  return {
    csvBytes,
    fileName: sanitizeFileName(fileLike.name || null),
    mapping: mappingFromValue(form.get("mapping")),
    dryRun: resolveDryRunInput({
      dry_run: form.get("dry_run"),
      commit: form.get("commit"),
      mode: form.get("mode"),
    }),
  };
}

/** Lê um pedido de importação (multipart/form-data da UI ou JSON da API). */
export async function parseImportRequest(request: Request): Promise<ParsedImportRequest> {
  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("multipart/form-data")) {
    return parseFormRequest(request);
  }
  return parseJsonRequest(request);
}

