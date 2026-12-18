/**
 * Autenticação por API key para a API v1/MCP (modo local).
 * Wrapper fino sobre `getApiKeyActor` (backend local: SHA-256 em `api_keys`,
 * chaves `ldg_` e legadas `eqx_` válidas pelo hash; rate limit v10.13:
 * `admin` 600/min por id da chave, `read` e pedidos sem chave valida
 * 60/min por IP). O `getApiKeyActor` pode lançar `RateLimitError` (429).
 * O modo cloud legado usa `@/lib/supabase/api-auth`.
 */
import { getApiKeyActor } from "@/lib/auth/session";

export interface ApiKeyAuth {
  role: "read" | "admin";
}

/** Autentica um pedido por API key (Bearer). Devolve o role ou null. */
export async function authenticateApiKey(request: Request): Promise<ApiKeyAuth | null> {
  const actor = await getApiKeyActor(request);
  if (!actor || actor.kind !== "apiKey") return null;
  return { role: actor.role };
}

/** Verifica se o role tem permissão de escrita (admin/RH). */
export function canWrite(role: "read" | "admin"): boolean {
  return role === "admin";
}

/** Código de erro padrão para rate limiting (reutilizável nos routes). */
export const RATE_LIMITED = -32029;
