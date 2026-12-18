/** Utilitários para inspecionar erros do Postgres/driver pg (inclui wrappers da Drizzle). */
export function getPgErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === "string") return candidate.code;
    current = candidate.cause;
  }
  return undefined;
}

export function getPgConstraint(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current; depth++) {
    const candidate = current as { constraint?: unknown; cause?: unknown };
    if (typeof candidate.constraint === "string") return candidate.constraint;
    current = candidate.cause;
  }
  return undefined;
}

export function isUniqueViolation(error: unknown, constraint?: string): boolean {
  if (getPgErrorCode(error) !== "23505") return false;
  if (!constraint) return true;
  return getPgConstraint(error) === constraint;
}

export function isForeignKeyViolation(error: unknown): boolean {
  return getPgErrorCode(error) === "23503";
}
