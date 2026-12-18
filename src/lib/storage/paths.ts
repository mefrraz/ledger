/**
 * Utilitários puros de caminhos/validação para o storage local.
 * Sem I/O nem BD: usados pelo serviço, rotas e testes.
 */
import path from "node:path";
import { ValidationError } from "@/lib/backend/errors";

export const RUBRICA_BUCKET = "rubricas";
export const BRANDING_BUCKET = "branding";
export const RUBRICA_MAX_BYTES = 500 * 1024;

export const RUBRICA_MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
};

export const EXTENSION_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const BRANDING_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Valida um segmento de caminho (sem separadores, sem traversal). */
export function assertSafeSegment(segment: unknown, field = "path"): string {
  if (typeof segment !== "string" || !SAFE_SEGMENT_RE.test(segment)) {
    throw new ValidationError(`Caminho inválido (${field}).`);
  }
  if (segment === "." || segment === "..") throw new ValidationError(`Caminho inválido (${field}).`);
  return segment;
}

/**
 * Normaliza um caminho relativo tipo `a/b/c.png` em segmentos seguros.
 * Rejeita caminhos absolutos, `..`, `\`, NUL, segmentos vazios e caracteres
 * fora de [A-Za-z0-9._-].
 */
export function normalizeStoragePath(relativePath: unknown): string {
  if (typeof relativePath !== "string") throw new ValidationError("Caminho inválido.");
  const raw = relativePath.trim();
  if (!raw) throw new ValidationError("Caminho inválido.");
  if (raw.startsWith("/") || raw.includes("\\") || raw.includes("\0")) {
    throw new ValidationError("Caminho inválido.");
  }
  const parts = raw.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) {
    throw new ValidationError("Caminho inválido.");
  }
  return parts.map((p) => assertSafeSegment(p)).join("/");
}

/**
 * Resolve um caminho relativo dentro de uma raiz e garante que o resultado
 * não escapa da raiz (path traversal). Devolve o caminho absoluto.
 */
export function resolveWithinRoot(root: string, relativePath: string): string {
  const normalized = normalizeStoragePath(relativePath);
  const absoluteRoot = path.resolve(root);
  const resolved = path.resolve(absoluteRoot, ...normalized.split("/"));
  if (resolved !== absoluteRoot && !resolved.startsWith(absoluteRoot + path.sep)) {
    throw new ValidationError("Caminho fora do diretório de armazenamento.");
  }
  return resolved;
}

export function assertBrandingName(name: unknown): string {
  if (typeof name !== "string" || !BRANDING_NAME_RE.test(name)) {
    throw new ValidationError("Nome de ficheiro de marca inválido.");
  }
  if (name === "." || name === "..") throw new ValidationError("Nome de ficheiro de marca inválido.");
  return name;
}

export function extensionForMime(mimeType: string): string {
  const ext = RUBRICA_MIME_EXTENSIONS[mimeType];
  if (!ext) throw new ValidationError("Tipo de ficheiro não permitido (apenas imagens png, jpg, gif, webp, svg).");
  return ext;
}

export function mimeForExtension(ext: string): string {
  return EXTENSION_MIME[ext.toLowerCase()] ?? "application/octet-stream";
}

function startsWithBytes(buf: Uint8Array, bytes: number[]): boolean {
  if (buf.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) if (buf[i] !== bytes[i]) return false;
  return true;
}

/** Confirma que o conteúdo bate com o MIME declarado (sniff básico). */
export function contentMatchesMime(buffer: Uint8Array, mimeType: string): boolean {
  switch (mimeType) {
    case "image/png":
      return startsWithBytes(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/jpeg":
      return startsWithBytes(buffer, [0xff, 0xd8, 0xff]);
    case "image/gif": {
      if (buffer.length < 6) return false;
      const header = Buffer.from(buffer.subarray(0, 6)).toString("ascii");
      return header === "GIF87a" || header === "GIF89a";
    }
    case "image/webp": {
      if (buffer.length < 12) return false;
      const riff = Buffer.from(buffer.subarray(0, 4)).toString("ascii");
      const webp = Buffer.from(buffer.subarray(8, 12)).toString("ascii");
      return riff === "RIFF" && webp === "WEBP";
    }
    case "image/svg+xml": {
      const head = Buffer.from(buffer.subarray(0, Math.min(buffer.length, 1024))).toString("utf8");
      return /<svg[\s>]/i.test(head) || (head.trimStart().startsWith("<?xml") && /<svg[\s>]/i.test(head));
    }
    default:
      return false;
  }
}

export interface ValidatedRubricaFile {
  data: Buffer;
  mimeType: string;
  extension: string;
  size: number;
}

/** Valida tipo, tamanho e assinatura de um ficheiro de rubrica. */
export function validateRubricaFile(input: {
  data: Uint8Array | Buffer;
  mimeType: string;
  maxBytes?: number;
}): ValidatedRubricaFile {
  const maxBytes = input.maxBytes ?? RUBRICA_MAX_BYTES;
  if (!(input.data instanceof Uint8Array)) throw new ValidationError("Ficheiro inválido.");
  const data = Buffer.from(input.data);
  if (data.length === 0) throw new ValidationError("Ficheiro vazio.");
  if (data.length > maxBytes) {
    throw new ValidationError(`Ficheiro demasiado grande (máximo ${Math.round(maxBytes / 1024)} KB).`);
  }
  const mimeType = (input.mimeType || "").split(";")[0].trim().toLowerCase();
  const extension = extensionForMime(mimeType);
  if (!contentMatchesMime(data, mimeType)) {
    throw new ValidationError("O conteúdo do ficheiro não corresponde ao tipo indicado.");
  }
  return { data, mimeType, extension, size: data.length };
}

/** Gera o caminho relativo de uma rubrica: `<ownerId>/<uuid>.<ext>`. */
export function buildRubricaPath(ownerId: string, extension: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(ownerId)) {
    throw new ValidationError("owner_id inválido (UUID esperado).");
  }
  if (!extension || !/^[a-z0-9]{2,5}$/.test(extension)) throw new ValidationError("Extensão inválida.");
  // crypto.randomUUID() sem dependências de Node aqui (puro).
  const random = globalThis.crypto?.randomUUID?.();
  const id = random ?? `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
  return `${ownerId}/${id}.${extension}`;
}

/** Infere MIME pela extensão do nome original (fallback quando o browser não envia `file.type`). */
export function inferMimeFromName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return EXTENSION_MIME[ext] ?? null;
}

/**
 * Extrai o caminho relativo de uma rubrica a partir do URL guardado em
 * `work_entries.signature` (ex.: `/api/storage/rubricas/<owner>/<file>` ou URL
 * absoluto com o mesmo path). Devolve null se não for um URL de rubrica local.
 */
export function extractRubricaPathFromUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let pathname = value.trim();
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      return null;
    }
  }
  const prefix = "/api/storage/rubricas/";
  if (!pathname.startsWith(prefix)) return null;
  const rest = pathname.slice(prefix.length).split("/").filter(Boolean);
  if (rest.length !== 2) return null;
  try {
    const decoded = rest.map((part) => decodeURIComponent(part));
    return normalizeStoragePath(decoded.join("/"));
  } catch {
    return null;
  }
}

export function rubricaUrl(relativePath: string): string {
  const normalized = normalizeStoragePath(relativePath);
  return `/api/storage/rubricas/${normalized.split("/").map(encodeURIComponent).join("/")}`;
}

export function brandingUrl(name: string): string {
  const safe = assertBrandingName(name);
  return `/api/storage/branding/${encodeURIComponent(safe)}`;
}
