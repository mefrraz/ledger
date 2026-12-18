/**
 * Guardas de página (Server Components): redirecionam em vez de lançar.
 * Usam requireUser/requireRole e mapeiam erros para redirects de UI.
 * Não importar em componentes client (usa next/navigation e sessão Node).
 */
import { redirect } from "next/navigation";
import { requireRole, requireUser } from "./session";
import type { AuthUser } from "./service";
import { ForbiddenError, UnauthenticatedError } from "@/lib/backend/errors";
import { isAdminRole, type Actor } from "@/lib/backend/authz";

/** Exige admin ou RH; sem sessão -> /auth/login; worker -> /worker/dashboard. */
export async function requireAdminPage(): Promise<AuthUser> {
  try {
    return await requireRole("admin", "hr");
  } catch (error) {
    if (error instanceof UnauthenticatedError) redirect("/auth/login");
    if (error instanceof ForbiddenError) redirect("/worker/dashboard");
    throw error;
  }
}

/** Exige sessão de trabalhador; sem sessão -> /auth/login; admin/RH -> /hr. */
export async function requireWorkerPage(): Promise<AuthUser> {
  try {
    const user = await requireUser();
    if (isAdminRole(user.role)) redirect("/hr");
    return user;
  } catch (error) {
    if (error instanceof UnauthenticatedError) redirect("/auth/login");
    throw error;
  }
}

/** Converte o AuthUser no Actor da camada de backend. */
export function actorFromAuthUser(user: AuthUser): Extract<Actor, { kind: "user" }> {
  return { kind: "user", userId: user.id, role: user.role, email: user.email, fullName: user.fullName };
}
