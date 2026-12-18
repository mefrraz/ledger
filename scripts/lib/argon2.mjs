/**
 * Parâmetros Argon2id partilhados com `src/lib/auth/password.ts`.
 * Manter em sincronia (teste de integração cobre o login feito pelo script).
 *
 * Argon2id, 19 MiB, 2 iterações, 1 thread, 32 bytes (recomendação OWASP).
 */
import { hash, verify } from "@node-rs/argon2";

// Enums do @node-rs/argon2 são const enum (sem objeto em runtime):
// Algorithm.Argon2id = 2, Version.V0x13 = 1. Manter alinhado com
// src/lib/auth/password.ts.
export const ARGON2_OPTIONS = {
  algorithm: 2,
  version: 1,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
  outputLen: 32,
};

export async function hashPassword(password) {
  return hash(password, ARGON2_OPTIONS);
}

export async function verifyPassword(encoded, password) {
  return verify(encoded, password);
}
