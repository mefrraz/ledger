/**
 * v10.12 - Monitorização, alertas de cron persistentes, health estendido e
 * página /hr/monitorizacao.
 *
 * Requer TEST_DATABASE_URL (BD descartável; nome com "test" ou
 * ALLOW_DESTRUCTIVE_DB_TESTS=1). Nunca apontar para produção/eqx_hr.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import path from "node:path";
import { desc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { renderToStaticMarkup } from "react-dom/server";
import { closeDb, createDatabase, type Database, type DatabaseConnection } from "@/lib/db";
import {
  auditLog,
  emailAutomationSettings,
  emailLog,
  notifications,
} from "@/lib/db/schema";
import { createLocalBackend } from "@/lib/backend/local";
import type { Backend } from "@/lib/backend/types";
import { SYSTEM_ACTOR, type Actor } from "@/lib/backend/authz";
import { ForbiddenError } from "@/lib/backend/errors";
import { recordAudit } from "@/lib/audit";
import { createEmailService, createJsonTransport, type EmailTransport } from "@/lib/email";
import { createDbEmailLogSink, recordEmailLog } from "@/lib/email-log";
import { parseConfig, type AppConfig, type RawEnv } from "@/lib/config";
import {
  updateEmailAutomationSettings,
} from "@/lib/backend/local/email-automation";
import { finalizeAutomationRun } from "@/lib/backend/local/email-automation";
import { runScheduledCron } from "@/lib/cron/automation";
import {
  CRON_ALERT_ACTION,
  CRON_FAILURE_ALERT_THRESHOLD,
  CRON_SCHEDULED_ACTION,
  buildCronStatus,
  cronStaleThresholdMs,
  getCronFailureStreak,
  getHealthCronView,
  getOperationsSnapshot,
  getTransportStatus,
  recordScheduledCronOutcome,
} from "@/lib/monitoring";
import { getEffectiveEmailAutomationSettings } from "@/lib/backend/local/email-automation";
import * as healthRoute from "@/app/api/health/route";
import MonitoringPage from "@/app/hr/monitorizacao/page";

// JSX dos Server Components é compilado pelo Next; no Vitest (esbuild) o
// transform clássico precisa de `React` em escopo.
(globalThis as typeof globalThis & { React?: typeof React }).React = React;

const guardMock = vi.hoisted(() => ({
  user: null as null | {
    id: string;
    email: string;
    fullName: string;
    role: "admin" | "hr" | "worker";
  },
  calls: 0,
}));

vi.mock("@/lib/auth/guards", () => ({
  requireAdminPage: async () => {
    guardMock.calls += 1;
    return guardMock.user;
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

describeDb("v10.12: monitorização, alertas de cron e health", () => {
  let conn: DatabaseConnection;
  let db: Database;
  let backend: Backend;
  let adminActor: Extract<Actor, { kind: "user" }>;
  let hrActor: Extract<Actor, { kind: "user" }>;
  let workerActor: Extract<Actor, { kind: "user" }>;
  const savedEnv: Record<string, string | undefined> = {};
  const ENV_KEYS = [
    "DATA_BACKEND",
    "DATABASE_URL",
    "AUTH_SECRET",
    "APP_URL",
    "EMAIL_TRANSPORT",
    "EMAIL_FROM",
    "ADMIN_EMAIL",
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_USER",
    "SMTP_PASS",
    "ADMIN_DELETE_PASSWORD",
    "NEXT_PUBLIC_APP_NAME",
    "TZ",
  ];

  beforeAll(async () => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    conn = createDatabase(TEST_DATABASE_URL!, { max: 8, applicationName: "ledger-v112-monitoring-test" });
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
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;

    backend = createLocalBackend(db);
  });

  afterAll(async () => {
    try {
      await closeDb();
    } catch {
      // sem ligação singleton
    }
    if (conn) await conn.close();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  beforeEach(async () => {
    await conn.pool.query(TRUNCATE_SQL);
    process.env.EMAIL_TRANSPORT = "none";
    delete process.env.SMTP_HOST;
    delete process.env.SMTP_USER;
    delete process.env.SMTP_PASS;
    guardMock.user = null;
    guardMock.calls = 0;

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
  });

  function jsonEmail(config: AppConfig) {
    const transport = createJsonTransport({ log: false });
    const email = createEmailService(config, transport, { log: createDbEmailLogSink(db) });
    return { transport, email };
  }

  function failingEmail(config: AppConfig) {
    const transport: EmailTransport = {
      kind: "smtp",
      async send() {
        throw new Error("SMTP indisponível (simulado)");
      },
    };
    const email = createEmailService(config, transport, { log: createDbEmailLogSink(db) });
    return { transport, email };
  }

  async function addPendingNotification(workerId: string, message: string) {
    await db.insert(notifications).values({
      type: "sheet_submitted",
      message,
      workerId,
      read: false,
    });
  }

  // ── 1. Estado do cron e snapshot de monitorização ──────────────────────────

  it("snapshot: transporte, última execução, falhas recentes, estatísticas e alertas", async () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const config = envConfig({
      EMAIL_TRANSPORT: "smtp",
      SMTP_HOST: "smtp.example.com",
      SMTP_PASS: "segredo-smtp-nao-expor",
      EMAIL_REPLY_TO: "rh@example.com",
      ADMIN_EMAIL: "admin@example.com",
    });

    // email_log: falha recente, falha antiga, enviado e ignorado.
    await recordEmailLog(db, {
      type: "invite",
      recipient: "recente@example.com",
      subject: "Convite recente",
      status: "failed",
      error: "Falha SMTP token=segredo-na-url",
      provider: "smtp",
      now: new Date("2026-12-18T11:30:00Z"),
    });
    await recordEmailLog(db, {
      type: "invite",
      recipient: "antigo@example.com",
      subject: "Convite antigo",
      status: "failed",
      error: "Falha SMTP antiga",
      provider: "smtp",
      now: new Date("2026-12-16T09:00:00Z"),
    });
    await recordEmailLog(db, {
      type: "invite",
      recipient: "ok@example.com",
      subject: "Convite ok",
      status: "sent",
      provider: "smtp",
      now: new Date("2026-12-18T10:00:00Z"),
    });
    await recordEmailLog(db, {
      type: "invite",
      recipient: "skip@example.com",
      subject: "Convite ignorado",
      status: "skipped",
      error: "Transporte não configurado",
      provider: "none",
      now: new Date("2026-12-18T10:30:00Z"),
    });

    // Definições + última execução em erro.
    await updateEmailAutomationSettings(
      db,
      adminActor,
      { enabled: true, cron_schedule: "0 9 * * *" },
      { config, now: new Date("2026-12-18T08:00:00Z") }
    );
    await finalizeAutomationRun(db, {
      now: new Date("2026-12-18T09:00:00Z"),
      mode: "scheduled",
      status: "error",
      detail: "Erro: SMTP indisponível",
      slot: "2026-12-18T09:00",
    });
    // Sequência de 3 falhas + alerta.
    for (let i = 0; i < 3; i++) {
      await recordAudit(db, {
        actor: SYSTEM_ACTOR,
        action: CRON_SCHEDULED_ACTION,
        entityType: "cron",
        entityId: "notify-emails",
        details: { status: "error", mode: "scheduled" },
        now: new Date(`2026-12-18T09:0${i}:00Z`),
      });
    }
    await recordAudit(db, {
      actor: SYSTEM_ACTOR,
      action: CRON_ALERT_ACTION,
      entityType: "cron",
      entityId: "notify-emails",
      details: {
        consecutive_failures: 3,
        last_status: "error",
        email_sent: false,
        email_error: "Transporte de email não configurado.",
      },
      now: new Date("2026-12-18T09:02:30Z"),
    });

    const snapshot = await getOperationsSnapshot(db, adminActor, { config, now });
    expect(snapshot.transport).toEqual({
      kind: "smtp",
      configured: true,
      admin_alert_email: "admin@example.com",
      alert_configured: true,
      reply_to_configured: true,
    });
    expect(snapshot.cron).toMatchObject({
      enabled: true,
      schedule: "0 9 * * *",
      timezone: "Europe/Lisbon",
      state: "error",
      last_run_status: "error",
      last_run_mode: "scheduled",
      last_run_detail: "Erro: SMTP indisponível",
      consecutive_failures: 3,
      alert_raised: true,
      stale: false,
    });
    expect(snapshot.cron.last_run_at?.toISOString()).toBe("2026-12-18T09:00:00.000Z");
    expect(snapshot.cron.last_alert_at?.toISOString()).toBe("2026-12-18T09:02:30.000Z");
    expect(snapshot.cron.next_occurrences.length).toBeGreaterThan(0);
    expect(snapshot.email_stats).toEqual({
      last_24h: { sent: 1, failed: 1, skipped: 1 },
      failed_total: 2,
      failed_last_24h: 1,
    });
    expect(snapshot.latest_failed_emails).toHaveLength(2);
    expect(snapshot.latest_failed_emails[0]).toMatchObject({
      recipient: "recente@example.com",
      status: "failed",
    });
    expect(snapshot.latest_failed_emails[0].error).toContain("[REDACTED]");
    expect(snapshot.recent_alerts).toHaveLength(1);
    expect(snapshot.recent_alerts[0].details).toMatchObject({
      consecutive_failures: 3,
      email_sent: false,
    });

    // Sem segredos no snapshot.
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("segredo-smtp-nao-expor");
    expect(serialized).not.toContain("segredo-na-url");

    // RH pode ler; worker e API key não.
    await expect(getOperationsSnapshot(db, hrActor, { config, now })).resolves.toBeTruthy();
    await expect(getOperationsSnapshot(db, workerActor, { config, now })).rejects.toBeInstanceOf(
      ForbiddenError
    );
    const apiKeyActor: Actor = { kind: "apiKey", role: "admin", keyId: "k1", clientName: "Teste" };
    await expect(getOperationsSnapshot(db, apiKeyActor, { config, now })).rejects.toBeInstanceOf(
      ForbiddenError
    );
  });

  it("estado do cron: stale, desativado, skipped, running e agenda inválida", async () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const config = envConfig();
    const base = await getEffectiveEmailAutomationSettings(db, config);
    const streak = { consecutive_failures: 0, alert_recorded: false, last_alert_at: null };

    // Sem linha -> unknown e stale (nunca correu).
    const unknown = buildCronStatus(base, streak, now);
    expect(unknown.state).toBe("unknown");
    expect(unknown.stale).toBe(true);
    expect(unknown.stale_reason).toContain("sem execuções");
    expect(unknown.schedule).toBe("0 9 * * *");

    // Desativado -> disabled, não stale.
    const disabled = buildCronStatus(
      { ...base, enabled: false, source: "db", persisted: true },
      streak,
      now
    );
    expect(disabled.state).toBe("disabled");
    expect(disabled.stale).toBe(false);

    const rowFor = (
      status: "success" | "partial" | "error" | "skipped" | "running",
      at: Date
    ) =>
      buildCronStatus(
        {
          ...base,
          source: "db",
          persisted: true,
          row: {
            id: 1,
            enabled: true,
            cronSchedule: "0 9 * * *",
            updatedAt: at,
            updatedBy: null,
            lastRunAt: at,
            lastRunStatus: status,
            lastRunDetail: "detalhe",
            lastRunMode: "scheduled",
            lastScheduledSlot: null,
          },
        },
        streak,
        now
      );

    // Sucesso recente -> ok; sucesso antigo -> stale.
    expect(rowFor("success", new Date("2026-12-18T09:00:00Z")).state).toBe("ok");
    const oldSuccess = rowFor("success", new Date("2026-12-16T09:00:00Z"));
    expect(oldSuccess.state).toBe("stale");
    expect(oldSuccess.stale).toBe(true);
    expect(oldSuccess.stale_reason).toContain("Última execução");
    // Erro/parcial mantêm o estado próprio (stale fica assinalado à parte).
    expect(rowFor("error", new Date("2026-12-18T09:00:00Z")).state).toBe("error");
    expect(rowFor("partial", new Date("2026-12-18T09:00:00Z")).state).toBe("degraded");
    expect(rowFor("skipped", new Date("2026-12-18T09:00:00Z")).state).toBe("skipped");
    // Running recente vs antigo.
    expect(rowFor("running", new Date("2026-12-18T11:55:00Z")).state).toBe("running");
    expect(rowFor("running", new Date("2026-12-18T11:00:00Z")).state).toBe("stale");

    // Limiar de staleness diário ~24h10m.
    const threshold = cronStaleThresholdMs("0 9 * * *", now, "Europe/Lisbon");
    expect(threshold).toBeGreaterThan(24 * 60 * 60 * 1000);
    expect(threshold).toBeLessThanOrEqual(25 * 60 * 60 * 1000);
    expect(cronStaleThresholdMs("agenda inválida", now, "Europe/Lisbon")).toBeNull();

    // Agenda inválida na BD.
    const invalid = buildCronStatus(
      {
        ...base,
        enabled: true,
        cronSchedule: "agenda inválida",
        source: "db",
        persisted: true,
        row: {
          id: 1,
          enabled: true,
          cronSchedule: "agenda inválida",
          updatedAt: now,
          updatedBy: null,
          lastRunAt: null,
          lastRunStatus: null,
          lastRunDetail: null,
          lastRunMode: null,
          lastScheduledSlot: null,
        },
      },
      streak,
      now
    );
    expect(invalid.schedule_invalid).toBe(true);
    expect(invalid.description).toContain("inválida");
    expect(invalid.next_occurrences).toEqual([]);

    const transportNone = getTransportStatus(envConfig({ EMAIL_TRANSPORT: "none" }));
    expect(transportNone).toMatchObject({ kind: "none", configured: false });
  });

  // ── 2. Alertas de cron persistentes ────────────────────────────────────────

  it("alerta por email uma vez por sequência, com transporte funcional; recupera e re-alerta", async () => {
    const config = envConfig({
      EMAIL_TRANSPORT: "json",
      ADMIN_EMAIL: "admin@example.com",
    });
    const { email, transport } = jsonEmail(config);
    const t0 = new Date("2026-12-18T09:00:00Z");
    const outcome = (
      status: "partial" | "error" | "success",
      previousStatus: "partial" | "error" | "success" | null,
      offsetMs: number
    ) => ({
      db,
      config,
      email,
      outcome: {
        status,
        detail: status === "success" ? "Sem emails pendentes." : "Notificações: 0 enviado(s), 1 falha(s)",
        previousStatus,
        at: new Date(t0.getTime() + offsetMs),
      },
    });

    const first = await recordScheduledCronOutcome(outcome("partial", null, 0));
    expect(first).toMatchObject({ consecutive_failures: 1, alert_raised: false, email_sent: null });
    const second = await recordScheduledCronOutcome(outcome("partial", "partial", 60_000));
    expect(second).toMatchObject({ consecutive_failures: 2, alert_raised: false, email_sent: null });
    expect(transport.messages).toHaveLength(0);
    expect(await getCronFailureStreak(db)).toMatchObject({
      consecutive_failures: 2,
      alert_recorded: false,
    });

    const third = await recordScheduledCronOutcome(outcome("partial", "partial", 120_000));
    expect(third).toEqual({
      consecutive_failures: CRON_FAILURE_ALERT_THRESHOLD,
      alert_raised: true,
      email_sent: true,
    });
    expect(transport.messages).toHaveLength(1);
    const alertMail = transport.messages[0];
    expect(alertMail.to).toBe("admin@example.com");
    expect(alertMail.subject).toContain("Alerta");
    expect(alertMail.text).toContain("3");
    expect(alertMail.text).toContain("/hr/monitorizacao");
    expect(alertMail.text).not.toContain("token=");

    const alertLogs = await db
      .select()
      .from(emailLog)
      .where(eq(emailLog.type, "cron_alert"));
    expect(alertLogs).toHaveLength(1);
    expect(alertLogs[0]).toMatchObject({
      recipient: "admin@example.com",
      status: "sent",
      provider: "json",
    });
    const alerts = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, CRON_ALERT_ACTION));
    expect(alerts).toHaveLength(1);
    expect(alerts[0].details).toMatchObject({
      consecutive_failures: 3,
      last_status: "partial",
      email_sent: true,
    });
    expect(JSON.stringify(alerts[0].details)).not.toContain("token=");

    // 4.ª falha: não repete o alerta nem o email.
    const fourth = await recordScheduledCronOutcome(outcome("partial", "partial", 180_000));
    expect(fourth).toMatchObject({ consecutive_failures: 4, alert_raised: false, email_sent: null });
    expect(transport.messages).toHaveLength(1);
    expect(
      (await db.select().from(auditLog).where(eq(auditLog.action, CRON_ALERT_ACTION))).length
    ).toBe(1);

    // Recuperação: fecha a sequência.
    const recovered = await recordScheduledCronOutcome(outcome("success", "partial", 240_000));
    expect(recovered).toMatchObject({ consecutive_failures: 0, alert_raised: false });
    expect(await getCronFailureStreak(db)).toMatchObject({
      consecutive_failures: 0,
      alert_recorded: false,
    });
    const scheduledSuccess = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, CRON_SCHEDULED_ACTION))
      .orderBy(desc(auditLog.createdAt));
    expect(scheduledSuccess[0].details).toMatchObject({
      status: "success",
      recovered_from: "partial",
    });

    // Nova sequência de 3 falhas -> novo alerta.
    await recordScheduledCronOutcome(outcome("error", "success", 300_000));
    await recordScheduledCronOutcome(outcome("error", "error", 360_000));
    const again = await recordScheduledCronOutcome(outcome("error", "error", 420_000));
    expect(again).toMatchObject({ consecutive_failures: 3, alert_raised: true, email_sent: true });
    expect(transport.messages).toHaveLength(2);
    expect(
      (await db.select().from(auditLog).where(eq(auditLog.action, CRON_ALERT_ACTION))).length
    ).toBe(2);
  });

  it("sem transporte: regista alerta/auditoria uma vez, sem tentar emails", async () => {
    const config = envConfig({ EMAIL_TRANSPORT: "none", ADMIN_EMAIL: "admin@example.com" });
    const email = createEmailService(config, null, { log: createDbEmailLogSink(db) });
    expect(email.configured).toBe(false);
    const base = { db, config, email };
    const run = (offset: number, previous: "partial" | null) =>
      recordScheduledCronOutcome({
        ...base,
        outcome: {
          status: "partial",
          detail: "Notificações: 0 enviado(s), 1 falha(s)",
          previousStatus: previous,
          at: new Date(new Date("2026-12-18T09:00:00Z").getTime() + offset),
        },
      });

    await run(0, null);
    await run(60_000, "partial");
    const third = await run(120_000, "partial");
    expect(third).toEqual({
      consecutive_failures: 3,
      alert_raised: true,
      email_sent: false,
    });
    const alerts = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, CRON_ALERT_ACTION));
    expect(alerts).toHaveLength(1);
    expect(alerts[0].details).toMatchObject({
      consecutive_failures: 3,
      email_sent: false,
      email_error: "Transporte de email não configurado.",
    });
    const mailLogs = await db.select().from(emailLog);
    expect(mailLogs).toHaveLength(0);

    // 4.ª falha: não repete.
    const fourth = await run(180_000, "partial");
    expect(fourth.alert_raised).toBe(false);
    expect(
      (await db.select().from(auditLog).where(eq(auditLog.action, CRON_ALERT_ACTION))).length
    ).toBe(1);
    expect((await db.select().from(emailLog)).length).toBe(0);
  });

  it("runScheduledCron: falha persistente com SMTP em baixo não gera loop de alertas", async () => {
    const config = envConfig({
      EMAIL_TRANSPORT: "smtp",
      SMTP_HOST: "smtp.example.com",
      EMAIL_FROM: "no-reply@example.com",
      ADMIN_EMAIL: "admin@example.com",
      TZ: "Europe/Lisbon",
    });
    const failing = failingEmail(config);
    await addPendingNotification(workerActor.userId, "Folha submetida 1");

    const runAt = (iso: string, emailService = failing.email) =>
      runScheduledCron({ now: new Date(iso), config, db, emailService });

    // 09:00, 09:01 e 09:02 (retry automático) -> partial; alerta na 3.ª.
    const first = await runAt("2026-12-16T09:00:00Z");
    expect(first).toMatchObject({ ran: true, lastRunStatus: "partial" });
    const second = await runAt("2026-12-16T09:01:00Z");
    expect(second).toMatchObject({ ran: true, lastRunStatus: "partial" });
    expect(
      (await db.select().from(auditLog).where(eq(auditLog.action, CRON_ALERT_ACTION))).length
    ).toBe(0);
    const third = await runAt("2026-12-16T09:02:00Z");
    expect(third).toMatchObject({ ran: true, lastRunStatus: "partial" });
    const alertsAfterThird = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, CRON_ALERT_ACTION));
    expect(alertsAfterThird).toHaveLength(1);
    expect(alertsAfterThird[0].details).toMatchObject({
      consecutive_failures: 3,
      last_status: "partial",
      email_sent: false,
    });
    const cronAlertLogsAfterThird = await db
      .select()
      .from(emailLog)
      .where(eq(emailLog.type, "cron_alert"));
    expect(cronAlertLogsAfterThird).toHaveLength(1);
    expect(cronAlertLogsAfterThird[0].status).toBe("failed");

    // 4.ª falha (09:03): regista nova falha, mas não repete alerta/email.
    const fourth = await runAt("2026-12-16T09:03:00Z");
    expect(fourth).toMatchObject({ ran: true, lastRunStatus: "partial" });
    expect(
      (await db.select().from(auditLog).where(eq(auditLog.action, CRON_ALERT_ACTION))).length
    ).toBe(1);
    expect(
      (await db.select().from(emailLog).where(eq(emailLog.type, "cron_alert"))).length
    ).toBe(1);
    const streak = await getCronFailureStreak(db);
    expect(streak).toMatchObject({ consecutive_failures: 4, alert_recorded: true });

    // Transporte recupera: sucesso (retry no minuto seguinte) -> fecha a sequência.
    const working = jsonEmail(config);
    const recovered = await runAt("2026-12-16T09:04:00Z", working.email);
    expect(recovered).toMatchObject({ ran: true, lastRunStatus: "success" });
    expect(working.transport.messages).toHaveLength(1);
    expect(await getCronFailureStreak(db)).toMatchObject({
      consecutive_failures: 0,
      alert_recorded: false,
    });
    const row = (
      await db
        .select()
        .from(emailAutomationSettings)
        .where(eq(emailAutomationSettings.id, 1))
        .limit(1)
    )[0];
    expect(row.lastRunStatus).toBe("success");
    expect(row.lastRunDetail).toContain("Notificações: 1 enviado(s)");

    // Dia seguinte: nova sequência de 3 falhas -> novo alerta (uma vez).
    await addPendingNotification(workerActor.userId, "Folha submetida 2");
    await runAt("2026-12-17T09:00:00Z");
    await runAt("2026-12-17T09:01:00Z");
    await runAt("2026-12-17T09:02:00Z");
    const alertsDay2 = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, CRON_ALERT_ACTION));
    expect(alertsDay2).toHaveLength(2);
    expect(
      (await db.select().from(emailLog).where(eq(emailLog.type, "cron_alert"))).length
    ).toBe(2);
  });

  // ── 3. Health estendido ────────────────────────────────────────────────────

  it("GET /api/health: mantém campos, acrescenta checks/cron sem segredos e sem 503", async () => {
    const previous = {
      EMAIL_TRANSPORT: process.env.EMAIL_TRANSPORT,
      SMTP_HOST: process.env.SMTP_HOST,
      SMTP_PASS: process.env.SMTP_PASS,
    };
    process.env.EMAIL_TRANSPORT = "smtp";
    process.env.SMTP_HOST = "smtp.example.com";
    process.env.SMTP_PASS = "segredo-health-nao-expor";
    try {
      // Sem linha de definições nem execuções -> cron unknown; health 200.
      const initialRes = await healthRoute.GET();
      expect(initialRes.status).toBe(200);
      expect(initialRes.headers.get("cache-control")).toBe("no-store");
      const initial = await initialRes.json();
      expect(initial).toMatchObject({
        status: "ok",
        backend: "local",
        db: "ok",
        email: "configured",
        emailTransport: "smtp",
        checks: { db: "ok", email: "configured", cron: "unknown" },
        cron: {
          enabled: true,
          last_run_at: null,
          last_run_status: null,
          last_run_mode: null,
          consecutive_failures: 0,
          stale: true,
          state: "unknown",
        },
      });
      expect(JSON.stringify(initial)).not.toContain("segredo-health-nao-expor");
      expect(JSON.stringify(initial)).not.toContain("smtp.example.com");
      expect("last_run_detail" in initial.cron).toBe(false);

      // Última execução em erro: cron error, health continua 200 (não unhealthy).
      const config = envConfig();
      await updateEmailAutomationSettings(
        db,
        adminActor,
        { enabled: true, cron_schedule: "0 9 * * *" },
        { config, now: new Date("2026-12-18T08:00:00Z") }
      );
      await finalizeAutomationRun(db, {
        now: new Date("2026-12-18T09:00:00Z"),
        mode: "scheduled",
        status: "error",
        detail: "Erro: SMTP indisponível (detalhe interno)",
        slot: "2026-12-18T09:00",
      });
      const errorRes = await healthRoute.GET();
      expect(errorRes.status).toBe(200);
      const errorBody = await errorRes.json();
      expect(errorBody.status).toBe("ok");
      expect(errorBody.checks).toEqual({ db: "ok", email: "configured", cron: "error" });
      expect(errorBody.cron.state).toBe("error");
      expect(errorBody.cron.last_run_status).toBe("error");
      expect(errorBody.cron.last_run_at).toBe("2026-12-18T09:00:00.000Z");
      expect(JSON.stringify(errorBody)).not.toContain("detalhe interno");

      // Sucesso recente -> ok; sucesso antigo -> stale.
      await finalizeAutomationRun(db, {
        now: new Date(),
        mode: "scheduled",
        status: "success",
        detail: "Sem emails pendentes.",
        slot: "2026-12-18T10:00",
      });
      const okBody = await (await healthRoute.GET()).json();
      expect(okBody.cron.state).toBe("ok");
      expect(okBody.checks.cron).toBe("ok");

      await finalizeAutomationRun(db, {
        now: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000),
        mode: "scheduled",
        status: "success",
        detail: "Sem emails pendentes.",
        slot: "2026-12-15T09:00",
      });
      const staleBody = await (await healthRoute.GET()).json();
      expect(staleBody.cron.state).toBe("stale");
      expect(staleBody.cron.stale).toBe(true);
      expect(staleBody.checks.cron).toBe("stale");
    } finally {
      process.env.EMAIL_TRANSPORT = previous.EMAIL_TRANSPORT;
      if (previous.SMTP_HOST === undefined) delete process.env.SMTP_HOST;
      else process.env.SMTP_HOST = previous.SMTP_HOST;
      if (previous.SMTP_PASS === undefined) delete process.env.SMTP_PASS;
      else process.env.SMTP_PASS = previous.SMTP_PASS;
    }
  });

  // ── 4. Página /hr/monitorizacao ────────────────────────────────────────────

  it("página /hr/monitorizacao renderiza estado, falhas e alertas (admin/RH)", async () => {
    const config = envConfig();
    const now = new Date();
    await updateEmailAutomationSettings(
      db,
      adminActor,
      { enabled: true, cron_schedule: "0 9 * * *" },
      { config, now }
    );
    await finalizeAutomationRun(db, {
      now: new Date(now.getTime() - 60 * 60 * 1000),
      mode: "scheduled",
      status: "error",
      detail: "Erro: SMTP indisponível",
      slot: "2026-12-18T09:00",
    });
    await recordAudit(db, {
      actor: SYSTEM_ACTOR,
      action: CRON_SCHEDULED_ACTION,
      entityType: "cron",
      entityId: "notify-emails",
      details: { status: "error", mode: "scheduled" },
    });
    await recordAudit(db, {
      actor: SYSTEM_ACTOR,
      action: CRON_ALERT_ACTION,
      entityType: "cron",
      entityId: "notify-emails",
      details: {
        consecutive_failures: 3,
        last_status: "error",
        email_sent: false,
        email_error: "Transporte de email não configurado.",
      },
    });
    await recordEmailLog(db, {
      type: "invite",
      recipient: "falha.monitor@example.com",
      subject: "Convite de teste",
      status: "failed",
      error: "Falha SMTP token=nao-expor",
      provider: "smtp",
      now: new Date(now.getTime() - 30 * 60 * 1000),
    });

    guardMock.user = {
      ...sessionShape(adminActor),
    };
    const element = await MonitoringPage();
    const html = renderToStaticMarkup(element);
    expect(guardMock.calls).toBeGreaterThan(0);
    expect(html).toContain("Monitorização");
    expect(html).toContain("Últimos envios falhados");
    expect(html).toContain("falha.monitor@example.com");
    expect(html).toContain("Convite de teste");
    expect(html).toContain("Erro na última execução");
    expect(html).toContain("Alertas registados");
    expect(html).toContain("3 falha(s) consecutiva(s)");
    expect(html).toContain("/hr/auditoria?action=cron.run.alert");
    expect(html).not.toContain("token=nao-expor");

    guardMock.user = { ...sessionShape(hrActor) };
    const hrHtml = renderToStaticMarkup(await MonitoringPage());
    expect(hrHtml).toContain("Monitorização");
  });
});

function sessionShape(actor: Extract<Actor, { kind: "user" }>) {
  return {
    id: actor.userId,
    email: actor.email ?? "",
    fullName: actor.fullName ?? "",
    role: actor.role,
  };
}
