/**
 * Confirmação de eliminação de contas com `ADMIN_DELETE_PASSWORD`.
 *
 * Regra única para a API REST (`/api/v1/trabalhadores/:id`, `/api/users/:id`)
 * e para as ferramentas MCP (`apagar_trabalhador`,
 * `apagar_trabalhadores_em_massa`): a password é obrigatória, comparada em
 * tempo constante e nunca é registada em logs/auditoria. Sem
 * `ADMIN_DELETE_PASSWORD` configurada, a eliminação é recusada (503).
 */
import crypto from "node:crypto";

export type AdminDeletePasswordCode = "CONFIG" | "VALIDATION" | "FORBIDDEN";

export type AdminDeletePasswordCheck =
  | { ok: true }
  | { ok: false; status: 400 | 403 | 503; code: AdminDeletePasswordCode; message: string };

export function timingSafeEqualText(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/**
 * Valida a password de confirmação. Devolve sempre uma mensagem segura (sem
 * revelar a password esperada nem detalhes internos).
 */
export function checkAdminDeletePassword(
  expected: string | undefined | null,
  candidate: unknown
): AdminDeletePasswordCheck {
  if (!expected) {
    return {
      ok: false,
      status: 503,
      code: "CONFIG",
      message:
        "ADMIN_DELETE_PASSWORD não configurada. Defina-a no ambiente para permitir eliminações.",
    };
  }
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION",
      message: "Password de confirmação obrigatória.",
    };
  }
  if (!timingSafeEqualText(candidate.trim(), expected)) {
    return {
      ok: false,
      status: 403,
      code: "FORBIDDEN",
      message: "Password de confirmação inválida.",
    };
  }
  return { ok: true };
}

