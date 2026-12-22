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

const LOGO_HOST_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
const PRIVATE_HOST_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home", ".arpa"];

/**
 * `logo_url` é renderizado com `next/image`. Para evitar open redirect/SSRF e
 * URLs que o otimizador do Next não aceita (o `remotePatterns` só permite
 * `https://`), aceitam-se apenas:
 * - caminhos locais seguros (`/...`, sem `//`, sem `\`, sem `..`, sem
 *   espaços/controlo; `/api/` apenas sob `/api/storage/`);
 * - URLs `https://` absolutos com hostname público (sem userinfo, sem IP
 *   literal, sem `localhost`/`.local`/`.internal` etc.; o mesmo domínio é
 *   servido pelo proxy de imagens do Next).
 * Rejeita `http://`, `javascript:`, `data:`, `ftp:`, `//host`, `/\host`,
 * hosts privados/locais e credenciais no URL. Vazio/null limpa o valor.
 */
export function optionalLogoUrl(value: unknown, field = "logo_url"): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new ValidationError(`Campo ${field} inválido (URL esperada).`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > 2048) throw new ValidationError(`Campo ${field} excede 2048 caracteres.`);
  if (/[\u0000-\u001f\u007f\s\\]/.test(trimmed)) {
    throw new ValidationError(`Campo ${field} inválido (sem espaços, barras invertidas nem carateres de controlo).`);
  }
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//")) {
      throw new ValidationError(`Campo ${field} inválido (URL https pública ou caminho local seguro esperado).`);
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(trimmed);
    } catch {
      throw new ValidationError(`Campo ${field} inválido (caminho local mal codificado).`);
    }
    if (
      decoded.startsWith("//") ||
      decoded.includes("\\") ||
      decoded.split("/").some((segment) => segment === "..")
    ) {
      throw new ValidationError(`Campo ${field} inválido (caminho local inseguro).`);
    }
    if (decoded.startsWith("/api/") && !decoded.startsWith("/api/storage/")) {
      throw new ValidationError(`Campo ${field} inválido (caminho local deve ser estático ou /api/storage/...).`);
    }
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError(`Campo ${field} inválido (URL https pública ou caminho local seguro esperado).`);
  }
  if (parsed.protocol !== "https:") {
    throw new ValidationError(`Campo ${field} inválido (apenas https:// ou caminho local).`);
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError(`Campo ${field} inválido (credenciais no URL não são permitidas).`);
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    !hostname ||
    hostname.endsWith(".") ||
    hostname.startsWith("[") ||
    hostname.includes(":") ||
    hostname === "localhost" ||
    /^[\d.]+$/.test(hostname) ||
    PRIVATE_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix)) ||
    !LOGO_HOST_RE.test(hostname)
  ) {
    throw new ValidationError(`Campo ${field} inválido (hostname público esperado).`);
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
