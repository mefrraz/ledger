/**
 * Configuração da aplicação (modo local e cloud).
 *
 * Tudo é lido de forma lazy (nunca no topo de módulos) para que `next build`
 * funcione sem variáveis de ambiente e para que os testes possam injetar env.
 * Erros de configuração são explícitos e nunca expõem segredos.
 */
import { z } from "zod";
import {
  CronScheduleError,
  DEFAULT_CRON_SCHEDULE,
  DEFAULT_TIMEZONE,
  isValidTimeZone,
  validateCronSchedule,
} from "@/lib/cron/schedule";

export type DataBackend = "local" | "supabase";
export type EmailTransportMode = "auto" | "smtp" | "gmail" | "json" | "none";
export type EffectiveEmailTransport = "smtp" | "gmail" | "json" | "none";
export type CronScheduleSource = "env" | "default";

export interface ConfigErrorIssue {
  path: string;
  message: string;
}

export class ConfigError extends Error {
  readonly issues: ConfigErrorIssue[];

  constructor(issues: ConfigErrorIssue[]) {
    const details = issues.map((i) => `- ${i.path}: ${i.message}`).join("\n");
    super(`Configuração inválida:\n${details}`);
    this.name = "ConfigError";
    this.issues = issues;
  }
}

export interface SmtpConfig {
  host?: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
}

export interface BrandingConfig {
  appName: string;
  shortName: string;
  logoUrl: string;
  faviconUrl: string;
  icon192Url: string;
  icon512Url: string;
  primary: string;
  dark: string;
  soft: string;
  muted: string;
  light: string;
  page: string;
  success: string;
  olive: string;
  emailAccent: string;
  emailButtonText: string;
}

export interface AppConfig {
  nodeEnv: "development" | "test" | "production";
  dataBackend: DataBackend;
  appUrl: string;
  authSecret?: string;
  databaseUrl?: string;
  storageDir: string;
  port: number;
  cronSecret?: string;
  /** Fuso horário IANA usado pelo cron (TZ; por omissão Europe/Lisbon). */
  timezone: string;
  /** Agenda efetiva de fallback quando não há definições na BD. */
  cronSchedule: string;
  /** Indica se a agenda de fallback veio de CRON_SCHEDULE ou do valor por omissão. */
  cronScheduleSource: CronScheduleSource;
  inviteCode?: string;
  adminDeletePassword?: string;
  adminEmail?: string;
  adminDigest: boolean;
  email: {
    transport: EmailTransportMode;
    from?: string;
    /** Reply-To aplicado por omissão a todos os emails (EMAIL_REPLY_TO). */
    replyTo?: string;
    adminEmail?: string;
    smtp: SmtpConfig;
    gmail: { user?: string; pass?: string };
  };
  branding: BrandingConfig;
}

const emptyToUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((value) => (value === "" || value === undefined ? undefined : value), schema);

const boolString = (defaultValue: boolean) =>
  z.preprocess((value) => {
    if (value === undefined || value === "" || value === null) return defaultValue;
    if (typeof value === "boolean") return value;
    if (typeof value === "string") {
      const normalized = value.trim().toLowerCase();
      if (["1", "true", "yes", "on"].includes(normalized)) return true;
      if (["0", "false", "no", "off"].includes(normalized)) return false;
    }
    return value;
  }, z.boolean());

