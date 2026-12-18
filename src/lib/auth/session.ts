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
import { checkRateLimit } from "@/lib/rate-limit";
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

/** Autentica API key via `Authorization: Bearer <key>` (com rate limit por IP). */
export async function getApiKeyActor(request: Request): Promise<Actor | null> {
  const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "unknown";
  const rl = checkRateLimit(`api:${ip}`, 60, 60_000);
  if (!rl.allowed) return null;

  const authHeader = request.headers.get("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const rawKey = authHeader.slice(7).trim();
  if (!rawKey) return null;
  assertLocalBackend();
  return getBackend().authenticateApiKey(rawKey);
}

/** Ator do pedido: API key (Bearer) ou sessão de utilizador. */
export async function getRequestActor(request: Request): Promise<Actor | null> {
  const apiActor = await getApiKeyActor(request);
  if (apiActor) return apiActor;
  return getSessionActor();
}

export { auth };
export type { AuthUser };
