/**
 * Helpers da API REST v1 (modo local): autenticacao por API key com rate
 * limit, leitura segura do corpo JSON e cabecalhos comuns.
 *
 * Erros sao lancados como BackendError e mapeados pelas rotas com
 * `toHttpError` (401/403/429/400/404/409/500, sem detalhes internos).
 */
import { checkRateLimit } from "@/lib/rate-limit";
import { getBackend } from "@/lib/backend";
import type { Actor } from "@/lib/backend/authz";
import {
  ForbiddenError,
  RateLimitError,
  UnauthenticatedError,
  ValidationError,
} from "@/lib/backend/errors";

export const API_V1_RATE_LIMIT = { max: 60, windowMs: 60_000 } as const;

export type ApiKeyActor = Extract<Actor, { kind: "apiKey" }>;

export const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function requestIp(request: Request): string {
  return (
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    "unknown"
  );
}

/**
 * Autentica `Authorization: Bearer <API key>` com rate limit por IP
 * (60 pedidos/minuto). Com `admin: true`, exige role `admin` (chave `read`
 * recebe 403).
 */
export async function authenticateApiV1(
  request: Request,
  options: { admin?: boolean } = {}
): Promise<ApiKeyActor> {
  const ip = requestIp(request);
  const rl = checkRateLimit(`api:${ip}`, API_V1_RATE_LIMIT.max, API_V1_RATE_LIMIT.windowMs);
  if (!rl.allowed) {
    throw new RateLimitError(Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000)));
  }

  const header = request.headers.get("authorization")?.trim() || "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match || !match[1].trim()) throw new UnauthenticatedError("Não autorizado.");

  const actor = await getBackend().authenticateApiKey(match[1].trim());
  if (!actor || actor.kind !== "apiKey") throw new UnauthenticatedError("Não autorizado.");

  if (options.admin && actor.role !== "admin") {
    throw new ForbiddenError("Permissão insuficiente: requer chave API admin.");
  }
  return actor;
}

/** Le o corpo JSON e exige um objeto (nao array). */
export async function readJsonObject(request: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new ValidationError("JSON inválido.");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new ValidationError("Corpo JSON inválido (objeto esperado).");
  }
  return body as Record<string, unknown>;
}

/** Le o corpo JSON de forma tolerante (usado em DELETE, onde o corpo e opcional). */
export async function readOptionalJsonObject(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text.trim()) return {};
  try {
    const body = JSON.parse(text) as unknown;
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // cai no erro abaixo
  }
  throw new ValidationError("JSON inválido.");
}
