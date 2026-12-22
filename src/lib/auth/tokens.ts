/**
 * Tokens opacos (convites, reset de password, códigos de convite).
 * O token em claro só é entregue ao utilizador (email/link); na base de dados
 * fica apenas o SHA-256 em hex.
 */
import crypto from "node:crypto";

export const INVITE_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;
export const INVITE_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Gera um token opaco aleatório (base64url). Default: 32 bytes (256 bits). */
export function generateOpaqueToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

/**
 * Password temporária interna (não entregue ao utilizador): inclui sempre
 * minúsculas, maiúsculas, número e símbolo para cumprir a política mesmo que
 * o token aleatório não tenha todas as classes.
 */
export function generateTemporaryPassword(): string {
  return `Tmp-${generateOpaqueToken(24)}-9aA!`;
}

/** SHA-256 hex de um token (lookup em `invite_tokens.token` / `password_reset_tokens.token_hash`). */
export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token, "utf8").digest("hex");
}

/** Hash SHA-256 hex de uma API key (formato compatível com a tabela api_keys). */
export function hashApiKey(key: string): string {
  return crypto.createHash("sha256").update(key, "utf8").digest("hex");
}

/** Gera um código de convite legível (maiúsculas, sem caracteres ambíguos). */
export function generateInviteCode(length = 8): string {
  const chars: string[] = [];
  for (let i = 0; i < length; i++) {
    chars.push(INVITE_CODE_ALPHABET[crypto.randomInt(0, INVITE_CODE_ALPHABET.length)]);
  }
  return chars.join("");
}

export function normalizeInviteCode(code: string): string {
  return code.trim().toUpperCase();
}

export function isExpired(expiresAt: Date | string | null | undefined, now: Date = new Date()): boolean {
  if (!expiresAt) return false;
  const date = expiresAt instanceof Date ? expiresAt : new Date(expiresAt);
  if (Number.isNaN(date.getTime())) return true;
  return date.getTime() <= now.getTime();
}

export function expiresAtFromNow(ttlMs: number, now: Date = new Date()): Date {
  return new Date(now.getTime() + ttlMs);
}
