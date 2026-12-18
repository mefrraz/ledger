/**
 * Testes de integracao da API admin de colaboradores (REST v1, modo local).
 *
 * Requerem TEST_DATABASE_URL (BD descartavel; o nome tem de conter "test" ou
 * ALLOW_DESTRUCTIVE_DB_TESTS=1). Sem essa variavel, os testes sao saltados.
 * O schema public e o schema drizzle sao apagados no inicio: NUNCA apontar
 * para a BD de producao/eqx_hr.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, createDatabase, type Database, type DatabaseConnection } from "@/lib/db";
import { createLocalBackend } from "@/lib/backend/local";
import type { Backend } from "@/lib/backend/types";
import { SYSTEM_ACTOR, type Actor } from "@/lib/backend/authz";
import { createAuthService, type AuthService } from "@/lib/auth/service";
import { hashToken } from "@/lib/auth/tokens";
import { createEmployeeAdminService } from "@/lib/employees-admin";
import { createEmailService, createJsonTransport, type EmailTransport } from "@/lib/email";
import { parseConfig, type AppConfig, type RawEnv } from "@/lib/config";
import { resetRateLimits } from "@/lib/rate-limit";
import { toHttpError } from "@/lib/backend/http";
import * as trabalhadoresRoute from "@/app/api/v1/trabalhadores/route";
import * as trabalhadorRoute from "@/app/api/v1/trabalhadores/[id]/route";
import * as resendInviteRoute from "@/app/api/v1/trabalhadores/[id]/resend-invite/route";
import * as resetPasswordRoute from "@/app/api/v1/trabalhadores/[id]/reset-password/route";
import * as inviteLinkRoute from "@/app/api/v1/trabalhadores/[id]/invite-link/route";
import * as obrasTrabalhadorRoute from "@/app/api/v1/trabalhadores/[id]/obras/route";
import * as obrasRoute from "@/app/api/v1/obras/route";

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

if (TEST_DATABASE_URL && !safeToRun) {
  console.warn(
    `[testes] TEST_DATABASE_URL ignorado: o nome da BD ("${dbName}") não contém "test". Usa uma BD descartável.`
  );
}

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
    ...overrides,
  });
}

const NO_STORE = { "Cache-Control": "no-store" };

describeDb("API admin de colaboradores (REST v1, modo local)", () => {
  let conn: DatabaseConnection;
  let db: Database;
  let backend: Backend;
  let auth: AuthService;
  let baseConfig: AppConfig;
  let adminKey: string;
  let readKey: string;
  let adminKeyActor: Actor;
  let readKeyActor: Actor;
  let testIp: string;
  let ipSeq = 0;

  beforeAll(async () => {
    conn = createDatabase(TEST_DATABASE_URL!, { max: 8, applicationName: "ledger-employee-admin-test" });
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
        projects, clients, profiles, users RESTART IDENTITY CASCADE`
    );
    resetRateLimits();
    ipSeq += 1;
    testIp = `10.20.${Math.floor(ipSeq / 200)}.${(ipSeq % 200) + 1}`;
    process.env.ADMIN_DELETE_PASSWORD = "delete-secret-123";
    process.env.EMAIL_TRANSPORT = "none";
    const createdAdmin = await backend.createApiKey(SYSTEM_ACTOR, {
      client_name: "DSH Colaboradores",
      role: "admin",
    });
    const createdRead = await backend.createApiKey(SYSTEM_ACTOR, { client_name: "DSH Leitura", role: "read" });
    adminKey = createdAdmin.key;
    readKey = createdRead.key;
    adminKeyActor = (await backend.authenticateApiKey(adminKey))!;
    readKeyActor = (await backend.authenticateApiKey(readKey))!;
  });

  // ── Helpers ────────────────────────────────────────────────────────────────

  function req(
    method: string,
    url: string,
    options: { key?: string; body?: unknown; headers?: Record<string, string>; ip?: string } = {}
  ): Request {
    const headers = new Headers(options.headers ?? {});
    if (options.key) headers.set("authorization", `Bearer ${options.key}`);
    if (options.body !== undefined) headers.set("content-type", "application/json");
    headers.set("x-forwarded-for", options.ip ?? testIp);
    return new Request(`http://localhost:3000${url}`, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  }

  async function jsonOf(res: Response): Promise<any> {
    return res.json();
  }

  function tokenFromUrl(url: string): string {
    const token = new URL(url).searchParams.get("token");
    if (!token) throw new Error("URL sem token");
    return token;
  }

  async function createWorker(overrides: Record<string, unknown> = {}) {
    const body = {
      full_name: "João Silva",
      email: "joao.pessoal@example.com",
      external_ref: "EQX-0001",
      ...overrides,
    };
    const res = await trabalhadoresRoute.POST(
      req("POST", "/api/v1/trabalhadores", { key: adminKey, body })
    );
    return { res, json: await jsonOf(res), body };
  }

  async function createAdminProfile(email = "admin@example.com", fullName = "Admin Teste") {
    const created = await backend.createUser(SYSTEM_ACTOR, {
      email,
      full_name: fullName,
      role: "admin",
      password: "AdminPass123!",
    });
    const actor: Actor = {
      kind: "user",
      userId: created.user.id,
      role: "admin",
      email: created.user.email,
      fullName: created.profile.full_name,
    };
    return { ...created, actor };
  }

  async function seedProjects() {
    const c1 = await backend.createClient(SYSTEM_ACTOR, { name: "Cliente Um" });
    const c2 = await backend.createClient(SYSTEM_ACTOR, { name: "Cliente Dois" });
    const p1 = await backend.createProject(SYSTEM_ACTOR, { name: "Obra A", number: "A", client_id: c1.id });
    const p2 = await backend.createProject(SYSTEM_ACTOR, { name: "Obra B", number: "B", client_id: c2.id });
    const p3 = await backend.createProject(SYSTEM_ACTOR, { name: "Obra C", number: "C" });
    return { c1, c2, p1, p2, p3 };
  }

  /**
   * Consome o token de convite/reset diretamente no AuthService (o mesmo
   * metodo usado pelas rotas /api/auth/set-password e /api/auth/reset-password,
   * que sao exercitadas no smoke HTTP real). Evita importar next-auth no Vitest.
   */
  async function setPasswordWithToken(
    token: string,
    password: string
  ): Promise<{ res: { status: number }; json: any }> {
    try {
      const result = await auth.consumeInviteToken({ token, password });
      return { res: { status: 200 } as Response, json: { success: true, ...result } };
    } catch (error) {
      const { status, body } = toHttpError(error);
      return { res: { status } as Response, json: body };
    }
  }

  async function resetPasswordWithToken(
    token: string,
    password: string
  ): Promise<{ res: { status: number }; json: any }> {
    try {
      const result = await auth.resetPasswordWithToken({ token, password });
      return { res: { status: 200 } as Response, json: { success: true, ...result } };
    } catch (error) {
      const { status, body } = toHttpError(error);
      return { res: { status } as Response, json: body };
    }
  }

  async function userIdByEmail(email: string): Promise<string | null> {
    const rows = await conn.pool.query<{ id: string }>(
      "SELECT id FROM users WHERE lower(email) = lower($1)",
      [email]
    );
    return rows.rows[0]?.id ?? null;
  }

  // ── 1. Criar trabalhador, external_ref, projetos e GET ──────────────────────

  it("POST cria worker com email diferente do external_ref, obras e convite de fallback", async () => {
    const { c1, p1, p3 } = await seedProjects();

    // Sem chave -> 401; chave read -> 403.
    const noKey = await trabalhadoresRoute.POST(
      req("POST", "/api/v1/trabalhadores", { body: { full_name: "X", email: "x@example.com", external_ref: "X" } })
    );
    expect(noKey.status).toBe(401);
    expect((await jsonOf(noKey)).code).toBe("UNAUTHENTICATED");
    const readPost = await trabalhadoresRoute.POST(
      req("POST", "/api/v1/trabalhadores", {
        key: readKey,
        body: { full_name: "X", email: "x@example.com", external_ref: "X" },
      })
    );
    expect(readPost.status).toBe(403);
    expect((await jsonOf(readPost)).code).toBe("FORBIDDEN");

    // Validacoes: email invalido, external_ref obrigatorio, role invalido, projeto inexistente.
    const invalidEmail = await createWorker({ email: "nao-e-email" });
    expect(invalidEmail.res.status).toBe(400);
    expect(invalidEmail.json.code).toBe("VALIDATION");
    const missingRef = await createWorker({ external_ref: "" });
    expect(missingRef.res.status).toBe(400);
    const invalidRole = await createWorker({ role: "admin" });
    expect(invalidRole.res.status).toBe(400);
    const missingProject = await createWorker({
      email: "sem.obra@example.com",
      external_ref: "EQX-9999",
      project_ids: ["99999999-9999-4999-8999-999999999999"],
    });
    expect(missingProject.res.status).toBe(400);
    expect(missingProject.json.code).toBe("VALIDATION");
    expect(await userIdByEmail("sem.obra@example.com")).toBeNull();

    // Criacao valida: email diferente do external_ref e duas obras.
    const created = await createWorker({
      full_name: "  João Silva  ",
      email: "  Joao.Pessoal@Example.COM ",
      external_ref: "  EQX-0001 ",
      project_ids: [p1.id, p3.id],
    });
    expect(created.res.status).toBe(201);
    expect(created.json.ok).toBe(true);
    const trabalhador = created.json.trabalhador;
    expect(trabalhador).toMatchObject({
      full_name: "João Silva",
      email: "joao.pessoal@example.com",
      role: "worker",
      external_ref: "EQX-0001",
      disabled: false,
    });
    expect(trabalhador.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(trabalhador.projects).toEqual([
      { id: p1.id, name: "Obra A", client_id: c1.id, client_name: "Cliente Um" },
      { id: p3.id, name: "Obra C", client_id: null, client_name: null },
    ]);
    // Nunca expor segredos no objeto do trabalhador.
    for (const forbidden of ["token", "password", "password_hash", "token_version", "tokenVersion"]) {
      expect(trabalhador).not.toHaveProperty(forbidden);
    }

    // Convite: sem email configurado -> sent=false, URL de convite presente, erro seguro.
    expect(created.json.invite.sent).toBe(false);
    expect(created.json.invite.url).toMatch(/^http:\/\/localhost:3000\/auth\/set-password\?token=/);
    expect(typeof created.json.invite.error).toBe("string");
    const inviteToken = tokenFromUrl(created.json.invite.url);
    expect(created.json.trabalhador).not.toHaveProperty("token");
    expect(JSON.stringify(created.json.trabalhador)).not.toContain(inviteToken);

    // BD: conta worker nao ativada, external_ref e obras aprovadas; token so em hash.
    const dbUser = await conn.pool.query(
      `SELECT u.email, u.disabled, u.token_version, p.full_name, p.role, p.external_ref, p.onboarded
         FROM users u JOIN profiles p ON p.id = u.id WHERE u.id = $1`,
      [trabalhador.id]
    );
    expect(dbUser.rows[0]).toMatchObject({
      email: "joao.pessoal@example.com",
      disabled: false,
      full_name: "João Silva",
      role: "worker",
      external_ref: "EQX-0001",
      onboarded: false,
    });
    const assignments = await backend.listWorkerProjects(adminKeyActor, { worker_id: trabalhador.id });
    expect(assignments.map((a) => a.project_id).sort()).toEqual([p1.id, p3.id].sort());
    expect(assignments.every((a) => a.status === "approved")).toBe(true);
    const tokenRows = await conn.pool.query(
      `SELECT token, used_at, expires_at FROM invite_tokens WHERE email = $1`,
      ["joao.pessoal@example.com"]
    );
    expect(tokenRows.rowCount).toBe(1);
    expect(tokenRows.rows[0].token).toBe(hashToken(inviteToken));
    expect(tokenRows.rows[0].token).not.toBe(inviteToken);
    expect(tokenRows.rows[0].used_at).toBeNull();
    expect(new Date(tokenRows.rows[0].expires_at).getTime()).toBeGreaterThan(Date.now());

    // Duplicados: external_ref e email -> 409 (sem reutilizar conta pendente).
    const dupRef = await createWorker({ email: "outro@example.com", external_ref: "EQX-0001" });
    expect(dupRef.res.status).toBe(409);
    expect(dupRef.json.code).toBe("CONFLICT");
    expect(await userIdByEmail("outro@example.com")).toBeNull();
    const dupEmail = await createWorker({ email: "joao.pessoal@example.com", external_ref: "EQX-0002" });
    expect(dupEmail.res.status).toBe(409);
    expect(await userIdByEmail("joao.pessoal@example.com")).toBe(trabalhador.id);
    const refAfterDup = await conn.pool.query("SELECT external_ref FROM profiles WHERE id = $1", [trabalhador.id]);
    expect(refAfterDup.rows[0].external_ref).toBe("EQX-0001");

    // GET ?external_ref=&include=projects: projetos com client_id/client_name.
    const listInclude = await trabalhadoresRoute.GET(
      req("GET", "/api/v1/trabalhadores?external_ref=EQX-0001&include=projects", { key: readKey })
    );
    expect(listInclude.status).toBe(200);
    const includeJson = await jsonOf(listInclude);
    expect(includeJson.trabalhadores).toHaveLength(1);
    expect(includeJson.trabalhadores[0]).toMatchObject({
      id: trabalhador.id,
      external_ref: "EQX-0001",
      disabled: false,
      projects: [
        { id: p1.id, name: "Obra A", client_id: c1.id, client_name: "Cliente Um" },
        { id: p3.id, name: "Obra C", client_id: null, client_name: null },
      ],
    });
    expect(includeJson.trabalhador.projects).toEqual(includeJson.trabalhadores[0].projects);

    // Sem include: resposta atual, sem projects.
    const listPlain = await trabalhadoresRoute.GET(
      req("GET", "/api/v1/trabalhadores?external_ref=EQX-0001", { key: readKey })
    );
    const plainJson = await jsonOf(listPlain);
    expect(plainJson.trabalhadores[0]).not.toHaveProperty("projects");
    expect(plainJson.trabalhador).not.toHaveProperty("projects");
    expect(plainJson.trabalhadores[0]).not.toHaveProperty("token");

    // GET por external_ref (e fallback por UUID) com include=projects.
    const byRef = await trabalhadorRoute.GET(
      req("GET", "/api/v1/trabalhadores/EQX-0001?include=projects", { key: readKey }),
      { params: { id: "EQX-0001" } }
    );
    expect(byRef.status).toBe(200);
    expect((await jsonOf(byRef)).trabalhador.projects).toHaveLength(2);
    const byId = await trabalhadorRoute.GET(
      req("GET", `/api/v1/trabalhadores/${trabalhador.id}?include=projects`, { key: readKey }),
      { params: { id: trabalhador.id } }
    );
    expect(byId.status).toBe(200);
    expect((await jsonOf(byId)).trabalhador.id).toBe(trabalhador.id);
    const notFound = await trabalhadorRoute.GET(
      req("GET", "/api/v1/trabalhadores/EQX-NAO-EXISTE", { key: readKey }),
      { params: { id: "EQX-NAO-EXISTE" } }
    );
    expect(notFound.status).toBe(404);
    expect((await jsonOf(notFound)).code).toBe("NOT_FOUND");

    // GET /api/v1/obras inclui client_id e client_name sem remover client.
    const obrasRes = await obrasRoute.GET(req("GET", "/api/v1/obras", { key: readKey }));
    expect(obrasRes.status).toBe(200);
    const obras = (await jsonOf(obrasRes)).obras;
    expect(obras.map((o: any) => o.name)).toEqual(["Obra A", "Obra B", "Obra C"]);
    expect(obras[0]).toMatchObject({
      id: p1.id,
      client_id: c1.id,
      client_name: "Cliente Um",
      client: { name: "Cliente Um" },
    });
    expect(obras[2]).toMatchObject({ client_id: null, client_name: null, client: null });
    // GET obras sem chave -> 401.
    expect((await obrasRoute.GET(req("GET", "/api/v1/obras"))).status).toBe(401);
  });

  // ── 2. PATCH: email, disabled, external_ref, sessoes e guardas ──────────────

  it("PATCH altera email/external_ref/disabled e invalida sessoes; guardas de admin", async () => {
    const admin = await createAdminProfile();
    const { p1 } = await seedProjects();
    const created = await createWorker({ project_ids: [p1.id] });
    expect(created.res.status).toBe(201);
    const workerId = created.json.trabalhador.id;
    const token0 = tokenFromUrl(created.json.invite.url);
    const activated = await setPasswordWithToken(token0, "WorkerPass123!");
    expect(activated.res.status).toBe(200);
    expect(await auth.verifyCredentials({ email: "joao.pessoal@example.com", password: "WorkerPass123!" })).toBeTruthy();
    const before = await auth.getAuthUserById(workerId);
    expect(before?.tokenVersion).toBeDefined();

    // Authz e validacao.
    const readPatch = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, { key: readKey, body: { external_ref: "EQX-X" } }),
      { params: { id: workerId } }
    );
    expect(readPatch.status).toBe(403);
    const noKeyPatch = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, { body: { external_ref: "EQX-X" } }),
      { params: { id: workerId } }
    );
    expect(noKeyPatch.status).toBe(401);
    const unknownPatch = await trabalhadorRoute.PATCH(
      req("PATCH", "/api/v1/trabalhadores/99999999-9999-4999-8999-999999999999", {
        key: adminKey,
        body: { disabled: true },
      }),
      { params: { id: "99999999-9999-4999-8999-999999999999" } }
    );
    expect(unknownPatch.status).toBe(404);
    const badUuid = await trabalhadorRoute.PATCH(
      req("PATCH", "/api/v1/trabalhadores/nao-uuid", { key: adminKey, body: { disabled: true } }),
      { params: { id: "nao-uuid" } }
    );
    expect(badUuid.status).toBe(400);
    const roleChange = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, { key: adminKey, body: { role: "admin" } }),
      { params: { id: workerId } }
    );
    expect(roleChange.status).toBe(400);
    expect((await jsonOf(roleChange)).code).toBe("VALIDATION");
    const emptyPatch = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, { key: adminKey, body: {} }),
      { params: { id: workerId } }
    );
    expect(emptyPatch.status).toBe(400);
    const badDisabled = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, { key: adminKey, body: { disabled: "sim" } }),
      { params: { id: workerId } }
    );
    expect(badDisabled.status).toBe(400);
    const emptyRef = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, { key: adminKey, body: { external_ref: "  " } }),
      { params: { id: workerId } }
    );
    expect(emptyRef.status).toBe(400);

    // external_ref: null desassocia a conta do colaborador (o email/password mantem-se).
    const clearRef = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, { key: adminKey, body: { external_ref: null } }),
      { params: { id: workerId } }
    );
    expect(clearRef.status).toBe(200);
    expect((await jsonOf(clearRef)).trabalhador.external_ref).toBeNull();
    const relink = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, { key: adminKey, body: { external_ref: "EQX-0001" } }),
      { params: { id: workerId } }
    );
    expect(relink.status).toBe(200);

    // Email: normalizado, atualiza users+profiles, incrementa token_version e invalida sessao.
    const emailPatch = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, {
        key: adminKey,
        body: { email: "  Joao.Novo@Example.com " },
      }),
      { params: { id: workerId } }
    );
    expect(emailPatch.status).toBe(200);
    const emailJson = await jsonOf(emailPatch);
    expect(emailJson.ok).toBe(true);
    expect(emailJson.trabalhador).toMatchObject({
      id: workerId,
      email: "joao.novo@example.com",
      external_ref: "EQX-0001",
      disabled: false,
    });
    expect(emailJson.trabalhador.projects).toHaveLength(1);
    const afterEmail = await auth.getAuthUserById(workerId);
    expect(afterEmail?.tokenVersion).toBe((before?.tokenVersion ?? 0) + 1);
    expect(await auth.validateSession({ userId: workerId, tokenVersion: before!.tokenVersion })).toBeNull();
    expect(await auth.verifyCredentials({ email: "joao.pessoal@example.com", password: "WorkerPass123!" })).toBeNull();
    expect(
      (await auth.verifyCredentials({ email: "joao.novo@example.com", password: "WorkerPass123!" }))?.id
    ).toBe(workerId);
    const profileEmail = await conn.pool.query("SELECT email FROM profiles WHERE id = $1", [workerId]);
    expect(profileEmail.rows[0].email).toBe("joao.novo@example.com");

    // Duplicados em PATCH: email e external_ref -> 409.
    const other = await createWorker({
      full_name: "Maria",
      email: "maria@example.com",
      external_ref: "EQX-0002",
    });
    expect(other.res.status).toBe(201);
    const otherId = other.json.trabalhador.id;
    const dupEmailPatch = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${otherId}`, { key: adminKey, body: { email: "joao.novo@example.com" } }),
      { params: { id: otherId } }
    );
    expect(dupEmailPatch.status).toBe(409);
    const dupRefPatch = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${otherId}`, { key: adminKey, body: { external_ref: "EQX-0001" } }),
      { params: { id: otherId } }
    );
    expect(dupRefPatch.status).toBe(409);
    const refPatch = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${otherId}`, { key: adminKey, body: { external_ref: "EQX-0002-B" } }),
      { params: { id: otherId } }
    );
    expect(refPatch.status).toBe(200);
    expect((await jsonOf(refPatch)).trabalhador.external_ref).toBe("EQX-0002-B");

    // Desativar: invalida sessoes, impede login; GET reflete disabled=true.
    const tvBeforeDisable = (await auth.getAuthUserById(workerId))!.tokenVersion;
    const disable = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, { key: adminKey, body: { disabled: true } }),
      { params: { id: workerId } }
    );
    expect(disable.status).toBe(200);
    expect((await jsonOf(disable)).trabalhador.disabled).toBe(true);
    const userRow = await conn.pool.query("SELECT disabled, token_version FROM users WHERE id = $1", [workerId]);
    expect(userRow.rows[0].disabled).toBe(true);
    expect(userRow.rows[0].token_version).toBe(tvBeforeDisable + 1);
    expect(await auth.validateSession({ userId: workerId, tokenVersion: tvBeforeDisable })).toBeNull();
    expect(
      await auth.verifyCredentials({ email: "joao.novo@example.com", password: "WorkerPass123!" })
    ).toBeNull();
    const listDisabled = await trabalhadoresRoute.GET(
      req("GET", "/api/v1/trabalhadores?external_ref=EQX-0001&include=projects", { key: readKey })
    );
    expect((await jsonOf(listDisabled)).trabalhador.disabled).toBe(true);

    // Reativar: volta a permitir login e nao volta a incrementar token_version.
    const reactivate = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${workerId}`, { key: adminKey, body: { disabled: false } }),
      { params: { id: workerId } }
    );
    expect(reactivate.status).toBe(200);
    expect((await jsonOf(reactivate)).trabalhador.disabled).toBe(false);
    const userRowAfter = await conn.pool.query("SELECT disabled, token_version FROM users WHERE id = $1", [workerId]);
    expect(userRowAfter.rows[0].disabled).toBe(false);
    expect(userRowAfter.rows[0].token_version).toBe(tvBeforeDisable + 1);
    expect(
      (await auth.verifyCredentials({ email: "joao.novo@example.com", password: "WorkerPass123!" }))?.id
    ).toBe(workerId);

    // Ultimo admin/RH: nao pode ser desativado pela API admin.
    const disableLastAdmin = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${admin.user.id}`, { key: adminKey, body: { disabled: true } }),
      { params: { id: admin.user.id } }
    );
    expect(disableLastAdmin.status).toBe(409);
    expect((await jsonOf(disableLastAdmin)).code).toBe("CONFLICT");
    // Guarda de auto-desativacao no backend (ator de utilizador).
    await expect(backend.updateProfile(admin.actor, admin.user.id, { disabled: true })).rejects.toThrow(
      /própria conta/
    );
    // Admin/RH pode ser desativado se existir outro admin/RH ativo.
    const secondAdmin = await createAdminProfile("admin2@example.com", "Admin Dois");
    const disableAdminWithPeer = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${admin.user.id}`, { key: adminKey, body: { disabled: true } }),
      { params: { id: admin.user.id } }
    );
    expect(disableAdminWithPeer.status).toBe(200);
    expect(secondAdmin.user.id).not.toBe(admin.user.id);
  });

  // ── 3. resend-invite / reset-password / invite-link ─────────────────────────

  it("resend-invite, reset-password e invite-link com tokens de uso unico", async () => {
    const admin = await createAdminProfile();
    const projects = await seedProjects();
    void admin;
    void projects;
    const created = await createWorker();
    expect(created.res.status).toBe(201);
    const workerId = created.json.trabalhador.id;
    const token0 = tokenFromUrl(created.json.invite.url);

    // Authz.
    const readResend = await resendInviteRoute.POST(
      req("POST", `/api/v1/trabalhadores/${workerId}/resend-invite`, { key: readKey }),
      { params: { id: workerId } }
    );
    expect(readResend.status).toBe(403);
    const readReset = await resetPasswordRoute.POST(
      req("POST", `/api/v1/trabalhadores/${workerId}/reset-password`, { key: readKey }),
      { params: { id: workerId } }
    );
    expect(readReset.status).toBe(403);
    const readLink = await inviteLinkRoute.POST(
      req("POST", `/api/v1/trabalhadores/${workerId}/invite-link`, { key: readKey }),
      { params: { id: workerId } }
    );
    expect(readLink.status).toBe(403);
    const noKeyLink = await inviteLinkRoute.POST(
      req("POST", `/api/v1/trabalhadores/${workerId}/invite-link`),
      { params: { id: workerId } }
    );
    expect(noKeyLink.status).toBe(401);

    // Conta pendente: reset-password -> 409; invite-link devolve link de convite.
    const resetPending = await resetPasswordRoute.POST(
      req("POST", `/api/v1/trabalhadores/${workerId}/reset-password`, { key: adminKey }),
      { params: { id: workerId } }
    );
    expect(resetPending.status).toBe(409);
    expect((await jsonOf(resetPending)).code).toBe("CONFLICT");
    const linkPending = await inviteLinkRoute.POST(
      req("POST", `/api/v1/trabalhadores/${workerId}/invite-link`, { key: adminKey }),
      { params: { id: workerId } }
    );
    expect(linkPending.status).toBe(200);
    const linkPendingJson = await jsonOf(linkPending);
    expect(Object.keys(linkPendingJson).sort()).toEqual(["ok", "url"]);
    expect(linkPendingJson.url).toMatch(/\/auth\/set-password\?token=/);
    const tokenInviteLink = tokenFromUrl(linkPendingJson.url);
    // O link novo revoga o convite anterior.
    const oldInvite = await setPasswordWithToken(token0, "WorkerPass123!");
    expect(oldInvite.res.status).toBe(400);
    expect(oldInvite.json.code).toBe("TOKEN_USED");

    // resend-invite para conta pendente: novo token revoga o anterior e ativa a conta.
    const resend = await resendInviteRoute.POST(
      req("POST", `/api/v1/trabalhadores/${workerId}/resend-invite`, { key: adminKey }),
      { params: { id: workerId } }
    );
    expect(resend.status).toBe(200);
    const resendJson = await jsonOf(resend);
    expect(resendJson.ok).toBe(true);
    expect(resendJson.sent).toBe(false);
    expect(resendJson.url).toMatch(/\/auth\/set-password\?token=/);
    expect(typeof resendJson.error).toBe("string");
    const tokenResent = tokenFromUrl(resendJson.url);
    expect(tokenResent).not.toBe(tokenInviteLink);
    const oldByLink = await setPasswordWithToken(tokenInviteLink, "WorkerPass123!");
    expect(oldByLink.res.status).toBe(400);
    const activated = await setPasswordWithToken(tokenResent, "WorkerPass123!");
    expect(activated.res.status).toBe(200);
    expect(
      (await auth.verifyCredentials({ email: "joao.pessoal@example.com", password: "WorkerPass123!" }))?.id
    ).toBe(workerId);

    // Conta ativa: reset-password gera reset de uso unico (1 hora).
    const reset1 = await resetPasswordRoute.POST(
      req("POST", `/api/v1/trabalhadores/${workerId}/reset-password`, { key: adminKey }),
      { params: { id: workerId } }
    );
    expect(reset1.status).toBe(200);
    const reset1Json = await jsonOf(reset1);
    expect(reset1Json.ok).toBe(true);
    expect(reset1Json.sent).toBe(false);
    expect(reset1Json.url).toMatch(/\/auth\/reset-password\?token=/);
    const resetToken1 = tokenFromUrl(reset1Json.url);
    const resetTokenRows = await conn.pool.query(
      `SELECT token_hash, used_at, expires_at FROM password_reset_tokens WHERE user_id = $1`,
      [workerId]
    );
    expect(resetTokenRows.rowCount).toBe(1);
    expect(resetTokenRows.rows[0].token_hash).toBe(hashToken(resetToken1));
    expect(resetTokenRows.rows[0].token_hash).not.toBe(resetToken1);
    expect(resetTokenRows.rows[0].used_at).toBeNull();
    const ttlMs = new Date(resetTokenRows.rows[0].expires_at).getTime() - Date.now();
    expect(ttlMs).toBeGreaterThan(0);
    expect(ttlMs).toBeLessThanOrEqual(60 * 60 * 1000 + 1000);

    // Consumir reset: uso unico, invalida sessao e muda password.
    const tvBeforeReset = (await auth.getAuthUserById(workerId))!.tokenVersion;
    const consumedReset = await resetPasswordWithToken(resetToken1, "NovaPass123!");
    expect(consumedReset.res.status).toBe(200);
    expect(await auth.validateSession({ userId: workerId, tokenVersion: tvBeforeReset })).toBeNull();
    expect(
      await auth.verifyCredentials({ email: "joao.pessoal@example.com", password: "WorkerPass123!" })
    ).toBeNull();
    expect(
      (await auth.verifyCredentials({ email: "joao.pessoal@example.com", password: "NovaPass123!" }))?.id
    ).toBe(workerId);
    const reusedReset = await resetPasswordWithToken(resetToken1, "OutraPass123!");
    expect(reusedReset.res.status).toBe(400);
    expect(reusedReset.json.code).toBe("TOKEN_USED");

    // resend-invite para conta ativa gera link de reset.
    const resendActive = await resendInviteRoute.POST(
      req("POST", `/api/v1/trabalhadores/${workerId}/resend-invite`, { key: adminKey }),
      { params: { id: workerId } }
    );
    expect(resendActive.status).toBe(200);
    const resendActiveJson = await jsonOf(resendActive);
    expect(resendActiveJson.url).toMatch(/\/auth\/reset-password\?token=/);
    const activeResetToken = tokenFromUrl(resendActiveJson.url);
    const consumedActiveReset = await resetPasswordWithToken(activeResetToken, "OutraPass123!");
    expect(consumedActiveReset.res.status).toBe(200);

    // invite-link para conta ativa: reset; para conta pendente: convite.
    const linkActive = await inviteLinkRoute.POST(
      req("POST", `/api/v1/trabalhadores/${workerId}/invite-link`, { key: adminKey }),
      { params: { id: workerId } }
    );
    expect(linkActive.status).toBe(200);
    const linkActiveJson = await jsonOf(linkActive);
    expect(Object.keys(linkActiveJson).sort()).toEqual(["ok", "url"]);
    expect(linkActiveJson.url).toMatch(/\/auth\/reset-password\?token=/);
    const consumedLinkReset = await resetPasswordWithToken(tokenFromUrl(linkActiveJson.url), "TerceiraPass123!");
    expect(consumedLinkReset.res.status).toBe(200);

    const pending2 = await createWorker({
      full_name: "Pendente Dois",
      email: "pendente2@example.com",
      external_ref: "EQX-0002",
    });
    const pending2Id = pending2.json.trabalhador.id;
    const linkPending2 = await inviteLinkRoute.POST(
      req("POST", `/api/v1/trabalhadores/${pending2Id}/invite-link`, { key: adminKey }),
      { params: { id: pending2Id } }
    );
    expect(linkPending2.status).toBe(200);
    const linkPending2Json = await jsonOf(linkPending2);
    expect(linkPending2Json.url).toMatch(/\/auth\/set-password\?token=/);
    const activated2 = await setPasswordWithToken(tokenFromUrl(linkPending2Json.url), "Pendente2Pass123!");
    expect(activated2.res.status).toBe(200);

    // Conta desativada: acoes de convite/reset -> 409.
    const disabledWorker = await createWorker({
      full_name: "Desativado",
      email: "desativado@example.com",
      external_ref: "EQX-0003",
    });
    const disabledId = disabledWorker.json.trabalhador.id;
    const disableRes = await trabalhadorRoute.PATCH(
      req("PATCH", `/api/v1/trabalhadores/${disabledId}`, { key: adminKey, body: { disabled: true } }),
      { params: { id: disabledId } }
    );
    expect(disableRes.status).toBe(200);
    for (const res of [
      await resendInviteRoute.POST(
        req("POST", `/api/v1/trabalhadores/${disabledId}/resend-invite`, { key: adminKey }),
        { params: { id: disabledId } }
      ),
      await resetPasswordRoute.POST(
        req("POST", `/api/v1/trabalhadores/${disabledId}/reset-password`, { key: adminKey }),
        { params: { id: disabledId } }
      ),
      await inviteLinkRoute.POST(
        req("POST", `/api/v1/trabalhadores/${disabledId}/invite-link`, { key: adminKey }),
        { params: { id: disabledId } }
      ),
    ]) {
      expect(res.status).toBe(409);
      expect((await jsonOf(res)).code).toBe("CONFLICT");
    }

    // 404 em ids inexistentes.
    const missingId = "99999999-9999-4999-8999-999999999999";
    const missingResend = await resendInviteRoute.POST(
      req("POST", `/api/v1/trabalhadores/${missingId}/resend-invite`, { key: adminKey }),
      { params: { id: missingId } }
    );
    expect(missingResend.status).toBe(404);
    const missingReset = await resetPasswordRoute.POST(
      req("POST", `/api/v1/trabalhadores/${missingId}/reset-password`, { key: adminKey }),
      { params: { id: missingId } }
    );
    expect(missingReset.status).toBe(404);
    const missingLink = await inviteLinkRoute.POST(
      req("POST", `/api/v1/trabalhadores/${missingId}/invite-link`, { key: adminKey }),
      { params: { id: missingId } }
    );
    expect(missingLink.status).toBe(404);
  });

  // ── 4. PUT obras: adicionar, remover apenas retiradas, validacao ────────────

  it("PUT obras adiciona aprovadas, remove so as retiradas e valida IDs", async () => {
    const { c1, c2, p1, p2, p3 } = await seedProjects();
    const created = await createWorker({ project_ids: [p1.id] });
    expect(created.res.status).toBe(201);
    const workerId = created.json.trabalhador.id;
    const beforeP1 = await conn.pool.query(
      "SELECT created_at, status FROM worker_projects WHERE worker_id = $1 AND project_id = $2",
      [workerId, p1.id]
    );

    // Authz e validacoes.
    const readPut = await obrasTrabalhadorRoute.PUT(
      req("PUT", `/api/v1/trabalhadores/${workerId}/obras`, { key: readKey, body: { project_ids: [p2.id] } }),
      { params: { id: workerId } }
    );
    expect(readPut.status).toBe(403);
    const noKeyPut = await obrasTrabalhadorRoute.PUT(
      req("PUT", `/api/v1/trabalhadores/${workerId}/obras`, { body: { project_ids: [p2.id] } }),
      { params: { id: workerId } }
    );
    expect(noKeyPut.status).toBe(401);
    const missingBody = await obrasTrabalhadorRoute.PUT(
      req("PUT", `/api/v1/trabalhadores/${workerId}/obras`, { key: adminKey, body: {} }),
      { params: { id: workerId } }
    );
    expect(missingBody.status).toBe(400);
    const wrongType = await obrasTrabalhadorRoute.PUT(
      req("PUT", `/api/v1/trabalhadores/${workerId}/obras`, { key: adminKey, body: { project_ids: "x" } }),
      { params: { id: workerId } }
    );
    expect(wrongType.status).toBe(400);
    const badUuid = await obrasTrabalhadorRoute.PUT(
      req("PUT", `/api/v1/trabalhadores/${workerId}/obras`, { key: adminKey, body: { project_ids: ["nao-uuid"] } }),
      { params: { id: workerId } }
    );
    expect(badUuid.status).toBe(400);
    const missingProject = await obrasTrabalhadorRoute.PUT(
      req("PUT", `/api/v1/trabalhadores/${workerId}/obras`, {
        key: adminKey,
        body: { project_ids: [p2.id, "99999999-9999-4999-8999-999999999999"] },
      }),
      { params: { id: workerId } }
    );
    expect(missingProject.status).toBe(400);
    expect((await jsonOf(missingProject)).code).toBe("VALIDATION");
    const unknownWorker = await obrasTrabalhadorRoute.PUT(
      req("PUT", "/api/v1/trabalhadores/99999999-9999-4999-8999-999999999999/obras", {
        key: adminKey,
        body: { project_ids: [p2.id] },
      }),
      { params: { id: "99999999-9999-4999-8999-999999999999" } }
    );
    expect(unknownWorker.status).toBe(404);
    // Falhas nao alteram as atribuicoes existentes.
    expect((await backend.listWorkerProjects(adminKeyActor, { worker_id: workerId })).map((a) => a.project_id)).toEqual([
      p1.id,
    ]);

    // Adicionar p2 (e manter p1 sem tocar): p1 approved preservada, p2 nova approved.
    const addP2 = await obrasTrabalhadorRoute.PUT(
      req("PUT", `/api/v1/trabalhadores/${workerId}/obras`, { key: adminKey, body: { project_ids: [p1.id, p2.id] } }),
      { params: { id: workerId } }
    );
    expect(addP2.status).toBe(200);
    const addP2Json = await jsonOf(addP2);
    expect(addP2Json.ok).toBe(true);
    expect(addP2Json.projects).toEqual([
      { id: p1.id, name: "Obra A", client_id: c1.id, client_name: "Cliente Um" },
      { id: p2.id, name: "Obra B", client_id: c2.id, client_name: "Cliente Dois" },
    ]);
    const afterP1 = await conn.pool.query(
      "SELECT created_at, status FROM worker_projects WHERE worker_id = $1 AND project_id = $2",
      [workerId, p1.id]
    );
    expect(afterP1.rows[0].created_at.getTime()).toBe(beforeP1.rows[0].created_at.getTime());
    expect(afterP1.rows[0].status).toBe("approved");
    const afterP2 = await conn.pool.query(
      "SELECT created_at, status FROM worker_projects WHERE worker_id = $1 AND project_id = $2",
      [workerId, p2.id]
    );
    expect(afterP2.rows[0].status).toBe("approved");

    // Pendente (p3) e retirada quando nao consta da lista; se constar, mantem pending.
    await backend.assignWorkerProject(adminKeyActor, {
      worker_id: workerId,
      project_id: p3.id,
      status: "pending",
    });
    const removeP3 = await obrasTrabalhadorRoute.PUT(
      req("PUT", `/api/v1/trabalhadores/${workerId}/obras`, { key: adminKey, body: { project_ids: [p1.id, p2.id] } }),
      { params: { id: workerId } }
    );
    expect(removeP3.status).toBe(200);
    let current = await backend.listWorkerProjects(adminKeyActor, { worker_id: workerId });
    expect(current.map((a) => a.project_id).sort()).toEqual([p1.id, p2.id].sort());

    await backend.assignWorkerProject(adminKeyActor, {
      worker_id: workerId,
      project_id: p3.id,
      status: "pending",
    });
    const keepPending = await obrasTrabalhadorRoute.PUT(
      req("PUT", `/api/v1/trabalhadores/${workerId}/obras`, {
        key: adminKey,
        body: { project_ids: [p1.id, p2.id, p3.id] },
      }),
      { params: { id: workerId } }
    );
    expect(keepPending.status).toBe(200);
    expect((await jsonOf(keepPending)).projects.map((p: any) => p.name)).toEqual(["Obra A", "Obra B", "Obra C"]);
    current = await backend.listWorkerProjects(adminKeyActor, { worker_id: workerId });
    expect(current.find((a) => a.project_id === p3.id)?.status).toBe("pending");
    expect(current.find((a) => a.project_id === p1.id)?.status).toBe("approved");

    // Remover apenas p1 e p3: p2 mantem-se intacta.
    const onlyP2 = await obrasTrabalhadorRoute.PUT(
      req("PUT", `/api/v1/trabalhadores/${workerId}/obras`, { key: adminKey, body: { project_ids: [p2.id] } }),
      { params: { id: workerId } }
    );
    expect(onlyP2.status).toBe(200);
    expect((await jsonOf(onlyP2)).projects).toEqual([
      { id: p2.id, name: "Obra B", client_id: c2.id, client_name: "Cliente Dois" },
    ]);
    current = await backend.listWorkerProjects(adminKeyActor, { worker_id: workerId });
    expect(current.map((a) => a.project_id)).toEqual([p2.id]);
    const p2After = await conn.pool.query(
      "SELECT created_at FROM worker_projects WHERE worker_id = $1 AND project_id = $2",
      [workerId, p2.id]
    );
    expect(p2After.rows[0].created_at.getTime()).toBe(afterP2.rows[0].created_at.getTime());

    // Lista vazia remove tudo; duplicados sao deduplicados.
    const empty = await obrasTrabalhadorRoute.PUT(
      req("PUT", `/api/v1/trabalhadores/${workerId}/obras`, { key: adminKey, body: { project_ids: [] } }),
      { params: { id: workerId } }
    );
    expect(empty.status).toBe(200);
    expect((await jsonOf(empty)).projects).toEqual([]);
    expect(await backend.listWorkerProjects(adminKeyActor, { worker_id: workerId })).toEqual([]);
    const dedup = await obrasTrabalhadorRoute.PUT(
      req("PUT", `/api/v1/trabalhadores/${workerId}/obras`, {
        key: adminKey,
        body: { project_ids: [p1.id, p1.id] },
      }),
      { params: { id: workerId } }
    );
    expect(dedup.status).toBe(200);
    expect((await jsonOf(dedup)).projects).toHaveLength(1);
  });

  // ── 5. DELETE com ADMIN_DELETE_PASSWORD ─────────────────────────────────────

  it("DELETE exige ADMIN_DELETE_PASSWORD (body/header) e respeita ultimo admin", async () => {
    const admin = await createAdminProfile();
    const worker = await createWorker();
    const workerId = worker.json.trabalhador.id;
    const worker2 = await createWorker({
      full_name: "Segundo",
      email: "segundo@example.com",
      external_ref: "EQX-0002",
    });
    const worker2Id = worker2.json.trabalhador.id;

    const noKey = await trabalhadorRoute.DELETE(
      req("DELETE", `/api/v1/trabalhadores/${workerId}`, { body: { password: "delete-secret-123" } }),
      { params: { id: workerId } }
    );
    expect(noKey.status).toBe(401);
    const readDelete = await trabalhadorRoute.DELETE(
      req("DELETE", `/api/v1/trabalhadores/${workerId}`, {
        key: readKey,
        body: { password: "delete-secret-123" },
      }),
      { params: { id: workerId } }
    );
    expect(readDelete.status).toBe(403);
    const missingPassword = await trabalhadorRoute.DELETE(
      req("DELETE", `/api/v1/trabalhadores/${workerId}`, { key: adminKey }),
      { params: { id: workerId } }
    );
    expect(missingPassword.status).toBe(400);
    const wrongPassword = await trabalhadorRoute.DELETE(
      req("DELETE", `/api/v1/trabalhadores/${workerId}`, { key: adminKey, body: { password: "errada" } }),
      { params: { id: workerId } }
    );
    expect(wrongPassword.status).toBe(403);
    expect((await jsonOf(wrongPassword)).code).toBe("FORBIDDEN");
    const unknown = await trabalhadorRoute.DELETE(
      req("DELETE", "/api/v1/trabalhadores/99999999-9999-4999-8999-999999999999", {
        key: adminKey,
        body: { password: "delete-secret-123" },
      }),
      { params: { id: "99999999-9999-4999-8999-999999999999" } }
    );
    expect(unknown.status).toBe(404);

    // Ultimo admin nao pode ser eliminado.
    const lastAdmin = await trabalhadorRoute.DELETE(
      req("DELETE", `/api/v1/trabalhadores/${admin.user.id}`, {
        key: adminKey,
        body: { password: "delete-secret-123" },
      }),
      { params: { id: admin.user.id } }
    );
    expect(lastAdmin.status).toBe(409);
    expect((await jsonOf(lastAdmin)).code).toBe("CONFLICT");
    expect(await userIdByEmail("admin@example.com")).toBe(admin.user.id);

    // Password no body.
    const deleted = await trabalhadorRoute.DELETE(
      req("DELETE", `/api/v1/trabalhadores/${workerId}`, {
        key: adminKey,
        body: { password: "delete-secret-123" },
      }),
      { params: { id: workerId } }
    );
    expect(deleted.status).toBe(200);
    expect((await jsonOf(deleted)).ok).toBe(true);
    expect(await userIdByEmail("joao.pessoal@example.com")).toBeNull();
    expect((await conn.pool.query("SELECT 1 FROM profiles WHERE id = $1", [workerId])).rowCount).toBe(0);

    // Password no header.
    const deletedByHeader = await trabalhadorRoute.DELETE(
      req("DELETE", `/api/v1/trabalhadores/${worker2Id}`, {
        key: adminKey,
        headers: { "x-admin-delete-password": "delete-secret-123" },
      }),
      { params: { id: worker2Id } }
    );
    expect(deletedByHeader.status).toBe(200);
    expect(await userIdByEmail("segundo@example.com")).toBeNull();

    // Sem ADMIN_DELETE_PASSWORD configurada -> 503 seguro.
    const worker3 = await createWorker({
      full_name: "Terceiro",
      email: "terceiro@example.com",
      external_ref: "EQX-0003",
    });
    const worker3Id = worker3.json.trabalhador.id;
    delete process.env.ADMIN_DELETE_PASSWORD;
    try {
      const notConfigured = await trabalhadorRoute.DELETE(
        req("DELETE", `/api/v1/trabalhadores/${worker3Id}`, {
          key: adminKey,
          body: { password: "delete-secret-123" },
        }),
        { params: { id: worker3Id } }
      );
      expect(notConfigured.status).toBe(503);
      expect((await jsonOf(notConfigured)).code).toBe("CONFIG");
    } finally {
      process.env.ADMIN_DELETE_PASSWORD = "delete-secret-123";
    }
    expect(await userIdByEmail("terceiro@example.com")).toBe(worker3Id);
  });

  // ── 6. Entrega de email: json, falha e fallback; nunca logar tokens ─────────

  it("email: envio com json (sent=true), falha devolve url, invite-link nao envia e nao loga tokens", async () => {
    const { p1 } = await seedProjects();
    const cfg = envConfig({ EMAIL_TRANSPORT: "json" });
    const transport = createJsonTransport({ log: false });
    const mail = createEmailService(cfg, transport);
    const service = createEmployeeAdminService({ backend, auth, email: mail, config: cfg });
    const adminActor: Actor = { kind: "apiKey", role: "admin", clientName: "test" };

    const created = await service.create(adminActor, {
      full_name: "Com Email",
      email: "com.email@example.com",
      external_ref: "EQX-EMAIL-1",
      project_ids: [p1.id],
    });
    expect(created.invite.sent).toBe(true);
    expect(created.invite.error).toBeUndefined();
    expect(created.invite.url).toMatch(/\/auth\/set-password\?token=/);
    expect(transport.messages).toHaveLength(1);
    expect(transport.messages[0].to).toBe("com.email@example.com");
    expect(transport.messages[0].subject).toContain("Convite");
    const token = tokenFromUrl(created.invite.url!);
    expect(created.employee).not.toHaveProperty("token");
    expect(JSON.stringify(created.employee)).not.toContain(token);

    // Conta pendente: invite-link nao envia email.
    const linkPending = await service.inviteLink(adminActor, created.employee.id);
    expect(linkPending.url).toMatch(/\/auth\/set-password\?token=/);
    expect(transport.messages).toHaveLength(1);

    // Ativar conta (consumo direto do token) e testar reset/resend ativos.
    const freshInviteToken = tokenFromUrl(linkPending.url);
    await auth.consumeInviteToken({ token: freshInviteToken, password: "ComEmailPass123!" });
    const linkActive = await service.inviteLink(adminActor, created.employee.id);
    expect(linkActive.url).toMatch(/\/auth\/reset-password\?token=/);
    expect(transport.messages).toHaveLength(1);

    const resent = await service.resendInvite(adminActor, created.employee.id);
    expect(resent.sent).toBe(true);
    expect(resent.url).toMatch(/\/auth\/reset-password\?token=/);
    expect(transport.messages).toHaveLength(2);
    expect(transport.messages[1].to).toBe("com.email@example.com");

    const reset = await service.resetPassword(adminActor, created.employee.id);
    expect(reset.sent).toBe(true);
    expect(reset.url).toMatch(/\/auth\/reset-password\?token=/);
    expect(transport.messages).toHaveLength(3);

    // Falha do transporte: a conta e criada, sent=false e devolve url; log sem token.
    const failingTransport: EmailTransport = {
      kind: "smtp",
      async send() {
        throw new Error("SMTP indisponível");
      },
    };
    const failingMail = createEmailService(cfg, failingTransport);
    const failingService = createEmployeeAdminService({
      backend,
      auth,
      email: failingMail,
      config: cfg,
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failed = await failingService.create(adminActor, {
        full_name: "Falha Email",
        email: "falha.email@example.com",
        external_ref: "EQX-EMAIL-2",
      });
      expect(failed.invite.sent).toBe(false);
      expect(failed.invite.url).toMatch(/\/auth\/set-password\?token=/);
      expect(typeof failed.invite.error).toBe("string");
      const failedToken = tokenFromUrl(failed.invite.url!);
      expect(JSON.stringify(failed.employee)).not.toContain(failedToken);
      expect(await userIdByEmail("falha.email@example.com")).toBe(failed.employee.id);
      const logged = errorSpy.mock.calls.flat().map((entry) => String(entry)).join(" ");
      expect(logged).not.toContain(failedToken);
      expect(logged).not.toContain(failed.invite.url!);
    } finally {
      errorSpy.mockRestore();
    }

    // Transporte "none": sent=false, url presente e conta criada.
    const noneMail = createEmailService(cfg, null);
    const noneService = createEmployeeAdminService({ backend, auth, email: noneMail, config: cfg });
    const noneCreated = await noneService.create(adminActor, {
      full_name: "Sem Email",
      email: "sem.email@example.com",
      external_ref: "EQX-EMAIL-3",
    });
    expect(noneCreated.invite.sent).toBe(false);
    expect(noneCreated.invite.url).toMatch(/\/auth\/set-password\?token=/);
    expect(noneCreated.invite.error).toMatch(/não configurado/i);
    expect(await userIdByEmail("sem.email@example.com")).toBe(noneCreated.employee.id);
  });

  // ── 7. Rate limit ───────────────────────────────────────────────────────────

  it("rate limit: 60/min por IP e 429 com Retry-After", async () => {
    const ip = "10.99.99.99";
    resetRateLimits();
    for (let i = 0; i < 60; i++) {
      const res = await trabalhadoresRoute.GET(
        req("GET", "/api/v1/trabalhadores", { key: readKey, ip })
      );
      expect(res.status).toBe(200);
    }
    const limited = await trabalhadoresRoute.GET(
      req("GET", "/api/v1/trabalhadores", { key: readKey, ip })
    );
    expect(limited.status).toBe(429);
    expect((await jsonOf(limited)).code).toBe("RATE_LIMITED");
    const retryAfter = limited.headers.get("retry-after");
    expect(retryAfter).toBeTruthy();
    expect(Number(retryAfter)).toBeGreaterThanOrEqual(1);
    // Outro IP nao e afetado.
    const otherIp = await trabalhadoresRoute.GET(
      req("GET", "/api/v1/trabalhadores", { key: readKey, ip: "10.99.99.100" })
    );
    expect(otherIp.status).toBe(200);
  });

  // ── 8. Guardas de campos e cabecalhos ───────────────────────────────────────

  it("respostas admin nao expoem segredos e usam no-store; erros sao seguros", async () => {
    const created = await createWorker();
    expect(created.res.headers.get("cache-control")).toBe(NO_STORE["Cache-Control"]);
    const json = created.json;
    expect(JSON.stringify(json)).not.toMatch(/password_hash|token_version|"password"|"token"/);
    const workerId = json.trabalhador.id;

    const inviteLinkRes = await inviteLinkRoute.POST(
      req("POST", `/api/v1/trabalhadores/${workerId}/invite-link`, { key: adminKey }),
      { params: { id: workerId } }
    );
    expect(inviteLinkRes.headers.get("cache-control")).toBe("no-store");
    const linkJson = await jsonOf(inviteLinkRes);
    expect(Object.keys(linkJson).sort()).toEqual(["ok", "url"]);
    const rawToken = tokenFromUrl(linkJson.url);
    expect(JSON.stringify(linkJson)).toContain(rawToken); // unico local permitido: url

    const listRes = await trabalhadoresRoute.GET(
      req("GET", "/api/v1/trabalhadores?external_ref=EQX-0001", { key: readKey })
    );
    expect(JSON.stringify(await jsonOf(listRes))).not.toContain(rawToken);

    // Erro de JSON invalido e seguro (400).
    const badJson = await trabalhadoresRoute.POST(
      new Request("http://localhost:3000/api/v1/trabalhadores", {
        method: "POST",
        headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json", "x-forwarded-for": testIp },
        body: "{invalido",
      })
    );
    expect(badJson.status).toBe(400);
    expect((await jsonOf(badJson)).code).toBe("VALIDATION");

    // Erro interno nao vaza detalhes: chave inexistente -> 401 seguro.
    const badKey = await trabalhadoresRoute.GET(
      req("GET", "/api/v1/trabalhadores", { key: "ldg_chave_invalida", ip: "10.88.88.88" })
    );
    expect(badKey.status).toBe(401);
    expect((await jsonOf(badKey)).error).toBe("Não autorizado.");

    // Atores read/admin reais.
    expect(readKeyActor.kind).toBe("apiKey");
    expect(adminKeyActor.kind).toBe("apiKey");
  });
});
