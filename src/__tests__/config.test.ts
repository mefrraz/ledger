import { describe, expect, it } from "vitest";
import {
  ConfigError,
  getConfig,
  isEmailConfigured,
  parseConfig,
  resolveEmailTransport,
  type RawEnv,
} from "@/lib/config";

const BASE_LOCAL: RawEnv = {
  DATA_BACKEND: "local",
  DATABASE_URL: "postgresql://ledger:pw@localhost:5432/ledger",
  AUTH_SECRET: "x".repeat(40),
  APP_URL: "http://localhost:3000",
};

describe("config", () => {
  it("DATA_BACKEND default é local e exige DATABASE_URL + AUTH_SECRET", () => {
    try {
      parseConfig({});
      throw new Error("devia ter falhado");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const issues = (error as ConfigError).issues.map((i) => i.path);
      expect(issues).toContain("DATABASE_URL");
      expect(issues).toContain("AUTH_SECRET");
    }
  });

  it("valida DATABASE_URL e tamanho do AUTH_SECRET com mensagens claras", () => {
    let error: ConfigError | null = null;
    try {
      parseConfig({ DATA_BACKEND: "local", DATABASE_URL: "mysql://x", AUTH_SECRET: "curto" });
    } catch (e) {
      error = e as ConfigError;
    }
    expect(error).toBeInstanceOf(ConfigError);
    const map = Object.fromEntries(error!.issues.map((i) => [i.path, i.message]));
    expect(map.DATABASE_URL).toContain("postgres://");
    expect(map.AUTH_SECRET).toContain("32");
  });

  it("config local válida com defaults EQX Folha de Serviço", () => {
    const cfg = parseConfig(BASE_LOCAL);
    expect(cfg.dataBackend).toBe("local");
    expect(cfg.appUrl).toBe("http://localhost:3000");
    expect(cfg.storageDir).toBe("./data/storage");
    expect(cfg.port).toBe(3000);
    expect(cfg.branding.appName).toBe("EQX Folha de Serviço");
    expect(cfg.branding.shortName).toBe("EQX");
    expect(cfg.branding.logoUrl).toBe("/brand/eqx-logo.svg");
    expect(cfg.branding.faviconUrl).toBe("/brand/favicon_eqx.png");
    expect(cfg.branding.icon192Url).toBe("/brand/icon-192.png");
    expect(cfg.branding.icon512Url).toBe("/brand/icon-512.png");
    expect(cfg.email.transport).toBe("auto");
    expect(cfg.adminDigest).toBe(false);
  });

  it("modo cloud não exige DATABASE_URL nem AUTH_SECRET", () => {
    const cfg = parseConfig({ DATA_BACKEND: "supabase", NEXT_PUBLIC_APP_URL: "https://app.example.com/" });
    expect(cfg.dataBackend).toBe("supabase");
    expect(cfg.appUrl).toBe("https://app.example.com");
  });

  it("APP_URL tem prioridade sobre NEXT_PUBLIC_APP_URL", () => {
    const cfg = parseConfig({
      ...BASE_LOCAL,
      APP_URL: "https://app.example.com",
      NEXT_PUBLIC_APP_URL: "https://outro.example.com",
    });
    expect(cfg.appUrl).toBe("https://app.example.com");
  });

  it("transporte auto: SMTP_HOST -> smtp; Gmail -> gmail; nada -> none", () => {
    const smtp = parseConfig({
      DATA_BACKEND: "supabase",
      SMTP_HOST: "smtp.example.com",
      EMAIL_FROM: "no-reply@example.com",
    });
    expect(resolveEmailTransport(smtp)).toBe("smtp");
    expect(isEmailConfigured(smtp)).toBe(true);

    const gmail = parseConfig({
      DATA_BACKEND: "supabase",
      GMAIL_USER: "user@example.com",
      GMAIL_APP_PASSWORD: "app-password",
    });
    expect(resolveEmailTransport(gmail)).toBe("gmail");
    expect(gmail.email.from).toBe("user@example.com");
    expect(isEmailConfigured(gmail)).toBe(true);

    const none = parseConfig({ DATA_BACKEND: "supabase" });
    expect(resolveEmailTransport(none)).toBe("none");
    expect(isEmailConfigured(none)).toBe(false);
  });

  it("EMAIL_TRANSPORT=smtp exige SMTP_HOST e remetente", () => {
    try {
      parseConfig({ DATA_BACKEND: "supabase", EMAIL_TRANSPORT: "smtp" });
      throw new Error("devia ter falhado");
    } catch (error) {
      const paths = (error as ConfigError).issues.map((i) => i.path);
      expect(paths).toContain("SMTP_HOST");
      expect(paths).toContain("EMAIL_FROM");
    }
  });

  it("EMAIL_TRANSPORT=gmail exige credenciais Gmail", () => {
    try {
      parseConfig({ DATA_BACKEND: "supabase", EMAIL_TRANSPORT: "gmail" });
      throw new Error("devia ter falhado");
    } catch (error) {
      const paths = (error as ConfigError).issues.map((i) => i.path);
      expect(paths).toContain("GMAIL_USER");
      expect(paths).toContain("GMAIL_APP_PASSWORD");
    }
  });

  it("EMAIL_REPLY_TO é validado e não altera o From (Gmail mantém From; SMTP pode usar rh@eqx.pt)", () => {
    const gmail = parseConfig({
      DATA_BACKEND: "supabase",
      EMAIL_TRANSPORT: "gmail",
      GMAIL_USER: "recursoshumanoseqx@gmail.com",
      GMAIL_APP_PASSWORD: "app-password",
      EMAIL_FROM: "EQX Folha de Servico <recursoshumanoseqx@gmail.com>",
      EMAIL_REPLY_TO: "rh@eqx.pt",
    });
    expect(gmail.email.from).toBe("EQX Folha de Servico <recursoshumanoseqx@gmail.com>");
    expect(gmail.email.replyTo).toBe("rh@eqx.pt");

    const smtpEqx = parseConfig({
      DATA_BACKEND: "supabase",
      EMAIL_TRANSPORT: "smtp",
      SMTP_HOST: "mail.eqx.pt",
      SMTP_USER: "rh@eqx.pt",
      SMTP_PASS: "segredo",
      EMAIL_FROM: "EQX RH <rh@eqx.pt>",
      EMAIL_REPLY_TO: "EQX RH <rh@eqx.pt>",
    });
    expect(smtpEqx.email.from).toBe("EQX RH <rh@eqx.pt>");
    expect(smtpEqx.email.replyTo).toBe("EQX RH <rh@eqx.pt>");
    expect(smtpEqx.email.smtp.host).toBe("mail.eqx.pt");

    try {
      parseConfig({ ...BASE_LOCAL, EMAIL_REPLY_TO: "nao-e-email" });
      throw new Error("devia ter falhado");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const paths = (error as ConfigError).issues.map((i) => i.path);
      expect(paths).toContain("EMAIL_REPLY_TO");
    }
    expect(parseConfig(BASE_LOCAL).email.replyTo).toBeUndefined();
  });

  it("parseia booleanos (ADMIN_DIGEST/SMTP_SECURE) e PORT", () => {
    const cfg = parseConfig({
      ...BASE_LOCAL,
      ADMIN_DIGEST: "1",
      SMTP_SECURE: "true",
      PORT: "8080",
      SMTP_USER: "smtp-user",
    });
    expect(cfg.adminDigest).toBe(true);
    expect(cfg.email.smtp.secure).toBe(true);
    expect(cfg.port).toBe(8080);
    // SMTP_USER serve de fallback ao remetente quando EMAIL_FROM não existe.
    expect(cfg.email.from).toBe("smtp-user");
  });

  it("cron: fallback por omissão, normalização de CRON_SCHEDULE e TZ", () => {
    const base = parseConfig(BASE_LOCAL);
    expect(base.cronSchedule).toBe("0 9 * * *");
    expect(base.cronScheduleSource).toBe("default");
    expect(base.timezone).toBe("Europe/Lisbon");

    const env = parseConfig({
      ...BASE_LOCAL,
      CRON_SCHEDULE: "  0   9 * * 1-5 ",
      TZ: "Europe/Lisbon",
    });
    expect(env.cronSchedule).toBe("0 9 * * 1-5");
    expect(env.cronScheduleSource).toBe("env");
    expect(env.timezone).toBe("Europe/Lisbon");
  });

  it("cron: rejeita CRON_SCHEDULE inválido e TZ inválido", () => {
    try {
      parseConfig({ ...BASE_LOCAL, CRON_SCHEDULE: "0 9 * *" });
      throw new Error("devia ter falhado");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const paths = (error as ConfigError).issues.map((i) => i.path);
      expect(paths).toContain("CRON_SCHEDULE");
    }

    try {
      parseConfig({ ...BASE_LOCAL, TZ: "Nao/Existe" });
      throw new Error("devia ter falhado");
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const paths = (error as ConfigError).issues.map((i) => i.path);
      expect(paths).toContain("TZ");
    }
  });

  it("getConfig lê process.env", () => {
    const previous = { ...process.env };
    try {
      process.env.DATA_BACKEND = "supabase";
      process.env.APP_URL = "https://getconfig.example.com";
      expect(getConfig().appUrl).toBe("https://getconfig.example.com");
    } finally {
      for (const key of ["DATA_BACKEND", "APP_URL"]) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
    }
  });
});
