/**
 * v10.13 - Ledger: rate limit por chave admin (A2), convite nao bloqueante
 * no POST /api/v1/trabalhadores (M2), auditoria de validacao/eliminacao de
 * folhas/entradas, retencao (servico + cron agendado) e seed com submitted_at.
 *
 * Requer TEST_DATABASE_URL (BD descartavel; nome com "test" ou
 * ALLOW_DESTRUCTIVE_DB_TESTS=1). Nunca apontar para producao/eqx_hr.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, createDatabase, type Database, type DatabaseConnection } from "@/lib/db";
import {
  auditLog,
  emailLog,
  emailVerificationTokens,
  inviteTokens,
  passwordResetTokens,
  userSessions,
  users,
} from "@/lib/db/schema";
import { createLocalBackend } from "@/lib/backend/local";
import type { Backend } from "@/lib/backend/types";
import { SYSTEM_ACTOR, type Actor } from "@/lib/backend/authz";
import { createAuthService } from "@/lib/auth/service";
import { hashToken } from "@/lib/auth/tokens";
import {
  createEmailService,
  type EmailTransport,
} from "@/lib/email";
import { createDbEmailLogSink } from "@/lib/email-log";
import { createEmployeeAdminService } from "@/lib/employees-admin";
import { parseConfig, type AppConfig, type RawEnv } from "@/lib/config";
import { resetRateLimits } from "@/lib/rate-limit";
import { authenticateApiV1 } from "@/lib/api-v1";
import { flushBackgroundQueue } from "@/lib/background-queue";
import { maybeRunScheduledRetention, runRetention } from "@/lib/retention";
import * as trabalhadoresRoute from "@/app/api/v1/trabalhadores/route";
import * as clientesRoute from "@/app/api/v1/clientes/route";
import * as cronRoute from "@/app/api/cron/notify-emails/route";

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

describeDb("v10.13: rate limit admin, convite assincrono, auditoria de folhas e retencao", () => {
  let conn: DatabaseConnection;
  let db: Database;
  let backend: Backend;
  let adminActor: Extract<Actor, { kind: "user" }>;
  let adminKey: string;
  let adminKeyActor: Extract<Actor, { kind: "apiKey" }>;
  let readKey: string;

  beforeAll(async () => {
    conn = createDatabase(TEST_DATABASE_URL!, { max: 10, applicationName: "ledger-v113-test" });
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
    delete process.env.CRON_SECRET;

    backend = createLocalBackend(db);
  });

  afterAll(async () => {
    await flushBackgroundQueue().catch(() => {});
    try {
      await closeDb();
    } catch {
      // sem ligacao singleton
    }
    if (conn) await conn.close();
  });

  beforeEach(async () => {
    await flushBackgroundQueue().catch(() => {});
    await conn.pool.query(TRUNCATE_SQL);
    resetRateLimits();
    process.env.EMAIL_TRANSPORT = "none";
    delete process.env.CRON_SECRET;
    await conn.pool.query(
      "UPDATE email_automation_settings SET enabled = true, cron_schedule = '0 9 * * *' WHERE id = 1"
    );

    const admin = await backend.createUser(SYSTEM_ACTOR, {
      email: "admin@example.com",
      full_name: "Admin Teste",
      role: "admin",
      password: "AdminPass123!",
    });
    adminActor = {
      kind: "user",
      userId: admin.user.id,
      role: "admin",
      email: admin.user.email,
      fullName: admin.profile.full_name,
    };
    const adminCreated = await backend.createApiKey(adminActor, {
      client_name: "DSH Admin v113",
      role: "admin",
    });
    adminKey = adminCreated.key;
    adminKeyActor = (await backend.authenticateApiKey(adminKey)) as Extract<Actor, { kind: "apiKey" }>;
    const readCreated = await backend.createApiKey(adminActor, {
      client_name: "DSH Leitura v113",
      role: "read",
    });
    readKey = readCreated.key;
  });

  function req(
    method: string,
    url: string,
    options: { key?: string; body?: unknown; ip?: string; headers?: Record<string, string> } = {}
  ): Request {
    const headers = new Headers(options.headers ?? {});
    if (options.key) headers.set("authorization", `Bearer ${options.key}`);
    if (options.body !== undefined) headers.set("content-type", "application/json");
    if (options.ip) headers.set("x-forwarded-for", options.ip);
    return new Request(`http://localhost:3000${url}`, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  }

  async function createAdminKey(name = "DSH Admin Extra"): Promise<{ key: string; actor: Extract<Actor, { kind: "apiKey" }> }> {
    const created = await backend.createApiKey(adminActor, { client_name: name, role: "admin" });
    const actor = (await backend.authenticateApiKey(created.key)) as Extract<Actor, { kind: "apiKey" }>;
    return { key: created.key, actor };
  }

  function tokenFromUrl(url: string | null | undefined): string {
    if (!url) throw new Error("URL de convite ausente");
    return new URL(url).searchParams.get("token") ?? "";
  }

  // ── A2: rate limit por chave API admin ───────────────────────────────────

  it("A2: chave admin tem 600/min por id; read e pedidos sem chave valida mantem 60/min por IP", async () => {
    const ip = "203.0.113.70";
    for (let i = 0; i < 600; i++) {
      const actor = await authenticateApiV1(req("GET", "/api/v1/trabalhadores", { key: adminKey, ip }));
      expect(actor.role).toBe("admin");
    }
    await expect(
      authenticateApiV1(req("GET", "/api/v1/trabalhadores", { key: adminKey, ip }))
    ).rejects.toMatchObject({ code: "RATE_LIMITED", status: 429 });

    // A rota mapeia para 429 com Retry-After.
    const limitedRoute = await clientesRoute.GET(
      req("GET", "/api/v1/clientes", { key: adminKey, ip })
    );
    expect(limitedRoute.status).toBe(429);
    expect(Number(limitedRoute.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect((await limitedRoute.json()).code).toBe("RATE_LIMITED");

    // Outra chave admin do mesmo IP nao e afetada (chaveado por id da chave).
    const second = await createAdminKey("DSH Admin Dois");
    const secondActor = await authenticateApiV1(
      req("GET", "/api/v1/trabalhadores", { key: second.key, ip })
    );
    expect(secondActor.role).toBe("admin");

    // Chave read no mesmo IP: 60/min.
    for (let i = 0; i < 60; i++) {
      await authenticateApiV1(req("GET", "/api/v1/trabalhadores", { key: readKey, ip }));
    }
    await expect(
      authenticateApiV1(req("GET", "/api/v1/trabalhadores", { key: readKey, ip }))
    ).rejects.toMatchObject({ code: "RATE_LIMITED", status: 429 });

    // Mesmo com o IP esgotado por chaves read, a chave admin continua a passar
    // (o limite admin e por chave, nao por IP).
    await expect(
      authenticateApiV1(req("GET", "/api/v1/trabalhadores", { key: second.key, ip }))
    ).resolves.toMatchObject({ role: "admin" });

    // Chave invalida: 60 tentativas/min por IP; a 61.ª e 429.
    const badIp = "203.0.113.71";
    const badKey = `ldg_${"0".repeat(48)}`;
    for (let i = 0; i < 60; i++) {
      await expect(
        authenticateApiV1(req("GET", "/api/v1/trabalhadores", { key: badKey, ip: badIp }))
      ).rejects.toMatchObject({ code: "UNAUTHENTICATED", status: 401 });
    }
    await expect(
      authenticateApiV1(req("GET", "/api/v1/trabalhadores", { key: badKey, ip: badIp }))
    ).rejects.toMatchObject({ code: "RATE_LIMITED", status: 429 });

    // Sem chave: 60/min por IP.
    const noKeyIp = "203.0.113.72";
    for (let i = 0; i < 60; i++) {
      await expect(
        authenticateApiV1(req("GET", "/api/v1/trabalhadores", { ip: noKeyIp }))
      ).rejects.toMatchObject({ code: "UNAUTHENTICATED", status: 401 });
    }
    await expect(
      authenticateApiV1(req("GET", "/api/v1/trabalhadores", { ip: noKeyIp }))
    ).rejects.toMatchObject({ code: "RATE_LIMITED", status: 429 });
  });

  // ── M2: convite nao bloqueante no POST /api/v1/trabalhadores ─────────────

  it("M2: POST com email configurado responde pending e entrega em segundo plano (email_log pending -> sent)", async () => {
    process.env.EMAIL_TRANSPORT = "json";
    const body = {
      full_name: "João Async",
      email: "joao.async@example.com",
      external_ref: "EQX-V113-1",
    };
    const res = await trabalhadoresRoute.POST(
      req("POST", "/api/v1/trabalhadores", { key: adminKey, body, ip: "10.51.0.1" })
    );
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.ok).toBe(true);
    expect(json.trabalhador).toMatchObject({
      email: "joao.async@example.com",
      external_ref: "EQX-V113-1",
      onboarded: false,
      invite_status: "pendente",
    });
    expect(json.invite).toMatchObject({ sent: false, pending: true });
    expect(json.invite.url).toMatch(/^http:\/\/localhost:3000\/auth\/set-password\?token=/);
    const token = tokenFromUrl(json.invite.url);

    // Conta e token criados antes da entrega; email_log reservado como pending.
    const userRows = await db.select().from(users).where(eq(users.email, "joao.async@example.com"));
    expect(userRows).toHaveLength(1);
    const tokenRows = await db
      .select()
      .from(inviteTokens)
      .where(eq(inviteTokens.email, "joao.async@example.com"));
    expect(tokenRows).toHaveLength(1);
    expect(tokenRows[0].token).toBe(hashToken(token));

    await flushBackgroundQueue();
    const logs = await db.select().from(emailLog);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({
      type: "invite",
      recipient: "joao.async@example.com",
      status: "sent",
      provider: "json",
    });
    expect(logs[0].error).toBeNull();
    expect(logs[0].messageId).toBeTruthy();
    expect(logs[0].context).toMatchObject({
      source: "employees-admin",
      kind: "invite",
      user_id: json.trabalhador.id,
    });
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain("/auth/set-password?token=");

    // Retry com o mesmo external_ref/email nao duplica conta, convite nem email.
    const retry = await trabalhadoresRoute.POST(
      req("POST", "/api/v1/trabalhadores", {
        key: adminKey,
        body: { ...body, email: "outro.async@example.com" },
        ip: "10.51.0.2",
      })
    );
    expect(retry.status).toBe(409);
    expect((await retry.json()).code).toBe("CONFLICT");
    expect(await db.select().from(users)).toHaveLength(2); // admin + joao
    expect(await db.select().from(inviteTokens)).toHaveLength(1);
    expect(await db.select().from(emailLog)).toHaveLength(1);
  });

  it("M2: sem transporte mantem fallback sincrono (sent=false + error) e registo skipped", async () => {
    process.env.EMAIL_TRANSPORT = "none";
    const res = await trabalhadoresRoute.POST(
      req("POST", "/api/v1/trabalhadores", {
        key: adminKey,
        body: { full_name: "Sem Email", email: "sem.email.v113@example.com", external_ref: "EQX-V113-2" },
        ip: "10.52.0.1",
      })
    );
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.invite.sent).toBe(false);
    expect(json.invite.pending).toBeUndefined();
    expect(json.invite.url).toContain("/auth/set-password?token=");
    expect(json.invite.error).toMatch(/não configurado/i);
    const logs = await db.select().from(emailLog);
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe("skipped");
    await flushBackgroundQueue();
  });

  it("M2: envio controlado nao bloqueia a resposta; pending -> sent e falha SMTP -> failed", async () => {
    const cfg = envConfig({
      EMAIL_TRANSPORT: "smtp",
      SMTP_HOST: "smtp.example.com",
      EMAIL_FROM: "no-reply@example.com",
    });
    const authService = createAuthService(db, { config: cfg, enforceRateLimit: false });

    // Transporte bloqueado ate o teste libertar: a resposta nao pode esperar.
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const transport: EmailTransport = {
      kind: "smtp",
      async send() {
        await gate;
        return { messageId: "controlado-1" };
      },
    };
    const mail = createEmailService(cfg, transport, { log: createDbEmailLogSink(db) });
    const service = createEmployeeAdminService({ backend, auth: authService, email: mail, config: cfg, db });
    const created = await service.create(
      adminActor,
      { full_name: "Controlado", email: "controlado@example.com", external_ref: "EQX-V113-3" },
      { asyncInvite: true }
    );
    expect(created.invite).toMatchObject({ sent: false, pending: true });
    const token = tokenFromUrl(created.invite.url);

    // A tarefa pode ja ter arrancado, mas esta bloqueada no transporte: o
    // registo tem de estar pending e a resposta ja foi devolvida.
    const pendingRows = await db.select().from(emailLog);
    expect(pendingRows).toHaveLength(1);
    expect(pendingRows[0]).toMatchObject({
      type: "invite",
      recipient: "controlado@example.com",
      status: "pending",
      provider: "smtp",
      messageId: null,
      error: null,
    });
    expect(JSON.stringify(pendingRows[0])).not.toContain(token);

    release();
    await flushBackgroundQueue();
    const sentRows = await db.select().from(emailLog);
    expect(sentRows).toHaveLength(1);
    expect(sentRows[0].status).toBe("sent");
    expect(sentRows[0].messageId).toBe("controlado-1");
    expect(sentRows[0].error).toBeNull();

    // Falha SMTP em segundo plano: a conta fica criada e email_log passa a failed.
    const failingTransport: EmailTransport = {
      kind: "smtp",
      async send() {
        throw new Error("SMTP indisponível (simulado)");
      },
    };
    const failingMail = createEmailService(cfg, failingTransport, { log: createDbEmailLogSink(db) });
    const failingService = createEmployeeAdminService({
      backend,
      auth: authService,
      email: failingMail,
      config: cfg,
      db,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failed = await failingService.create(
        adminActor,
        { full_name: "Falha", email: "falha.v113@example.com", external_ref: "EQX-V113-4" },
        { asyncInvite: true }
      );
      expect(failed.invite).toMatchObject({ sent: false, pending: true });
      expect(failed.invite.url).toContain("/auth/set-password?token=");
      await flushBackgroundQueue();
      const logs = await db
        .select()
        .from(emailLog)
        .where(eq(emailLog.recipient, "falha.v113@example.com"));
      expect(logs).toHaveLength(1);
      expect(logs[0].status).toBe("failed");
      expect(logs[0].error).toMatch(/SMTP indisponível/);
      expect(JSON.stringify(logs)).not.toContain(tokenFromUrl(failed.invite.url));
      const userRows = await db.select().from(users).where(eq(users.email, "falha.v113@example.com"));
      expect(userRows).toHaveLength(1);
      expect(await db.select().from(emailLog)).toHaveLength(2);
    } finally {
      errorSpy.mockRestore();
    }
  });

  // ── Auditoria de validacao/eliminacao de folhas e entradas ───────────────

  it("audita validacao de folhas (individual e em massa) e eliminacao de folhas/entradas", async () => {
    const worker = await backend.createUser(adminActor, {
      email: "worker.audit@example.com",
      full_name: "Worker Auditoria",
      role: "worker",
      password: "WorkerPass123!",
      onboarded: true,
    });
    const client = await backend.createClient(adminActor, { name: "Cliente Auditoria" });
    const project = await backend.createProject(adminActor, {
      name: "Obra Auditoria",
      number: "AUD-1",
      client_id: client.id,
    });

    const makeSheet = (weekStart: string, weekEnd: string, status: "draft" | "submitted") =>
      backend.createWorkSheet(adminKeyActor, {
        worker_id: worker.user.id,
        week_start: weekStart,
        week_end: weekEnd,
        client: "Cliente Auditoria",
        work_number: "AUD-1",
        project_id: project.id,
        status,
        entries: [
          {
            day: "monday",
            shift: "morning",
            work_description: "Trabalho de auditoria",
            work_type: "new_installation",
            date: weekStart,
            start_time: "08:00",
            end_time: "12:00",
          },
        ],
      });

    // Validacao individual.
    const sheet1 = await makeSheet("2026-12-07", "2026-12-12", "submitted");
    await backend.validateWorkSheet(adminKeyActor, sheet1.id);
    const audit1 = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "sheet.validate"), eq(auditLog.entityId, sheet1.id)));
    expect(audit1).toHaveLength(1);
    expect(audit1[0]).toMatchObject({
      actorType: "apiKey",
      actorId: adminKeyActor.keyId,
      entityType: "work_sheet",
      entityId: sheet1.id,
    });
    expect(audit1[0].details).toMatchObject({
      worker_id: worker.user.id,
      week_start: "2026-12-07",
      status_before: "submitted",
      status_after: "reviewed",
      bulk: false,
    });

    // Validacao em massa (so atualiza submitted -> reviewed).
    const sheet2 = await makeSheet("2026-11-30", "2026-12-05", "submitted");
    const bulkResult = await backend.validateWorkSheets(adminKeyActor, [sheet2.id]);
    expect(bulkResult.count).toBe(1);
    const audit2 = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "sheet.validate"), eq(auditLog.entityId, sheet2.id)));
    expect(audit2).toHaveLength(1);
    expect(audit2[0].details).toMatchObject({
      worker_id: worker.user.id,
      week_start: "2026-11-30",
      status_before: "submitted",
      status_after: "reviewed",
      bulk: true,
    });

    // Eliminacao de entrada.
    const sheet2Full = await backend.getWorkSheet(adminKeyActor, sheet2.id, { include_entries: true });
    const entryId = sheet2Full.work_entries?.[0]?.id;
    expect(entryId).toBeTruthy();
    await backend.deleteWorkEntry(adminKeyActor, entryId!);
    const entryAudit = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "entry.delete"));
    expect(entryAudit).toHaveLength(1);
    expect(entryAudit[0]).toMatchObject({
      actorType: "apiKey",
      actorId: adminKeyActor.keyId,
      entityType: "work_entry",
      entityId: entryId,
    });
    expect(entryAudit[0].details).toMatchObject({
      sheet_id: sheet2.id,
      worker_id: worker.user.id,
      day: "monday",
      shift: "morning",
      date: "2026-11-30",
      work_type: "new_installation",
    });

    // Eliminacao de folha (rascunho) com contagem de entradas.
    const sheet3 = await makeSheet("2026-11-23", "2026-11-28", "draft");
    await backend.deleteWorkSheet(adminKeyActor, sheet3.id);
    const sheetAudit = await db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "sheet.delete"), eq(auditLog.entityId, sheet3.id)));
    expect(sheetAudit).toHaveLength(1);
    expect(sheetAudit[0]).toMatchObject({
      actorType: "apiKey",
      actorId: adminKeyActor.keyId,
      entityType: "work_sheet",
      entityId: sheet3.id,
    });
    expect(sheetAudit[0].details).toMatchObject({
      worker_id: worker.user.id,
      week_start: "2026-11-23",
      status: "draft",
      client: "Cliente Auditoria",
      work_number: "AUD-1",
      entries_count: 1,
    });
    expect(await db.select().from(auditLog).where(eq(auditLog.action, "sheet.delete"))).toHaveLength(1);
  });

  // ── Retencao (servico + agendamento no cron) ──────────────────────────────

  async function seedRetentionRows(userId: string): Promise<void> {
    const old = new Date(Date.now() - 400 * 86_400_000);
    const recent = new Date(Date.now() - 10 * 86_400_000);
    await db.insert(auditLog).values([
      { action: "old.event", createdAt: old },
      { action: "recent.event", createdAt: recent },
    ]);
    await db.insert(emailLog).values([
      {
        type: "invite",
        recipient: "old.ret@example.com",
        subject: "old",
        status: "sent",
        provider: "json",
        createdAt: old,
      },
      {
        type: "invite",
        recipient: "recent.ret@example.com",
        subject: "recent",
        status: "sent",
        provider: "json",
        createdAt: recent,
      },
    ]);
    const d = (days: number) => new Date(Date.now() + days * 86_400_000);
    await db.insert(userSessions).values([
      { userId, expiresAt: d(-40) },
      { userId, expiresAt: d(-5) },
      { userId, expiresAt: d(5) },
      { userId, expiresAt: d(5), revokedAt: d(-40) },
    ]);
    await db.insert(passwordResetTokens).values([
      { userId, tokenHash: "ret-reset-old-expired", expiresAt: d(-40) },
      { userId, tokenHash: "ret-reset-old-used", expiresAt: d(1), usedAt: d(-40) },
      { userId, tokenHash: "ret-reset-active", expiresAt: d(1) },
    ]);
    await db.insert(emailVerificationTokens).values([
      { userId, email: "admin@example.com", tokenHash: "ret-verify-old", expiresAt: d(-40) },
      { userId, email: "admin@example.com", tokenHash: "ret-verify-active", expiresAt: d(1) },
    ]);
    await db.insert(inviteTokens).values([
      { email: "old.ret@example.com", fullName: "Old", token: "ret-invite-old", expiresAt: d(-40) },
      { email: "new.ret@example.com", fullName: "New", token: "ret-invite-active", expiresAt: d(1) },
    ]);
  }

  it("retencao: politica por omissao, contagens e idempotencia diaria", async () => {
    await seedRetentionRows(adminActor.userId);
    const counts = await runRetention(db, { now: new Date() });
    expect(counts).toEqual({
      audit_log: 1, // apenas old.event (400 dias); recent.event (10 dias) fica
      email_log: 1,
      user_sessions: 2,
      password_reset_tokens: 2,
      email_verification_tokens: 1,
      invite_tokens: 1,
    });
  });

  it("retencao agendada: executa uma vez por dia e o cron regista retention.prune", async () => {
    await seedRetentionRows(adminActor.userId);
    const t0 = new Date("2026-12-18T12:00:00.000Z");
    const first = await maybeRunScheduledRetention(db, { now: t0 });
    expect(first.ran).toBe(true);
    expect(first.counts).toMatchObject({
      audit_log: 1, // old.event (400 dias); recent.event fica
      email_log: 1,
      user_sessions: 2,
      password_reset_tokens: 2,
      email_verification_tokens: 1,
      invite_tokens: 1,
    });
    const events = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "retention.prune"));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actorType: "system",
      entityType: "retention",
      entityId: "scheduled",
    });
    expect(events[0].details).toMatchObject({
      audit_days: 365,
      email_days: 365,
      session_grace_days: 30,
      token_grace_days: 30,
    });

    // Dentro de 24 h nao volta a executar.
    const second = await maybeRunScheduledRetention(db, { now: new Date(t0.getTime() + 3_600_000) });
    expect(second.ran).toBe(false);
    expect(second.reason).toContain("24 horas");
    expect(
      await db.select().from(auditLog).where(eq(auditLog.action, "retention.prune"))
    ).toHaveLength(1);

    // Passadas 24 h volta a executar.
    const third = await maybeRunScheduledRetention(db, { now: new Date(t0.getTime() + 25 * 3_600_000) });
    expect(third.ran).toBe(true);
  });

  it("cron agendado corre a retencao e responde com contagens; nao repete no mesmo dia", async () => {
    const old = new Date(Date.now() - 400 * 86_400_000);
    await db.insert(auditLog).values({ action: "old.cron.event", createdAt: old });
    await db.insert(emailLog).values({
      type: "invite",
      recipient: "old.cron@example.com",
      subject: "old",
      status: "sent",
      provider: "json",
      createdAt: old,
    });
    process.env.CRON_SECRET = "v113-cron-secret";
    const auth = { authorization: "Bearer v113-cron-secret" };
    try {
      const firstRes = await cronRoute.GET(
        new Request("http://localhost:3000/api/cron/notify-emails", { headers: auth })
      );
      expect(firstRes.status).toBe(200);
      const firstBody = await firstRes.json();
      expect(firstBody.retention).toMatchObject({ audit_log: 1, email_log: 1 });
      expect(await db.select().from(auditLog).where(eq(auditLog.action, "old.cron.event"))).toHaveLength(0);
      const retentionEvents = await db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "retention.prune"));
      expect(retentionEvents).toHaveLength(1);
      expect(retentionEvents[0].entityId).toBe("scheduled");

      const secondRes = await cronRoute.GET(
        new Request("http://localhost:3000/api/cron/notify-emails", { headers: auth })
      );
      expect(secondRes.status).toBe(200);
      const secondBody = await secondRes.json();
      expect(secondBody.retention).toBeUndefined();
      expect(
        await db.select().from(auditLog).where(eq(auditLog.action, "retention.prune"))
      ).toHaveLength(1);
    } finally {
      delete process.env.CRON_SECRET;
    }
  });

  // ── Seed: submitted_at ────────────────────────────────────────────────────

  it("seed preenche submitted_at nas folhas submetidas e deixa rascunhos a null", async () => {
    execFileSync(process.execPath, ["scripts/seed.mjs"], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: TEST_DATABASE_URL! },
      encoding: "utf8",
      stdio: "pipe",
    });
    const rows = await conn.pool.query<{
      status: string;
      week_start: string;
      week_end: string;
      submitted_at: Date | null;
    }>(
      `SELECT ws.status, ws.week_start::text AS week_start, ws.week_end::text AS week_end, ws.submitted_at
         FROM work_sheets ws
         JOIN profiles p ON p.id = ws.worker_id
        WHERE p.email = 'demo.trabalhador1@example.com'
        ORDER BY ws.week_start`
    );
    const submitted = rows.rows.find((row) => row.status === "submitted");
    const draft = rows.rows.find((row) => row.status === "draft");
    expect(submitted).toBeTruthy();
    expect(draft).toBeTruthy();
    expect(submitted!.submitted_at).toBeInstanceOf(Date);
    expect(new Date(submitted!.submitted_at!).toISOString()).toBe(
      `${submitted!.week_end}T17:00:00.000Z`
    );
    expect(draft!.submitted_at).toBeNull();
  });
});
