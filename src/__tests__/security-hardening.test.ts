import { describe, expect, it } from "vitest";
import {
  getClientIpFromHeaders,
  normalizeIpCandidate,
} from "@/lib/client-ip";
import { checkAdminDeletePassword } from "@/lib/admin-delete";
import { optionalLogoUrl } from "@/lib/backend/validation";
import { calcMinutes, parseTimeToMinutes, validateSheet } from "@/lib/utils";

describe("A1: IP do cliente atrás do proxy", () => {
  it("prefere X-Real-IP ao X-Forwarded-For", () => {
    const headers = new Headers({
      "x-forwarded-for": "203.0.113.9, 198.51.100.7",
      "x-real-ip": "192.0.2.5",
    });
    expect(getClientIpFromHeaders(headers)).toBe("192.0.2.5");
  });

  it("nunca usa o primeiro valor do X-Forwarded-For; usa o último salto válido", () => {
    expect(
      getClientIpFromHeaders(new Headers({ "x-forwarded-for": "203.0.113.9, 198.51.100.7" }))
    ).toBe("198.51.100.7");
    expect(
      getClientIpFromHeaders(
        new Headers({ "x-forwarded-for": "203.0.113.9, 198.51.100.7, lixo" })
      )
    ).toBe("198.51.100.7");
    expect(
      getClientIpFromHeaders(new Headers({ "x-forwarded-for": "lixo, 198.51.100.7" }))
    ).toBe("198.51.100.7");
    // Um X-Real-IP inválido não impede o fallback para o último salto válido.
    expect(
      getClientIpFromHeaders(
        new Headers({ "x-forwarded-for": "203.0.113.9, 198.51.100.7", "x-real-ip": "não-é-ip" })
      )
    ).toBe("198.51.100.7");
  });

  it("normaliza IPv4/IPv6 com porta e rejeita valores inválidos", () => {
    expect(normalizeIpCandidate("10.0.0.1:54321")).toBe("10.0.0.1");
    expect(normalizeIpCandidate("[2001:db8::1]:443")).toBe("2001:db8::1");
    expect(normalizeIpCandidate("2001:db8::1")).toBe("2001:db8::1");
    expect(normalizeIpCandidate("10.0.0.1")).toBe("10.0.0.1");
    expect(normalizeIpCandidate("999.1.1.1")).toBeNull();
    expect(normalizeIpCandidate("1.2.3")).toBeNull();
    expect(normalizeIpCandidate("unknown")).toBeNull();
    expect(normalizeIpCandidate("203.0.113.9; DROP TABLE")).toBeNull();
    expect(normalizeIpCandidate("")).toBeNull();
  });

  it("sem cabeçalhos válidos devolve unknown", () => {
    expect(getClientIpFromHeaders(new Headers())).toBe("unknown");
    expect(getClientIpFromHeaders(new Headers({ "x-forwarded-for": "lixo" }))).toBe("unknown");
  });
});

describe("M1: confirmação de eliminação (ADMIN_DELETE_PASSWORD)", () => {
  it("exige configuração, password e comparação correta", () => {
    expect(checkAdminDeletePassword(undefined, "x")).toMatchObject({
      ok: false,
      status: 503,
      code: "CONFIG",
    });
    expect(checkAdminDeletePassword("segredo", undefined)).toMatchObject({
      ok: false,
      status: 400,
      code: "VALIDATION",
    });
    expect(checkAdminDeletePassword("segredo", "   ")).toMatchObject({ ok: false, status: 400 });
    expect(checkAdminDeletePassword("segredo", "errada")).toMatchObject({
      ok: false,
      status: 403,
      code: "FORBIDDEN",
    });
    expect(checkAdminDeletePassword("segredo", "segredo")).toEqual({ ok: true });
    const failed = checkAdminDeletePassword("segredo", "errada");
    if (!failed.ok) {
      expect(failed.message).not.toContain("segredo");
      expect(failed.message).not.toContain("errada");
    }
  });
});

