/**
 * Política de password do Ledger (v10.7) - módulo puro, seguro para client e
 * servidor (sem dependências nativas).
 *
 * Regras (simples, sem 2FA):
 * - 10 a 128 caracteres;
 * - pelo menos 3 dos 4 tipos: letras minúsculas, letras maiúsculas, números
 *   e símbolos (caracteres não alfanuméricos).
 *
 * Contas existentes não são afetadas (o hash atual continua válido); a
 * política só é aplicada quando a password é criada ou alterada.
 */
export const MIN_PASSWORD_LENGTH = 10;
export const MAX_PASSWORD_LENGTH = 128;
export const PASSWORD_MIN_CLASSES = 3;

export const PASSWORD_POLICY_HINT =
  "Mínimo 10 caracteres, com pelo menos 3 de: minúsculas, maiúsculas, números e símbolos.";

export const PASSWORD_POLICY_RULES = [
  `Entre ${MIN_PASSWORD_LENGTH} e ${MAX_PASSWORD_LENGTH} caracteres.`,
  "Pelo menos 3 destes 4 tipos: letras minúsculas, letras maiúsculas, números e símbolos.",
] as const;

export function passwordClassCount(password: string): number {
  let classes = 0;
  if (/[a-z]/.test(password)) classes += 1;
  if (/[A-Z]/.test(password)) classes += 1;
  if (/[0-9]/.test(password)) classes += 1;
  if (/[^A-Za-z0-9\s]/.test(password)) classes += 1;
  return classes;
}

/**
 * Devolve a mensagem de erro da política ou `null` se a password for válida.
 * Nunca devolve a password na mensagem.
 */
export function passwordPolicyError(password: unknown): string | null {
  if (typeof password !== "string" || password.length === 0) {
    return "A password é obrigatória.";
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `A password deve ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `A password não pode exceder ${MAX_PASSWORD_LENGTH} caracteres.`;
  }
  if (passwordClassCount(password) < PASSWORD_MIN_CLASSES) {
    return `A password deve incluir pelo menos ${PASSWORD_MIN_CLASSES} destes 4 tipos: letras minúsculas, letras maiúsculas, números e símbolos.`;
  }
  return null;
}