const optionalString = emptyToUndefined(z.string().trim().min(1).optional());
const optionalUrl = emptyToUndefined(z.string().trim().url().optional());

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATA_BACKEND: z.preprocess(
    (v) => (v === undefined || v === "" ? undefined : v),
    z.enum(["local", "supabase"]).default("local")
  ),
  APP_URL: optionalUrl,
  NEXT_PUBLIC_APP_URL: optionalUrl,
  AUTH_SECRET: optionalString,
  DATABASE_URL: optionalString,
  STORAGE_DIR: z.preprocess(
    (v) => (v === undefined || v === "" ? "./data/storage" : v),
    z.string().trim().min(1).default("./data/storage")
  ),
  PORT: z.preprocess(
    (v) => (v === undefined || v === "" ? 3000 : v),
    z.coerce.number().int().min(1).max(65535).default(3000)
  ),
  CRON_SECRET: optionalString,
  CRON_SCHEDULE: optionalString,
  TZ: optionalString,
  INVITE_CODE: optionalString,
  ADMIN_DELETE_PASSWORD: optionalString,
  ADMIN_EMAIL: optionalString,
  ADMIN_DIGEST: boolString(false),
  EMAIL_TRANSPORT: z.preprocess(
    (v) => (v === undefined || v === "" ? "auto" : v),
    z.enum(["auto", "smtp", "gmail", "json", "none"]).default("auto")
  ),
  EMAIL_FROM: optionalString,
  EMAIL_REPLY_TO: optionalString,
  SMTP_HOST: optionalString,
  SMTP_PORT: z.preprocess(
    (v) => (v === undefined || v === "" ? 587 : v),
    z.coerce.number().int().min(1).max(65535).default(587)
  ),
  SMTP_SECURE: boolString(false),
  SMTP_USER: optionalString,
  SMTP_PASS: optionalString,
  GMAIL_USER: optionalString,
  GMAIL_APP_PASSWORD: optionalString,
  // ── Marca (white-label; por omissão, EQX Folha de Serviço com assets locais) ──
  NEXT_PUBLIC_APP_NAME: z.preprocess(
    (v) => (v === undefined || v === "" ? "EQX Folha de Serviço" : v),
    z.string().trim().min(1).default("EQX Folha de Serviço")
  ),
  NEXT_PUBLIC_APP_SHORT_NAME: z.preprocess(
    (v) => (v === undefined || v === "" ? "EQX" : v),
    z.string().trim().min(1).default("EQX")
  ),
  NEXT_PUBLIC_LOGO_URL: z.preprocess(
    (v) => (v === undefined || v === "" ? "/brand/eqx-logo.svg" : v),
    z.string().trim().min(1).default("/brand/eqx-logo.svg")
  ),
  NEXT_PUBLIC_FAVICON_URL: z.preprocess(
    (v) => (v === undefined || v === "" ? "/brand/favicon_eqx.png" : v),
    z.string().trim().min(1).default("/brand/favicon_eqx.png")
  ),
  NEXT_PUBLIC_ICON_192_URL: z.preprocess(
    (v) => (v === undefined || v === "" ? "/brand/icon-192.png" : v),
    z.string().trim().min(1).default("/brand/icon-192.png")
  ),
  NEXT_PUBLIC_ICON_512_URL: z.preprocess(
    (v) => (v === undefined || v === "" ? "/brand/icon-512.png" : v),
    z.string().trim().min(1).default("/brand/icon-512.png")
  ),
  NEXT_PUBLIC_BRAND_PRIMARY: z.string().trim().min(1).default("#F1C411"),
  NEXT_PUBLIC_BRAND_DARK: z.string().trim().min(1).default("#1a1a1a"),
  NEXT_PUBLIC_BRAND_SOFT: z.string().trim().min(1).default("#54595F"),
  NEXT_PUBLIC_BRAND_MUTED: z.string().trim().min(1).default("#7A7A7A"),
  NEXT_PUBLIC_BRAND_LIGHT: z.string().trim().min(1).default("#CFCFCF"),
  NEXT_PUBLIC_BRAND_PAGE: z.string().trim().min(1).default("#F7F7F7"),
  NEXT_PUBLIC_BRAND_SUCCESS: z.string().trim().min(1).default("#61CE70"),
  NEXT_PUBLIC_BRAND_OLIVE: z.string().trim().min(1).default("#98C03E"),
  NEXT_PUBLIC_EMAIL_ACCENT: optionalString,
  NEXT_PUBLIC_EMAIL_BUTTON_TEXT: optionalString,
});

export type RawEnv = Record<string, string | undefined>;

