/**
 * Helpers da API REST v1 (modo local): autenticacao por API key com rate
 * limit, leitura segura do corpo JSON e cabecalhos comuns.
 *
 * Erros sao lancados como BackendError e mapeados pelas rotas com
 * `toHttpError` (401/403/429/400/404/409/500, sem detalhes internos).
 */
import { getBackend } from "@/lib/backend";
import { getClientIpFromHeaders } from "@/lib/client-ip";
import {
  API_V1_ADMIN_KEY_RATE_LIMIT,
  API_V1_RATE_LIMIT,
  enforceApiIpRateLimit,
  enforceApiKeyRateLimit,
  extractBearerToken,
} from "@/lib/api-key-rate-limit";
import type { Actor } from "@/lib/backend/authz";
import {
  ForbiddenError,
  UnauthenticatedError,
  ValidationError,
} from "@/lib/backend/errors";

export { API_V1_ADMIN_KEY_RATE_LIMIT, API_V1_RATE_LIMIT };

export type ApiKeyActor = Extract<Actor, { kind: "apiKey" }>;

export const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}

export function requestIp(request: Request): string {
  return getClientIpFromHeaders(request.headers);
}

/**
 * Autentica `Authorization: Bearer <API key>` com rate limit (v10.13):
 * - chave `admin`: 600 pedidos/minuto por id da chave;
 * - chave `read`: 60 pedidos/minuto por IP;
 * - pedidos sem chave/invalidos/revogados: 60 pedidos/minuto por IP.
 * Com `admin: true`, exige role `admin` (chave `read` recebe 403).
 */
export async function authenticateApiV1(
  request: Request,
  options: { admin?: boolean } = {}
): Promise<ApiKeyActor> {
  const ip = requestIp(request);
  const rawKey = extractBearerToken(request);
  if (!rawKey) {
    enforceApiIpRateLimit(ip);
    throw new UnauthenticatedError("Não autorizado.");
  }

  const actor = await getBackend().authenticateApiKey(rawKey);
  if (!actor || actor.kind !== "apiKey") {
    enforceApiIpRateLimit(ip);
    throw new UnauthenticatedError("Não autorizado.");
  }
  enforceApiKeyRateLimit(actor, ip);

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
