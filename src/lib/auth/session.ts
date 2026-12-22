/**
 * Helpers de sessão/autorização para Server Components, Route Handlers e
 * Server Actions (modo local).
 *
 * - `auth()` (reexportado de next-auth) devolve a sessão JWT (já revalidada).
 * - `getCurrentUser()` devolve o utilizador atual (AuthUser) ou null.
 * - `requireUser()` garante sessão (401).
 * - `requireRole(...roles)` garante role (403).
 */
import { auth } from "./next-auth";
import { getAuthService, type AuthUser } from "./service";
import type { Actor } from "@/lib/backend/authz";
import { ForbiddenError, NotImplementedError, UnauthenticatedError } from "@/lib/backend/errors";
import { getBackend } from "@/lib/backend";
import { getConfig } from "@/lib/config";
import { getClientIpFromHeaders } from "@/lib/client-ip";
import {
  enforceApiIpRateLimit,
  enforceApiKeyRateLimit,
  extractBearerToken,
} from "@/lib/api-key-rate-limit";
import type { UserRole } from "@/lib/types";

function assertLocalBackend(): void {
  const config = getConfig();
  if (config.dataBackend !== "local") {
    throw new NotImplementedError(
      "Os helpers de sessão local só estão disponíveis com DATA_BACKEND=local. Com DATA_BACKEND=supabase usa o cliente Supabase até à migração das páginas."
    );
  }
}

export async function getCurrentUser(): Promise<AuthUser | null> {
  const session = await auth();
  const id = (session?.user as { id?: string } | undefined)?.id;
  if (!id) return null;
  assertLocalBackend();
  return getAuthService().getAuthUserById(id);
}

export async function requireUser(): Promise<AuthUser> {
  const user = await getCurrentUser();
  if (!user) throw new UnauthenticatedError();
  return user;
}

export async function requireRole(...roles: UserRole[]): Promise<AuthUser> {
  const user = await requireUser();
  if (!roles.includes(user.role)) {
    throw new ForbiddenError("Permissão insuficiente.");
  }
  return user;
}

/** Ator para a camada de backend a partir da sessão atual. */
export async function getSessionActor(): Promise<Actor | null> {
  const user = await getCurrentUser();
  if (!user) return null;
  return {
    kind: "user",
    userId: user.id,
    role: user.role,
    email: user.email,
    fullName: user.fullName,
  };
}

export async function requireActor(): Promise<Actor> {
  const actor = await getSessionActor();
  if (!actor) throw new UnauthenticatedError();
  return actor;
}

/**
 * Autentica API key via `Authorization: Bearer <key>` com o mesmo rate limit
 * da API v1 (v10.13): admin 600/min por id da chave; read e pedidos sem chave
 * valida 60/min por IP. Lanca `RateLimitError` (429) quando o limite e excedido.
 */
export async function getApiKeyActor(request: Request): Promise<Actor | null> {
  const ip = getClientIpFromHeaders(request.headers);
  const rawKey = extractBearerToken(request);
  if (!rawKey) {
    enforceApiIpRateLimit(ip);
    return null;
  }
  assertLocalBackend();
  const actor = await getBackend().authenticateApiKey(rawKey);
  if (!actor || actor.kind !== "apiKey") {
    enforceApiIpRateLimit(ip);
    return null;
  }
  enforceApiKeyRateLimit(actor, ip);
  return actor;
}

/** Ator do pedido: API key (Bearer) ou sessão de utilizador. */
export async function getRequestActor(request: Request): Promise<Actor | null> {
  const apiActor = await getApiKeyActor(request);
  if (apiActor) return apiActor;
  return getSessionActor();
}

export { auth };
export type { AuthUser };
