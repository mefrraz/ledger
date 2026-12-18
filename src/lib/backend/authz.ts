/**
 * Regras de autorização do modo local (equivalente às RLS do Supabase).
 *
 * Matriz resumida:
 * - worker: apenas os seus dados (perfil, folhas, entradas, atribuições,
 *   rubricas próprias) + leitura das obras/clientes que lhe estão atribuídos.
 * - hr/admin: tudo no domínio (equivalente a is_admin() no Supabase).
 * - API key: `read` lê tudo no domínio; `admin` escreve no domínio (equivalente
 *   às ferramentas de escrita do MCP atual). Gestão de utilizadores/convites/
 *   API keys exige user hr/admin ou API key admin, conforme indicado.
 * - system: operações internas (cron, auth) sem restrições de domínio.
 */
import type { ApiKeyRole, UserRole } from "@/lib/types";
import {
  ForbiddenError,
  UnauthenticatedError,
  ValidationError,
} from "./errors";

export type Actor =
  | {
      kind: "user";
      userId: string;
      role: UserRole;
      email?: string;
      fullName?: string;
    }
  | {
      kind: "apiKey";
      role: ApiKeyRole;
      keyId?: string;
      clientName?: string;
    }
  | { kind: "system" };

export const SYSTEM_ACTOR: Actor = { kind: "system" };

/** Roles que a UI/RLS tratam como administração (is_admin()). */
export function isAdminRole(role: string | null | undefined): boolean {
  return role === "admin" || role === "hr";
}

export function isUserActor(actor: Actor): actor is Extract<Actor, { kind: "user" }> {
  return actor.kind === "user";
}

export function isApiKeyActor(actor: Actor): actor is Extract<Actor, { kind: "apiKey" }> {
  return actor.kind === "apiKey";
}

export function isSystemActor(actor: Actor): boolean {
  return actor.kind === "system";
}

/** Exige um utilizador autenticado (sessão). */
export function requireUserActor(actor: Actor | null | undefined): Extract<Actor, { kind: "user" }> {
  if (!actor) throw new UnauthenticatedError();
  if (actor.kind !== "user") throw new ForbiddenError("Esta operação exige sessão de utilizador.");
  return actor;
}

/** Exige hr/admin (ou system; API key apenas se `allowApiKeyAdmin`). */
export function requireAdmin(
  actor: Actor | null | undefined,
  options: { allowApiKeyAdmin?: boolean; allowSystem?: boolean } = {}
): Actor {
  if (!actor) throw new UnauthenticatedError();
  if (actor.kind === "system") {
    if (options.allowSystem === false) throw new ForbiddenError();
    return actor;
  }
  if (actor.kind === "user") {
    if (!isAdminRole(actor.role)) throw new ForbiddenError("Apenas administradores/RH.");
    return actor;
  }
  if (actor.role === "admin" && options.allowApiKeyAdmin !== false) return actor;
  throw new ForbiddenError("Permissão insuficiente.");
}

/** Exige permissão de escrita no domínio (hr/admin, API key admin, system). */
export function requireWrite(actor: Actor | null | undefined): Actor {
  if (!actor) throw new UnauthenticatedError();
  if (actor.kind === "system") return actor;
  if (actor.kind === "user") {
    if (!isAdminRole(actor.role)) throw new ForbiddenError("Apenas administradores/RH.");
    return actor;
  }
  if (actor.role !== "admin") throw new ForbiddenError("API key sem permissão de escrita.");
  return actor;
}

/** Exige permissão de leitura (qualquer ator autenticado; worker fica limitado aos seus dados). */
export function requireRead(actor: Actor | null | undefined): Actor {
  if (!actor) throw new UnauthenticatedError();
  return actor;
}

/** Exige hr/admin de utilizador (não aceita API keys); system permitido se indicado. */
export function requireAdminUser(
  actor: Actor | null | undefined,
  options: { allowSystem?: boolean; allowApiKeyAdmin?: boolean } = {}
): Actor {
  if (!actor) throw new UnauthenticatedError();
  if (actor.kind === "user") {
    if (!isAdminRole(actor.role)) throw new ForbiddenError("Apenas administradores/RH.");
    return actor;
  }
  if (actor.kind === "system") {
    if (options.allowSystem === false) throw new ForbiddenError();
    return actor;
  }
  if (options.allowApiKeyAdmin && actor.role === "admin") return actor;
  throw new ForbiddenError("Permissão insuficiente.");
}

/**
 * Verifica se o ator pode aceder a dados de um trabalhador (worker_id).
 * Worker só o próprio; hr/admin/api key/system tudo.
 */
export function canAccessWorker(actor: Actor, workerId: string): boolean {
  if (actor.kind === "system") return true;
  if (actor.kind === "apiKey") return true;
  return isAdminRole(actor.role) || actor.userId === workerId;
}

export function assertCanAccessWorker(actor: Actor, workerId: string): void {
  if (!canAccessWorker(actor, workerId)) {
    throw new ForbiddenError("Sem acesso aos dados deste trabalhador.");
  }
}

/**
 * Worker só pode operar sobre o próprio id; admin/hr/apiKey/system qualquer.
 * Sem ator -> não autenticado.
 */
export function assertWorkerSelfOrAdmin(actor: Actor, workerId: string): void {
  if (actor.kind === "system" || actor.kind === "apiKey") return;
  if (actor.kind === "user" && (isAdminRole(actor.role) || actor.userId === workerId)) return;
  throw new ForbiddenError("Sem acesso aos dados deste trabalhador.");
}

export function assertAdminRole(actor: Actor): void {
  requireAdmin(actor, { allowApiKeyAdmin: false, allowSystem: true });
}

export function validateUuid(value: unknown, field = "id"): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new ValidationError(`Campo ${field} inválido (UUID esperado).`);
  }
  return value;
}

export function validateDateString(value: unknown, field = "data"): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new ValidationError(`Campo ${field} inválido (formato YYYY-MM-DD).`);
  }
  const parsed = new Date(value + "T00:00:00Z");
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) {
    throw new ValidationError(`Campo ${field} inválido (data inexistente).`);
  }
  return value;
}
