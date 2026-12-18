/**
 * Rate limit da API por API key (modo local).
 *
 * Regras (v10.13):
 * - chave `admin`: 600 pedidos/minuto por **id da chave** (`api_keys.id`);
 *   o contador nao depende do IP, para o bulk administrativo do DSH nao
 *   colidir com o limite de 60/min do IP;
 * - chave `read`: 60 pedidos/minuto por IP (como antes);
 * - pedidos sem chave, com chave invalida ou revogada: 60 por minuto por IP
 *   (protecao contra forca bruta; o limite por IP mantem-se).
 *
 * O contador e em memoria (instancia unica), alinhado com `rate-limit.ts`.
 * Ao exceder devolve `RateLimitError` (429 com `Retry-After`).
 */
import { checkRateLimit } from "@/lib/rate-limit";
import { RateLimitError } from "@/lib/backend/errors";
import type { Actor } from "@/lib/backend/authz";

export const API_V1_RATE_LIMIT = { max: 60, windowMs: 60_000 } as const;
export const API_V1_ADMIN_KEY_RATE_LIMIT = { max: 600, windowMs: 60_000 } as const;

function enforce(key: string, rule: { max: number; windowMs: number }): void {
  const result = checkRateLimit(key, rule.max, rule.windowMs);
  if (!result.allowed) {
    const retryAfterSeconds = Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000));
    throw new RateLimitError(retryAfterSeconds);
  }
}

/** Limite por IP para pedidos sem chave valida (60/min). */
export function enforceApiIpRateLimit(ip: string): void {
  enforce(`api:ip:${ip}`, API_V1_RATE_LIMIT);
}

/**
 * Aplica o limite adequado a uma API key ja autenticada:
 * `admin` por id da chave (600/min); `read` por IP (60/min).
 */
export function enforceApiKeyRateLimit(actor: Extract<Actor, { kind: "apiKey" }>, ip: string): void {
  if (actor.role === "admin") {
    const keyId = actor.keyId ?? actor.clientName ?? "unknown";
    enforce(`api:key:${keyId}`, API_V1_ADMIN_KEY_RATE_LIMIT);
    return;
  }
  enforceApiIpRateLimit(ip);
}

/** Extrai o token `Authorization: Bearer <chave>` sem validar o formato da chave. */
export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization")?.trim() || "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  const token = match?.[1]?.trim();
  return token ? token : null;
}
