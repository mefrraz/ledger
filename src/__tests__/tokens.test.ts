import { describe, expect, it } from "vitest";
import {
  INVITE_CODE_ALPHABET,
  INVITE_TOKEN_TTL_MS,
  PASSWORD_RESET_TTL_MS,
  expiresAtFromNow,
  generateInviteCode,
  generateOpaqueToken,
  hashApiKey,
  hashToken,
  isExpired,
  normalizeInviteCode,
} from "@/lib/auth/tokens";

describe("tokens", () => {
  it("gera tokens opacos aleatórios e distintos", () => {
    const a = generateOpaqueToken();
    const b = generateOpaqueToken();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(40);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it("hashToken é SHA-256 hex determinístico e diferente do token", () => {
    const token = "token-de-teste";
    const h1 = hashToken(token);
    const h2 = hashToken(token);
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).not.toContain(token);
    expect(hashToken("outro")).not.toBe(h1);
  });

  it("hashApiKey é SHA-256 hex", () => {
    const h = hashApiKey("ldg_abc");
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).toBe(hashToken("ldg_abc"));
  });

  it("códigos de convite são maiúsculos e sem caracteres ambíguos", () => {
    for (let i = 0; i < 20; i++) {
      const code = generateInviteCode(8);
      expect(code).toHaveLength(8);
      for (const ch of code) expect(INVITE_CODE_ALPHABET).toContain(ch);
      expect(code).not.toMatch(/[01IO]/);
    }
    expect(normalizeInviteCode("  abcd2345 ")).toBe("ABCD2345");
  });

  it("expiração: passado expirado, futuro válido, null não expira", () => {
    const now = new Date("2026-01-01T12:00:00Z");
    expect(isExpired(new Date("2026-01-01T11:59:59Z"), now)).toBe(true);
    expect(isExpired(new Date("2026-01-01T12:00:00Z"), now)).toBe(true);
    expect(isExpired(new Date("2026-01-01T12:00:01Z"), now)).toBe(false);
    expect(isExpired(null, now)).toBe(false);
    expect(isExpired("data-invalida", now)).toBe(true);
  });

  it("TTLs: convite 7 dias, reset 1 hora", () => {
    expect(INVITE_TOKEN_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(PASSWORD_RESET_TTL_MS).toBe(60 * 60 * 1000);
    const now = new Date("2026-01-01T00:00:00Z");
    expect(expiresAtFromNow(PASSWORD_RESET_TTL_MS, now).toISOString()).toBe("2026-01-01T01:00:00.000Z");
  });
});