function isPostgresUrl(value: string): boolean {
  if (!/^postgres(ql)?:\/\//.test(value)) return false;
  try {
    // Valida a forma do URL sem contactar o servidor.
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function isValidMailbox(value: string): boolean {
  const simple = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
  const named = /^[^<>]+<[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+>$/;
  return simple.test(value) || named.test(value);
}

/**
 * Valida e normaliza as variáveis de ambiente. Função pura (não lê process.env
 * diretamente) para ser testável.
 */
export function parseConfig(env: RawEnv = process.env as RawEnv): AppConfig {
  const parsed = envSchema.safeParse(env);
  const issues: ConfigErrorIssue[] = [];

  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      issues.push({ path: issue.path.join(".") || "(env)", message: issue.message });
    }
    throw new ConfigError(issues);
  }

  const data = parsed.data;
  const dataBackend = data.DATA_BACKEND;

  if (dataBackend === "local") {
    if (!data.DATABASE_URL) {
      issues.push({
        path: "DATABASE_URL",
        message: "obrigatório com DATA_BACKEND=local (ex.: postgresql://utilizador:password@host:5432/ledger)",
      });
    } else if (!isPostgresUrl(data.DATABASE_URL)) {
      issues.push({
        path: "DATABASE_URL",
        message: "deve ser um URL postgres:// ou postgresql:// válido",
      });
    }

    if (!data.AUTH_SECRET) {
      issues.push({
        path: "AUTH_SECRET",
        message: "obrigatório com DATA_BACKEND=local (gerar com: openssl rand -base64 32)",
      });
    } else if (data.AUTH_SECRET.length < 32) {
      issues.push({
        path: "AUTH_SECRET",
        message: "deve ter pelo menos 32 caracteres (gerar com: openssl rand -base64 32)",
      });
    }
  }

  const emailTransport = data.EMAIL_TRANSPORT;
  if (emailTransport === "smtp") {
    if (!data.SMTP_HOST) {
      issues.push({ path: "SMTP_HOST", message: "obrigatório com EMAIL_TRANSPORT=smtp" });
    }
    if (!data.EMAIL_FROM && !data.SMTP_USER) {
      issues.push({
        path: "EMAIL_FROM",
        message: "obrigatório com EMAIL_TRANSPORT=smtp (ou define SMTP_USER para servir de remetente)",
      });
    }
  }
  if (emailTransport === "gmail") {
    if (!data.GMAIL_USER) issues.push({ path: "GMAIL_USER", message: "obrigatório com EMAIL_TRANSPORT=gmail" });
    if (!data.GMAIL_APP_PASSWORD) {
      issues.push({ path: "GMAIL_APP_PASSWORD", message: "obrigatório com EMAIL_TRANSPORT=gmail" });
    }
  }

  const timezone = data.TZ || DEFAULT_TIMEZONE;
  if (!isValidTimeZone(timezone)) {
    issues.push({
      path: "TZ",
      message: "fuso horário inválido (ex.: Europe/Lisbon)",
    });
  }

  let cronSchedule = DEFAULT_CRON_SCHEDULE;
  if (data.CRON_SCHEDULE) {
    try {
      cronSchedule = validateCronSchedule(data.CRON_SCHEDULE, { timeZone: timezone });
    } catch (error) {
      issues.push({
        path: "CRON_SCHEDULE",
        message:
          error instanceof CronScheduleError
            ? error.message
            : "agenda cron inválida (esperados 5 campos)",
      });
    }
  }

  if (data.EMAIL_REPLY_TO && !isValidMailbox(data.EMAIL_REPLY_TO)) {
    issues.push({
      path: "EMAIL_REPLY_TO",
      message: "deve ser um email válido (ex.: rh@eqx.pt) ou no formato Nome <email>",
    });
  }

  if (issues.length > 0) throw new ConfigError(issues);

  const appUrl = (data.APP_URL || data.NEXT_PUBLIC_APP_URL || "http://localhost:3000").replace(/\/+$/, "");

  const brandPrimary = data.NEXT_PUBLIC_BRAND_PRIMARY;
  const emailFrom = data.EMAIL_FROM || data.SMTP_USER || data.GMAIL_USER;

  return {
    nodeEnv: data.NODE_ENV,
    dataBackend,
    appUrl,
    authSecret: data.AUTH_SECRET,
    databaseUrl: data.DATABASE_URL,
    storageDir: data.STORAGE_DIR,
    port: data.PORT,
    cronSecret: data.CRON_SECRET,
    timezone,
    cronSchedule,
    cronScheduleSource: data.CRON_SCHEDULE ? "env" : "default",
    inviteCode: data.INVITE_CODE,
    adminDeletePassword: data.ADMIN_DELETE_PASSWORD,
    adminEmail: data.ADMIN_EMAIL,
    adminDigest: data.ADMIN_DIGEST,
    email: {
      transport: emailTransport,
      from: emailFrom,
      replyTo: data.EMAIL_REPLY_TO,
      adminEmail: data.ADMIN_EMAIL,
      smtp: {
        host: data.SMTP_HOST,
        port: data.SMTP_PORT,
        secure: data.SMTP_SECURE,
        user: data.SMTP_USER,
        pass: data.SMTP_PASS,
      },
      gmail: {
        user: data.GMAIL_USER,
        pass: data.GMAIL_APP_PASSWORD,
      },
    },
    branding: {
      appName: data.NEXT_PUBLIC_APP_NAME,
      shortName: data.NEXT_PUBLIC_APP_SHORT_NAME,
      logoUrl: data.NEXT_PUBLIC_LOGO_URL,
      faviconUrl: data.NEXT_PUBLIC_FAVICON_URL,
      icon192Url: data.NEXT_PUBLIC_ICON_192_URL,
      icon512Url: data.NEXT_PUBLIC_ICON_512_URL,
      primary: brandPrimary,
      dark: data.NEXT_PUBLIC_BRAND_DARK,
      soft: data.NEXT_PUBLIC_BRAND_SOFT,
      muted: data.NEXT_PUBLIC_BRAND_MUTED,
      light: data.NEXT_PUBLIC_BRAND_LIGHT,
      page: data.NEXT_PUBLIC_BRAND_PAGE,
      success: data.NEXT_PUBLIC_BRAND_SUCCESS,
      olive: data.NEXT_PUBLIC_BRAND_OLIVE,
      emailAccent: data.NEXT_PUBLIC_EMAIL_ACCENT || brandPrimary,
      emailButtonText: data.NEXT_PUBLIC_EMAIL_BUTTON_TEXT || "#1a1a1a",
    },
  };
}

/** Configuração atual (lida de process.env em cada chamada). */
export function getConfig(): AppConfig {
  return parseConfig(process.env as RawEnv);
}

/**
 * Deteção explícita do modo local para ramos de UI/rotas.
 *
 * Coerente com o middleware (`src/middleware.ts`): só ativa os ramos locais
 * quando `DATA_BACKEND=local` está definido. Instalações cloud legadas que não
 * definem `DATA_BACKEND` continuam a usar os ramos Supabase. Não lança
 * ConfigError durante o build sem variáveis de ambiente.
 */
export function isLocalMode(): boolean {
  return process.env.DATA_BACKEND === "local";
}

/**
 * Transporte de email efetivo.
 * `auto`: SMTP_HOST -> smtp; GMAIL_USER+GMAIL_APP_PASSWORD -> gmail; senão none.
 */
export function resolveEmailTransport(config: AppConfig): EffectiveEmailTransport {
  if (config.email.transport !== "auto") return config.email.transport;
  if (config.email.smtp.host && (config.email.from || config.email.smtp.user)) return "smtp";
  if (config.email.gmail.user && config.email.gmail.pass) return "gmail";
  return "none";
}

export function isEmailConfigured(config: AppConfig = getConfig()): boolean {
  const transport = resolveEmailTransport(config);
  if (transport === "smtp") return Boolean(config.email.smtp.host && config.email.from);
  if (transport === "gmail") return Boolean(config.email.gmail.user && config.email.gmail.pass);
  return transport === "json";
}
