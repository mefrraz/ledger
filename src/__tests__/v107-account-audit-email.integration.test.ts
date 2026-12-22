/**
 * v10.7 - estado da conta na API, eliminação com guardas, auditoria, registo
 * de emails e Reply-To.
 *
 * Requer TEST_DATABASE_URL (BD descartável; nome com "test" ou
 * ALLOW_DESTRUCTIVE_DB_TESTS=1). Nunca apontar para produção/eqx_hr.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import net from "node:net";
import path from "node:path";
import { eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, createDatabase, type Database, type DatabaseConnection } from "@/lib/db";
import {
  auditLog,
  emailLog,
  inviteTokens,
  userSessions,
  users,
} from "@/lib/db/schema";
import { createLocalBackend } from "@/lib/backend/local";
import type { Backend } from "@/lib/backend/types";
import { SYSTEM_ACTOR, type Actor } from "@/lib/backend/authz";
import { ForbiddenError, ValidationError } from "@/lib/backend/errors";
import { createAuthService, type AuthService } from "@/lib/auth/service";
import { recordAudit, sanitizeAuditDetails } from "@/lib/audit";
import { createDbEmailLogSink, recordEmailLog, sanitizeEmailError } from "@/lib/email-log";
import {
  createEmailService,
  createEmailTransportFromConfig,
  createJsonTransport,
  EmailSendError,
  getEmailService,
  resolveFrom,
  type EmailTransport,
} from "@/lib/email";
import { runLocalCron } from "@/lib/cron/local";
import { runManualCron } from "@/lib/cron/automation";
import { parseConfig, type AppConfig, type RawEnv } from "@/lib/config";
import { resetRateLimits } from "@/lib/rate-limit";
import * as trabalhadoresRoute from "@/app/api/v1/trabalhadores/route";
import * as trabalhadorRoute from "@/app/api/v1/trabalhadores/[id]/route";
import * as resendInviteRoute from "@/app/api/v1/trabalhadores/[id]/resend-invite/route";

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
    EMAIL_FROM: "Ledger Test <no-reply@example.com>",
    EMAIL_REPLY_TO: "rh@example.com",
    ADMIN_EMAIL: "admin@example.com",
    ADMIN_DELETE_PASSWORD: "delete-secret-123",
    NEXT_PUBLIC_APP_NAME: "Ledger Test",
    ...overrides,
  });
}

function req(
  method: string,
  url: string,
  options: { key?: string; body?: unknown } = {}
): Request {
  const headers = new Headers();
  if (options.key) headers.set("authorization", `Bearer ${options.key}`);
  if (options.body !== undefined) headers.set("content-type", "application/json");
  return new Request(url.startsWith("http") ? url : `http://localhost:3000${url}`, {
    method,
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
}

async function jsonOf(response: Response): Promise<any> {
  return response.json();
}

function tokenFromUrl(url: string): string {
  return new URL(url).searchParams.get("token") || "";
}

describeDb("v10.7: API de conta, eliminação, auditoria, email log", () => {
  let conn: DatabaseConnection;
  let db: Database;
  let backend: Backend;
  let auth: AuthService;
  let baseConfig: AppConfig;
  let adminKey: string;
  let readKey: string;
  let adminKeyId: string;
  let adminUserId: string;
  let adminActor: Extract<Actor, { kind: "user" }>;
  let ipSeq = 0;

  beforeAll(async () => {
    conn = createDatabase(TEST_DATABASE_URL!, { max: 8, applicationName: "ledger-v107-account-test" });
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
    process.env.EMAIL_FROM = "Ledger Test <no-reply@example.com>";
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
    process.env.EMAIL_REPLY_TO = "rh@example.com";
    ipSeq += 1;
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
    const createdAdminKey = await backend.createApiKey(SYSTEM_ACTOR, {
      client_name: "API Teste",
      role: "admin",
    });
    adminKey = createdAdminKey.key;
    adminKeyId = createdAdminKey.record.id;
    const createdReadKey = await backend.createApiKey(SYSTEM_ACTOR, {
      client_name: "API Leitura",
      role: "read",
    });
    readKey = createdReadKey.key;
  });

  async function createWorkerApi(externalRef: string, email: string, projectIds: string[] = []) {
    const response = await trabalhadoresRoute.POST(
      req("POST", "/api/v1/trabalhadores", {
        key: adminKey,
        body: {
          full_name: `Trabalhador ${externalRef}`,
          email,
          external_ref: externalRef,
          project_ids: projectIds,
        },
      })
    );
    return { response, json: await jsonOf(response) };
  }

  async function workerActorByEmail(email: string): Promise<Extract<Actor, { kind: "user" }>> {
    const rows = await conn.pool.query(
      `SELECT u.id, u.email, p.full_name, p.role FROM users u JOIN profiles p ON p.id = u.id WHERE u.email = $1`,
      [email]
    );
    const row = rows.rows[0];
    return { kind: "user", userId: row.id, role: row.role, email: row.email, fullName: row.full_name };
  }

  // ── 1. Estado da conta na API ───────────────────────────────────────────────

  it("GET /api/v1/trabalhadores expõe onboarded, last_login_at, invite_status, last_invite_at e created_at", async () => {
    // Sem convite: conta criada diretamente, não onboarded.
    const semConvite = await backend.createUser(SYSTEM_ACTOR, {
      email: "semconvite@example.com",
      full_name: "Sem Convite",
      role: "worker",
      password: "WorkerPass123!",
      onboarded: false,
    });
    const semRes = await trabalhadorRoute.GET(
      req("GET", `/api/v1/trabalhadores/${semConvite.user.id}`, { key: readKey }),
      { params: { id: semConvite.user.id } }
    );
    expect(semRes.status).toBe(200);
    const semJson = await jsonOf(semRes);
    expect(semJson.trabalhador).toMatchObject({
      id: semConvite.user.id,
      email: "semconvite@example.com",
      role: "worker",
      onboarded: false,
      last_login_at: null,
      email_verified_at: null,
      invite_status: "sem_convite",
      last_invite_at: null,
      disabled: false,
    });
    expect(semJson.trabalhador.created_at).toBeTruthy();

    // Criar por API: convite pendente.
    const created = await createWorkerApi("EQX-100", "api@example.com");
    expect(created.response.status).toBe(201);
    const employee = created.json.trabalhador;
    expect(employee).toMatchObject({
      external_ref: "EQX-100",
      email: "api@example.com",
      onboarded: false,
      last_login_at: null,
      email_verified_at: null,
      invite_status: "pendente",
      disabled: false,
    });
    expect(employee.last_invite_at).toBeTruthy();
    expect(employee.created_at).toBeTruthy();
    // Campos atuais mantêm-se.
    expect(employee.full_name).toBe("Trabalhador EQX-100");
    expect(employee.company).toBeNull();
    expect(created.json.invite.url).toContain("/auth/set-password?token=");

    // Lista + lookup por external_ref (chave read): mesmos campos.
    const listRes = await trabalhadoresRoute.GET(
      req("GET", "/api/v1/trabalhadores?external_ref=EQX-100", { key: readKey })
    );
    expect(listRes.status).toBe(200);
    const listJson = await jsonOf(listRes);
    expect(listJson.trabalhadores).toHaveLength(1);
    expect(listJson.trabalhador).toMatchObject({
      id: employee.id,
      invite_status: "pendente",
      onboarded: false,
    });
    expect(listJson.trabalhadores[0]).toMatchObject({
      email_verified_at: null,
      last_login_at: null,
      last_invite_at: employee.last_invite_at,
    });

    // Lista por omissão (workers) inclui os campos novos.
    const allRes = await trabalhadoresRoute.GET(
      req("GET", "/api/v1/trabalhadores", { key: readKey })
    );
    const allJson = await jsonOf(allRes);
    expect(allJson.trabalhadores.length).toBeGreaterThanOrEqual(2);
    expect(allJson.trabalhadores.every((w: any) => "invite_status" in w && "created_at" in w)).toBe(true);

    // Login atualiza last_login_at (e não verifica o email).
    const logged = await auth.verifyCredentials({
      email: "api@example.com",
      password: "temp-nao-sei",
      ip: "10.1.0.1",
    });
    expect(logged).toBeNull();
    // Definir password via convite (set-password) -> ativo e email verificado.
    const token = tokenFromUrl(created.json.invite.url);
    await auth.consumeInviteToken({ token, password: "WorkerPass123!", ip: "10.1.0.2" });
    const afterActive = await trabalhadorRoute.GET(
      req("GET", "/api/v1/trabalhadores/EQX-100", { key: readKey }),
      { params: { id: "EQX-100" } }
    );
    expect(afterActive.status).toBe(200);
    const afterActiveJson = await jsonOf(afterActive);
    expect(afterActiveJson.trabalhador).toMatchObject({
      id: employee.id,
      onboarded: true,
      invite_status: "ativo",
      disabled: false,
    });
    expect(afterActiveJson.trabalhador.email_verified_at).toBeTruthy();
    expect(afterActiveJson.trabalhador.last_invite_at).toBe(employee.last_invite_at);

    // Login real: last_login_at passa a estar preenchido.
    const realLogin = await auth.verifyCredentials({
      email: "api@example.com",
      password: "WorkerPass123!",
      ip: "10.1.0.3",
      userAgent: "API State UA",
    });
    expect(realLogin?.id).toBe(employee.id);
    const afterLogin = await jsonOf(
      await trabalhadorRoute.GET(
        req("GET", "/api/v1/trabalhadores/EQX-100", { key: readKey }),
        { params: { id: "EQX-100" } }
      )
    );
    expect(afterLogin.trabalhador.last_login_at).toBeTruthy();
    expect(new Date(afterLogin.trabalhador.last_login_at).getTime()).toBeLessThanOrEqual(Date.now());

    // Convite expirado.
    const created2 = await createWorkerApi("EQX-101", "expira@example.com");
    expect(created2.response.status).toBe(201);
    const id2 = created2.json.trabalhador.id;
    await conn.pool.query(
      `UPDATE invite_tokens SET expires_at = now() - interval '1 hour' WHERE lower(email) = 'expira@example.com'`
    );
    const expired = await jsonOf(
      await trabalhadorRoute.GET(
        req("GET", `/api/v1/trabalhadores/${id2}`, { key: readKey }),
        { params: { id: id2 } }
      )
    );
    expect(expired.trabalhador.invite_status).toBe("expirado");

    // Reenviar convite: volta a pendente; marcar usado -> usado.
    const resent = await resendInviteRoute.POST(
      req("POST", `/api/v1/trabalhadores/${id2}/resend-invite`, { key: adminKey }),
      { params: { id: id2 } }
    );
    expect(resent.status).toBe(200);
    const pendingAfterResend = await jsonOf(
      await trabalhadorRoute.GET(
        req("GET", `/api/v1/trabalhadores/${id2}`, { key: readKey }),
        { params: { id: id2 } }
      )
    );
    expect(pendingAfterResend.trabalhador.invite_status).toBe("pendente");
    await conn.pool.query(
      `UPDATE invite_tokens SET used_at = now()
        WHERE lower(email) = 'expira@example.com' AND used_at IS NULL`
    );
    const used = await jsonOf(
      await trabalhadorRoute.GET(
        req("GET", `/api/v1/trabalhadores/${id2}`, { key: readKey }),
        { params: { id: id2 } }
      )
    );
    expect(used.trabalhador.invite_status).toBe("usado");
  });

  // ── 2. Eliminação: guardas e auditoria ──────────────────────────────────────

  it("DELETE bloqueia contas com folhas/obras, mantém último admin e audita; desativar é alternativa", async () => {
    const client = await backend.createClient(adminActor, { name: "Cliente Guarda" });
    const project = await backend.createProject(adminActor, {
      name: "Obra Guarda",
      number: "OG-1",
      client_id: client.id,
    });
    const withProject = await createWorkerApi("EQX-200", "comobra@example.com", [project.id]);
    const withProjectId = withProject.json.trabalhador.id;

    const deleteWithProject = await trabalhadorRoute.DELETE(
      req("DELETE", `/api/v1/trabalhadores/${withProjectId}`, {
        key: adminKey,
        body: { password: "delete-secret-123" },
      }),
      { params: { id: withProjectId } }
    );
    expect(deleteWithProject.status).toBe(409);
    const deleteProjectJson = await jsonOf(deleteWithProject);
    expect(deleteProjectJson.code).toBe("CONFLICT");
    expect(deleteProjectJson.error).toContain("Desative a conta");
    expect(await conn.pool.query("SELECT 1 FROM users WHERE id = $1", [withProjectId])).toHaveProperty(
      "rowCount",
      1
    );

    // Conta com folha de serviço.
    const withSheet = await createWorkerApi("EQX-201", "comfolha@example.com");
    const withSheetId = withSheet.json.trabalhador.id;
    await conn.pool.query(
      `INSERT INTO work_sheets (worker_id, week_start, week_end, client) VALUES ($1, '2026-12-14', '2026-12-19', 'Cliente')`,
      [withSheetId]
    );
    const deleteWithSheet = await trabalhadorRoute.DELETE(
      req("DELETE", `/api/v1/trabalhadores/${withSheetId}`, {
        key: adminKey,
        body: { password: "delete-secret-123" },
      }),
      { params: { id: withSheetId } }
    );
    expect(deleteWithSheet.status).toBe(409);
    expect((await jsonOf(deleteWithSheet)).error).toMatch(/folha\(s\)/);

    // Alternativa: desativar (invalida sessões e impede login).
    const logged = await auth.verifyCredentials({
      email: "comobra@example.com",
      password: "WorkerPass123!",
      ip: "10.2.0.1",
    });
    expect(logged).toBeNull(); // ainda sem password definida (convite pendente)
    const patch = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${withProjectId}`, { key: adminKey, body: { disabled: true } }),
      { params: { id: withProjectId } }
    );
    expect(patch.status).toBe(200);
    expect((await jsonOf(patch)).trabalhador.disabled).toBe(true);
    const disabledAudit = await db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "user.disable"));
    expect(disabledAudit).toHaveLength(1);
    expect(disabledAudit[0]).toMatchObject({
      actorType: "apiKey",
      actorId: adminKeyId,
      actorRole: "admin",
      entityType: "user",
      entityId: withProjectId,
    });

    // Conta sem histórico: elimina e audita.
    const clean = await createWorkerApi("EQX-202", "limpa@example.com");
    const cleanId = clean.json.trabalhador.id;
    const loginClean = await auth.verifyCredentials({
      email: "limpa@example.com",
      password: "WorkerPass123!",
      ip: "10.2.0.2",
    });
    expect(loginClean).toBeNull(); // password ainda não definida
    // Define password para ter sessão e confirmar cascata.
    await auth.consumeInviteToken({
      token: tokenFromUrl(clean.json.invite.url),
      password: "WorkerPass123!",
      ip: "10.2.0.3",
    });
    const cleanLogin = await auth.verifyCredentials({
      email: "limpa@example.com",
      password: "WorkerPass123!",
      ip: "10.2.0.4",
    });
    expect(cleanLogin?.sessionId).toBeTruthy();

    const deleted = await trabalhadorRoute.DELETE(
      req("DELETE", `/api/v1/trabalhadores/${cleanId}`, {
        key: adminKey,
        body: { password: "delete-secret-123" },
      }),
      { params: { id: cleanId } }
    );
    expect(deleted.status).toBe(200);
    expect(await conn.pool.query("SELECT 1 FROM users WHERE id = $1", [cleanId])).toHaveProperty(
      "rowCount",
      0
    );
    expect(
      await conn.pool.query("SELECT 1 FROM user_sessions WHERE user_id = $1", [cleanId])
    ).toHaveProperty("rowCount", 0);
    const deleteAudit = await db.select().from(auditLog).where(eq(auditLog.action, "user.delete"));
    expect(deleteAudit).toHaveLength(1);
    expect(deleteAudit[0]).toMatchObject({
      actorType: "apiKey",
      actorId: adminKeyId,
      actorLabel: "API key: API Teste",
      entityType: "user",
      entityId: cleanId,
    });
    expect(deleteAudit[0].details).toMatchObject({ email: "limpa@example.com", role: "worker" });

    // Último admin/RH continua protegido.
    const lastAdmin = await trabalhadorRoute.DELETE(
      req("DELETE", `/api/v1/trabalhadores/${adminUserId}`, {
        key: adminKey,
        body: { password: "delete-secret-123" },
      }),
      { params: { id: adminUserId } }
    );
    expect(lastAdmin.status).toBe(409);

    // Auto-eliminação por ator de utilizador continua proibida.
    await expect(backend.deleteUser(adminActor, adminUserId)).rejects.toThrow(/própria conta/);
  });

  // ── 3. Auditoria: eventos, filtros, paginação e sanitização ─────────────────

  it("auditoria regista operações, filtra/pagina e sanitiza detalhes", async () => {
    // Operações variadas com ator API key e utilizador.
    const created = await createWorkerApi("EQX-300", "audit@example.com");
    const workerId = created.json.trabalhador.id;
    // Ativar o convite antes de alterar o email (a mudança de email invalida o convite).
    await auth.consumeInviteToken({
      token: tokenFromUrl(created.json.invite.url),
      password: "AuditPass123!",
      ip: "10.3.0.1",
    });
    const workerActor = await workerActorByEmail("audit@example.com");
    await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, {
        key: adminKey,
        body: { email: "audit.novo@example.com", external_ref: "EQX-300-B" },
      }),
      { params: { id: workerId } }
    );
    await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, {
        key: adminKey,
        body: { disabled: true },
      }),
      { params: { id: workerId } }
    );
    await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, {
        key: adminKey,
        body: { disabled: false },
      }),
      { params: { id: workerId } }
    );

    // Clientes/obras.
    const client = await backend.createClient(adminActor, { name: "Cliente Audit" });
    await backend.updateClient(adminActor, client.id, { name: "Cliente Audit 2" });
    const project = await backend.createProject(adminActor, { name: "Obra Audit", client_id: client.id });
    await backend.updateProject(adminActor, project.id, { location: "Gaia" });
    await backend.assignWorkerProject(adminActor, { worker_id: workerId, project_id: project.id, status: "approved" });
    await backend.removeWorkerProject(adminActor, workerId, project.id);
    await backend.deleteProject(adminActor, project.id);
    await backend.deleteClient(adminActor, client.id);

    // Convites (código) e definições de email.
    const invite = await backend.createInvite(adminActor, { code: "AUDITCODE", role: "worker" });
    await backend.deleteInvite(adminActor, invite.id);
    await backend.updateEmailAutomationSettings(adminActor, { enabled: false, cron_schedule: "15 8 * * *" });

    // Password, sessões, login/logout.
    await auth.changeOwnPassword({
      userId: workerId,
      currentPassword: "AuditPass123!",
      newPassword: "AuditPas2!",
    });
    const logged2 = await auth.verifyCredentials({
      email: "audit.novo@example.com",
      password: "AuditPas2!",
      ip: "10.3.0.3",
    });
    await auth.revokeSession(adminActor, workerId, logged2!.sessionId!);
    const logged3 = await auth.verifyCredentials({
      email: "audit.novo@example.com",
      password: "AuditPas2!",
      ip: "10.3.0.5",
    });
    await auth.endSession({ userId: workerId, sessionId: logged3!.sessionId, ip: "10.3.0.5" });
    await auth.verifyCredentials({ email: "audit.novo@example.com", password: "Errada123!", ip: "10.3.0.4" });
    await backend.adminSetPassword(adminActor, workerId, "AdminAudit123!");
    await auth.requestPasswordReset({ email: "audit.novo@example.com", ip: "10.3.0.6" });
    await backend.updateProfile(workerActor, workerId, { full_name: "Nome Auditado" });

    // Eliminação de uma conta limpa (sem folhas/obras).
    const toDelete = await createWorkerApi("EQX-301", "apagar@example.com");
    const toDeleteId = toDelete.json.trabalhador.id;
    const verifyIssued = await auth.issueEmailVerification(adminActor, toDeleteId);
    await auth.verifyEmailWithToken({ token: verifyIssued.token, ip: "10.3.0.7" });
    const deletedClean = await trabalhadorRoute.DELETE(
      req("DELETE", `/api/v1/trabalhadores/${toDeleteId}`, {
        key: adminKey,
        body: { password: "delete-secret-123" },
      }),
      { params: { id: toDeleteId } }
    );
    expect(deletedClean.status).toBe(200);

    // Cron manual (transporte none -> skipped, mas audita).
    const manual = await runManualCron({
      actor: adminActor,
      config: baseConfig,
      db,
      emailService: createEmailService(baseConfig, null),
      now: new Date("2026-12-18T10:00:00Z"),
    });
    expect(manual.ran).toBe(true);

    // Todas as ações esperadas presentes.
    const allRows = await db.select().from(auditLog);
    const actions = new Set(allRows.map((row) => row.action));
    for (const expected of [
      "user.create",
      "user.update",
      "user.email.change",
      "user.disable",
      "user.enable",
      "user.delete",
      "user.password.change",
      "user.password.admin_set",
      "user.password_reset.request",
      "user.activate",
      "invite.create",
      "invite.code.create",
      "invite.code.delete",
      "client.create",
      "client.update",
      "client.delete",
      "project.create",
      "project.update",
      "project.delete",
      "project.assign",
      "project.unassign",
      "settings.email_automation.update",
      "cron.run.manual",
      "auth.login.success",
      "auth.login.failed",
      "auth.logout",
      "session.revoke",
      "email_verification.request",
      "email_verification.confirm",
    ]) {
      expect(actions.has(expected), `ação em falta: ${expected}`).toBe(true);
    }
    // Ações de API key registam o ator correto.
    const emailChange = allRows.find((row) => row.action === "user.email.change")!;
    expect(emailChange).toMatchObject({
      actorType: "apiKey",
      actorId: adminKeyId,
      actorRole: "admin",
      entityType: "user",
      entityId: workerId,
    });
    // Operação de utilizador regista ator user e before/after.
    const selfUpdate = allRows
      .filter((row) => row.action === "user.update" && row.actorType === "user")
      .pop();
    expect(selfUpdate).toBeTruthy();
    expect(selfUpdate!.actorId).toBe(workerId);
    expect(selfUpdate!.details).toMatchObject({
      before: { full_name: "Trabalhador EQX-300" },
      after: { full_name: "Nome Auditado" },
      changed: expect.arrayContaining(["full_name"]),
    });

    // Listagem e filtros.
    const page1 = await backend.listAuditLog(adminActor, { page: 1, pageSize: 5 });
    expect(page1.entries).toHaveLength(5);
    expect(page1.total).toBe(allRows.length);
    expect(page1.page).toBe(1);
    const page2 = await backend.listAuditLog(adminActor, { page: 2, pageSize: 5 });
    expect(page2.page).toBe(2);
    expect(page2.entries.map((e) => e.id)).not.toEqual(page1.entries.map((e) => e.id));
    expect(page1.entries[0].created_at.getTime()).toBeGreaterThanOrEqual(
      page1.entries[4].created_at.getTime()
    );

    const byAction = await backend.listAuditLog(adminActor, { action: "client.", pageSize: 100 });
    expect(byAction.entries.length).toBeGreaterThanOrEqual(3);
    expect(byAction.entries.every((e) => e.action.startsWith("client."))).toBe(true);

    const byActor = await backend.listAuditLog(adminActor, { actor: "admin@example.com", pageSize: 100 });
    expect(byActor.entries.length).toBeGreaterThanOrEqual(1);
    expect(byActor.entries.every((e) => e.actor_email === "admin@example.com")).toBe(true);

    const keyActor = await backend.listAuditLog(adminActor, { actor: "API Teste", pageSize: 100 });
    expect(keyActor.entries.length).toBeGreaterThanOrEqual(1);
    expect(keyActor.entries.every((e) => e.actor_type === "apiKey")).toBe(true);

    // O cron manual regista a auditoria com uma data fixa (2026-12-18); usar o
    // intervalo real das linhas evita um teste dependente da data do sistema.
    const auditDates = allRows.map((row) => row.createdAt.toISOString().slice(0, 10)).sort();
    const byDate = await backend.listAuditLog(adminActor, {
      from: auditDates[0],
      to: auditDates[auditDates.length - 1],
      pageSize: 100,
    });
    expect(byDate.total).toBe(allRows.length);
    const future = await backend.listAuditLog(adminActor, {
      from: "2099-01-01",
      to: "2099-12-31",
      pageSize: 100,
    });
    expect(future.total).toBe(0);

    // Controlo de acesso: worker e chave read não podem ler; chave admin e sistema podem.
    await expect(backend.listAuditLog(workerActor, {})).rejects.toThrow(ForbiddenError);
    const readKeyActor = (await backend.authenticateApiKey(readKey))!;
    await expect(backend.listAuditLog(readKeyActor, {})).rejects.toThrow(ForbiddenError);
    const keyAdminActor = (await backend.authenticateApiKey(adminKey))!;
    expect((await backend.listAuditLog(keyAdminActor, { pageSize: 1 })).entries).toHaveLength(1);
    expect((await backend.listAuditLog(SYSTEM_ACTOR, { pageSize: 1 })).entries).toHaveLength(1);

    // Sanitização de detalhes sensíveis e limite de tamanho.
    await recordAudit(db, {
      actor: adminActor,
      action: "test.sanitize",
      entityType: "test",
      entityId: "1",
      details: {
        password: "Segredo123!",
        token: "token-em-claro",
        reset_token: "reset-em-claro",
        token_version: 4,
        nested: { api_key: "chave-secreta", password_hash: "hash" },
        big: "x".repeat(1000),
        url: "https://app.example.com/reset?token=SEGREDO_URL&ok=1",
      },
    });
    const sanitizedRow = (
      await db.select().from(auditLog).where(eq(auditLog.action, "test.sanitize"))
    )[0];
    expect(sanitizedRow.details).toMatchObject({
      password: "[REDACTED]",
      token: "[REDACTED]",
      reset_token: "[REDACTED]",
      token_version: 4,
      nested: { api_key: "[REDACTED]", password_hash: "[REDACTED]" },
    });
    expect((sanitizedRow.details as any).big.length).toBeLessThanOrEqual(500);
    expect((sanitizedRow.details as any).url).toContain("[REDACTED]");
    expect(JSON.stringify(sanitizedRow.details)).not.toContain("Segredo123!");
    expect(JSON.stringify(sanitizedRow.details)).not.toContain("SEGREDO_URL");

    const huge = sanitizeAuditDetails({ a: "x".repeat(4000), b: "y".repeat(4000), c: "z".repeat(4000) });
    expect((huge as any).a.length).toBe(500);
    expect((huge as any).b.length).toBe(500);
    expect((huge as any).c.length).toBe(500);
    expect(JSON.stringify(huge).length).toBeLessThan(6000);
    const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${i}`, "v".repeat(500)]));
    expect(sanitizeAuditDetails(many)).toMatchObject({ truncated: true });

    // recordAudit nunca lança, mesmo com executor avariado.
    const broken = {
      insert: () => {
        throw new Error("BD indisponível");
      },
    } as unknown as Parameters<typeof recordAudit>[0];
    await expect(recordAudit(broken, { action: "test.broken" })).resolves.toBeUndefined();
  });

  // ── 4. Registo de emails, Reply-To e envio SMTP local ───────────────────────

  it("serviço de email regista sent/failed/skipped em email_log e aplica Reply-To", async () => {
    const cfg = envConfig({ EMAIL_TRANSPORT: "json", EMAIL_REPLY_TO: "rh@example.com" });
    const transport = createJsonTransport({ log: false });
    const service = createEmailService(cfg, transport, { log: createDbEmailLogSink(db) });

    await service.sendInvite(
      { to: "worker@example.com", fullName: "Worker", token: "TOKEN-INVITE-SECRETO" },
      { actor: adminActor, context: { source: "test", user_id: "u-1" } }
    );
    await service.sendResendInvite({ to: "worker@example.com", fullName: "Worker", token: "TOKEN-RESEND" });
    await service.sendPasswordReset({ to: "worker@example.com", fullName: "Worker", token: "TOKEN-RESET" });
    await service.sendEmailVerification({ to: "worker@example.com", fullName: "Worker", token: "TOKEN-VERIFY" });
    await service.sendNotification({ to: "admin@example.com", message: "Nova folha" });
    await service.sendNotificationDigest({
      to: "admin@example.com",
      notifications: [{ message: "Nova folha", createdAt: new Date("2026-12-18T09:00:00Z") }],
    });
    await service.sendWeeklyReminder({ to: "worker@example.com", fullName: "Worker", weekStart: "2026-12-14" });
    await service.sendWeeklyStats({
      to: "worker@example.com",
      fullName: "Worker",
      totalHours: "8h",
      sheetsCount: 1,
    });
    await service.sendFridayReminder({ to: "worker@example.com", fullName: "Worker" });
    await service.sendCustom({ to: "worker@example.com", subject: "Olá", bodyText: "Texto" });
    await service.send(
      { to: "worker@example.com", subject: "Override", html: "<p>x</p>", replyTo: "outro@example.com" },
      { actor: adminActor }
    );

    expect(transport.messages).toHaveLength(11);
    expect(transport.messages.every((m) => m.replyTo === "rh@example.com" || m.replyTo === "outro@example.com")).toBe(true);
    expect(transport.messages.slice(0, 10).every((m) => m.replyTo === "rh@example.com")).toBe(true);
    expect(transport.messages[10].replyTo).toBe("outro@example.com");

    const rows = await db.select().from(emailLog);
    expect(rows).toHaveLength(11);
    expect(rows.every((row) => row.status === "sent" && row.provider === "json")).toBe(true);
    expect(rows.map((row) => row.type).sort()).toEqual(
      [
        "custom",
        "email_verification",
        "friday_reminder",
        "generic",
        "invite",
        "notification",
        "notification_digest",
        "password_reset",
        "resend_invite",
        "weekly_reminder",
        "weekly_stats",
      ].sort()
    );
    expect(rows.every((row) => row.messageId?.startsWith("json-"))).toBe(true);
    expect(rows.every((row) => row.recipient.includes("@"))).toBe(true);
    const inviteRow = rows.find((row) => row.type === "invite")!;
    expect(inviteRow).toMatchObject({
      recipient: "worker@example.com",
      actorType: "user",
      actorId: adminUserId,
      actorEmail: "admin@example.com",
      actorRole: "admin",
    });
    expect(inviteRow.context).toMatchObject({ source: "test", user_id: "u-1" });
    // Nunca guardar tokens.
    expect(JSON.stringify(rows)).not.toContain("TOKEN-INVITE-SECRETO");
    expect(JSON.stringify(rows)).not.toContain("TOKEN-VERIFY");
    expect(JSON.stringify(rows)).not.toContain("TOKEN-RESET");

    // Sem transporte -> skipped.
    const serviceNone = createEmailService(envConfig({ EMAIL_TRANSPORT: "none" }), null, {
      log: createDbEmailLogSink(db),
    });
    const skippedResult = await serviceNone.sendInvite({
      to: "worker@example.com",
      fullName: "Worker",
      token: "TOKEN-SKIP",
    });
    expect(skippedResult.skipped).toBe(true);
    const skippedRow = (
      await db.select().from(emailLog).where(eq(emailLog.status, "skipped"))
    )[0];
    expect(skippedRow.type).toBe("invite");
    expect(skippedRow.provider).toBe("none");
    expect(skippedRow.error).toContain("não configurado");

    // Destinatário inválido -> skipped.
    const invalidRecipient = await service.send({ to: "invalido", subject: "x", html: "x" });
    expect(invalidRecipient.sent).toBe(false);
    const invalidRow = (
      await db.select().from(emailLog).where(eq(emailLog.error, "Destinatário inválido."))
    )[0];
    expect(invalidRow.status).toBe("skipped");

    // Falha de transporte -> failed, erro sanitizado (sem token nem URL completa).
    const failing: EmailTransport = {
      kind: "smtp",
      async send() {
        throw new EmailSendError(
          "SMTP 550 falha em https://app.example.com/reset?token=SEGREDO-TOKEN&x=1 Bearer abc.def"
        );
      },
    };
    const cfgSmtp = envConfig({
      EMAIL_TRANSPORT: "smtp",
      SMTP_HOST: "smtp.example.com",
      EMAIL_FROM: "Ledger <no-reply@example.com>",
    });
    const serviceFail = createEmailService(cfgSmtp, failing, { log: createDbEmailLogSink(db) });
    await expect(
      serviceFail.sendPasswordReset({ to: "worker@example.com", fullName: "Worker", token: "SEGREDO-TOKEN" })
    ).rejects.toThrow(EmailSendError);
    const failedRow = (
      await db.select().from(emailLog).where(eq(emailLog.status, "failed"))
    )[0];
    expect(failedRow.type).toBe("password_reset");
    expect(failedRow.provider).toBe("smtp");
    expect(failedRow.error).toBeTruthy();
    expect(failedRow.error!.length).toBeLessThanOrEqual(300);
    expect(failedRow.error).not.toContain("SEGREDO-TOKEN");
    expect(failedRow.error).toContain("[REDACTED]");
    const sanitized = sanitizeEmailError(new Error("token=abc123 password=xyz"));
    expect(sanitized).not.toContain("abc123");
    expect(sanitized).not.toContain("xyz");
    expect(sanitized).toContain("[REDACTED]");
    expect(sanitizeEmailError(new Error("   ")).length).toBeGreaterThan(0);

    // EMAIL_FROM ausente -> failed + lança.
    const cfgNoFrom = parseConfig({
      DATA_BACKEND: "supabase",
      EMAIL_TRANSPORT: "json",
      APP_URL: "https://app.example.com",
    });
    const serviceNoFrom = createEmailService(cfgNoFrom, createJsonTransport({ log: false }), {
      log: createDbEmailLogSink(db),
    });
    await expect(serviceNoFrom.send({ to: "x@example.com", subject: "s", html: "h" })).rejects.toThrow(
      /EMAIL_FROM/
    );
    const noFromRow = (
      await db.select().from(emailLog).where(eq(emailLog.error, "EMAIL_FROM não configurado."))
    )[0];
    expect(noFromRow.status).toBe("failed");
  });

  it("listEmailLog filtra/pagina, protege acesso e cron regista emails", async () => {
    const now = new Date("2026-12-18T12:00:00Z");
    const old = new Date("2026-01-01T12:00:00Z");
    await recordEmailLog(db, {
      type: "invite",
      recipient: "a@example.com",
      subject: "Convite A",
      status: "sent",
      provider: "json",
      messageId: "m1",
      actor: adminActor,
      context: { source: "test" },
      now,
    });
    await recordEmailLog(db, {
      type: "password_reset",
      recipient: "b@example.com",
      subject: "Reset B",
      status: "failed",
      error: "Falha X",
      provider: "smtp",
      actor: adminActor,
      now,
    });
    await recordEmailLog(db, {
      type: "weekly_reminder",
      recipient: "c@example.com",
      subject: "Lembrete C",
      status: "skipped",
      error: "Sem transporte",
      provider: "none",
      now: old,
    });

    const failed = await backend.listEmailLog(adminActor, { status: "failed" });
    expect(failed.total).toBe(1);
    expect(failed.entries[0]).toMatchObject({ recipient: "b@example.com", type: "password_reset" });
    const invites = await backend.listEmailLog(adminActor, { type: "invite" });
    expect(invites.total).toBe(1);
    const byRecipient = await backend.listEmailLog(adminActor, { recipient: "c@example" });
    expect(byRecipient.total).toBe(1);
    const byDate = await backend.listEmailLog(adminActor, {
      from: "2026-12-18",
      to: "2026-12-18",
      pageSize: 100,
    });
    expect(byDate.total).toBe(2);
    const paged = await backend.listEmailLog(adminActor, { page: 2, pageSize: 2 });
    expect(paged.entries).toHaveLength(1);
    expect(paged.total).toBe(3);

    await expect(backend.listEmailLog(adminActor, { status: "invalido" })).rejects.toThrow(ValidationError);
    const workerActor = await workerActorByEmail("admin@example.com");
    const readKeyActor = (await backend.authenticateApiKey(readKey))!;
    await expect(backend.listEmailLog(readKeyActor, {})).rejects.toThrow(ForbiddenError);
    // O admin user (mesmo worker da BD, role admin) pode ler; usa ator com role admin.
    const adminAsWorker = { ...workerActor, role: "admin" as const };
    expect((await backend.listEmailLog(adminAsWorker, { pageSize: 10 })).total).toBe(3);
    const keyAdminActor = (await backend.authenticateApiKey(adminKey))!;
    expect((await backend.listEmailLog(keyAdminActor, { pageSize: 10 })).total).toBe(3);

    // Cron (domingo) com json: notificação + lembretes + resumos no email_log.
    await conn.pool.query("DELETE FROM email_log");
    const cfg = envConfig({ EMAIL_TRANSPORT: "json", ADMIN_DIGEST: "0" });
    const transport = createJsonTransport({ log: false });
    const mail = createEmailService(cfg, transport, { log: createDbEmailLogSink(db) });
    const worker = await backend.createUser(SYSTEM_ACTOR, {
      email: "cronworker@example.com",
      full_name: "Cron Worker",
      role: "worker",
      password: "CronPass123!",
    });
    await backend.createNotification(adminActor, {
      type: "sheet_submitted",
      message: "Cron Worker submeteu a folha",
      worker_id: worker.user.id,
    });
    const sunday = new Date("2026-12-20T09:00:00Z");
    const cronResult = await runLocalCron({ now: sunday, config: cfg, db, emailService: mail });
    expect(cronResult.notifications?.sent).toBe(1);
    expect(cronResult.reminders?.sent).toBe(1);
    expect(cronResult.stats?.sent).toBe(1);
    const cronRows = await db.select().from(emailLog);
    const cronTypes = new Set(cronRows.map((row) => row.type));
    expect(cronTypes.has("notification")).toBe(true);
    expect(cronTypes.has("weekly_reminder")).toBe(true);
    expect(cronTypes.has("weekly_stats")).toBe(true);
    expect(cronRows.every((row) => row.status === "sent" && row.provider === "json")).toBe(true);
    expect(cronRows.every((row) => row.actorType === "system")).toBe(true);
    expect(
      cronRows.find((row) => row.type === "weekly_reminder")!.context
    ).toMatchObject({ source: "cron", worker_id: worker.user.id, week_start: "2026-12-14" });

    // getEmailService() (produção local) usa o sink da BD.
    await conn.pool.query("DELETE FROM email_log");
    process.env.EMAIL_TRANSPORT = "json";
    process.env.EMAIL_FROM = "Ledger Test <no-reply@example.com>";
    process.env.EMAIL_REPLY_TO = "rh@example.com";
    process.env.ADMIN_EMAIL = "admin@example.com";
    const defaultMail = getEmailService();
    expect(defaultMail.kind).toBe("json");
    const sent = await defaultMail.sendInvite({
      to: "default-sink@example.com",
      fullName: "Default",
      token: "TOKEN-DEFAULT",
    });
    expect(sent.sent).toBe(true);
    const defaultRows = await db.select().from(emailLog);
    expect(defaultRows).toHaveLength(1);
    expect(defaultRows[0]).toMatchObject({
      type: "invite",
      recipient: "default-sink@example.com",
      status: "sent",
      provider: "json",
    });
    expect(JSON.stringify(defaultRows)).not.toContain("TOKEN-DEFAULT");
  });

  it("transporte SMTP real (servidor local de teste) aplica From/Reply-To e suporta rh@eqx.pt por SMTP", async () => {
    // Mini servidor SMTP local (sem TLS/auth) para validar o envio real do transporte.
    const received: string[] = [];
    const server = net.createServer((socket) => {
      let buffer = "";
      let inData = false;
      let data = "";
      socket.write("220 localhost ESMTP\r\n");
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        let index: number;
        while ((index = buffer.indexOf("\r\n")) !== -1) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (inData) {
            if (line === ".") {
              inData = false;
              received.push(data);
              data = "";
              socket.write("250 OK queued\r\n");
            } else {
              data += `${line}\r\n`;
            }
            continue;
          }
          const upper = line.toUpperCase();
          if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
            socket.write("250-localhost\r\n250 OK\r\n");
          } else if (upper.startsWith("MAIL FROM")) {
            socket.write("250 OK\r\n");
          } else if (upper.startsWith("RCPT TO")) {
            socket.write("250 OK\r\n");
          } else if (upper === "DATA") {
            inData = true;
            socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
          } else if (upper.startsWith("QUIT")) {
            socket.write("221 Bye\r\n");
            socket.end();
          } else {
            socket.write("250 OK\r\n");
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const cfg = envConfig({
        EMAIL_TRANSPORT: "smtp",
        SMTP_HOST: "127.0.0.1",
        SMTP_PORT: String(port),
        SMTP_SECURE: "false",
        EMAIL_FROM: "EQX RH <rh@eqx.pt>",
        EMAIL_REPLY_TO: "rh@eqx.pt",
      });
      expect(resolveFrom(cfg)).toBe("EQX RH <rh@eqx.pt>");
      expect(cfg.email.replyTo).toBe("rh@eqx.pt");
      const transport = createEmailTransportFromConfig(cfg);
      expect(transport?.kind).toBe("smtp");
      const service = createEmailService(cfg, transport, { log: createDbEmailLogSink(db) });
      const result = await service.sendInvite(
        { to: "destino@example.com", fullName: "Destino", token: "TOKEN-SMTP" },
        { actor: adminActor, context: { source: "smtp-test" } }
      );
      expect(result.sent).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0]).toContain("From: EQX RH <rh@eqx.pt>");
      expect(received[0]).toContain("Reply-To: rh@eqx.pt");
      expect(received[0]).toContain("To: destino@example.com");
      // O link do email contém o token (natural), mas o email_log não.
      const rows = await db.select().from(emailLog);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: "sent", provider: "smtp", type: "invite" });
      expect(rows[0].messageId).toBeTruthy();
      expect(JSON.stringify(rows)).not.toContain("TOKEN-SMTP");

      // Com Gmail (sem credenciais mail.eqx.pt), o From mantém-se o configurado
      // e o Reply-To aponta para o endereço de RH.
      const gmailCfg = envConfig({
        EMAIL_TRANSPORT: "gmail",
        GMAIL_USER: "recursoshumanoseqx@gmail.com",
        GMAIL_APP_PASSWORD: "app-password",
        EMAIL_FROM: "EQX Folha de Servico <recursoshumanoseqx@gmail.com>",
        EMAIL_REPLY_TO: "rh@eqx.pt",
      });
      expect(resolveFrom(gmailCfg)).toBe("EQX Folha de Servico <recursoshumanoseqx@gmail.com>");
      expect(gmailCfg.email.replyTo).toBe("rh@eqx.pt");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("configuração EMAIL_REPLY_TO é validada", () => {
    const cfg = envConfig({ EMAIL_REPLY_TO: "rh@eqx.pt" });
    expect(cfg.email.replyTo).toBe("rh@eqx.pt");
    expect(envConfig({ EMAIL_REPLY_TO: "" }).email.replyTo).toBeUndefined();
    expect(() => envConfig({ EMAIL_REPLY_TO: "nao-e-email" })).toThrow(/EMAIL_REPLY_TO/);
    void users;
    void inviteTokens;
    void userSessions;
  });
});
