/**
 * Erros tipados da camada de backend/auth. As rotas devem mapear `status`
 * (e `code`) para respostas HTTP; nunca expor detalhes internos/segredos.
 */
export type BackendErrorCode =
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "VALIDATION"
  | "CONFLICT"
  | "RATE_LIMITED"
  | "REGISTRATION_DISABLED"
  | "INVITE_INVALID"
  | "INVITE_EXPIRED"
  | "INVITE_USED"
  | "TOKEN_INVALID"
  | "TOKEN_EXPIRED"
  | "TOKEN_USED"
  | "PASSWORD_POLICY"
  | "NOT_IMPLEMENTED"
  | "PAYLOAD_TOO_LARGE"
  | "INTERNAL";

export class BackendError extends Error {
  readonly code: BackendErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: BackendErrorCode, message: string, status: number, details?: unknown) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export class UnauthenticatedError extends BackendError {
  constructor(message = "Não autenticado.") {
    super("UNAUTHENTICATED", message, 401);
  }
}

export class ForbiddenError extends BackendError {
  constructor(message = "Não autorizado.") {
    super("FORBIDDEN", message, 403);
  }
}

export class NotFoundError extends BackendError {
  constructor(message = "Registo não encontrado.") {
    super("NOT_FOUND", message, 404);
  }
}

export class ValidationError extends BackendError {
  constructor(message = "Dados inválidos.", details?: unknown) {
    super("VALIDATION", message, 400, details);
  }
}

export class ConflictError extends BackendError {
  constructor(message = "Conflito com dados existentes.", details?: unknown) {
    super("CONFLICT", message, 409, details);
  }
}

export class RateLimitError extends BackendError {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number, message = "Demasiadas tentativas. Tente novamente mais tarde.") {
    super("RATE_LIMITED", message, 429, { retryAfterSeconds });
    this.retryAfterSeconds = Math.max(1, retryAfterSeconds);
  }
}

export class RegistrationDisabledError extends BackendError {
  constructor(message = "O registo público está desativado. Contacte o administrador.") {
    super("REGISTRATION_DISABLED", message, 403);
  }
}

export class InviteInvalidError extends BackendError {
  constructor(message = "Código de convite inválido.", code: BackendErrorCode = "INVITE_INVALID") {
    super(code, message, 400);
  }
}

export class TokenInvalidError extends BackendError {
  constructor(message = "Token inválido ou já utilizado.", code: "TOKEN_INVALID" | "TOKEN_USED" | "TOKEN_EXPIRED" | "INVITE_INVALID" | "INVITE_EXPIRED" | "INVITE_USED" = "TOKEN_INVALID") {
    super(code, message, 400);
  }
}

export class NotImplementedError extends BackendError {
  constructor(message = "Operação não implementada.") {
    super("NOT_IMPLEMENTED", message, 501);
  }
}

/** Pedido/ficheiro acima do limite permitido (HTTP 413). */
export class PayloadTooLargeError extends BackendError {
  constructor(message = "Pedido demasiado grande.") {
    super("PAYLOAD_TOO_LARGE", message, 413);
  }
}

export function isBackendError(error: unknown): error is BackendError {
  return error instanceof BackendError;
}

/** Converte um erro desconhecido num BackendError (sem expor detalhes internos). */
export function toBackendError(error: unknown): BackendError {
  if (isBackendError(error)) return error;
  if (error instanceof Error && error.name === "PasswordPolicyError") {
    return new BackendError("PASSWORD_POLICY", error.message, 400);
  }
  return new BackendError("INTERNAL", "Erro interno.", 500);
}
