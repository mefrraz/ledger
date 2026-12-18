/**
 * Rate limiting de autenticação (em memória, por processo).
 * Adequado a instância única (modo local/self-host). Em múltiplas réplicas,
 * cada réplica tem o seu contador; para produção multi-instância usar um
 * armazenamento partilhado (ex.: Redis) ou rate limit no proxy.
 */
import { checkRateLimit, resetRateLimits } from "@/lib/rate-limit";
import { RateLimitError } from "@/lib/backend/errors";

export interface RateLimitRule {
  max: number;
  windowMs: number;
}

export const AUTH_RATE_LIMITS = {
  /** Login por IP+email: 10 tentativas / 5 min. */
  loginAccount: { max: 10, windowMs: 5 * 60_000 },
  /** Login por IP: 50 tentativas / 5 min (evita password spraying). */
  loginIp: { max: 50, windowMs: 5 * 60_000 },
  /** Pedido de reset por email: 5 / 15 min. */
  passwordResetAccount: { max: 5, windowMs: 15 * 60_000 },
  /** Pedido de reset por IP: 20 / 15 min. */
  passwordResetIp: { max: 20, windowMs: 15 * 60_000 },
  /** Definição/reset de password com token: 10 / 10 min por IP. */
  setPassword: { max: 10, windowMs: 10 * 60_000 },
  /** Registo com convite: 10 / 30 min por IP. */
  register: { max: 10, windowMs: 30 * 60_000 },
} as const satisfies Record<string, RateLimitRule>;

export type AuthRateLimitKind = keyof typeof AUTH_RATE_LIMITS;

export function checkAuthRateLimit(
  kind: AuthRateLimitKind,
  key: string
): { allowed: boolean; retryAfterSeconds: number } {
  const rule = AUTH_RATE_LIMITS[kind];
  const result = checkRateLimit(`auth:${kind}:${key}`, rule.max, rule.windowMs);
  return {
    allowed: result.allowed,
    retryAfterSeconds: Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000)),
  };
}

/** Lança RateLimitError (429) se o limite foi excedido. */
export function enforceAuthRateLimit(kind: AuthRateLimitKind, key: string): void {
  const result = checkAuthRateLimit(kind, key);
  if (!result.allowed) {
    throw new RateLimitError(
      result.retryAfterSeconds,
      "Demasiadas tentativas. Tente novamente mais tarde."
    );
  }
}

/** Limpa contadores (testes). */
export function clearAuthRateLimits(): void {
  resetRateLimits();
}
