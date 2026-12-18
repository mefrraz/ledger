/**
 * v10.7 - sessões de login, verificação de email e política de password.
 *
 * Requer TEST_DATABASE_URL (BD descartável; nome com "test" ou
 * ALLOW_DESTRUCTIVE_DB_TESTS=1). Nunca apontar para produção/eqx_hr.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, createDatabase, type Database, type DatabaseConnection } from "@/lib/db";
import {
  auditLog,
  emailVerificationTokens,
  userSessions,
  users,
} from "@/lib/db/schema";
import { createLocalBackend } from "@/lib/backend/local";
import type { Backend } from "@/lib/backend/types";
import { SYSTEM_ACTOR, type Actor } from "@/lib/backend/authz";
import { ForbiddenError, NotFoundError, TokenInvalidError } from "@/lib/backend/errors";
import { createAuthService, type AuthService } from "@/lib/auth/service";
import { authConfig } from "@/lib/auth/config";
import { deriveLegacySessionId } from "@/lib/auth/sessions";
import { PasswordPolicyError } from "@/lib/auth/password";
import { hashToken } from "@/lib/auth/tokens";
import { createEmployeeAdminService } from "@/lib/employees-admin";
import { createEmailService, createJsonTransport } from "@/lib/email";
import { parseConfig, type AppConfig, type RawEnv } from "@/lib/config";
import { resetRateLimits } from "@/lib/rate-limit";

// Evita carregar next-auth/next/server no ambiente Vitest; o teste dos
// callbacks usa apenas a configuração Auth.js (callbacks e events).
vi.mock("next-auth", () => ({
  CredentialsSignin: class CredentialsSignin extends Error {
    code = "credentials";
  },
}));
vi.mock("next-auth/providers/credentials", () => ({
  default: (config: unknown) => config,
}));

import * as verifyEmailRoute from "@/app/api/auth/verify-email/route";
import * as trabajadorVerifyRoute from "@/app/api/v1/trabalhadores/[id]/verify-email/route";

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

function envConfig(overrides: RawEnv = {}): AppConfig {
  return parseConfig({
    DATA_BACKEND: "local",
    DATABASE_URL: TEST_DATABASE_URL ?? "postgresql://ledger:ledger@localhost:5432/ledger_test",
    AUTH_SECRET: "t".repeat(48),
    APP_URL: "http://localhost:3000",
    EMAIL_TRANSPORT: "none",
    EMAIL_FROM: "no-reply@example.com",
    EMAIL_REPLY_TO: "rh@example.com",
    ADMIN_EMAIL: "admin@example.com",
    ADMIN_DELETE_PASSWORD: "delete-secret-123",
    NEXT_PUBLIC_APP_NAME: "Ledger Test",
    ...overrides,
  });
}

const NO_STORE = { "Cache-Control": "no-store" };
void NO_STORE;

describeDb("v10.7: sessões, verificação de email e password", () => {
  let conn: DatabaseConnection;
  let db: Database;
  let backend: Backend;
  let auth: AuthService;
  let baseConfig: AppConfig;
  let adminKey: string;
  let adminKeyActor: Actor;
  let adminUserId: string;
  let adminActor: Extract<Actor, { kind: "user" }>;

  beforeAll(async () => {
    conn = createDatabase(TEST_DATABASE_URL!, { max: 8, applicationName: "ledger-v107-auth-test" });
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
    process.env.EMAIL_REPLY_TO = "rh@example.com";
    process.env.ADMIN_EMAIL = "admin@example.com";
    process.env.ADMIN_DELETE_PASSWORD = "delete-secret-123";
    process.env.NEXT_PUBLIC_APP_NAME = "Ledger Test";

    baseConfig = envConfig();
    backend = createLocalBackend(db);
    auth = createAuthService(db, { config: baseConfig, enforceRateLimit: false });
  });

  afterAll(async () => {
    await closeDb();
    if (conn) await conn.close();
  });

  beforeEach(async () => {
    await conn.pool.query(
      `TRUNCATE TABLE audit_log, email_log, user_sessions, email_verification_tokens,
        work_entries, work_sheets, worker_projects, notifications, invites,
        invite_tokens, password_reset_tokens, api_keys, weekly_email_log, rubricas,
        email_automation_settings, projects, clients, profiles, users RESTART IDENTITY CASCADE`
    );
    resetRateLimits();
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
    const createdKey = await backend.createApiKey(SYSTEM_ACTOR, { client_name: "API Teste", role: "admin" });
    adminKey = createdKey.key;
    adminKeyActor = (await backend.authenticateApiKey(adminKey))!;
  });

  async function createWorker(email = "worker@example.com", fullName = "Worker Teste") {
    return backend.createUser(SYSTEM_ACTOR, {
      email,
      full_name: fullName,
      role: "worker",
      password: "WorkerPass123!",
    });
  }

  function workerActor(result: {
    user: { id: string; email: string };
    profile: { full_name: string };
  }): Extract<Actor, { kind: "user" }> {
    return {
      kind: "user",
      userId: result.user.id,
      role: "worker",
      email: result.user.email,
      fullName: result.profile.full_name,
    };
  }

  async function login(email: string, password: string, ip = "10.0.0.1", userAgent = "Vitest") {
    const logged = await auth.verifyCredentials({ email, password, ip, userAgent });
    expect(logged).not.toBeNull();
    return logged!;
  }

  // ── 1. Login, sessões e auditoria de autenticação ───────────────────────────

  it("login cria sessão, atualiza last_login_at e audita sucesso/falha", async () => {
    const worker = await createWorker();
    const before = await db.select().from(users).where(eq(users.id, worker.user.id));
    expect(before[0].lastLoginAt).toBeNull();

    const logged = await auth.verifyCredentials({
      email: "Worker@Example.com",
      password: "WorkerPass123!",
      ip: "10.0.0.50",
      userAgent: "Vitest UA/1.0",
    });
    expect(logged).not.toBeNull();
    expect(logged!.sessionId).toBeTruthy();
    expect(logged!.emailVerifiedAt).toBeNull();

    const userRow = (await db.select().from(users).where(eq(users.id, worker.user.id)))[0];
    expect(userRow.lastLoginAt).toBeInstanceOf(Date);

    const sessionRows = await db.select().from(userSessions).where(eq(userSessions.id, logged!.sessionId!));
    expect(sessionRows).toHaveLength(1);
    expect(sessionRows[0].userId).toBe(worker.user.id);
    expect(sessionRows[0].ip).toBe("10.0.0.50");
    expect(sessionRows[0].userAgent).toBe("Vitest UA/1.0");
    expect(sessionRows[0].revokedAt).toBeNull();
    expect(sessionRows[0].expiresAt.getTime()).toBeGreaterThan(Date.now());

    const successAudit = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "auth.login.success"));
    expect(successAudit).toHaveLength(1);
    expect(successAudit[0]).toMatchObject({
      actorType: "user",
      actorId: worker.user.id,
      actorEmail: "worker@example.com",
      actorRole: "worker",
      entityType: "user",
      entityId: worker.user.id,
      ip: "10.0.0.50",
    });
    expect(successAudit[0].details).toMatchObject({ session_id: logged!.sessionId });

    // Password errada: falha, sem sessão nova e sem password no detalhe.
    const failed = await auth.verifyCredentials({
      email: "worker@example.com",
      password: "PasswordErrada123!",
      ip: "10.0.0.51",
      userAgent: "Vitest UA/2.0",
    });
    expect(failed).toBeNull();
    const failAudit = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "auth.login.failed"));
    expect(failAudit).toHaveLength(1);
    expect(failAudit[0]).toMatchObject({
      actorType: "anonymous",
      actorEmail: "worker@example.com",
      entityId: worker.user.id,
    });
    expect(failAudit[0].details).toMatchObject({ reason: "invalid_credentials" });
    expect(JSON.stringify(failAudit[0].details)).not.toContain("PasswordErrada123!");

    // Email inexistente: falha genérica auditada.
    expect(
      await auth.verifyCredentials({ email: "naoexiste@example.com", password: "Qualquer123!", ip: "10.0.0.52" })
    ).toBeNull();
    const unknownAudit = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.actorEmail, "naoexiste@example.com"));
    expect(unknownAudit).toHaveLength(1);
    expect(unknownAudit[0].details).toMatchObject({ reason: "invalid_credentials" });

    // Conta desativada: falha auditada com motivo.
    await backend.setUserDisabled(adminActor, worker.user.id, true);
    expect(
      await auth.verifyCredentials({ email: "worker@example.com", password: "WorkerPass123!", ip: "10.0.0.53" })
    ).toBeNull();
    const disabledAudit = (
      await db.select().from(auditLog).where(eq(auditLog.action, "auth.login.failed"))
    ).find((row) => (row.details as { reason?: string } | null)?.reason === "account_disabled");
    expect(disabledAudit).toBeTruthy();
    expect(disabledAudit!.entityId).toBe(worker.user.id);
  });

  // ── 2. Validação, revogação, expiração, logout e sessões legadas ───────────

  it("validateSession valida sessão, revogação, expiração e sessões legadas", async () => {
    const worker = await createWorker();
    const login1 = await login("worker@example.com", "WorkerPass123!", "10.0.0.1", "Device A");
    const login2 = await login("worker@example.com", "WorkerPass123!", "10.0.0.2", "Device B");
    expect(login1.sessionId).not.toBe(login2.sessionId);

    // Atualiza last_seen ao validar.
    await db
      .update(userSessions)
      .set({ lastSeen: new Date("2020-01-01T00:00:00Z") })
      .where(eq(userSessions.id, login1.sessionId!));
    const validated = await auth.validateSession({
      userId: worker.user.id,
      tokenVersion: login1.tokenVersion,
      sessionId: login1.sessionId,
    });
    expect(validated?.id).toBe(worker.user.id);
    expect(validated?.sessionId).toBe(login1.sessionId);
    const seen = (
      await db.select().from(userSessions).where(eq(userSessions.id, login1.sessionId!))
    )[0];
    expect(seen.lastSeen.getTime()).toBeGreaterThan(new Date("2020-01-02T00:00:00Z").getTime());

    // Sessão inexistente não autentica.
    expect(
      await auth.validateSession({
        userId: worker.user.id,
        tokenVersion: login1.tokenVersion,
        sessionId: "99999999-9999-4999-8999-999999999999",
      })
    ).toBeNull();

    // Sessão de outro utilizador não autentica.
    const other = await createWorker("other@example.com", "Outro");
    const otherLogin = await login("other@example.com", "WorkerPass123!");
    expect(
      await auth.validateSession({
        userId: worker.user.id,
        tokenVersion: login1.tokenVersion,
        sessionId: otherLogin.sessionId,
      })
    ).toBeNull();

    // Listagem: admin/RH vê; worker e API key read não.
    const list = await auth.listSessions(adminActor, worker.user.id);
    expect(list).toHaveLength(2);
    expect(list.map((s) => s.status)).toEqual(["active", "active"]);
    expect(list.map((s) => s.ip).sort()).toEqual(["10.0.0.1", "10.0.0.2"]);
    await expect(auth.listSessions(workerActor(worker), worker.user.id)).rejects.toThrow(ForbiddenError);
    const readKey = await backend.createApiKey(SYSTEM_ACTOR, { client_name: "Leitura", role: "read" });
    const readActor = (await backend.authenticateApiKey(readKey.key))!;
    await expect(auth.listSessions(readActor, worker.user.id)).rejects.toThrow(ForbiddenError);

    // Revogar uma sessão: a outra continua válida.
    const revoked = await auth.revokeSession(adminActor, worker.user.id, login1.sessionId!);
    expect(revoked.status).toBe("revoked");
    expect(revoked.revoked_at).toBeInstanceOf(Date);
    expect(
      await auth.validateSession({
        userId: worker.user.id,
        tokenVersion: login1.tokenVersion,
        sessionId: login1.sessionId,
      })
    ).toBeNull();
    expect(
      await auth.validateSession({
        userId: worker.user.id,
        tokenVersion: login2.tokenVersion,
        sessionId: login2.sessionId,
      })
    ).toBeTruthy();

    const revokeAudit = await db.select().from(auditLog).where(eq(auditLog.action, "session.revoke"));
    expect(revokeAudit).toHaveLength(1);
    expect(revokeAudit[0]).toMatchObject({ actorId: adminUserId, entityType: "user_session", entityId: login1.sessionId });

    // Revogar sessão de outro utilizador / inexistente -> 404.
    await expect(auth.revokeSession(adminActor, other.user.id, login1.sessionId!)).rejects.toThrow(NotFoundError);

    // Expiração: sessão expirada não autentica.
    const late = await login("worker@example.com", "WorkerPass123!", "10.0.0.3", "Device C");
    await db
      .update(userSessions)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(userSessions.id, late.sessionId!));
    expect(
      await auth.validateSession({
        userId: worker.user.id,
        tokenVersion: late.tokenVersion,
        sessionId: late.sessionId,
      })
    ).toBeNull();
    const listAfter = await auth.listSessions(adminActor, worker.user.id);
    expect(listAfter.find((s) => s.id === late.sessionId)?.status).toBe("expired");

    // Terminar todas: revoga sessões ativas e incrementa token_version.
    const beforeAll = await auth.getAuthUserById(worker.user.id);
    const all = await auth.revokeAllUserSessions(adminActor, worker.user.id);
    expect(all.revoked).toBeGreaterThanOrEqual(1);
    const afterAllRow = await auth.getAuthUserById(worker.user.id);
    expect(afterAllRow!.tokenVersion).toBe(beforeAll!.tokenVersion + 1);
    expect(
      await auth.validateSession({
        userId: worker.user.id,
        tokenVersion: login2.tokenVersion,
        sessionId: login2.sessionId,
      })
    ).toBeNull();
    expect(
      await db.select().from(auditLog).where(eq(auditLog.action, "session.revoke_all"))
    ).toHaveLength(1);

    // Logout: revoga a sessão atual e audita.
    const relogin = await login("worker@example.com", "WorkerPass123!", "10.0.0.4", "Device D");
    await auth.endSession({
      userId: worker.user.id,
      sessionId: relogin.sessionId,
      ip: "10.0.0.4",
      userAgent: "Device D",
    });
    expect(
      await auth.validateSession({
        userId: worker.user.id,
        tokenVersion: relogin.tokenVersion,
        sessionId: relogin.sessionId,
      })
    ).toBeNull();
    const logoutAudit = await db.select().from(auditLog).where(eq(auditLog.action, "auth.logout"));
    expect(logoutAudit).toHaveLength(1);
    expect(logoutAudit[0]).toMatchObject({ actorId: worker.user.id, entityType: "user", entityId: worker.user.id });

    // Sessão legada (sem sid): ID determinístico pelo jti; revogação aplica-se.
    const fresh = await auth.getAuthUserById(worker.user.id);
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    const legacy = await auth.validateSession({
      userId: worker.user.id,
      tokenVersion: fresh!.tokenVersion,
      sessionId: null,
      tokenJti: "legacy-jti-1",
      tokenIssuedAt: new Date(),
      tokenExpiresAt: expiresAt,
    });
    expect(legacy?.sessionId).toBe(deriveLegacySessionId(worker.user.id, "legacy-jti-1"));
    const legacyAgain = await auth.validateSession({
      userId: worker.user.id,
      tokenVersion: fresh!.tokenVersion,
      sessionId: null,
      tokenJti: "legacy-jti-1",
      tokenIssuedAt: new Date(),
      tokenExpiresAt: expiresAt,
    });
    expect(legacyAgain?.sessionId).toBe(legacy?.sessionId);
    const legacyRows = await db
      .select()
      .from(userSessions)
      .where(eq(userSessions.id, legacy!.sessionId!));
    expect(legacyRows).toHaveLength(1);
    await auth.revokeSession(adminActor, worker.user.id, legacy!.sessionId!);
    expect(
      await auth.validateSession({
        userId: worker.user.id,
        tokenVersion: fresh!.tokenVersion,
        sessionId: null,
        tokenJti: "legacy-jti-1",
        tokenIssuedAt: new Date(),
        tokenExpiresAt: expiresAt,
      })
    ).toBeNull();

    // Logout de token legado sem sid revoga a sessão derivada.
    const legacy2 = await auth.validateSession({
      userId: worker.user.id,
      tokenVersion: fresh!.tokenVersion,
      sessionId: null,
      tokenJti: "legacy-jti-2",
      tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    expect(legacy2?.sessionId).toBeTruthy();
    await auth.endSession({
      userId: worker.user.id,
      sessionId: null,
      tokenJti: "legacy-jti-2",
      tokenExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    expect(
      await auth.validateSession({
        userId: worker.user.id,
        tokenVersion: fresh!.tokenVersion,
        sessionId: legacy2!.sessionId!,
      })
    ).toBeNull();
  });

  it("callbacks JWT/Auth.js revalidam sessão revogada e adotam JWT legado", async () => {
    const worker = await createWorker();
    const logged = await login("worker@example.com", "WorkerPass123!");
    const nowSec = Math.floor(Date.now() / 1000);
    const baseToken = {
      sub: worker.user.id,
      tv: logged.tokenVersion,
      role: "worker",
      name: worker.profile.full_name,
      email: worker.user.email,
      sid: logged.sessionId,
      iat: nowSec,
      exp: nowSec + 3600,
    };
    const jwtCallback = authConfig.callbacks?.jwt as unknown as (args: {
      token: Record<string, unknown>;
    }) => Promise<Record<string, unknown> | null>;
    const sessionCallback = authConfig.callbacks?.session as unknown as (args: {
      session: { user: Record<string, unknown>; expires: string };
      token: Record<string, unknown>;
    }) => Promise<{ user: Record<string, unknown> }>;
    expect(typeof jwtCallback).toBe("function");
    void sessionCallback;

    const refreshed = await jwtCallback({ token: { ...baseToken } });
    expect(refreshed?.sid).toBe(logged.sessionId);
    expect(refreshed?.role).toBe("worker");

    await auth.revokeSession(adminActor, worker.user.id, logged.sessionId!);
    expect(await jwtCallback({ token: { ...baseToken } })).toBeNull();

    // JWT legado (sem sid): o callback adota e devolve sid; revogação invalida.
    const legacyToken = {
      sub: worker.user.id,
      tv: logged.tokenVersion,
      role: "worker",
      name: worker.profile.full_name,
      email: worker.user.email,
      jti: "callback-legacy-jti",
      iat: nowSec,
      exp: nowSec + 3600,
    };
    const adopted = await jwtCallback({ token: { ...legacyToken } });
    expect(adopted?.sid).toBe(deriveLegacySessionId(worker.user.id, "callback-legacy-jti"));
    const adoptedAgain = await jwtCallback({ token: { ...legacyToken } });
    expect(adoptedAgain?.sid).toBe(adopted?.sid);
    await auth.revokeSession(adminActor, worker.user.id, adopted!.sid as string);
    expect(await jwtCallback({ token: { ...legacyToken } })).toBeNull();

    // Evento de logout do Auth.js revoga a sessão e audita.
    const relogin = await login("worker@example.com", "WorkerPass123!");
    const events = authConfig.events as {
      signOut?: (message: { token: Record<string, unknown> }) => Promise<void>;
    };
    expect(typeof events?.signOut).toBe("function");
    await events.signOut!({
      token: {
        sub: worker.user.id,
        sid: relogin.sessionId,
        jti: "logout-jti",
        iat: nowSec,
        exp: nowSec + 3600,
      },
    });
    expect(
      await auth.validateSession({
        userId: worker.user.id,
        tokenVersion: relogin.tokenVersion,
        sessionId: relogin.sessionId,
      })
    ).toBeNull();
    const logoutAudits = await db.select().from(auditLog).where(eq(auditLog.action, "auth.logout"));
    expect(logoutAudits.length).toBeGreaterThanOrEqual(1);
    expect(logoutAudits.some((row) => row.entityId === worker.user.id)).toBe(true);
  });

  // ── 3. Invalidação por password / email / disable ───────────────────────────

  it("alterar password, reset, email e desativar invalidam sessões e revogam linhas", async () => {
    const worker = await createWorker();

    // Change own password.
    const s1 = await login("worker@example.com", "WorkerPass123!");
    expect(
      await auth.validateSession({ userId: worker.user.id, tokenVersion: s1.tokenVersion, sessionId: s1.sessionId })
    ).toBeTruthy();
    await auth.changeOwnPassword({
      userId: worker.user.id,
      currentPassword: "WorkerPass123!",
      newPassword: "NovaPass123!",
    });
    expect(
      await auth.validateSession({ userId: worker.user.id, tokenVersion: s1.tokenVersion, sessionId: s1.sessionId })
    ).toBeNull();
    const s1Row = (await db.select().from(userSessions).where(eq(userSessions.id, s1.sessionId!)))[0];
    expect(s1Row.revokedAt).toBeInstanceOf(Date);
    expect(await auth.verifyCredentials({ email: "worker@example.com", password: "WorkerPass123!" })).toBeNull();
    const s2 = await login("worker@example.com", "NovaPass123!");

    // Admin set password.
    await backend.adminSetPassword(adminActor, worker.user.id, "AdminSet123!");
    expect(
      await auth.validateSession({ userId: worker.user.id, tokenVersion: s2.tokenVersion, sessionId: s2.sessionId })
    ).toBeNull();
    const s2Row = (await db.select().from(userSessions).where(eq(userSessions.id, s2.sessionId!)))[0];
    expect(s2Row.revokedAt).toBeInstanceOf(Date);
    expect(
      (await db.select().from(auditLog).where(eq(auditLog.action, "user.password.admin_set"))).length
    ).toBe(1);

    // Reset com token: invalida sessões e marca email verificado.
    const s3 = await login("worker@example.com", "AdminSet123!");
    const reset = await auth.requestPasswordReset({ email: "worker@example.com", ip: "10.0.0.9" });
    expect(reset.token).toBeTruthy();
    const resetResult = await auth.resetPasswordWithToken({
      token: reset.token!,
      password: "ResetPass123!",
      ip: "10.0.0.9",
    });
    expect(resetResult.userId).toBe(worker.user.id);
    expect(
      await auth.validateSession({ userId: worker.user.id, tokenVersion: s3.tokenVersion, sessionId: s3.sessionId })
    ).toBeNull();
    const afterReset = await auth.getAuthUserById(worker.user.id);
    expect(afterReset?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(await auth.verifyCredentials({ email: "worker@example.com", password: "ResetPass123!" })).toBeTruthy();

    // Alterar email: invalida sessões, desmarca verificação e invalida tokens antigos.
    const s4 = await login("worker@example.com", "ResetPass123!");
    const resetForOld = await auth.createPasswordResetForUser(adminActor, worker.user.id);
    const updated = await backend.updateProfile(adminActor, worker.user.id, { email: "worker.novo@example.com" });
    expect(updated.email).toBe("worker.novo@example.com");
    expect(updated.email_verified_at).toBeNull();
    expect(
      await auth.validateSession({ userId: worker.user.id, tokenVersion: s4.tokenVersion, sessionId: s4.sessionId })
    ).toBeNull();
    const s4Row = (await db.select().from(userSessions).where(eq(userSessions.id, s4.sessionId!)))[0];
    expect(s4Row.revokedAt).toBeInstanceOf(Date);
    // Token de reset emitido para o email antigo deixa de funcionar.
    await expect(
      auth.resetPasswordWithToken({ token: resetForOld.token, password: "OutraPass123!" })
    ).rejects.toThrow(TokenInvalidError);
    const emailAudit = await db.select().from(auditLog).where(eq(auditLog.action, "user.email.change"));
    expect(emailAudit.length).toBeGreaterThanOrEqual(1);
    expect(emailAudit[emailAudit.length - 1].details).toMatchObject({
      before_email: "worker@example.com",
      after_email: "worker.novo@example.com",
      email_verified: false,
    });

    // Desativar: invalida sessão e revoga linhas; login falha; reativar permite.
    const s5 = await login("worker.novo@example.com", "ResetPass123!");
    await backend.setUserDisabled(adminActor, worker.user.id, true);
    expect(
      await auth.validateSession({ userId: worker.user.id, tokenVersion: s5.tokenVersion, sessionId: s5.sessionId })
    ).toBeNull();
    const s5Row = (await db.select().from(userSessions).where(eq(userSessions.id, s5.sessionId!)))[0];
    expect(s5Row.revokedAt).toBeInstanceOf(Date);
    expect(
      await auth.verifyCredentials({ email: "worker.novo@example.com", password: "ResetPass123!" })
    ).toBeNull();
    await backend.setUserDisabled(adminActor, worker.user.id, false);
    const s6 = await login("worker.novo@example.com", "ResetPass123!");
    expect(s6.sessionId).toBeTruthy();
    expect(
      await db.select().from(auditLog).where(eq(auditLog.action, "user.disable"))
    ).toHaveLength(1);
    expect(
      await db.select().from(auditLog).where(eq(auditLog.action, "user.enable"))
    ).toHaveLength(1);
  });

  // ── 4. Política de password em todos os caminhos ────────────────────────────

  it("política de password (10..128, 3 de 4 tipos) aplica-se em create/set/reset/change/admin", async () => {
    // createUser
    await expect(
      backend.createUser(SYSTEM_ACTOR, { email: "fraca@example.com", full_name: "Fraca", password: "12345678" })
    ).rejects.toThrow(PasswordPolicyError);
    await expect(
      backend.createUser(SYSTEM_ACTOR, {
        email: "fraca2@example.com",
        full_name: "Fraca",
        password: "abcdefghij",
      })
    ).rejects.toThrow(/3 destes 4 tipos/);

    // provisionInvite + set-password
    const worker = await createWorker();
    const invite = await auth.provisionInvite(adminActor, {
      email: "novo@example.com",
      full_name: "Novo",
      role: "worker",
      project_ids: [],
      reuse_existing: false,
    });
    await expect(
      auth.consumeInviteToken({ token: invite.token, password: "password123" })
    ).rejects.toThrow(/3 destes 4 tipos/);
    await expect(
      auth.consumeInviteToken({ token: invite.token, password: "Password123!" })
    ).resolves.toMatchObject({ email: "novo@example.com" });

    // changeOwnPassword
    await expect(
      auth.changeOwnPassword({
        userId: worker.user.id,
        currentPassword: "WorkerPass123!",
        newPassword: "curta",
      })
    ).rejects.toThrow(PasswordPolicyError);
    await auth.changeOwnPassword({
      userId: worker.user.id,
      currentPassword: "WorkerPass123!",
      newPassword: "MudadaPass123!",
    });

    // resetPasswordWithToken
    const reset = await auth.requestPasswordReset({ email: "worker@example.com" });
    await expect(
      auth.resetPasswordWithToken({ token: reset.token!, password: "apenasletras" })
    ).rejects.toThrow(PasswordPolicyError);
    await expect(
      auth.resetPasswordWithToken({ token: reset.token!, password: "NovaReset123!" })
    ).resolves.toMatchObject({ userId: worker.user.id });

    // adminSetPassword
    await expect(
      backend.adminSetPassword(adminActor, worker.user.id, "1234567890")
    ).rejects.toThrow(PasswordPolicyError);

    // registerWithInvite
    const inviteCode = await backend.createInvite(adminActor, { code: "V107CODE", role: "worker" });
    expect(inviteCode.code).toBe("V107CODE");
    await expect(
      auth.registerWithInvite({
        code: "V107CODE",
        full_name: "Registo",
        email: "registo@example.com",
        password: "fraca123",
      })
    ).rejects.toThrow(PasswordPolicyError);

    // Mensagens claras.
    try {
      await backend.adminSetPassword(adminActor, worker.user.id, "abc");
      throw new Error("devia falhar");
    } catch (error) {
      expect(error).toBeInstanceOf(PasswordPolicyError);
      expect((error as Error).message).toContain("pelo menos 10");
    }
  });

  // ── 5. Verificação de email ─────────────────────────────────────────────────

  it("verificação de email: convite verifica, tokens são de uso único e expiram", async () => {
    // Convite: conta criada não verificada; set-password verifica.
    const invite = await auth.provisionInvite(adminActor, {
      email: "convite@example.com",
      full_name: "Convite",
      role: "worker",
      project_ids: [],
      reuse_existing: false,
    });
    expect(invite.user.id).toBeTruthy();
    expect(invite.profile.onboarded).toBe(false);
    const pre = await auth.getAuthUserById(invite.user.id);
    expect(pre?.emailVerifiedAt).toBeNull();
    // Login não é bloqueado por email não verificado (ainda sem password conhecida).
    const consumed = await auth.consumeInviteToken({
      token: invite.token,
      password: "ConvitePass123!",
      ip: "10.0.0.7",
    });
    expect(consumed.email).toBe("convite@example.com");
    const verifiedUser = await auth.getAuthUserById(invite.user.id);
    expect(verifiedUser?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(verifiedUser?.onboarded).toBe(true);
    expect(
      (await db.select().from(auditLog).where(eq(auditLog.action, "user.activate"))).length
    ).toBe(1);

    // Emitir token de verificação para conta não verificada.
    const worker = await createWorker("verif@example.com", "Verif");
    const issued = await auth.issueEmailVerification(adminActor, worker.user.id);
    const stored = await db
      .select()
      .from(emailVerificationTokens)
      .where(eq(emailVerificationTokens.tokenHash, hashToken(issued.token)));
    expect(stored).toHaveLength(1);
    expect(stored[0].email).toBe("verif@example.com");
    expect(stored[0].usedAt).toBeNull();
    expect(JSON.stringify(stored)).not.toContain(issued.token);
    expect(
      (await db.select().from(auditLog).where(eq(auditLog.action, "email_verification.request"))).length
    ).toBe(1);

    // Login continua permitido antes de verificar.
    const logged = await login("verif@example.com", "WorkerPass123!");
    expect(logged.emailVerifiedAt).toBeNull();

    // Verificar pela rota HTTP.
    const request = new Request("http://localhost:3000/api/auth/verify-email", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.8" },
      body: JSON.stringify({ token: issued.token }),
    });
    const response = await verifyEmailRoute.POST(request);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { success: boolean; email: string };
    expect(body).toMatchObject({ success: true, email: "verif@example.com" });
    const afterVerify = await auth.getAuthUserById(worker.user.id);
    expect(afterVerify?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(
      (await db.select().from(auditLog).where(eq(auditLog.action, "email_verification.confirm"))).length
    ).toBe(1);

    // Reutilização -> TOKEN_USED.
    const reuse = await verifyEmailRoute.POST(
      new Request("http://localhost:3000/api/auth/verify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: issued.token }),
      })
    );
    expect(reuse.status).toBe(400);
    expect(((await reuse.json()) as { code: string }).code).toBe("TOKEN_USED");

    // Token inválido -> TOKEN_INVALID.
    const invalid = await verifyEmailRoute.POST(
      new Request("http://localhost:3000/api/auth/verify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "nao-existe" }),
      })
    );
    expect(invalid.status).toBe(400);
    expect(((await invalid.json()) as { code: string }).code).toBe("TOKEN_INVALID");

    // Expirado -> TOKEN_EXPIRED.
    const worker2 = await createWorker("expirado@example.com", "Expirado");
    const issued2 = await auth.issueEmailVerification(adminActor, worker2.user.id);
    await db
      .update(emailVerificationTokens)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(emailVerificationTokens.tokenHash, hashToken(issued2.token)));
    await expect(auth.verifyEmailWithToken({ token: issued2.token })).rejects.toMatchObject({
      code: "TOKEN_EXPIRED",
    });

    // Email mudou depois de emitido: token antigo não verifica o novo email.
    const worker3 = await createWorker("antigo@example.com", "Mudou");
    const issued3 = await auth.issueEmailVerification(adminActor, worker3.user.id);
    await backend.updateProfile(adminActor, worker3.user.id, { email: "novo@example.com" });
    const mismatch = await verifyEmailRoute.POST(
      new Request("http://localhost:3000/api/auth/verify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: issued3.token }),
      })
    );
    expect(mismatch.status).toBe(400);
    // A mudança de email invalida os tokens pendentes (uso único).
    expect(((await mismatch.json()) as { code: string }).code).toBe("TOKEN_USED");
    const stillNull = await auth.getAuthUserById(worker3.user.id);
    expect(stillNull?.emailVerifiedAt).toBeNull();

    // Mesmo que o token não tivesse sido invalidado, o email do token tem de
    // coincidir com o email atual da conta.
    const worker4 = await createWorker("token-email@example.com", "Token Email");
    const issued4 = await auth.issueEmailVerification(adminActor, worker4.user.id);
    await db
      .update(users)
      .set({ email: "alterado-sem-invalidar@example.com" })
      .where(eq(users.id, worker4.user.id));
    const mismatch2 = await verifyEmailRoute.POST(
      new Request("http://localhost:3000/api/auth/verify-email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: issued4.token }),
      })
    );
    expect(mismatch2.status).toBe(400);
    expect(((await mismatch2.json()) as { code: string }).code).toBe("TOKEN_INVALID");
  });

  it("envio de verificação: json, fallback sem transporte e email alterado; API v1 verify-email", async () => {
    const worker = await createWorker("fallback@example.com", "Fallback");

    // Sem transporte -> fallback com URL, sem expor token noutro campo.
    const cfgNone = envConfig({ EMAIL_TRANSPORT: "none" });
    const mailNone = createEmailService(cfgNone, null);
    const serviceNone = createEmployeeAdminService({ backend, auth, email: mailNone, config: cfgNone });
    const fallback = await serviceNone.sendEmailVerification(adminActor, worker.user.id);
    expect(fallback.sent).toBe(false);
    expect(fallback.url).toMatch(/^http:\/\/localhost:3000\/auth\/verify-email\?token=/);
    expect(fallback.error).toContain("não configurado");
    // O token do fallback é válido.
    const token = new URL(fallback.url!).searchParams.get("token")!;
    const verified = await auth.verifyEmailWithToken({ token });
    expect(verified.email).toBe("fallback@example.com");
    // Já verificado -> conflito.
    await expect(serviceNone.sendEmailVerification(adminActor, worker.user.id)).rejects.toThrow(/já está verificado/);

    // Novo email -> não verificado + envio pelo transporte json.
    const worker2 = await createWorker("mudar@example.com", "Mudar");
    const cfgJson = envConfig({ EMAIL_TRANSPORT: "json" });
    const transport = createJsonTransport({ log: false });
    const mail = createEmailService(cfgJson, transport);
    const service = createEmployeeAdminService({ backend, auth, email: mail, config: cfgJson });
    const update = await service.update(adminActor, worker2.user.id, { email: "mudado@example.com" });
    expect(update.employee.email).toBe("mudado@example.com");
    expect(update.employee.email_verified_at).toBeNull();
    expect(update.verification?.sent).toBe(true);
    expect(transport.messages).toHaveLength(1);
    expect(transport.messages[0].to).toBe("mudado@example.com");
    expect(transport.messages[0].html).toContain("/auth/verify-email?token=");
    expect(transport.messages[0].replyTo).toBe("rh@example.com");
    expect(update.verification?.url).toContain("/auth/verify-email?token=");
    const newToken = new URL(update.verification!.url!).searchParams.get("token")!;
    await expect(auth.verifyEmailWithToken({ token: newToken })).resolves.toMatchObject({
      email: "mudado@example.com",
    });

    // API v1 verify-email com chave admin (env EMAIL_TRANSPORT=none -> fallback URL).
    process.env.EMAIL_TRANSPORT = "none";
    const worker3 = await createWorker("apiverify@example.com", "ApiVerify");
    const httpReq = new Request(
      `http://localhost:3000/api/v1/trabalhadores/${worker3.user.id}/verify-email`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${adminKey}` },
      }
    );
    const httpRes = await trabajadorVerifyRoute.POST(httpReq, { params: { id: worker3.user.id } });
    expect(httpRes.status).toBe(200);
    const httpJson = (await httpRes.json()) as { ok: boolean; sent: boolean; url: string };
    expect(httpJson).toMatchObject({ ok: true, sent: false });
    expect(httpJson.url).toContain("/auth/verify-email?token=");

    // Read key -> 403.
    const readKey = await backend.createApiKey(SYSTEM_ACTOR, { client_name: "Leitura", role: "read" });
    const forbidden = await trabajadorVerifyRoute.POST(
      new Request(`http://localhost:3000/api/v1/trabalhadores/${worker3.user.id}/verify-email`, {
        method: "POST",
        headers: { authorization: `Bearer ${readKey.key}` },
      }),
      { params: { id: worker3.user.id } }
    );
    expect(forbidden.status).toBe(403);

    // O próprio utilizador pode pedir verificação; outro worker não.
    const selfIssued = await auth.issueEmailVerification(workerActor(worker3), worker3.user.id);
    expect(selfIssued.token).toBeTruthy();
    const other = await createWorker("outro@example.com", "Outro");
    await expect(
      auth.issueEmailVerification(workerActor(other), worker3.user.id)
    ).rejects.toThrow(ForbiddenError);

    // Desativado: emissão bloqueada.
    await backend.setUserDisabled(adminActor, other.user.id, true);
    await expect(auth.issueEmailVerification(adminActor, other.user.id)).rejects.toThrow(/desativada/);
    void adminKeyActor;
  });
});
