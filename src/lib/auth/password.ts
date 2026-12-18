/**
 * Hash e verificação de passwords (Argon2id) e política mínima.
 * Parâmetros alinhados com `scripts/lib/argon2.mjs` (usado por create-admin/seed):
 * Argon2id, 19 MiB, 2 passes, 1 thread, 32 bytes (recomendação OWASP).
 */
import type { Algorithm, Options, Version } from "@node-rs/argon2";
import { getArgon2 } from "./argon2";

export const MIN_PASSWORD_LENGTH = 8;
export const MAX_PASSWORD_LENGTH = 128;

// O pacote expõe os enums como `const enum` (sem objeto em runtime) e o
// tsconfig usa isolatedModules: usamos os valores numéricos documentados:
// Algorithm.Argon2id = 2, Version.V0x13 = 1.
const ARGON2ID = 2 as Algorithm;
const VERSION_0X13 = 1 as Version;

export const ARGON2_OPTIONS: Options = {
  algorithm: ARGON2ID,
  version: VERSION_0X13,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
};

export class PasswordPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PasswordPolicyError";
  }
}

/** Valida a política mínima de password. Lança PasswordPolicyError. */
export function validatePasswordPolicy(password: unknown): asserts password is string {
  if (typeof password !== "string" || password.length === 0) {
    throw new PasswordPolicyError("A password é obrigatória.");
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new PasswordPolicyError(`A password deve ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new PasswordPolicyError(`A password não pode exceder ${MAX_PASSWORD_LENGTH} caracteres.`);
  }
}

/** Gera um hash Argon2id (PHC string) para guardar em `users.password_hash`. */
export async function hashPassword(password: string): Promise<string> {
  validatePasswordPolicy(password);
  return getArgon2().hash(password, ARGON2_OPTIONS);
}

/** Verifica uma password contra um hash Argon2id. Nunca lança por hash inválido. */
export async function verifyPassword(encodedHash: string, password: string): Promise<boolean> {
  if (!encodedHash || typeof password !== "string" || password.length === 0) return false;
  try {
    return await getArgon2().verify(encodedHash, password);
  } catch {
    return false;
  }
}

/** Verdadeiro se a string tiver o formato de um hash Argon2 reconhecido. */
export function isPasswordHash(value: unknown): value is string {
  return typeof value === "string" && /^\$argon2(id|i|d)\$v=\d+\$/.test(value);
}

/**
 * Hash "dummy" para igualar o tempo de resposta quando o email não existe.
 * Gerado uma vez por processo, de forma lazy.
 */
let dummyHashPromise: Promise<string> | null = null;
export async function getDummyPasswordHash(): Promise<string> {
  if (!dummyHashPromise) {
    dummyHashPromise = getArgon2().hash("ledger-dummy-password-for-timing", ARGON2_OPTIONS);
  }
  return dummyHashPromise;
}
