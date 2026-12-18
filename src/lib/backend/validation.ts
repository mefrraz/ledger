import { ValidationError } from "./errors";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;

export function normalizeEmail(value: unknown, field = "email"): string {
  if (typeof value !== "string") throw new ValidationError(`Campo ${field} obrigatório.`);
  const email = value.trim().toLowerCase();
  if (!email || !EMAIL_RE.test(email)) throw new ValidationError(`Campo ${field} inválido.`);
  return email;
}

export function requireString(value: unknown, field: string, options: { max?: number } = {}): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(`Campo ${field} obrigatório.`);
  }
  const trimmed = value.trim();
  if (options.max && trimmed.length > options.max) {
    throw new ValidationError(`Campo ${field} excede ${options.max} caracteres.`);
  }
  return trimmed;
}

export function optionalString(value: unknown, field: string, options: { max?: number } = {}): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ValidationError(`Campo ${field} inválido.`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (options.max && trimmed.length > options.max) {
    throw new ValidationError(`Campo ${field} excede ${options.max} caracteres.`);
  }
  return trimmed;
}

/**
 * Valida `logo_url`: aceita URL `http(s)` absoluto ou caminho local começado
 * por `/` (ex.: `/api/storage/branding/logo.png`); vazio/null limpa o valor.
 * Rejeita `javascript:`, `data:`, `//host` e espaços/carateres de controlo.
 */
export function optionalLogoUrl(value: unknown, field = "logo_url"): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ValidationError(`Campo ${field} inválido (URL esperada).`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 2048) throw new ValidationError(`Campo ${field} excede 2048 caracteres.`);
  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    throw new ValidationError(`Campo ${field} inválido (sem espaços nem carateres de controlo).`);
  }
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//")) {
      throw new ValidationError(`Campo ${field} inválido (URL http(s) ou caminho local esperado).`);
    }
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError(`Campo ${field} inválido (URL http(s) ou caminho local esperado).`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError(`Campo ${field} inválido (URL http(s) ou caminho local esperado).`);
  }
  return trimmed;
}

export function requireUuid(value: unknown, field: string): string {
  if (typeof value !== "string" || !UUID_RE.test(value)) {
    throw new ValidationError(`Campo ${field} inválido (UUID esperado).`);
  }
  return value;
}

export function optionalUuid(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  return requireUuid(value, field);
}

export function requireDate(value: unknown, field: string): string {
  if (typeof value !== "string" || !DATE_RE.test(value)) {
    throw new ValidationError(`Campo ${field} inválido (formato YYYY-MM-DD).`);
  }
  const parsed = new Date(value + "T00:00:00Z");
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new ValidationError(`Campo ${field} inválido (data inexistente).`);
  }
  return value;
}

export function optionalDate(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  return requireDate(value, field);
}

/** Normaliza horas para 'HH:MM:SS' (aceita 'HH:MM' e 'HH:MM:SS'). */
export function optionalTime(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw new ValidationError(`Campo ${field} inválido (hora esperada).`);
  const match = TIME_RE.exec(value.trim());
  if (!match) throw new ValidationError(`Campo ${field} inválido (formato HH:MM).`);
  return `${match[1]}:${match[2]}:${match[3] ?? "00"}`;
}

/** Converte ISO/string/Date em Date; devolve null se vazio. */
export function optionalTimestamp(value: unknown, field: string): Date | null {
  if (value === undefined || value === null || value === "") return null;
  const date = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new ValidationError(`Campo ${field} inválido (data/hora esperada).`);
  return date;
}
