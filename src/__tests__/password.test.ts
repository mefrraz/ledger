import { describe, expect, it } from "vitest";
import {
  ARGON2_OPTIONS,
  MAX_PASSWORD_LENGTH,
  MIN_PASSWORD_LENGTH,
  PasswordPolicyError,
  hashPassword,
  isPasswordHash,
  validatePasswordPolicy,
  verifyPassword,
} from "@/lib/auth/password";

describe("password (Argon2id)", () => {
  it("gera hash Argon2id com os parâmetros definidos", async () => {
    const hash = await hashPassword("PasswordSegura123!");
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(isPasswordHash(hash)).toBe(true);
    expect(ARGON2_OPTIONS.memoryCost).toBe(19456);
    expect(ARGON2_OPTIONS.timeCost).toBe(2);
    expect(ARGON2_OPTIONS.parallelism).toBe(1);
  });

  it("verifica a password correta e rejeita a errada", async () => {
    const hash = await hashPassword("PasswordSegura123!");
    await expect(verifyPassword(hash, "PasswordSegura123!")).resolves.toBe(true);
    await expect(verifyPassword(hash, "passwordErrada")).resolves.toBe(false);
    await expect(verifyPassword(hash, "")).resolves.toBe(false);
  });

  it("usa salt diferente em cada hash (mesma password)", async () => {
    const a = await hashPassword("PasswordSegura123!");
    const b = await hashPassword("PasswordSegura123!");
    expect(a).not.toBe(b);
    await expect(verifyPassword(a, "PasswordSegura123!")).resolves.toBe(true);
    await expect(verifyPassword(b, "PasswordSegura123!")).resolves.toBe(true);
  });

  it("rejeita hashes inválidos sem lançar", async () => {
    await expect(verifyPassword("não-e-um-hash", "x")).resolves.toBe(false);
    await expect(verifyPassword("", "x")).resolves.toBe(false);
  });

  it("aplica a política (10..128 e pelo menos 3 de 4 tipos)", () => {
    expect(() => validatePasswordPolicy("")).toThrow(PasswordPolicyError);
    expect(() => validatePasswordPolicy("Curta123!")).toThrow(PasswordPolicyError);
    expect(() => validatePasswordPolicy("1234567890")).toThrow(PasswordPolicyError);
    expect(() => validatePasswordPolicy("abcdefghij")).toThrow(PasswordPolicyError);
    expect(() => validatePasswordPolicy("Abcdefghij")).toThrow(PasswordPolicyError);
    expect(() => validatePasswordPolicy("Abcdefghi1")).not.toThrow();
    expect(() => validatePasswordPolicy("PasswordSegura123!")).not.toThrow();
    expect(() => validatePasswordPolicy("x".repeat(MAX_PASSWORD_LENGTH + 1))).toThrow(PasswordPolicyError);
    expect(MIN_PASSWORD_LENGTH).toBe(10);
    expect(isPasswordHash("$2b$10$abc")).toBe(false);
  });

  it("é compatível com o hash usado pelos scripts (create-admin/seed)", async () => {
    // Caminho por variável para não obrigar o TS a resolver o .mjs dos scripts.
    const scriptPath = "../../scripts/lib/argon2.mjs";
    const script = (await import(/* @vite-ignore */ scriptPath)) as {
      hashPassword: (p: string) => Promise<string>;
      verifyPassword: (h: string, p: string) => Promise<boolean>;
    };
    const fromScript = await script.hashPassword("PasswordScript123!");
    expect(fromScript).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    await expect(verifyPassword(fromScript, "PasswordScript123!")).resolves.toBe(true);
    const fromApp = await hashPassword("PasswordApp123!");
    await expect(script.verifyPassword(fromApp, "PasswordApp123!")).resolves.toBe(true);
  });
});
