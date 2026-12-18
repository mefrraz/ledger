/**
 * Testes de integração dos emails automáticos (Postgres real + migrações).
 *
 * Requerem TEST_DATABASE_URL (BD descartável; nome com "test" ou
 * ALLOW_DESTRUCTIVE_DB_TESTS=1). Nunca apontar para produção/eqx_hr.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import path from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, createDatabase, type Database, type DatabaseConnection } from "@/lib/db";
import { createLocalBackend } from "@/lib/backend/local";
import {
  getEmailAutomationSettings,
  updateEmailAutomationSettings,
} from "@/lib/backend/local/email-automation";
import type { Backend, CreateUserResult } from "@/lib/backend/types";
import { SYSTEM_ACTOR, type Actor } from "@/lib/backend/authz";
import { ForbiddenError, ValidationError } from "@/lib/backend/errors";
import { createEmailService, createJsonTransport } from "@/lib/email";
import { parseConfig, type AppConfig, type RawEnv } from "@/lib/config";
import { runManualCron, runScheduledCron } from "@/lib/cron/automation";
import { GET, POST } from "@/app/api/cron/notify-emails/route";
import type { UserRole } from "@/lib/types";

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

const ENV_KEYS = [
  "DATA_BACKEND",
  "DATABASE_URL",
  "AUTH_SECRET",
  "APP_URL",
  "EMAIL_FROM",
  "ADMIN_EMAIL",
  "EMAIL_TRANSPORT",
  "ADMIN_DIGEST",
  "TZ",
  "NEXT_PUBLIC_APP_NAME",
  "CRON_SECRET",
  "CRON_SCHEDULE",
];

function envConfig(overrides: RawEnv = {}): AppConfig {
  return parseConfig({
    DATA_BACKEND: "local",
    DATABASE_URL: TEST_DATABASE_URL ?? "postgresql://ledger:ledger@localhost:5432/ledger_test",
    AUTH_SECRET: "t".repeat(48),
    APP_URL: "http://localhost:3000",
    EMAIL_FROM: "no-reply@example.com",
    ADMIN_EMAIL: "admin@example.com",
    NEXT_PUBLIC_APP_NAME: "Ledger Test",
    TZ: "Europe/Lisbon",
    ...overrides,
  });
}

describeDb("integração: emails automáticos (definições, agenda, dedupe, endpoint)", () => {
  let conn: DatabaseConnection;
  let db: Database;
  let backend: Backend;
  let savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    // Ambiente mínimo para os helpers que usam getConfig() (ex.: backend e rota).
    process.env.DATA_BACKEND = "local";
    process.env.DATABASE_URL = TEST_DATABASE_URL!;
    process.env.AUTH_SECRET = "t".repeat(48);
    process.env.APP_URL = "http://localhost:3000";
    process.env.EMAIL_FROM = "no-reply@example.com";
    process.env.ADMIN_EMAIL = "admin@example.com";
    process.env.EMAIL_TRANSPORT = "none";
    process.env.TZ = "Europe/Lisbon";
    process.env.NEXT_PUBLIC_APP_NAME = "Ledger Test";
    delete process.env.CRON_SECRET;
    delete process.env.CRON_SCHEDULE;
    delete process.env.ADMIN_DIGEST;

    conn = createDatabase(TEST_DATABASE_URL!, { max: 8, applicationName: "ledger-test-cron" });
    db = conn.db;
    await conn.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
    await conn.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await conn.pool.query("CREATE SCHEMA public");
    const migrationsFolder = path.resolve(process.cwd(), "drizzle");
    await migrate(db, { migrationsFolder });
    await migrate(db, { migrationsFolder });
    backend = createLocalBackend(db);
  });

  afterAll(async () => {
    try {
      await closeDb();
    } catch {
      // sem ligação singleton criada
    }
    if (conn) await conn.close();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  beforeEach(async () => {
    await conn.pool.query(
      `TRUNCATE TABLE audit_log, email_log, user_sessions, email_verification_tokens,
        email_automation_settings, work_entries, work_sheets, worker_projects,
        notifications, invites, invite_tokens, password_reset_tokens, api_keys, weekly_email_log,
        rubricas, projects, clients, profiles, users RESTART IDENTITY CASCADE`
    );
  });

  type UserActor = Extract<Actor, { kind: "user" }>;

  async function createActors() {
    const admin = await backend.createUser(SYSTEM_ACTOR, {
      email: "admin@example.com",
      full_name: "Admin Teste",
      role: "admin",
      password: "AdminPass123!",
    });
    const hr = await backend.createUser(SYSTEM_ACTOR, {
      email: "hr@example.com",
      full_name: "RH Teste",
      role: "hr",
      password: "HrPass123!",
    });
    const w1 = await backend.createUser(SYSTEM_ACTOR, {
      email: "w1@example.com",
      full_name: "Worker One",
      role: "worker",
      password: "WorkerPass123!",
    });
    const actor = (result: CreateUserResult, role: UserRole): UserActor => ({
      kind: "user",
      userId: result.user.id,
      role,
      email: result.user.email,
      fullName: result.profile.full_name,
    });
    return {
      admin,
      hr,
      w1,
      adminActor: actor(admin, "admin"),
      hrActor: actor(hr, "hr"),
      w1Actor: actor(w1, "worker"),
    };
  }

  async function createProject(adminActor: Actor, suffix = "1") {
    const client = await backend.createClient(adminActor, { name: `Cliente ${suffix}` });
    const project = await backend.createProject(adminActor, {
      name: `Obra ${suffix}`,
      number: `OB-${suffix}`,
      client_id: client.id,
      location: "Local",
    });
    return { client, project };
  }

  async function createSubmittedSheet(
    adminActor: Actor,
    workerId: string,
    projectId: string,
    clientName: string,
    weekStart = "2026-12-14"
  ) {
    const start = new Date(`${weekStart}T00:00:00Z`);
    const weekEnd = new Date(start.getTime() + 5 * 86400 * 1000).toISOString().slice(0, 10);
    await backend.createWorkSheet(adminActor, {
      worker_id: workerId,
      week_start: weekStart,
      week_end: weekEnd,
      client: clientName,
      work_number: "OB-1",
      project_id: projectId,
      status: "submitted",
      entries: [{ day: "monday", shift: "morning", start_time: "08:00", end_time: "12:00" }],
    });
  }

  // ── Definições ─────────────────────────────────────────────────────────────

  it("definições: fallback CRON_SCHEDULE, leitura/escrita admin/RH e bloqueio a worker", async () => {
    const { hr, adminActor, hrActor, w1Actor } = await createActors();
    const fallbackConfig = envConfig({ CRON_SCHEDULE: "0 8 * * 1-5" });

    // Sem linha: fallback do ambiente, ativo por omissão.
    const fallback = await getEmailAutomationSettings(db, adminActor, { config: fallbackConfig });
    expect(fallback).toMatchObject({
      enabled: true,
      cron_schedule: "0 8 * * 1-5",
      timezone: "Europe/Lisbon",
      source: "env",
      persisted: false,
    });
    expect(fallback.last_run_at).toBeNull();

    // Worker não lê nem guarda.
    await expect(
      getEmailAutomationSettings(db, w1Actor, { config: fallbackConfig })
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      updateEmailAutomationSettings(
        db,
        w1Actor,
        { enabled: true, cron_schedule: "0 9 * * *" },
        { config: fallbackConfig }
      )
    ).rejects.toBeInstanceOf(ForbiddenError);

    // RH guarda; agenda normalizada; updated_by preenchido.
    const saved = await updateEmailAutomationSettings(
      db,
      hrActor,
      { enabled: false, cron_schedule: "  0   7 * * 1-5 " },
      { config: fallbackConfig, now: new Date("2026-12-18T10:00:00Z") }
    );
    expect(saved).toMatchObject({
      enabled: false,
      cron_schedule: "0 7 * * 1-5",
      source: "db",
      persisted: true,
      timezone: "Europe/Lisbon",
    });
    expect(saved.updated_by).toBe(hr.user.id);
    expect(saved.updated_at?.toISOString()).toBe("2026-12-18T10:00:00.000Z");

    // A linha na BD prevalece sobre o fallback do ambiente.
    const read = await backend.getEmailAutomationSettings(adminActor);
    expect(read).toMatchObject({
      enabled: false,
      cron_schedule: "0 7 * * 1-5",
      source: "db",
      persisted: true,
    });

    // Validação no servidor rejeita agendas inválidas e não altera o guardado.
    await expect(
      updateEmailAutomationSettings(
        db,
        adminActor,
        { enabled: true, cron_schedule: "0 9 * *" },
        { config: fallbackConfig }
      )
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      updateEmailAutomationSettings(
        db,
        adminActor,
        { enabled: true, cron_schedule: "0 9 * * *; rm -rf /" },
        { config: fallbackConfig }
      )
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      updateEmailAutomationSettings(
        db,
        adminActor,
        { enabled: true, cron_schedule: "0 9 31 2 *" },
        { config: fallbackConfig }
      )
    ).rejects.toBeInstanceOf(ValidationError);
    await expect(
      updateEmailAutomationSettings(
        db,
        adminActor,
        { enabled: "sim" as unknown as boolean, cron_schedule: "0 9 * * *" },
        { config: fallbackConfig }
      )
    ).rejects.toBeInstanceOf(ValidationError);

    const after = await backend.getEmailAutomationSettings(adminActor);
    expect(after).toMatchObject({ enabled: false, cron_schedule: "0 7 * * 1-5" });

    // Admin também pode guardar.
    const adminSaved = await updateEmailAutomationSettings(
      db,
      adminActor,
      { enabled: true, cron_schedule: "0 9 1 * *" },
      { config: fallbackConfig }
    );
    expect(adminSaved.enabled).toBe(true);
    expect(adminSaved.cron_schedule).toBe("0 9 1 * *");
  });

  // ── Execução agendada ──────────────────────────────────────────────────────

  it("agendado: executa no minuto certo (fallback env), dedupe no mesmo minuto e não corre fora da agenda", async () => {
    const { adminActor, w1 } = await createActors();
    const { client, project } = await createProject(adminActor);
    await createSubmittedSheet(adminActor, w1.user.id, project.id, client.name);

    const fallbackConfig = envConfig({ ADMIN_DIGEST: "1", CRON_SCHEDULE: "0 9 * * *" });
    const transport = createJsonTransport({ log: false });
    const mail = createEmailService(fallbackConfig, transport);
    const wed = new Date("2026-12-16T09:00:00Z"); // quarta-feira, 09:00 em Lisboa (WET)

    const first = await runScheduledCron({
      now: wed,
      config: fallbackConfig,
      db,
      emailService: mail,
    });
    expect(first.ran).toBe(true);
    expect(first.skipped).toBeFalsy();
    expect(first.mode).toBe("scheduled");
    expect(first.notifications).toEqual({ sent: 1, failed: 0, grouped: 1 });
    expect(first.lastRunStatus).toBe("success");
    expect(transport.messages).toHaveLength(1);

    // A linha é criada a partir do fallback e regista o estado.
    let row = await backend.getEmailAutomationSettings(adminActor);
    expect(row).toMatchObject({
      enabled: true,
      cron_schedule: "0 9 * * *",
      source: "db",
      persisted: true,
      last_run_mode: "scheduled",
      last_run_status: "success",
    });
    expect(row.last_run_at?.toISOString()).toBe(wed.toISOString());
    expect(row.last_run_detail).toContain("Notificações: 1 enviado(s)");
    const slot = await conn.pool.query<{ last_scheduled_slot: string }>(
      "SELECT last_scheduled_slot FROM email_automation_settings WHERE id = 1"
    );
    expect(slot.rows[0].last_scheduled_slot).toBe("2026-12-16T09:00");

    // Mesmo minuto: dedupe (não volta a enviar).
    const again = await runScheduledCron({
      now: wed,
      config: fallbackConfig,
      db,
      emailService: mail,
    });
    expect(again).toMatchObject({
      ran: false,
      skipped: true,
      reason: "já executado neste minuto",
      slot: "2026-12-16T09:00",
    });
    expect(again.notifications).toBeUndefined();
    expect(transport.messages).toHaveLength(1);

    // Fora da agenda.
    const off = await runScheduledCron({
      now: new Date("2026-12-16T09:01:00Z"),
      config: fallbackConfig,
      db,
      emailService: mail,
    });
    expect(off).toMatchObject({ ran: false, skipped: true, reason: "fora da agenda" });

    // Dia seguinte às 09:00: corre, mas sem emails pendentes.
    const nextDay = await runScheduledCron({
      now: new Date("2026-12-17T09:00:00Z"),
      config: fallbackConfig,
      db,
      emailService: mail,
    });
    expect(nextDay.ran).toBe(true);
    expect(nextDay.notifications).toBeUndefined();
    expect(nextDay.lastRunStatus).toBe("success");
    expect(transport.messages).toHaveLength(1);
    row = await backend.getEmailAutomationSettings(adminActor);
    expect(row.last_run_at?.toISOString()).toBe("2026-12-17T09:00:00.000Z");
    expect(row.last_run_detail).toBe("Sem emails pendentes.");
  });

  it("agendado: fallback de dias úteis não corre ao sábado; agenda guardada prevalece sobre o env", async () => {
    const { adminActor, w1 } = await createActors();
    const { client, project } = await createProject(adminActor);
    const fallbackConfig = envConfig({ ADMIN_DIGEST: "1", CRON_SCHEDULE: "0 9 * * 1-5" });
    const transport = createJsonTransport({ log: false });
    const mail = createEmailService(fallbackConfig, transport);

    // Sábado 19/12/2026 09:00: fora da agenda, sem criar linha.
    const sat = await runScheduledCron({
      now: new Date("2026-12-19T09:00:00Z"),
      config: fallbackConfig,
      db,
      emailService: mail,
    });
    expect(sat).toMatchObject({ ran: false, skipped: true, reason: "fora da agenda" });
    const count = await conn.pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM email_automation_settings"
    );
    expect(count.rows[0].n).toBe(0);

    await createSubmittedSheet(adminActor, w1.user.id, project.id, client.name);
    // Segunda 21/12/2026 09:00: devida pelo fallback de dias úteis.
    const mon = await runScheduledCron({
      now: new Date("2026-12-21T09:00:00Z"),
      config: fallbackConfig,
      db,
      emailService: mail,
    });
    expect(mon.ran).toBe(true);
    expect(mon.notifications).toEqual({ sent: 1, failed: 0, grouped: 1 });
    expect(transport.messages).toHaveLength(1);
    let row = await backend.getEmailAutomationSettings(adminActor);
    expect(row.cron_schedule).toBe("0 9 * * 1-5");

    // Admin muda para 08:00 diário. O env (09:00 dias úteis) deixa de mandar.
    await backend.updateEmailAutomationSettings(adminActor, {
      enabled: true,
      cron_schedule: "0 8 * * *",
    });
    await createSubmittedSheet(adminActor, w1.user.id, project.id, client.name, "2026-12-07");

    const tueNine = await runScheduledCron({
      now: new Date("2026-12-22T09:00:00Z"),
      config: fallbackConfig,
      db,
      emailService: mail,
    });
    expect(tueNine).toMatchObject({ ran: false, skipped: true, reason: "fora da agenda" });
    expect(transport.messages).toHaveLength(1);

    const tueEight = await runScheduledCron({
      now: new Date("2026-12-22T08:00:00Z"),
      config: fallbackConfig,
      db,
      emailService: mail,
    });
    expect(tueEight.ran).toBe(true);
    expect(tueEight.notifications).toEqual({ sent: 1, failed: 0, grouped: 1 });
    expect(transport.messages).toHaveLength(2);
    row = await backend.getEmailAutomationSettings(adminActor);
    expect(row.cron_schedule).toBe("0 8 * * *");
    expect(row.last_run_at?.toISOString()).toBe("2026-12-22T08:00:00.000Z");
  });

  it("agendado: enabled=false responde skipped sem enviar; manual executa sempre com aviso", async () => {
    const { adminActor, w1Actor, w1 } = await createActors();
    const { client, project } = await createProject(adminActor);
    await createSubmittedSheet(adminActor, w1.user.id, project.id, client.name);

    const cfg = envConfig({ ADMIN_DIGEST: "1", CRON_SCHEDULE: "0 9 * * *" });
    const transport = createJsonTransport({ log: false });
    const mail = createEmailService(cfg, transport);
    await backend.updateEmailAutomationSettings(adminActor, {
      enabled: false,
      cron_schedule: "0 9 * * *",
    });

    const disabledRun = await runScheduledCron({
      now: new Date("2026-12-16T09:00:00Z"),
      config: cfg,
      db,
      emailService: mail,
    });
    expect(disabledRun).toMatchObject({
      ran: false,
      skipped: true,
      reason: "emails automáticos desativados",
    });
    expect(transport.messages).toHaveLength(0);
    expect((await backend.listNotifications(adminActor))[0].emailed_at).toBeNull();
    let row = await backend.getEmailAutomationSettings(adminActor);
    expect(row.last_run_at).toBeNull();
    expect(row.enabled).toBe(false);

    // Worker não pode executar (nem agendado nem manual).
    await expect(
      runScheduledCron({ actor: w1Actor, config: cfg, db, emailService: mail })
    ).rejects.toBeInstanceOf(ForbiddenError);
    await expect(
      runManualCron({ actor: w1Actor, config: cfg, db, emailService: mail })
    ).rejects.toBeInstanceOf(ForbiddenError);
    expect(transport.messages).toHaveLength(0);

    // Manual (admin) executa mesmo desativado, com aviso, sem reativar.
    const manual = await runManualCron({
      actor: adminActor,
      now: new Date("2026-12-16T10:00:00Z"),
      config: cfg,
      db,
      emailService: mail,
    });
    expect(manual.ran).toBe(true);
    expect(manual.mode).toBe("manual");
    expect(manual.warning).toContain("desativados");
    expect(manual.notifications).toEqual({ sent: 1, failed: 0, grouped: 1 });
    expect(transport.messages).toHaveLength(1);
    expect((await backend.listNotifications(adminActor))[0].emailed_at).not.toBeNull();

    row = await backend.getEmailAutomationSettings(adminActor);
    expect(row.enabled).toBe(false);
    expect(row.cron_schedule).toBe("0 9 * * *");
    expect(row.last_run_mode).toBe("manual");
    expect(row.last_run_status).toBe("success");
    expect(row.last_run_at?.toISOString()).toBe("2026-12-16T10:00:00.000Z");
    expect(row.last_run_detail).toContain("desativados");

    // Manual não reclama o slot do agendado.
    const slot = await conn.pool.query<{ last_scheduled_slot: string | null }>(
      "SELECT last_scheduled_slot FROM email_automation_settings WHERE id = 1"
    );
    expect(slot.rows[0].last_scheduled_slot).toBeNull();
  });

  it("agendado: transporte none não envia, regista skipped e mantém a configuração", async () => {
    const { adminActor, w1 } = await createActors();
    const { client, project } = await createProject(adminActor);
    await createSubmittedSheet(adminActor, w1.user.id, project.id, client.name);

    const cfg = envConfig({ ADMIN_DIGEST: "1", EMAIL_TRANSPORT: "none" });
    const mail = createEmailService(cfg, null); // sem transporte
    await backend.updateEmailAutomationSettings(adminActor, {
      enabled: true,
      cron_schedule: "0 9 * * *",
    });

    const result = await runScheduledCron({
      now: new Date("2026-12-16T09:00:00Z"),
      config: cfg,
      db,
      emailService: mail,
    });
    expect(result.ran).toBe(true);
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe("transporte de email não configurado");
    expect(result.lastRunStatus).toBe("skipped");
    expect(result.notifications).toBeUndefined();
    expect((await backend.listNotifications(adminActor))[0].emailed_at).toBeNull();

    const row = await backend.getEmailAutomationSettings(adminActor);
    expect(row.enabled).toBe(true);
    expect(row.cron_schedule).toBe("0 9 * * *");
    expect(row.last_run_status).toBe("skipped");
    expect(row.last_run_detail).toContain("transporte de email não configurado");
  });

  it("agendado: duas chamadas concorrentes no mesmo minuto enviam uma só vez", async () => {
    const { adminActor, w1 } = await createActors();
    const { client, project } = await createProject(adminActor);
    await createSubmittedSheet(adminActor, w1.user.id, project.id, client.name);

    const cfg = envConfig({ ADMIN_DIGEST: "1", CRON_SCHEDULE: "0 9 * * *" });
    const transport = createJsonTransport({ log: false });
    const mail = createEmailService(cfg, transport);
    const now = new Date("2026-12-16T09:00:00Z");

    const [a, b] = await Promise.all([
      runScheduledCron({ now, config: cfg, db, emailService: mail }),
      runScheduledCron({ now, config: cfg, db, emailService: mail }),
    ]);
    const ranCount = [a, b].filter((r) => r.ran).length;
    const skippedCount = [a, b].filter((r) => r.skipped).length;
    expect(ranCount).toBe(1);
    expect(skippedCount).toBe(1);
    expect(transport.messages).toHaveLength(1);
  });

  it("agendado: em erro regista estado e o minuto seguinte tenta de novo", async () => {
    const { adminActor, w1 } = await createActors();
    const { client, project } = await createProject(adminActor);
    await createSubmittedSheet(adminActor, w1.user.id, project.id, client.name);

    const cfg = envConfig({ ADMIN_DIGEST: "1", CRON_SCHEDULE: "0 9 * * *" });
    const transport = createJsonTransport({ log: false });
    const mail = createEmailService(cfg, transport);

    // Proxy que faz falhar a 2.ª leitura (a 1.ª é a leitura das definições; a
    // 2.ª é a listagem de notificações dentro do runLocalCron).
    let selectCalls = 0;
    const brokenDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "select") {
          return (...args: unknown[]) => {
            selectCalls += 1;
            if (selectCalls === 2) throw new Error("falha simulada de BD");
            return (target.select as (...a: unknown[]) => unknown)(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as unknown as Database;

    const wed = new Date("2026-12-16T09:00:00Z");
    await expect(
      runScheduledCron({ now: wed, config: cfg, db: brokenDb, emailService: mail })
    ).rejects.toThrow("falha simulada de BD");
    expect(transport.messages).toHaveLength(0);

    let row = await backend.getEmailAutomationSettings(adminActor);
    expect(row.last_run_status).toBe("error");
    expect(row.last_run_mode).toBe("scheduled");
    expect(row.last_run_detail).toContain("falha simulada de BD");
    const slot = await conn.pool.query<{ last_scheduled_slot: string }>(
      "SELECT last_scheduled_slot FROM email_automation_settings WHERE id = 1"
    );
    expect(slot.rows[0].last_scheduled_slot).toBe("2026-12-16T09:00");

    // Ainda no mesmo minuto: não repete (dedupe).
    const sameMinute = await runScheduledCron({
      now: wed,
      config: cfg,
      db,
      emailService: mail,
    });
    expect(sameMinute).toMatchObject({ ran: false, skipped: true, reason: "já executado neste minuto" });

    // Minuto seguinte (09:01, fora da agenda 0 9 * * *): tenta de novo por ter falhado.
    const retry = await runScheduledCron({
      now: new Date("2026-12-16T09:01:00Z"),
      config: cfg,
      db,
      emailService: mail,
    });
    expect(retry.ran).toBe(true);
    expect(retry.notifications).toEqual({ sent: 1, failed: 0, grouped: 1 });
    expect(transport.messages).toHaveLength(1);
    row = await backend.getEmailAutomationSettings(adminActor);
    expect(row.last_run_status).toBe("success");
    expect(row.last_run_at?.toISOString()).toBe("2026-12-16T09:01:00.000Z");
  });

  // ── Rota /api/cron/notify-emails ───────────────────────────────────────────

  describe("rota /api/cron/notify-emails", () => {
    it("exige CRON_SECRET, aceita execução manual (?force=1) e agendada conforme as definições", async () => {
      const { adminActor, w1 } = await createActors();
      const { client, project } = await createProject(adminActor);
      // Três semanas distintas para gerar três notificações pendentes.
      await createSubmittedSheet(adminActor, w1.user.id, project.id, client.name, "2026-12-14");
      await createSubmittedSheet(adminActor, w1.user.id, project.id, client.name, "2026-12-07");
      await createSubmittedSheet(adminActor, w1.user.id, project.id, client.name, "2026-11-30");
      expect(await backend.listNotifications(adminActor)).toHaveLength(3);

      const previous = {
        CRON_SECRET: process.env.CRON_SECRET,
        EMAIL_TRANSPORT: process.env.EMAIL_TRANSPORT,
        ADMIN_DIGEST: process.env.ADMIN_DIGEST,
      };
      process.env.EMAIL_TRANSPORT = "json";
      process.env.ADMIN_DIGEST = "1";
      delete process.env.CRON_SECRET;

      try {
        // Sem CRON_SECRET: 503.
        let response = await GET(
          new Request("http://localhost:3000/api/cron/notify-emails")
        );
        expect(response.status).toBe(503);

        // Com segredo definido, sem header: 401 (GET e POST).
        process.env.CRON_SECRET = "route-secret";
        response = await GET(new Request("http://localhost:3000/api/cron/notify-emails"));
        expect(response.status).toBe(401);
        response = await POST(
          new Request("http://localhost:3000/api/cron/notify-emails", { method: "POST" })
        );
        expect(response.status).toBe(401);

        const auth = { authorization: "Bearer route-secret" };

        // Manual (?force=1) ignora a agenda e envia.
        response = await GET(
          new Request("http://localhost:3000/api/cron/notify-emails?force=1", {
            headers: auth,
          })
        );
        expect(response.status).toBe(200);
        let body = await response.json();
        expect(body).toMatchObject({ mode: "manual", ran: true });
        expect(body.notifications).toEqual({ sent: 1, failed: 0, grouped: 3 });
        expect((await backend.listNotifications(adminActor)).filter((n) => n.emailed_at)).toHaveLength(3);

        // Desativado: manual continua a executar com aviso; agendado fica skipped.
        await backend.updateEmailAutomationSettings(adminActor, {
          enabled: false,
          cron_schedule: "* * * * *",
        });
        await createSubmittedSheet(adminActor, w1.user.id, project.id, client.name, "2026-11-23");
        response = await GET(
          new Request("http://localhost:3000/api/cron/notify-emails?force=1", {
            headers: auth,
          })
        );
        expect(response.status).toBe(200);
        body = await response.json();
        expect(body.ran).toBe(true);
        expect(body.warning).toContain("desativados");
        expect(body.notifications).toEqual({ sent: 1, failed: 0, grouped: 1 });
        expect((await backend.listNotifications(adminActor)).filter((n) => n.emailed_at)).toHaveLength(4);

        await createSubmittedSheet(adminActor, w1.user.id, project.id, client.name, "2026-11-16");
        response = await GET(
          new Request("http://localhost:3000/api/cron/notify-emails", { headers: auth })
        );
        expect(response.status).toBe(200);
        body = await response.json();
        expect(body).toMatchObject({
          mode: "scheduled",
          ran: false,
          skipped: true,
          reason: "emails automáticos desativados",
        });
        expect((await backend.listNotifications(adminActor)).filter((n) => n.emailed_at)).toHaveLength(4);

        // Ativado com agenda "* * * * *": o agendado envia o que falta.
        await backend.updateEmailAutomationSettings(adminActor, {
          enabled: true,
          cron_schedule: "* * * * *",
        });
        response = await GET(
          new Request("http://localhost:3000/api/cron/notify-emails", { headers: auth })
        );
        expect(response.status).toBe(200);
        body = await response.json();
        expect(body).toMatchObject({ mode: "scheduled", ran: true });
        expect(body.notifications).toEqual({ sent: 1, failed: 0, grouped: 1 });
        expect((await backend.listNotifications(adminActor)).filter((n) => n.emailed_at)).toHaveLength(5);
      } finally {
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    });
  });
});