describe("M4: horas e validação de entradas", () => {
  it("parseTimeToMinutes/calcMinutes são consistentes com a validação", () => {
    expect(parseTimeToMinutes("08:00")).toBe(480);
    expect(parseTimeToMinutes("08:00:30")).toBe(480);
    expect(parseTimeToMinutes("24:00")).toBeNull();
    expect(parseTimeToMinutes("8:00")).toBeNull();
    expect(calcMinutes([{ start_time: "08:00", end_time: "12:00" }])).toBe(240);
    expect(calcMinutes([{ start_time: "12:00", end_time: "08:00" }])).toBe(0);
    expect(calcMinutes([{ start_time: "08:00", end_time: "08:00" }])).toBe(0);
    expect(calcMinutes([{ start_time: "08:00:30", end_time: "08:00:45" }])).toBe(0);
    expect(calcMinutes([{ start_time: "invalido", end_time: "12:00" }])).toBe(0);
    expect(calcMinutes([{ start_time: "08:00", end_time: "12:00" }])).toBe(
      calcMinutes([{ start_time: "08:00:00", end_time: "12:00:00" }])
    );
  });

  it("rejeita horas inválidas, em falta, invertidas, duplicados e sobreposição", () => {
    expect(
      validateSheet([{ day: "monday", shift: "morning", start_time: "24:00", end_time: "25:00" }])
    ).toContain("hora inválida");
    expect(
      validateSheet([{ day: "monday", shift: "morning", start_time: "08:00", end_time: "07:00" }])
    ).toContain("anterior à de fim");
    expect(
      validateSheet([{ day: "monday", shift: "morning", start_time: "08:00", end_time: "08:00" }])
    ).toContain("anterior à de fim");
    expect(validateSheet([{ day: "monday", shift: "morning", start_time: "08:00" }])).toContain(
      "hora de fim obrigatória"
    );
    expect(validateSheet([{ day: "monday", shift: "morning", end_time: "12:00" }])).toContain(
      "hora de início obrigatória"
    );
    expect(
      validateSheet([
        { day: "monday", shift: "morning", start_time: "08:00", end_time: "12:00" },
        { day: "monday", shift: "morning", start_time: "09:00", end_time: "11:00" },
      ])
    ).toContain("duplicada");
    // Agenda com segundos: 13:00:00 <= 13:00:30 é válido; 13:00:30 > 13:00:00 é sobreposição.
    expect(
      validateSheet([
        { day: "monday", shift: "morning", start_time: "08:00:00", end_time: "13:00:00" },
        { day: "monday", shift: "afternoon", start_time: "13:00:30", end_time: "17:00:00" },
      ])
    ).toBeNull();
    expect(
      validateSheet([
        { day: "monday", shift: "morning", start_time: "08:00:00", end_time: "13:01:00" },
        { day: "monday", shift: "afternoon", start_time: "13:00:30", end_time: "17:00:00" },
      ])
    ).toContain("sobrepostos");
  });
});

describe("M6: logo_url seguro para next/image", () => {
  it("aceita https público e caminhos locais seguros", () => {
    for (const value of [
      "https://example.com/logo.png",
      "https://cdn.example.pt/img/logo.svg?v=2",
      "/brand/eqx-logo.svg",
      "/api/storage/branding/logo.png",
      "/brand/icon-192.png",
    ]) {
      expect(optionalLogoUrl(value), value).toBe(value);
    }
    expect(optionalLogoUrl("")).toBeNull();
    expect(optionalLogoUrl(null)).toBeNull();
  });

  it("rejeita http, //host, /\\host, hosts privados/locais, credenciais e caminhos inseguros", () => {
    for (const value of [
      "http://example.com/logo.png",
      "//evil.example/logo.png",
      "/\\evil.example/logo.png",
      "/%5Cevil.example/logo.png",
      "https://user:pass@example.com/logo.png",
      "https://localhost/logo.png",
      "https://127.0.0.1/logo.png",
      "https://10.0.0.1/logo.png",
      "https://[::1]/logo.png",
      "https://example.local/logo.png",
      "https://intranet/logo.png",
      "https://example.com./logo.png",
      "/api/v1/trabalhadores",
      "/../etc/passwd",
      "/%2e%2e/etc/passwd",
      "javascript:alert(1)",
      "data:image/png;base64,AAAA",
      "ftp://example.com/logo.png",
      "https://example.com/a b.png",
      `https://example.com/${"a".repeat(2040)}`,
    ]) {
      expect(() => optionalLogoUrl(value), value).toThrowError(/logo_url/);
    }
  });
});
