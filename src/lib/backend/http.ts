/** Conversão de erros do backend em respostas HTTP seguras (sem vazar detalhes internos). */
import { RateLimitError, toBackendError } from "./errors";

export interface HttpErrorShape {
  status: number;
  body: { error: string; code: string };
  headers: Record<string, string>;
}

export function toHttpError(error: unknown): HttpErrorShape {
  const err = toBackendError(error);
  if (err.code === "INTERNAL") {
    console.error("[backend] erro interno:", error);
  }
  const headers: Record<string, string> = {};
  if (err instanceof RateLimitError) headers["Retry-After"] = String(err.retryAfterSeconds);
  return {
    status: err.status,
    body: { error: err.message, code: err.code },
    headers,
  };
}
