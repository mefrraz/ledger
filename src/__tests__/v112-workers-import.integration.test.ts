/**
 * v10.12 - Importação CSV de trabalhadores (serviço, API v1, rota admin/RH).
 *
 * Requer TEST_DATABASE_URL (BD descartável; nome com "test" ou
 * ALLOW_DESTRUCTIVE_DB_TESTS=1). Nunca apontar para produção/eqx_hr.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import path from "node:path";
import { count, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { renderToStaticMarkup } from "react-dom/server";
import { closeDb, createDatabase, type Database, type DatabaseConnection } from "@/lib/db";
import {
  auditLog,
  emailLog,
  inviteTokens,
  profiles,
  users,
} from "@/lib/db/schema";
import { createLocalBackend } from "@/lib/backend/local";
import type { Backend } from "@/lib/backend/types";
import { SYSTEM_ACTOR, type Actor } from "@/lib/backend/authz";
import { createAuthService, type AuthService } from "@/lib/auth/service";
import { hashToken } from "@/lib/auth/tokens";
import { createEmployeeAdminService, type EmployeeAdminService } from "@/lib/employees-admin";
import {
  createEmailService,
  createJsonTransport,
  type EmailService,
  type EmailTransport,
  type JsonEmailTransport,
} from "@/lib/email";
import { createDbEmailLogSink } from "@/lib/email-log";
import { parseConfig, type AppConfig, type RawEnv } from "@/lib/config";
import { resetRateLimits } from "@/lib/rate-limit";
import {
  createWorkersImportService,
  type WorkersImportService,
} from "@/lib/workers-import";
import { MAX_CSV_BYTES, MAX_IMPORT_ROWS } from "@/lib/csv-import";
import * as importApiRoute from "@/app/api/v1/import/trabalhadores/route";
import * as importHrRoute from "@/app/api/hr/import/trabalhadores/route";
import * as importTemplateRoute from "@/app/api/hr/import/trabalhadores/modelo/route";
import ImportUsersPage from "@/app/hr/users/import/page";

// JSX dos Server/Client Components é compilado pelo Next; no Vitest (esbuild)
// o transform clássico precisa de `React` em escopo.
(globalThis as typeof globalThis & { React?: typeof React }).React = React;

const sessionMock = vi.hoisted(() => ({
  user: null as
    | null
    | {
        id: string;
        email: string;
        fullName: string;
        role: "admin" | "hr" | "worker";
        disabled: boolean;
        tokenVersion: number;
        onboarded: boolean | null;
        requiresApproval: boolean;
        externalRef: string | null;
        emailVerifiedAt: Date | null;
      },
}));

vi.mock("@/lib/auth/session", async () => {
  const { UnauthenticatedError } = await import("@/lib/backend/errors");
  return {
    requireUser: async () => {
      if (!sessionMock.user) throw new UnauthenticatedError();
      return sessionMock.user;
    },
  };
});

vi.mock("@/lib/auth/guards", () => ({
  requireAdminPage: async () => {
    if (!sessionMock.user) throw new Error("sem sessão");
    return sessionMock.user;
  },
  actorFromAuthUser: (user: {
    id: string;
    email: string;
    role: string;
    fullName: string;
  }) => ({
    kind: "user",
    userId: user.id,
    role: user.role,
    email: user.email,
    fullName: user.fullName,
  }),
}));

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

function databaseName(url: string | undefined): string {
  try {
    return new URL(url ?? "").pathname.replace(/^\//, "");
  } catch {
    return "";
  }
}

const dbName = databaseName(TEST_DATABASE_URL);
const safeToRun =
  Boolean(TEST_DATABASE_URL) &&
  (/test/i.test(dbName) || process.env.ALLOW_DESTRUCTIVE_DB_TESTS === "1");
const describeDb = safeToRun ? describe : describe.skip;

const TRUNCATE_SQL = `TRUNCATE TABLE audit_log, email_log, user_sessions, email_verification_tokens,
  work_entries, work_sheets, worker_projects, notifications, invites,
  invite_tokens, password_reset_tokens, api_keys, weekly_email_log, rubricas,
  email_automation_settings, projects, clients, profiles, users RESTART IDENTITY CASCADE`;

function envConfig(overrides: RawEnv = {}): AppConfig {
  return parseConfig({
    DATA_BACKEND: "local",
    DATABASE_URL: TEST_DATABASE_URL ?? "postgresql://ledger:ledger@localhost:5432/ledger_test",
    AUTH_SECRET: "t".repeat(48),
    APP_URL: "http://localhost:3000",
    EMAIL_TRANSPORT: "none",
    EMAIL_FROM: "no-reply@example.com",
    ADMIN_EMAIL: "admin@example.com",
    ADMIN_DELETE_PASSWORD: "delete-secret-123",
    NEXT_PUBLIC_APP_NAME: "Ledger Test",
    TZ: "Europe/Lisbon",
    ...overrides,
  });
}

describeDb("v10.12: importação CSV de trabalhadores", () => {
  let conn: DatabaseConnection;
  let db: Database;
  let backend: Backend;
  let adminActor: Extract<Actor, { kind: "user" }>;
  let hrActor: Extract<Actor, { kind: "user" }>;
  let workerActor: Extract<Actor, { kind: "user" }>;
  let adminUserId: string;
  let adminKey: string;
  let readKey: string;
  let projects: {
    pA: { id: string; name: string };
    pB: { id: string; name: string };
    pC: { id: string; name: string };
    pDup1: { id: string; name: string };
    pDup2: { id: string; name: string };
  };
  let existingWorkerId: string;
  let existingWorkerHashBefore: string;
  let ipSeq = 0;

  beforeAll(async () => {
    conn = createDatabase(TEST_DATABASE_URL!, { max: 8, applicationName: "ledger-v112-import-test" });
    db = conn.db;
    await conn.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
    await conn.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await conn.pool.query("CREATE SCHEMA public");
    await migrate(db, { migrationsFolder: path.resolve(process.cwd(), "drizzle") });

    process.env.DATA_BACKEND = "local";
    process.env.DATABASE_URL = TEST_DATABASE_URL!;
    process.env.AUTH_SECRET = "t".repeat(48);
    process.env.APP_URL = "http://localhost:3000";
    process.env.EMAIL_TRANSPORT = "none";
    process.env.EMAIL_FROM = "no-reply@example.com";
    process.env.ADMIN_EMAIL = "admin@example.com";
    process.env.ADMIN_DELETE_PASSWORD = "delete-secret-123";
    process.env.NEXT_PUBLIC_APP_NAME = "Ledger Test";
    process.env.TZ = "Europe/Lisbon";

    backend = createLocalBackend(db);
  });

  afterAll(async () => {
    try {
      await closeDb();
    } catch {
      // sem ligação singleton
    }
    if (conn) await conn.close();
  });

  beforeEach(async () => {
    await conn.pool.query(TRUNCATE_SQL);
    resetRateLimits();
    ipSeq = 0;
    sessionMock.user = null;
    process.env.EMAIL_TRANSPORT = "none";

    const admin = await backend.createUser(SYSTEM_ACTOR, {
      email: "admin@example.com",
      full_name: "Admin Teste",
      role: "admin",
      password: "AdminPass123!",
    });
    adminUserId = admin.user.id;
    adminActor = {
      kind: "user",
      userId: admin.user.id,
      role: "admin",
      email: admin.user.email,
      fullName: admin.profile.full_name,
    };
    const hr = await backend.createUser(adminActor, {
      email: "rh@example.com",
      full_name: "RH Teste",
      role: "hr",
      password: "HrPass123!",
    });
    hrActor = {
      kind: "user",
      userId: hr.user.id,
      role: "hr",
      email: hr.user.email,
      fullName: hr.profile.full_name,
    };
    const worker = await backend.createUser(adminActor, {
      email: "worker@example.com",
      full_name: "Worker Teste",
      role: "worker",
      password: "WorkerPass123!",
    });
    workerActor = {
      kind: "user",
      userId: worker.user.id,
      role: "worker",
      email: worker.user.email,
      fullName: worker.profile.full_name,
    };

    const adminKeyCreated = await backend.createApiKey(adminActor, {
      client_name: "DSH Importação",
      role: "admin",
    });
    adminKey = adminKeyCreated.key;
    const readKeyCreated = await backend.createApiKey(adminActor, {
      client_name: "DSH Leitura",
      role: "read",
    });
    readKey = readKeyCreated.key;

    const client = await backend.createClient(adminActor, { name: "Cliente Importação" });
    const pA = await backend.createProject(adminActor, {
      name: "Obra Ação",
      number: "A",
      client_id: client.id,
    });
    const pB = await backend.createProject(adminActor, {
      name: "Obra B",
      number: "B",
      client_id: client.id,
    });
    const pC = await backend.createProject(adminActor, { name: "Obra C", number: "C" });
    const pDup1 = await backend.createProject(adminActor, { name: "Obra Duplicada", number: "D1" });
    const pDup2 = await backend.createProject(adminActor, { name: "Obra Duplicada", number: "D2" });
    projects = { pA, pB, pC, pDup1, pDup2 };

    const existing = await backend.createUser(SYSTEM_ACTOR, {
      email: "existente@example.com",
      full_name: "Conta Existente",
      role: "worker",
      password: "Existente123!",
      external_ref: "EQX-EXIST",
      onboarded: true,
    });
    existingWorkerId = existing.user.id;
    existingWorkerHashBefore = (
      await conn.pool.query<{ password_hash: string }>(
        "SELECT password_hash FROM users WHERE id = $1",
        [existingWorkerId]
      )
    ).rows[0].password_hash;
  });

  function makeImportEnv(
    transportKind: "json" | "none" | "failing" = "json",
    overrides: RawEnv = {}
  ): {
    config: AppConfig;
    email: EmailService;
    auth: AuthService;
    employeeAdmin: EmployeeAdminService;
    service: WorkersImportService;
    jsonTransport: JsonEmailTransport | null;
    failingTransport: EmailTransport | null;
  } {
    const jsonTransport = transportKind === "json" ? createJsonTransport({ log: false }) : null;
    const failingTransport: EmailTransport | null =
      transportKind === "failing"
        ? {
            kind: "smtp",
            async send() {
              throw new Error("SMTP indisponível (simulado)");
            },
          }
        : null;
    const config = envConfig({
      EMAIL_TRANSPORT: transportKind === "none" ? "none" : transportKind === "json" ? "json" : "smtp",
      ...(transportKind === "failing"
        ? { SMTP_HOST: "smtp.example.com", EMAIL_FROM: "no-reply@example.com" }
        : {}),
      ...overrides,
    });
    const email = createEmailService(config, jsonTransport ?? failingTransport, {
      log: createDbEmailLogSink(db),
    });
    const auth = createAuthService(db, { config, enforceRateLimit: false });
    const employeeAdmin = createEmployeeAdminService({ backend, auth, email, config });
    const service = createWorkersImportService({ db, backend, employeeAdmin });
    return { config, email, auth, employeeAdmin, service, jsonTransport, failingTransport };
  }

  function csvBytes(csv: string): Uint8Array {
    return new TextEncoder().encode(csv);
  }

  function tokenFromUrl(url: string | null): string {
    if (!url) throw new Error("URL ausente");
    return new URL(url).searchParams.get("token") ?? "";
  }

  function nextIp(): string {
    ipSeq += 1;
    return `10.212.${Math.floor(ipSeq / 250) % 250}.${(ipSeq % 250) + 1}`;
  }

  function apiRequest(
    body: unknown,
    options: { key?: string; raw?: string; ip?: string } = {}
  ): Request {
    const headers = new Headers({ "content-type": "application/json" });
    if (options.key) headers.set("authorization", `Bearer ${options.key}`);
    headers.set("x-forwarded-for", options.ip ?? nextIp());
    return new Request("http://localhost:3000/api/v1/import/trabalhadores", {
      method: "POST",
      headers,
      body: options.raw !== undefined ? options.raw : JSON.stringify(body),
    });
  }

  function hrRequest(form: FormData): Request {
    return new Request("http://localhost:3000/api/hr/import/trabalhadores", {
      method: "POST",
      body: form,
    });
  }

  async function userCount(): Promise<number> {
    const rows = await db.select({ n: count() }).from(users);
    return Number(rows[0]?.n ?? 0);
  }

  function sessionUser(actor: Extract<Actor, { kind: "user" }>) {
    return {
      id: actor.userId,
      email: actor.email ?? "",
      fullName: actor.fullName ?? "",
      role: actor.role,
      disabled: false,
      tokenVersion: 0,
      onboarded: true,
      requiresApproval: false,
      externalRef: null,
      emailVerifiedAt: null,
    };
  }

  // ── 1. Pré-visualização ────────────────────────────────────────────────────

  it("pré-visualiza CSV misto (aspas, ;/,, obras, duplicados, conflitos) sem escrever", async () => {
    const env = makeImportEnv("json");
    const csv = [
      "full_name;email;external_ref;projects;role;departamento",
      'João Silva;joao@example.com;EQX-1001;"Obra Ação|Obra B";admin;Produção',
      `Ana Costa;ana@example.com;EQX-1002;${projects.pC.id};worker;Produção`,
      "Bruno;bruno@example.com;EQX-1003;obra duplicada;worker;",
      "Carla;carla@example.com;EQX-1004;Obra Inexistente;worker;",
      "Dup Ref;dup1@example.com;EQX-1005;;worker;",
      "Dup Ref 2;dup2@example.com;eqx-1005;;worker;",
      "Email Dup 1;mesmo@example.com;EQX-1006;;worker;",
      "Email Dup 2;mesmo@example.com;EQX-1007;;worker;",
      "Existente;existente@example.com;EQX-1008;;worker;",
      "Existente Ref;novo@example.com;eqx-exist;;worker;",
      "Sem Email;email-invalido;EQX-1009;;worker;",
    ].join("\r\n");
    const before = await userCount();
    const preview = await env.service.preview(adminActor, {
      csvBytes: csvBytes(csv),
      fileName: "importacao.csv",
    });
    expect(preview.dry_run).toBe(true);
    expect(preview.delimiter).toBe(";");
    expect(preview.summary).toEqual({
      total_rows: 11,
      valid_rows: 2,
      error_rows: 9,
      warning_rows: 0,
      duplicate_rows: 4,
    });
    expect(preview.rows).toHaveLength(11);
    expect(preview.error_rows).toHaveLength(9);
    expect(preview.warnings.join(" ")).toContain("role");
    expect(preview.warnings.join(" ")).toContain("departamento");
    expect(preview.columns.find((column) => column.header === "role")?.field).toBeNull();

    const joao = preview.rows[0];
    expect(joao.status).toBe("valid");
    expect(joao.full_name).toBe("João Silva");
    expect(joao.email).toBe("joao@example.com");
    expect(joao.projects.map((project) => project.name)).toEqual(["Obra Ação", "Obra B"]);
    expect(joao.project_ids).toEqual([projects.pA.id, projects.pB.id]);

    const ana = preview.rows[1];
    expect(ana.status).toBe("valid");
    expect(ana.project_ids).toEqual([projects.pC.id]);

    expect(preview.rows[2].errors.join(" ")).toContain("ambígua");
    expect(preview.rows[3].errors.join(" ")).toContain("Obra não encontrada");
    expect(preview.rows[4].errors.join(" ")).toContain("duplicado no ficheiro");
    expect(preview.rows[5].errors.join(" ")).toContain("duplicado no ficheiro");
    expect(preview.rows[6].errors.join(" ")).toContain("Email duplicado no ficheiro");
    expect(preview.rows[7].errors.join(" ")).toContain("Email duplicado no ficheiro");
    expect(preview.rows[8].errors.join(" ")).toContain("Já existe um utilizador com este email");
    expect(preview.rows[9].errors.join(" ")).toContain("external_ref já está associado");
    expect(preview.rows[10].errors.join(" ")).toContain("Email inválido");

    // Nada foi escrito.
    expect(await userCount()).toBe(before);
    const inviteRows = await db.select({ n: count() }).from(inviteTokens);
    expect(Number(inviteRows[0]?.n ?? 0)).toBe(0);
    const importAudits = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "import.workers"));
    expect(importAudits).toHaveLength(0);
  });

  it("pré-visualização respeita mapeamento explícito e limites", async () => {
    const env = makeImportEnv("json");
    const csv = ["email,full_name,external_ref,projects", "x@example.com,Xavier,EQX-2001,Obra B"].join(
      "\n"
    );
    const preview = await env.service.preview(adminActor, {
      csvBytes: csvBytes(csv),
      mapping: { full_name: 1, email: 0, external_ref: 2, projects: 3 },
    });
    expect(preview.mapping).toEqual({ full_name: 1, email: 0, external_ref: 2, projects: 3 });
    expect(preview.summary.valid_rows).toBe(1);
    expect(preview.rows[0].project_ids).toEqual([projects.pB.id]);

    // Sem projects mapeado: cria sem obras e avisa.
    const noProjects = await env.service.preview(adminActor, {
      csvBytes: csvBytes(csv),
      mapping: { full_name: 1, email: 0, external_ref: 2, projects: null },
    });
    expect(noProjects.rows[0].project_ids).toEqual([]);
    expect(noProjects.warnings.join(" ")).toContain("projects não mapeada");

    // Coluna obrigatória em falta -> 400 seguro.
    await expect(
      env.service.preview(adminActor, {
        csvBytes: csvBytes("full_name,email\nA,a@example.com\n"),
      })
    ).rejects.toThrowError(/Faltam colunas obrigatórias/);

    // Acima de 500 linhas -> 400; acima de 2 MB -> 413.
    const tooMany = ["full_name,email,external_ref"]
      .concat(
        Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, index) => `P${index},p${index}@example.com,E${index}`)
      )
      .join("\n");
    await expect(
      env.service.preview(adminActor, { csvBytes: csvBytes(tooMany) })
    ).rejects.toThrowError(/máximo é 500/);
    await expect(
      env.service.preview(adminActor, { csvBytes: new Uint8Array(MAX_CSV_BYTES + 1) })
    ).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE", status: 413 });

    // Encoding inválido -> 400.
    await expect(
      env.service.preview(adminActor, { csvBytes: new Uint8Array([0xff, 0xfe, 0x00]) })
    ).rejects.toThrowError(/UTF-8/);

    // Worker não pode pré-visualizar.
    await expect(
      env.service.preview(workerActor, { csvBytes: csvBytes(csv) })
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  // ── 2. Commit, convites, parcial e idempotência ────────────────────────────

  it("commit cria contas worker, obras e convites; é parcial, idempotente e auditado", async () => {
    const env = makeImportEnv("json");
    const csv = [
      "full_name,email,external_ref,projects,role",
      "João Silva,Joao@Example.com,EQX-3001,obra acao|Obra B,admin",
      "Ana Costa,ana@example.com,EQX-3002,,",
      "Rui Santos,rui@example.com,EQX-3003,OBRA B,worker",
      "Sem Projeto,projeto@example.com,EQX-3004,Obra Inexistente,worker",
      "Existente,existente@example.com,EQX-3005,,worker",
      "Ref Existente,ref@example.com,eqx-exist,,worker",
      "Email Existente,outro@example.com,EQX-3006,,worker",
      "Email Duplicado A,dup@example.com,EQX-3007,,worker",
      "Email Duplicado B,dup@example.com,EQX-3008,,worker",
    ].join("\n");
    // A linha "Email Existente" usa o email existente para testar conflito.
    const fixedCsv = csv.replace(
      "Email Existente,outro@example.com,EQX-3006,,worker",
      "Email Existente,existente@example.com,EQX-3006,,worker"
    );
    const before = await userCount();
    const result = await env.service.commit(adminActor, {
      csvBytes: csvBytes(fixedCsv),
      fileName: "lote-1.csv",
    });
    expect(result.dry_run).toBe(false);
    expect(result.batch_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.summary).toEqual({
      total_rows: 9,
      created: 3,
      failed: 6,
      invite_sent: 3,
      invite_fallback: 0,
      warning_rows: 0,
    });
    expect(await userCount()).toBe(before + 3);

    // Resultados por linha.
    const byRef = new Map(result.rows.map((row) => [row.external_ref, row]));
    const joao = byRef.get("EQX-3001")!;
    expect(joao.status).toBe("success");
    expect(joao.email).toBe("joao@example.com");
    expect(joao.invite).toMatchObject({ sent: true });
    expect(joao.invite?.url).toContain("http://localhost:3000/auth/set-password?token=");
    expect(joao.projects.map((project) => project.name)).toEqual(["Obra Ação", "Obra B"]);
    expect(byRef.get("EQX-3002")!.status).toBe("success");
    expect(byRef.get("EQX-3003")!.status).toBe("success");
    expect(byRef.get("EQX-3003")!.projects.map((project) => project.name)).toEqual(["Obra B"]);
    for (const ref of ["EQX-3004", "EQX-3005", "EQX-3006", "EQX-3007", "EQX-3008"]) {
      const row = byRef.get(ref);
      expect(row?.status, ref).toBe("error");
      expect(row?.invite, ref).toBeNull();
      expect(row?.user_id, ref).toBeNull();
    }
    expect(byRef.get("EQX-3004")!.errors.join(" ")).toContain("Obra não encontrada");
    expect(byRef.get("EQX-3005")!.errors.join(" ")).toContain("Já existe um utilizador");
    expect(byRef.get("EQX-3006")!.errors.join(" ")).toContain("Já existe um utilizador");
    expect(byRef.get("eqx-exist")!.errors.join(" ")).toContain("external_ref já está associado");
    expect(byRef.get("EQX-3007")!.errors.join(" ")).toContain("Email duplicado no ficheiro");
    expect(byRef.get("EQX-3008")!.errors.join(" ")).toContain("Email duplicado no ficheiro");

    // Contas criadas: worker, external_ref, email normalizado, onboarded=false, obras.
    const joaoProfile = (
      await db.select().from(profiles).where(eq(profiles.id, joao.user_id!)).limit(1)
    )[0];
    expect(joaoProfile.role).toBe("worker");
    expect(joaoProfile.externalRef).toBe("EQX-3001");
    expect(joaoProfile.email).toBe("joao@example.com");
    expect(joaoProfile.onboarded).toBe(false);
    const assigned = await conn.pool.query<{ project_id: string }>(
      "SELECT project_id FROM worker_projects WHERE worker_id = $1 ORDER BY project_id",
      [joao.user_id]
    );
    expect(assigned.rows.map((row) => row.project_id).sort()).toEqual(
      [projects.pA.id, projects.pB.id].sort()
    );
    const joaoUser = (
      await conn.pool.query<{ email: string; disabled: boolean }>(
        "SELECT email, disabled FROM users WHERE id = $1",
        [joao.user_id]
      )
    ).rows[0];
    expect(joaoUser).toEqual({ email: "joao@example.com", disabled: false });

    // Convites: tokens guardados em hash (nunca em claro); consumo funciona.
    const tokenJoao = tokenFromUrl(joao.invite!.url);
    expect(tokenJoao.length).toBeGreaterThan(20);
    const tokenRows = await conn.pool.query<{ email: string; token: string }>(
      "SELECT email, token FROM invite_tokens WHERE email IN ('joao@example.com','ana@example.com','rui@example.com')"
    );
    expect(tokenRows.rows).toHaveLength(3);
    expect(tokenRows.rows.some((row) => row.token === tokenJoao)).toBe(false);
    expect(tokenRows.rows.some((row) => row.token === hashToken(tokenJoao))).toBe(true);
    const consumed = await env.auth.consumeInviteToken({
      token: tokenJoao,
      password: "ImportPass123!",
      ip: "10.212.0.10",
    });
    expect(consumed.email).toBe("joao@example.com");
    const verified = await env.auth.verifyCredentials({
      email: "joao@example.com",
      password: "ImportPass123!",
      ip: "10.212.0.11",
    });
    expect(verified?.role).toBe("worker");

    // email_log: 3 convites enviados, sem tokens/URLs no contexto.
    const logs = await db.select().from(emailLog);
    expect(logs).toHaveLength(3);
    expect(logs.every((log) => log.type === "invite" && log.status === "sent")).toBe(true);
    expect(logs.every((log) => log.provider === "json")).toBe(true);
    const logsJson = JSON.stringify(logs);
    expect(logsJson).not.toContain(tokenJoao);
    expect(logsJson).not.toContain("/auth/set-password?token=");

    // Auditoria de lote + por conta; sem tokens/URLs.
    const importAudits = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "import.workers"));
    expect(importAudits).toHaveLength(1);
    expect(importAudits[0].entityId).toBe(result.batch_id);
    expect(importAudits[0].entityType).toBe("import");
    expect(importAudits[0].details).toMatchObject({
      batch_id: result.batch_id,
      file_name: "lote-1.csv",
      total_rows: 9,
      created: 3,
      failed: 6,
      invite_sent: 3,
      invite_fallback: 0,
    });
    const auditRows = await db.select().from(auditLog);
    const auditJson = JSON.stringify(auditRows);
    for (const row of result.rows) {
      if (row.invite?.url) {
        const token = tokenFromUrl(row.invite.url);
        expect(auditJson).not.toContain(token);
      }
    }
    expect(auditJson).not.toContain("/auth/set-password?token=");
    const createdIds = new Set(
      result.rows.filter((row) => row.status === "success").map((row) => row.user_id)
    );
    const userCreateAudits = auditRows.filter(
      (row) => row.action === "user.create" && row.entityId !== null && createdIds.has(row.entityId)
    );
    expect(userCreateAudits).toHaveLength(3);
    const inviteCreateAudits = auditRows.filter(
      (row) => row.action === "invite.create" && row.entityId !== null && createdIds.has(row.entityId)
    );
    expect(inviteCreateAudits).toHaveLength(3);

    // Conta existente não foi alterada.
    const existingAfter = (
      await conn.pool.query<{ password_hash: string; external_ref: string; full_name: string }>(
        `SELECT u.password_hash, p.external_ref, p.full_name
         FROM users u JOIN profiles p ON p.id = u.id WHERE u.id = $1`,
        [existingWorkerId]
      )
    ).rows[0];
    expect(existingAfter.password_hash).toBe(existingWorkerHashBefore);
    expect(existingAfter.external_ref).toBe("EQX-EXIST");
    expect(existingAfter.full_name).toBe("Conta Existente");

    // Reenvio do mesmo CSV: não duplica contas nem convites; tudo em erro.
    const usersAfterFirst = await userCount();
    const logsAfterFirst = logs.length;
    const second = await env.service.commit(adminActor, {
      csvBytes: csvBytes(fixedCsv),
      fileName: "lote-1.csv",
    });
    expect(second.summary).toMatchObject({
      total_rows: 9,
      created: 0,
      failed: 9,
      invite_sent: 0,
      invite_fallback: 0,
    });
    expect(second.batch_id).not.toBe(result.batch_id);
    expect(await userCount()).toBe(usersAfterFirst);
    expect((await db.select().from(emailLog)).length).toBe(logsAfterFirst);
    const tokenCountAfter = await conn.pool.query<{ n: string }>(
      "SELECT count(*)::text AS n FROM invite_tokens"
    );
    expect(Number(tokenCountAfter.rows[0].n)).toBe(3);
    const importAuditsAfter = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "import.workers"));
    expect(importAuditsAfter).toHaveLength(2);
    expect(importAuditsAfter.some((row) => row.entityId === second.batch_id)).toBe(true);
  });

  // ── 3. Fallback de convite ─────────────────────────────────────────────────

  it("transporte none: cria conta e devolve link de fallback; email_log skipped", async () => {
    const env = makeImportEnv("none");
    const csv = "full_name,email,external_ref,projects\nFallback Um,fallback1@example.com,EQX-4001,Obra B\n";
    const result = await env.service.commit(adminActor, { csvBytes: csvBytes(csv) });
    expect(result.summary).toMatchObject({ created: 1, failed: 0, invite_sent: 0, invite_fallback: 1 });
    const row = result.rows[0];
    expect(row.status).toBe("success");
    expect(row.invite?.sent).toBe(false);
    expect(row.invite?.error).toContain("não configurado");
    expect(row.invite?.url).toContain("/auth/set-password?token=");
    const token = tokenFromUrl(row.invite!.url);
    const logs = await db.select().from(emailLog);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ type: "invite", status: "skipped", provider: "none" });
    expect(JSON.stringify(logs)).not.toContain(token);
    const consumed = await env.auth.consumeInviteToken({
      token,
      password: "Fallback123!",
      ip: "10.212.0.20",
    });
    expect(consumed.email).toBe("fallback1@example.com");
    // A conta existe com a obra atribuída.
    const assigned = await conn.pool.query<{ project_id: string }>(
      "SELECT project_id FROM worker_projects WHERE worker_id = $1",
      [row.user_id]
    );
    expect(assigned.rows.map((item) => item.project_id)).toEqual([projects.pB.id]);
  });

  it("falha SMTP: cria conta na mesma, devolve link de fallback e regista failed sanitizado", async () => {
    const env = makeImportEnv("failing");
    const csv = "full_name,email,external_ref\nFalha SMTP,smtp.falha@example.com,EQX-4002\n";
    const result = await env.service.commit(adminActor, { csvBytes: csvBytes(csv) });
    expect(result.summary).toMatchObject({ created: 1, failed: 0, invite_sent: 0, invite_fallback: 1 });
    const row = result.rows[0];
    expect(row.status).toBe("success");
    expect(row.invite?.sent).toBe(false);
    expect(row.invite?.url).toContain("/auth/set-password?token=");
    expect(row.invite?.error).toBeTruthy();
    const token = tokenFromUrl(row.invite!.url);
    const logs = await db.select().from(emailLog);
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe("failed");
    expect(logs[0].type).toBe("invite");
    expect(logs[0].error ?? "").toContain("SMTP indisponível");
    expect(JSON.stringify(logs)).not.toContain(token);
    const consumed = await env.auth.consumeInviteToken({
      token,
      password: "FalhaSmtp123!",
      ip: "10.212.0.21",
    });
    expect(consumed.email).toBe("smtp.falha@example.com");
  });

  // ── 4. API v1 ──────────────────────────────────────────────────────────────

  it("API v1: permissões, dry_run por omissão, commit, limites e auditoria apiKey", async () => {
    const csv = "full_name,email,external_ref,projects\nAPI Um,api1@example.com,EQX-5001,Obra B\n";

    const noKey = await importApiRoute.POST(apiRequest({ csv }));
    expect(noKey.status).toBe(401);
    const readAttempt = await importApiRoute.POST(apiRequest({ csv }, { key: readKey }));
    expect(readAttempt.status).toBe(403);

    const beforePreview = await userCount();
    const previewRes = await importApiRoute.POST(
      apiRequest({ csv, mapping: { full_name: 0, email: 1, external_ref: 2, projects: 3 } }, { key: adminKey })
    );
    expect(previewRes.status).toBe(200);
    expect(previewRes.headers.get("cache-control")).toBe("no-store");
    const previewJson = await previewRes.json();
    expect(previewJson).toMatchObject({ ok: true, dry_run: true });
    expect(previewJson.summary).toMatchObject({ total_rows: 1, valid_rows: 1, error_rows: 0 });
    expect(await userCount()).toBe(beforePreview);

    // Commit explícito.
    const commitRes = await importApiRoute.POST(
      apiRequest({ csv, dry_run: false }, { key: adminKey })
    );
    expect(commitRes.status).toBe(201);
    expect(commitRes.headers.get("cache-control")).toBe("no-store");
    const commitJson = await commitRes.json();
    expect(commitJson).toMatchObject({ ok: true, dry_run: false });
    expect(commitJson.summary).toMatchObject({ created: 1, failed: 0, invite_fallback: 1 });
    const url: string = commitJson.rows[0].invite.url;
    expect(url).toContain("/auth/set-password?token=");
    const token = tokenFromUrl(url);
    expect(JSON.stringify(commitJson)).not.toContain("token_hash");
    expect(await userCount()).toBe(beforePreview + 1);

    // Reenvio (commit) -> 200 porque não criou nenhuma conta.
    const repeatRes = await importApiRoute.POST(
      apiRequest({ csv, mode: "commit" }, { key: adminKey })
    );
    expect(repeatRes.status).toBe(200);
    const repeatJson = await repeatRes.json();
    expect(repeatJson.summary).toMatchObject({ created: 0, failed: 1 });
    expect(repeatJson.rows[0].errors.join(" ")).toContain("já está associado");

    // Auditoria com ator apiKey; sem token.
    const audits = await db.select().from(auditLog).where(eq(auditLog.action, "import.workers"));
    expect(audits).toHaveLength(2);
    expect(audits.every((row) => row.actorType === "apiKey" && row.actorRole === "admin")).toBe(true);
    expect(JSON.stringify(audits)).not.toContain(token);
    expect(JSON.stringify(audits)).not.toContain("/auth/set-password?token=");

    // Limites e erros seguros.
    const tooMany = ["full_name,email,external_ref"]
      .concat(
        Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, index) => `P${index},p${index}@example.com,E${index}`)
      )
      .join("\n");
    const tooManyRes = await importApiRoute.POST(apiRequest({ csv: tooMany }, { key: adminKey }));
    expect(tooManyRes.status).toBe(400);
    expect((await tooManyRes.json()).code).toBe("VALIDATION");

    const tooBigRes = await importApiRoute.POST(
      apiRequest({ csv: "x".repeat(MAX_CSV_BYTES + 1) }, { key: adminKey })
    );
    expect(tooBigRes.status).toBe(413);
    expect((await tooBigRes.json()).code).toBe("PAYLOAD_TOO_LARGE");

    const badMapping = await importApiRoute.POST(
      apiRequest({ csv, mapping: { role: 0 } }, { key: adminKey })
    );
    expect(badMapping.status).toBe(400);

    const invalidJson = await importApiRoute.POST(
      apiRequest(null, { key: adminKey, raw: "{" })
    );
    expect(invalidJson.status).toBe(400);
    expect((await invalidJson.json()).code).toBe("VALIDATION");
  });

  // ── 5. Rota admin/RH (sessão) e template ───────────────────────────────────

  it("rota HR (sessão): 401/403/200/201, template CSV e página de importação", async () => {
    function buildForm(csv: string, mode: "preview" | "commit"): FormData {
      const form = new FormData();
      form.append("file", new File([csv], "trabalhadores.csv", { type: "text/csv" }));
      form.append("mode", mode);
      return form;
    }
    const csv = "full_name,email,external_ref,projects\nSessão Um,sessao1@example.com,EQX-6001,Obra B\n";

    sessionMock.user = null;
    const unauthPost = await importHrRoute.POST(hrRequest(buildForm(csv, "preview")));
    expect(unauthPost.status).toBe(401);
    const unauthTemplate = await importTemplateRoute.GET();
    expect(unauthTemplate.status).toBe(401);

    sessionMock.user = sessionUser(workerActor);
    const workerPost = await importHrRoute.POST(hrRequest(buildForm(csv, "preview")));
    expect(workerPost.status).toBe(403);
    const workerTemplate = await importTemplateRoute.GET();
    expect(workerTemplate.status).toBe(403);

    sessionMock.user = sessionUser(hrActor);
    const previewRes = await importHrRoute.POST(hrRequest(buildForm(csv, "preview")));
    expect(previewRes.status).toBe(200);
    const previewJson = await previewRes.json();
    expect(previewJson).toMatchObject({ ok: true, dry_run: true });
    expect(previewJson.summary).toMatchObject({ valid_rows: 1 });

    sessionMock.user = sessionUser(adminActor);
    const commitRes = await importHrRoute.POST(hrRequest(buildForm(csv, "commit")));
    expect(commitRes.status).toBe(201);
    const commitJson = await commitRes.json();
    expect(commitJson.summary).toMatchObject({ created: 1, failed: 0, invite_fallback: 1 });
    expect(commitJson.rows[0].invite.url).toContain("/auth/set-password?token=");
    const created = await db
      .select()
      .from(profiles)
      .where(eq(profiles.externalRef, "EQX-6001"))
      .limit(1);
    expect(created[0]?.role).toBe("worker");

    const templateRes = await importTemplateRoute.GET();
    expect(templateRes.status).toBe(200);
    expect(templateRes.headers.get("content-type")).toContain("text/csv");
    expect(templateRes.headers.get("content-disposition")).toContain("modelo-importacao-trabalhadores.csv");
    const templateText = await templateRes.text();
    expect(templateText).toContain("full_name,email,external_ref,projects");

    // Página admin: renderiza o formulário e o link do modelo.
    const element = await ImportUsersPage();
    const html = renderToStaticMarkup(element);
    expect(html).toContain("Importar trabalhadores (CSV)");
    expect(html).toContain("/api/hr/import/trabalhadores/modelo");
    expect(html).toContain("500 linhas");
    expect(html).toContain("UTF-8");
  });
});
