/**
 * Testes de integração contra Postgres real (Drizzle + migrações).
 *
 * Requerem TEST_DATABASE_URL (BD descartável; o nome tem de conter "test" ou
 * definir ALLOW_DESTRUCTIVE_DB_TESTS=1). Sem essa variável, os testes são
 * saltados e `npm test` continua a passar apenas com os unitários.
 *
 * O schema public e o schema drizzle são apagados no início: NUNCA apontar
 * para a BD de produção/eqx_hr. Ver README/CONTRACT (secção Testes).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDatabase, type Database, type DatabaseConnection } from "@/lib/db";
import { createLocalBackend } from "@/lib/backend/local";
import type { Backend, CreateUserResult } from "@/lib/backend/types";
import { SYSTEM_ACTOR, type Actor } from "@/lib/backend/authz";
import {
  ConflictError,
  ForbiddenError,
  InviteInvalidError,
  NotFoundError,
  RegistrationDisabledError,
  TokenInvalidError,
  UnauthenticatedError,
  ValidationError,
} from "@/lib/backend/errors";
import { createAuthService, type AuthService } from "@/lib/auth/service";
import { createStorageService, type StorageService } from "@/lib/storage";
import { createEmailService, createJsonTransport } from "@/lib/email";
import { runLocalCron } from "@/lib/cron/local";
import { parseConfig, type AppConfig, type RawEnv } from "@/lib/config";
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

if (TEST_DATABASE_URL && !safeToRun) {
  console.warn(
    `[testes] TEST_DATABASE_URL ignorado: o nome da BD ("${dbName}") não contém "test". Usa uma BD descartável.`
  );
}

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

function envConfig(overrides: RawEnv = {}): AppConfig {
  return parseConfig({
    DATA_BACKEND: "local",
    DATABASE_URL: TEST_DATABASE_URL ?? "postgresql://ledger:ledger@localhost:5432/ledger_test",
    AUTH_SECRET: "t".repeat(48),
    APP_URL: "http://localhost:3000",
    EMAIL_FROM: "no-reply@example.com",
    ADMIN_EMAIL: "admin@example.com",
    NEXT_PUBLIC_APP_NAME: "Ledger Test",
    ...overrides,
  });
}

describeDb("integração: Postgres local (Drizzle, backend, auth, storage, cron)", () => {
  let conn: DatabaseConnection;
  let db: Database;
  let backend: Backend;
  let auth: AuthService;
  let config: AppConfig;

  beforeAll(async () => {
    conn = createDatabase(TEST_DATABASE_URL!, { max: 8, applicationName: "ledger-test" });
    db = conn.db;
    // BD descartável: começa do zero para testar as migrações em BD vazia.
    await conn.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
    await conn.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await conn.pool.query("CREATE SCHEMA public");
    const migrationsFolder = path.resolve(process.cwd(), "drizzle");
    await migrate(db, { migrationsFolder });
    // Idempotência: correr outra vez não pode falhar nem duplicar.
    await migrate(db, { migrationsFolder });
    config = envConfig({ INVITE_CODE: "ENVCODE123" });
    backend = createLocalBackend(db);
    auth = createAuthService(db, { config, enforceRateLimit: false });
  });

  afterAll(async () => {
    if (conn) await conn.close();
  });

  beforeEach(async () => {
    await conn.pool.query(
      `TRUNCATE TABLE audit_log, email_log, user_sessions, email_verification_tokens,
        work_entries, work_sheets, worker_projects, notifications, invites,
        invite_tokens, password_reset_tokens, api_keys, weekly_email_log, rubricas,
        email_automation_settings, projects, clients, profiles, users RESTART IDENTITY CASCADE`
    );
  });

  // ── Helpers ────────────────────────────────────────────────────────────────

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
    const w2 = await backend.createUser(SYSTEM_ACTOR, {
      email: "w2@example.com",
      full_name: "Worker Two",
      role: "worker",
      password: "WorkerPass123!",
    });
    type UserActor = Extract<Actor, { kind: "user" }>;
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
      w2,
      adminActor: actor(admin, "admin"),
      hrActor: actor(hr, "hr"),
      w1Actor: actor(w1, "worker"),
      w2Actor: actor(w2, "worker"),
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

  // ── 1. Schema e migrações ──────────────────────────────────────────────────

  it("migrações: 19 tabelas, triggers, FKs e constraints; reaplicar é idempotente", async () => {
    const tables = await conn.pool.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name"
    );
    const names = tables.rows.map((r) => r.table_name);
    expect(names).toEqual([
      "api_keys",
      "audit_log",
      "clients",
      "email_automation_settings",
      "email_log",
      "email_verification_tokens",
      "invite_tokens",
      "invites",
      "notifications",
      "password_reset_tokens",
      "profiles",
      "projects",
      "rubricas",
      "user_sessions",
      "users",
      "weekly_email_log",
      "work_entries",
      "work_sheets",
      "worker_projects",
    ]);

    const migrations = await conn.pool.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations");
    expect(migrations.rows[0].n).toBe(6);
    // Terceira execução: idempotente.
    await migrate(db, { migrationsFolder: path.resolve(process.cwd(), "drizzle") });
    const migrationsAfter = await conn.pool.query("SELECT count(*)::int AS n FROM drizzle.__drizzle_migrations");
    expect(migrationsAfter.rows[0].n).toBe(6);

    const triggers = await conn.pool.query<{ tgname: string }>(
      "SELECT tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname"
    );
    const triggerNames = triggers.rows.map((r) => r.tgname);
    expect(triggerNames).toEqual(
      expect.arrayContaining([
        "clients_updated_at",
        "on_sheet_inserted",
        "on_sheet_submitted",
        "profiles_updated_at",
        "projects_updated_at",
        "users_updated_at",
        "work_entries_updated_at",
        "work_sheets_updated_at",
      ])
    );

    // Check constraints (role inválido, dia inválido).
    const userId = "11111111-1111-4111-8111-111111111111";
    await conn.pool.query(`INSERT INTO users (id, email, password_hash) VALUES ($1, 'x@example.com', 'h')`, [userId]);
    await expect(
      conn.pool.query(`INSERT INTO profiles (id, full_name, role) VALUES ($1, 'X', 'chefe')`, [userId])
    ).rejects.toThrow();
    await conn.pool.query(`INSERT INTO profiles (id, full_name, role) VALUES ($1, 'X', 'worker')`, [userId]);

    // Unique: email de utilizador e external_ref de perfil.
    await expect(
      conn.pool.query(`INSERT INTO users (email, password_hash) VALUES ('x@example.com', 'h')`)
    ).rejects.toThrow();
    await conn.pool.query(`UPDATE profiles SET external_ref = 'EXT-1' WHERE id = $1`, [userId]);
    const user2 = "22222222-2222-4222-8222-222222222222";
    await conn.pool.query(`INSERT INTO users (id, email, password_hash) VALUES ($1, 'y@example.com', 'h')`, [user2]);
    await expect(
      conn.pool.query(`INSERT INTO profiles (id, full_name, external_ref) VALUES ($1, 'Y', 'EXT-1')`, [user2])
    ).rejects.toThrow();

    // FK: perfil sem utilizador.
    await expect(
      conn.pool.query(`INSERT INTO profiles (id, full_name) VALUES ('33333333-3333-4333-8333-333333333333', 'Z')`)
    ).rejects.toThrow();

    // Check de work_entries.day e work_sheets.status.
    const client = await conn.pool.query(`INSERT INTO clients (name) VALUES ('C') RETURNING id`);
    const project = await conn.pool.query(`INSERT INTO projects (name) VALUES ('P') RETURNING id`);
    const sheet = await conn.pool.query(
      `INSERT INTO work_sheets (worker_id, week_start, week_end, client, project_id) VALUES ($1, '2026-12-14', '2026-12-19', 'C', $2) RETURNING id`,
      [userId, project.rows[0].id]
    );
    await expect(
      conn.pool.query(`INSERT INTO work_entries (sheet_id, day) VALUES ($1, 'domingo')`, [sheet.rows[0].id])
    ).rejects.toThrow();
    await expect(
      conn.pool.query(`UPDATE work_sheets SET status = 'aprovada' WHERE id = $1`, [sheet.rows[0].id])
    ).rejects.toThrow();
    // v10.13: email_log aceita `pending` (convite assincrono) e rejeita estados desconhecidos.
    await conn.pool.query(
      `INSERT INTO email_log (type, recipient, subject, status, provider)
       VALUES ('invite', 'pending@example.com', 'Convite', 'pending', 'json')`
    );
    await expect(
      conn.pool.query(
        `INSERT INTO email_log (type, recipient, subject, status, provider)
         VALUES ('invite', 'bad@example.com', 'Convite', 'desconhecido', 'json')`
      )
    ).rejects.toThrow();
    expect(client.rows).toHaveLength(1);
  });

  // ── 2. Utilizadores / perfis ───────────────────────────────────────────────

  it("utilizadores/perfis: worker só o próprio; hr/admin tudo; guards de admin", async () => {
    const { admin, hr, w1, w2, adminActor, hrActor, w1Actor } = await createActors();

    // Worker só vê o próprio perfil.
    const workerList = await backend.listProfiles(w1Actor);
    expect(workerList.map((p) => p.id)).toEqual([w1.user.id]);
    await expect(backend.getProfile(w1Actor, w2.user.id)).rejects.toThrow(ForbiddenError);
    await expect(backend.getProfileByEmail(w1Actor, w1.user.email)).rejects.toThrow(ForbiddenError);
    expect((await backend.getProfileByEmail(adminActor, w2.user.email))?.id).toBe(w2.user.id);

    // Worker edita nome/empresa; não pode mudar role/email/flag.
    const updated = await backend.updateProfile(w1Actor, w1.user.id, {
      full_name: "Worker One Editado",
      company: "Empresa X",
    });
    expect(updated.full_name).toBe("Worker One Editado");
    expect(updated.company).toBe("Empresa X");
    await expect(backend.updateProfile(w1Actor, w1.user.id, { role: "admin" })).rejects.toThrow(ForbiddenError);
    await expect(backend.updateProfile(w1Actor, w1.user.id, { email: "hack@example.com" })).rejects.toThrow(ForbiddenError);
    await expect(backend.updateProfile(w1Actor, w2.user.id, { full_name: "X" })).rejects.toThrow(ForbiddenError);

    // Admin cria/edita; email duplicado -> Conflict; external_ref duplicado -> Conflict.
    await expect(
      backend.createUser(adminActor, { email: "w1@example.com", full_name: "Dup" })
    ).rejects.toThrow(ConflictError);
    await expect(
      backend.createUser(adminActor, { email: "nao-email", full_name: "X" })
    ).rejects.toThrow(ValidationError);
    await expect(
      backend.createUser(adminActor, { email: "ok@example.com", full_name: "X", role: "chefe" as UserRole })
    ).rejects.toThrow(ValidationError);

    const ext1 = await backend.createUser(adminActor, {
      email: "ext1@example.com",
      full_name: "Externo 1",
      external_ref: "EXT-1",
    });
    expect(ext1.profile.external_ref).toBe("EXT-1");
    await expect(
      backend.createUser(adminActor, { email: "ext2@example.com", full_name: "Externo 2", external_ref: "EXT-1" })
    ).rejects.toThrow(ConflictError);

    // Mudança de role invalida a sessão (token_version).
    const beforeRole = await auth.getAuthUserById(w2.user.id);
    expect(beforeRole?.tokenVersion).toBe(0);
    const promoted = await backend.updateProfile(hrActor, w2.user.id, { role: "hr" });
    expect(promoted.role).toBe("hr");
    expect(await auth.validateSession({ userId: w2.user.id, tokenVersion: 0 })).toBeNull();
    const afterRole = await auth.getAuthUserById(w2.user.id);
    expect(afterRole?.tokenVersion).toBe(1);
    expect((await auth.validateSession({ userId: w2.user.id, tokenVersion: 1 }))?.role).toBe("hr");

    // Email change: atualiza users + profiles e invalida sessões.
    const changed = await backend.updateProfile(adminActor, w2.user.id, { email: "w2.novo@example.com" });
    expect(changed.email).toBe("w2.novo@example.com");
    expect(await auth.verifyCredentials({ email: "w2@example.com", password: "WorkerPass123!" })).toBeNull();
    expect((await auth.verifyCredentials({ email: "w2.novo@example.com", password: "WorkerPass123!" }))?.id).toBe(
      w2.user.id
    );

    // Admin não se elimina; eliminar worker remove user+profile.
    await expect(backend.deleteUser(adminActor, admin.user.id)).rejects.toThrow(ForbiddenError);
    await backend.deleteUser(adminActor, w1.user.id);
    expect((await backend.listProfiles(adminActor)).map((p) => p.id)).not.toContain(w1.user.id);
    await expect(backend.deleteUser(adminActor, w1.user.id)).rejects.toThrow(NotFoundError);

    // Desativar: invalida sessão e impede login; último admin/RH não pode ser removido.
    const currentW2 = await auth.getAuthUserById(w2.user.id);
    await backend.setUserDisabled(adminActor, w2.user.id, true);
    expect(await auth.validateSession({ userId: w2.user.id, tokenVersion: currentW2!.tokenVersion })).toBeNull();
    expect(await auth.verifyCredentials({ email: "w2.novo@example.com", password: "WorkerPass123!" })).toBeNull();
    await backend.setUserDisabled(adminActor, w2.user.id, false);
    // Reduzir a administração a um só elemento: volta a hr a worker e w2 a worker.
    await backend.updateProfile(adminActor, hr.user.id, { role: "worker" });
    await backend.updateProfile(adminActor, w2.user.id, { role: "worker" });
    // Auto-desativação é sempre proibida; outro ator (system) não pode desativar o último admin.
    await expect(backend.setUserDisabled(adminActor, admin.user.id, true)).rejects.toThrow(ForbiddenError);
    await expect(backend.setUserDisabled(SYSTEM_ACTOR, admin.user.id, true)).rejects.toThrow(ConflictError);
    // Último admin não pode ser despromovido nem eliminado (por outro ator).
    await expect(backend.updateProfile(SYSTEM_ACTOR, admin.user.id, { role: "worker" })).rejects.toThrow(ConflictError);
    await expect(backend.deleteUser(SYSTEM_ACTOR, admin.user.id)).rejects.toThrow(ConflictError);
    await expect(backend.deleteUser(adminActor, admin.user.id)).rejects.toThrow(ForbiddenError);
  });

  it("adminSetPassword: altera password e invalida sessões; worker não pode", async () => {
    const { admin, w1, adminActor, w1Actor } = await createActors();
    await expect(backend.adminSetPassword(w1Actor, w1.user.id, "NovaPass123!")).rejects.toThrow(ForbiddenError);
    const before = await auth.getAuthUserById(w1.user.id);
    await backend.adminSetPassword(adminActor, w1.user.id, "NovaPass123!");
    expect(await auth.verifyCredentials({ email: w1.user.email, password: "WorkerPass123!" })).toBeNull();
    expect(await auth.verifyCredentials({ email: w1.user.email, password: "NovaPass123!" })).toBeTruthy();
    expect(await auth.validateSession({ userId: w1.user.id, tokenVersion: before!.tokenVersion })).toBeNull();
    await expect(backend.adminSetPassword(adminActor, w1.user.id, "curta")).rejects.toThrow();
    expect(admin.user.id).toBeTruthy();
  });

  // ── 3. Clientes / obras ────────────────────────────────────────────────────

  it("clientes/obras: worker só vê obras/clientes atribuídos; nome único e guardas de delete", async () => {
    const { adminActor, w1Actor, w2Actor } = await createActors();
    const { client: c1, project: p1 } = await createProject(adminActor, "1");
    const { client: c2, project: p2 } = await createProject(adminActor, "2");

    // Worker sem atribuições não vê nada.
    expect(await backend.listProjects(w1Actor)).toEqual([]);
    expect(await backend.listClients(w1Actor)).toEqual([]);
    await expect(backend.getProject(w1Actor, p1.id)).rejects.toThrow(ForbiddenError);

    // Worker não pode escrever.
    await expect(backend.createClient(w1Actor, { name: "X" })).rejects.toThrow(ForbiddenError);
    await expect(backend.createProject(w1Actor, { name: "X" })).rejects.toThrow(ForbiddenError);
    await expect(backend.deleteClient(w1Actor, c1.id)).rejects.toThrow(ForbiddenError);
    await expect(backend.deleteProject(w1Actor, p1.id)).rejects.toThrow(ForbiddenError);

    // Atribuição aprovada: passa a ver só o cliente/obra atribuídos.
    await backend.assignWorkerProject(adminActor, { worker_id: w1Actor.userId, project_id: p1.id, status: "approved" });
    const projects = await backend.listProjects(w1Actor);
    expect(projects.map((p) => p.id)).toEqual([p1.id]);
    expect(projects[0].client?.name).toBe(c1.name);
    expect((await backend.listClients(w1Actor)).map((c) => c.id)).toEqual([c1.id]);
    await expect(backend.getProject(w1Actor, p2.id)).rejects.toThrow(ForbiddenError);
    await expect(backend.getClient(w1Actor, c2.id)).rejects.toThrow(ForbiddenError);
    expect(await backend.listProjects(w2Actor)).toEqual([]);

    // Admin vê tudo (com contagem de obras nos clientes).
    const allClients = await backend.listClients(adminActor);
    expect(allClients).toHaveLength(2);
    expect(allClients.find((c) => c.id === c1.id)?.projects?.[0].count).toBe(1);
    expect((await backend.listProjects(adminActor, { include_client: true })).every((p) => p.client?.name)).toBe(true);

    // Edições e validações.
    const upd = await backend.updateProject(adminActor, p1.id, { name: "Obra 1 Editada", number: "OB-1B" });
    expect(upd.name).toBe("Obra 1 Editada");
    await expect(backend.createProject(adminActor, { name: "X", client_id: "99999999-9999-4999-8999-999999999999" })).rejects.toThrow(
      ValidationError
    );
    await expect(backend.updateProject(adminActor, p1.id, { client_id: "99999999-9999-4999-8999-999999999999" })).rejects.toThrow(
      ValidationError
    );

    // Nome de cliente é obrigatório e único (sem distinguir maiúsculas/minúsculas).
    await expect(backend.createClient(adminActor, { name: "cliente 1" })).rejects.toThrow(ConflictError);
    await expect(backend.updateClient(adminActor, c2.id, { name: " CLIENTE 1 " })).rejects.toThrow(ConflictError);
    expect((await backend.updateClient(adminActor, c1.id, { name: "Cliente 1" })).name).toBe("Cliente 1");
    await expect(
      backend.createClient(adminActor, { name: "Logotipo Inválido", logo_url: "javascript:alert(1)" })
    ).rejects.toThrow(ValidationError);
    await expect(
      backend.createClient(adminActor, { name: "Logotipo Inválido", logo_url: "//evil.example/logo.png" })
    ).rejects.toThrow(ValidationError);

    // Obra com folha ou atribuição não pode ser apagada (409); o histórico fica intacto.
    const sheet = await backend.createWorkSheet(adminActor, {
      worker_id: w1Actor.userId,
      week_start: "2026-12-14",
      week_end: "2026-12-19",
      client: c1.name,
      work_number: "OB-1",
      project_id: p1.id,
    });
    await expect(backend.deleteProject(adminActor, p1.id)).rejects.toThrow(ConflictError);
    expect((await backend.getWorkSheet(adminActor, sheet.id)).project_id).toBe(p1.id);
    expect((await backend.listProjects(w1Actor)).map((p) => p.id)).toEqual([p1.id]);

    // Sem atribuições mas ainda com folha continua bloqueada.
    await backend.removeWorkerProject(adminActor, w1Actor.userId, p1.id);
    await expect(backend.deleteProject(adminActor, p1.id)).rejects.toThrow(ConflictError);
    // Eliminada a folha, a obra sem atribuições pode ser apagada.
    await backend.deleteWorkSheet(adminActor, sheet.id);
    await backend.deleteProject(adminActor, p1.id);
    await expect(backend.getProject(adminActor, p1.id)).rejects.toThrow(NotFoundError);
    expect((await backend.listProjects(w1Actor)).map((p) => p.id)).toEqual([]);

    // Cliente com obra é bloqueado; obra com atribuição também.
    await expect(backend.deleteClient(adminActor, c2.id)).rejects.toThrow(ConflictError);
    expect((await backend.getProject(adminActor, p2.id)).client_id).toBe(c2.id);
    await backend.assignWorkerProject(adminActor, { worker_id: w1Actor.userId, project_id: p2.id, status: "approved" });
    await expect(backend.deleteProject(adminActor, p2.id)).rejects.toThrow(ConflictError);
    expect(await backend.listWorkerProjects(adminActor, { project_id: p2.id })).toHaveLength(1);
    await backend.removeWorkerProject(adminActor, w1Actor.userId, p2.id);

    // Obra sem folhas nem atribuições pode ser apagada; depois o cliente.
    await expect(backend.deleteProject(adminActor, p2.id)).resolves.toBeUndefined();
    await expect(backend.deleteProject(adminActor, p2.id)).rejects.toThrow(NotFoundError);
    await expect(backend.deleteClient(adminActor, c2.id)).resolves.toBeUndefined();
    await expect(backend.deleteClient(adminActor, c2.id)).rejects.toThrow(NotFoundError);
  });

  // ── 4. Atribuições / aprovação ─────────────────────────────────────────────

  it("atribuições: requires_approval -> pending; worker não aprova; admin aprova/rejeita", async () => {
    const { adminActor, w1Actor, w2, w2Actor } = await createActors();
    const { project: p1 } = await createProject(adminActor, "1");
    const { project: p2 } = await createProject(adminActor, "2");
    await backend.updateProfile(adminActor, w2.user.id, { requires_approval: true });

    // Worker sem flag: auto-atribuição fica approved.
    const self1 = await backend.assignWorkerProject(w1Actor, { project_id: p1.id });
    expect(self1.status).toBe("approved");
    await expect(backend.assignWorkerProject(w1Actor, { worker_id: w2.user.id, project_id: p1.id })).rejects.toThrow(
      ForbiddenError
    );

    // Worker com requires_approval: fica pending e não vê a obra na lista de escolha.
    const self2 = await backend.assignWorkerProject(w2Actor, { project_id: p1.id });
    expect(self2.status).toBe("pending");
    expect(await backend.listProjects(w2Actor)).toEqual([]);
    expect((await backend.listWorkerProjects(w2Actor)).map((a) => a.status)).toEqual(["pending"]);

    // Worker não pode aprovar-se nem listar pedidos; admin lista e aprova.
    await expect(backend.setWorkerProjectStatus(w2Actor, w2.user.id, p1.id, "approved")).rejects.toThrow(ForbiddenError);
    await expect(backend.listPendingProjectRequests(w2Actor)).rejects.toThrow(ForbiddenError);
    const pending = await backend.listPendingProjectRequests(adminActor);
    expect(pending).toHaveLength(1);
    expect(pending[0].worker?.full_name).toBe("Worker Two");
    expect(pending[0].project?.name).toBe("Obra 1");

    const approved = await backend.setWorkerProjectStatus(adminActor, w2.user.id, p1.id, "approved");
    expect(approved.status).toBe("approved");
    expect((await backend.listProjects(w2Actor)).map((p) => p.id)).toEqual([p1.id]);

    // Worker não remove atribuição aprovada; pode remover pending.
    await expect(backend.removeWorkerProject(w2Actor, w2.user.id, p1.id)).rejects.toThrow(ForbiddenError);
    await backend.assignWorkerProject(w2Actor, { project_id: p2.id });
    expect((await backend.listWorkerProjects(w2Actor, { status: "pending" })).map((a) => a.project_id)).toEqual([p2.id]);
    await backend.removeWorkerProject(w2Actor, w2.user.id, p2.id);
    expect(await backend.listWorkerProjects(w2Actor, { project_id: p2.id })).toEqual([]);

    // Admin remove e atribui diretamente (approved por omissão).
    const direct = await backend.assignWorkerProject(adminActor, { worker_id: w1Actor.userId, project_id: p2.id });
    expect(direct.status).toBe("approved");
    await backend.removeWorkerProject(adminActor, w1Actor.userId, p2.id);
    await expect(
      backend.assignWorkerProject(adminActor, { worker_id: w1Actor.userId, project_id: "99999999-9999-4999-8999-999999999999" })
    ).rejects.toThrow(NotFoundError);
    await expect(backend.setWorkerProjectStatus(adminActor, w1Actor.userId, p1.id, "approved")).resolves.toBeTruthy();
  });

  // ── 5. Folhas / entradas / notificações ────────────────────────────────────

  it("folhas: CRUD, autorização, validação, unique e notificações por trigger", async () => {
    const { adminActor, hrActor, w1, w2, w1Actor, w2Actor } = await createActors();
    const { client, project: p1 } = await createProject(adminActor, "1");
    const { project: p2 } = await createProject(adminActor, "2");
    await backend.assignWorkerProject(adminActor, { worker_id: w1.user.id, project_id: p1.id });
    await backend.assignWorkerProject(adminActor, { worker_id: w2.user.id, project_id: p1.id });

    // Draft com entradas (worker cria para si; obra aprovada).
    const draft = await backend.createWorkSheet(w1Actor, {
      week_start: "2026-12-14",
      week_end: "2026-12-19",
      client: client.name,
      work_number: "OB-1",
      project_id: p1.id,
      entries: [
        { day: "monday", shift: "morning", work_description: "Trabalho", work_type: "new_installation", date: "2026-12-14", start_time: "08:00", end_time: "12:00" },
        { day: "monday", shift: "afternoon", work_description: "Tarde", work_type: "installation_continuation", date: "2026-12-14", start_time: "13:00", end_time: "17:00" },
      ],
    });
    expect(draft.status).toBe("draft");
    expect(draft.worker?.full_name).toBe("Worker One");
    expect(draft.project?.name).toBe("Obra 1");
    expect(draft.project?.client?.name).toBe(client.name);
    expect(draft.work_entries).toHaveLength(2);
    expect(draft.work_entries?.[0].start_time).toBe("08:00:00");
    expect((await backend.listNotifications(adminActor)).length).toBe(0); // draft não notifica

    // Isolamento entre workers.
    expect(await backend.listWorkSheets(w2Actor)).toEqual([]);
    await expect(backend.getWorkSheet(w2Actor, draft.id)).rejects.toThrow(ForbiddenError);
    await expect(backend.updateWorkSheet(w2Actor, draft.id, { notes: "x" })).rejects.toThrow(ForbiddenError);
    await expect(backend.listWorkEntries(w2Actor, draft.id)).rejects.toThrow(ForbiddenError);
    expect((await backend.listWorkSheets(w1Actor)).map((s) => s.id)).toEqual([draft.id]);
    expect((await backend.listWorkSheets(adminActor)).map((s) => s.id)).toEqual([draft.id]);

    // Worker não cria para outro, nem em obra não atribuída, nem valida.
    await expect(
      backend.createWorkSheet(w1Actor, { worker_id: w2.user.id, week_start: "2026-12-14", week_end: "2026-12-19", client: "C", project_id: p1.id })
    ).rejects.toThrow(ForbiddenError);
    await expect(
      backend.createWorkSheet(w1Actor, { week_start: "2026-12-14", week_end: "2026-12-19", client: "C", work_number: "X", project_id: p2.id })
    ).rejects.toThrow(ForbiddenError);
    await expect(backend.validateWorkSheet(w1Actor, draft.id)).rejects.toThrow(ForbiddenError);

    // Unique (worker, semana, obra).
    await expect(
      backend.createWorkSheet(w1Actor, { week_start: "2026-12-14", week_end: "2026-12-19", client: "C", project_id: p1.id })
    ).rejects.toThrow(ConflictError);

    // Submeter exige obra, cliente e nº obra.
    await expect(
      backend.createWorkSheet(w1Actor, { week_start: "2026-12-21", week_end: "2026-12-26", client: "C", work_number: "X", project_id: null, status: "submitted" })
    ).rejects.toThrow(ValidationError);
    await expect(
      backend.createWorkSheet(w1Actor, { week_start: "2026-12-21", week_end: "2026-12-26", client: "C", work_number: "", project_id: p1.id, status: "submitted" })
    ).rejects.toThrow(ValidationError);

    // Submeter gera notificação (trigger on_sheet_inserted).
    const submitted = await backend.createWorkSheet(w1Actor, {
      week_start: "2026-12-21",
      week_end: "2026-12-26",
      client: client.name,
      work_number: "OB-1",
      project_id: p1.id,
      status: "submitted",
    });
    expect(submitted.status).toBe("submitted");
    let notifications = await backend.listNotifications(adminActor);
    expect(notifications).toHaveLength(1);
    expect(notifications[0].type).toBe("sheet_submitted");
    expect(notifications[0].message).toContain("Worker One submeteu a folha da semana 2026-12-21");
    expect(notifications[0].sheet_id).toBe(submitted.id);
    expect(await backend.countUnreadNotifications(adminActor)).toBe(1);
    await expect(backend.listNotifications(w1Actor)).rejects.toThrow(ForbiddenError);
    await expect(backend.countUnreadNotifications(w1Actor)).rejects.toThrow(ForbiddenError);

    // Update draft -> submitted gera notificação (trigger on_sheet_submitted).
    const submittedDraft = await backend.updateWorkSheet(w1Actor, draft.id, { status: "submitted" });
    expect(submittedDraft.status).toBe("submitted");
    notifications = await backend.listNotifications(adminActor);
    expect(notifications).toHaveLength(2);
    // Submeter de novo (submitted -> submitted) não duplica.
    await backend.updateWorkSheet(w1Actor, draft.id, { notes: "nota" });
    expect(await backend.listNotifications(adminActor)).toHaveLength(2);

    // Marcar lida / todas / limpar.
    await backend.markNotificationRead(adminActor, notifications[0].id);
    expect(await backend.countUnreadNotifications(adminActor)).toBe(1);
    expect((await backend.markAllNotificationsRead(adminActor)).count).toBe(1);
    expect((await backend.markNotificationsEmailed(adminActor, [notifications[0].id])).count).toBe(1);
    expect((await backend.listNotifications(adminActor, { unread_only: true })).length).toBe(0);
    expect((await backend.listNotifications(adminActor, { unsent_only: true })).length).toBe(1);

    // Validação: HR/admin; worker não; folha validada fica bloqueada ao worker.
    const validated = await backend.validateWorkSheet(hrActor, draft.id);
    expect(validated.status).toBe("reviewed");
    await expect(backend.updateWorkSheet(w1Actor, draft.id, { notes: "x" })).rejects.toThrow(ForbiddenError);
    await expect(backend.upsertWorkEntries(w1Actor, draft.id, [{ day: "tuesday", work_description: "x" }])).rejects.toThrow(
      ForbiddenError
    );
    await expect(backend.validateWorkSheets(hrActor, [submitted.id, draft.id])).resolves.toEqual({ count: 1 });
    expect((await backend.getWorkSheet(hrActor, submitted.id)).status).toBe("reviewed");

    // Entradas (numa folha em rascunho): upsert (novo + update) e delete.
    const entrySheet = await backend.createWorkSheet(w1Actor, {
      week_start: "2026-12-28",
      week_end: "2027-01-02",
      client: client.name,
      work_number: "OB-1",
      project_id: p1.id,
      entries: [
        { day: "monday", shift: "morning", work_description: "Primeira", date: "2026-12-28", start_time: "08:00", end_time: "09:00" },
        { day: "monday", shift: "afternoon", work_description: "Segunda", date: "2026-12-28", start_time: "13:00", end_time: "14:00" },
      ],
    });
    const entriesBefore = await backend.listWorkEntries(w1Actor, entrySheet.id);
    expect(entriesBefore.map((e) => e.shift)).toEqual(["morning", "afternoon"]);
    const edited = await backend.upsertWorkEntries(w1Actor, entrySheet.id, [
      { id: entriesBefore[0].id, work_description: "Editado" },
      { day: "tuesday", shift: "morning", work_description: "Novo", work_type: "preventive_maintenance", start_time: "09:00", end_time: "10:30" },
    ]);
    expect(edited).toHaveLength(3);
    expect(edited.find((e) => e.id === entriesBefore[0].id)?.work_description).toBe("Editado");
    expect(edited.map((e) => e.day)).toEqual(["monday", "monday", "tuesday"]);
    await backend.deleteWorkEntry(w1Actor, entriesBefore[1].id);
    expect(await backend.listWorkEntries(w1Actor, entrySheet.id)).toHaveLength(2);

    // Delete: worker só rascunhos; admin qualquer.
    const draft2 = await backend.createWorkSheet(w1Actor, {
      week_start: "2027-01-04",
      week_end: "2027-01-09",
      client: client.name,
      project_id: p1.id,
    });
    await backend.deleteWorkSheet(w1Actor, draft2.id);
    await expect(backend.getWorkSheet(w1Actor, draft2.id)).rejects.toThrow(NotFoundError);
    await expect(backend.deleteWorkSheet(w1Actor, submitted.id)).rejects.toThrow(ForbiddenError);
    await backend.deleteWorkSheet(adminActor, submitted.id);
    // Ficam 2 folhas: draft (validada) e entrySheet (rascunho).
    expect(await backend.listWorkSheets(adminActor)).toHaveLength(2);

    // saveWorkSheetWithEntries: upsert por chave (sem sheet_id) e por sheet_id.
    const saved = await backend.saveWorkSheetWithEntries(w1Actor, {
      sheet: {
        week_start: "2027-01-04",
        week_end: "2027-01-09",
        client: client.name,
        work_number: "OB-1",
        project_id: p1.id,
        status: "draft",
      },
      entries: [
        { day: "monday", shift: "morning", work_description: "A", work_type: "new_installation", start_time: "08:00", end_time: "09:00" },
      ],
    });
    expect(saved.entries).toHaveLength(1);
    const savedAgain = await backend.saveWorkSheetWithEntries(w1Actor, {
      sheet: {
        week_start: "2027-01-04",
        week_end: "2027-01-09",
        client: client.name,
        work_number: "OB-1",
        project_id: p1.id,
        status: "submitted",
      },
      entries: [
        { id: saved.entries[0].id, work_description: "A editado" },
        { day: "tuesday", shift: "afternoon", work_description: "B", work_type: "corrective_maintenance" },
      ],
    });
    expect(savedAgain.sheet.id).toBe(saved.sheet.id);
    expect(savedAgain.sheet.status).toBe("submitted");
    expect(savedAgain.entries).toHaveLength(2);
    expect(savedAgain.entries.find((e) => e.id === saved.entries[0].id)?.work_description).toBe("A editado");
    expect(await backend.getWorkSheetByKey(adminActor, { worker_id: w1.user.id, week_start: "2027-01-04", project_id: p1.id })).not.toBeNull();
    expect(await backend.getWorkSheetByKey(adminActor, { worker_id: w1.user.id, week_start: "2027-01-04", project_id: null })).toBeNull();

    // Filtros usados pelas páginas.
    const week = await backend.listWorkSheets(adminActor, {
      week_start: "2027-01-04",
      include_entries: true,
      include_worker: true,
      include_project: true,
    });
    expect(week).toHaveLength(1);
    expect(week[0].work_entries?.length).toBe(2);
    expect(week[0].worker?.full_name).toBe("Worker One");
    expect(week[0].project?.name).toBe("Obra 1");
    expect((await backend.listWorkSheets(adminActor, { worker_id: w1.user.id, status: "submitted" })).length).toBe(1);
    expect((await backend.listWorkSheets(adminActor, { week_start_from: "2027-01-01", week_start_to: "2027-01-31" })).length).toBe(1);

    // Clear de notificações.
    expect((await backend.clearNotifications(adminActor)).count).toBeGreaterThanOrEqual(1);
    expect(await backend.listNotifications(adminActor)).toEqual([]);
  });

  // ── 6. API keys ────────────────────────────────────────────────────────────

  it("API keys: read só lê; admin escreve; revogação e last_used_at; gestão exige sessão", async () => {
    const { admin, adminActor, w1Actor } = await createActors();
    await expect(backend.createApiKey(w1Actor, { client_name: "X" })).rejects.toThrow(ForbiddenError);

    const read = await backend.createApiKey(adminActor, { client_name: "Leitura", role: "read" });
    expect(read.key).toMatch(/^ldg_[0-9a-f]{48}$/);
    expect(read.record.role).toBe("read");
    expect(JSON.stringify(read.record)).not.toContain(read.key);

    const readActor = await backend.authenticateApiKey(read.key);
    expect(readActor).toMatchObject({ kind: "apiKey", role: "read" });
    expect(await backend.authenticateApiKey("ldg_invalida")).toBeNull();
    // Read pode ler o domínio...
    expect(await backend.listProfiles(readActor!)).toHaveLength(4);
    expect(await backend.listWorkSheets(readActor!)).toEqual([]);
    expect(await backend.listClients(readActor!)).toEqual([]);
    // ...mas não escrever nem gerir chaves/convites/utilizadores.
    await expect(backend.createClient(readActor!, { name: "X" })).rejects.toThrow(ForbiddenError);
    await expect(backend.createInvite(readActor!, {})).rejects.toThrow(ForbiddenError);
    await expect(backend.listApiKeys(readActor!)).rejects.toThrow(ForbiddenError);

    const adminKey = await backend.createApiKey(adminActor, { client_name: "Admin", role: "admin" });
    const adminKeyActor = await backend.authenticateApiKey(adminKey.key);
    expect(adminKeyActor).toMatchObject({ kind: "apiKey", role: "admin" });
    const created = await backend.createClient(adminKeyActor!, { name: "Cliente via API" });
    expect(created.name).toBe("Cliente via API");
    // API key admin não gere chaves (só sessão hr/admin/system).
    await expect(backend.listApiKeys(adminKeyActor!)).rejects.toThrow(ForbiddenError);

    // last_used_at atualizado.
    const keys = await backend.listApiKeys(adminActor);
    expect(keys.find((k) => k.id === read.record.id)?.last_used_at).not.toBeNull();

    // Revogar: deixa de autenticar.
    await backend.revokeApiKey(adminActor, read.record.id);
    expect(await backend.authenticateApiKey(read.key)).toBeNull();
    expect((await backend.listApiKeys(adminActor)).find((k) => k.id === read.record.id)?.revoked).toBe(true);
    await expect(backend.revokeApiKey(adminActor, "99999999-9999-4999-8999-999999999999")).rejects.toThrow(NotFoundError);
    expect(admin.user.id).toBeTruthy();
  });

  // ── 7. Auth ────────────────────────────────────────────────────────────────

  it("auth: login, token_version, reset de password, convites (DB e env) e provision/resend", async () => {
    const { adminActor, w1, w1Actor } = await createActors();
    const { project } = await createProject(adminActor, "1");

    // Credenciais.
    const ok = await auth.verifyCredentials({ email: "W1@EXAMPLE.COM", password: "WorkerPass123!" });
    expect(ok?.id).toBe(w1.user.id);
    expect(ok?.role).toBe("worker");
    expect(await auth.verifyCredentials({ email: "w1@example.com", password: "errada" })).toBeNull();
    expect(await auth.verifyCredentials({ email: "naoexiste@example.com", password: "x" })).toBeNull();

    // Sessão válida; mudança de password invalida (token_version).
    const before = await auth.getAuthUserById(w1.user.id);
    expect((await auth.validateSession({ userId: w1.user.id, tokenVersion: before!.tokenVersion }))?.id).toBe(w1.user.id);
    await expect(
      auth.changeOwnPassword({ userId: w1.user.id, currentPassword: "errada", newPassword: "NovaPass123!" })
    ).rejects.toThrow(ValidationError);
    await auth.changeOwnPassword({ userId: w1.user.id, currentPassword: "WorkerPass123!", newPassword: "NovaPass123!" });
    expect(await auth.validateSession({ userId: w1.user.id, tokenVersion: before!.tokenVersion })).toBeNull();
    const after = await auth.getAuthUserById(w1.user.id);
    expect(after!.tokenVersion).toBe(before!.tokenVersion + 1);
    expect(await auth.verifyCredentials({ email: w1.user.email, password: "WorkerPass123!" })).toBeNull();
    expect(await auth.verifyCredentials({ email: w1.user.email, password: "NovaPass123!" })).toBeTruthy();

    // Reset de password: token de uso único, expiração e hash na BD.
    const unknown = await auth.requestPasswordReset({ email: "naoexiste@example.com" });
    expect(unknown).toEqual({ requested: true });
    const req = await auth.requestPasswordReset({ email: w1.user.email });
    expect(req.requested).toBe(true);
    expect(req.token).toBeTruthy();
    expect(req.user?.id).toBe(w1.user.id);
    // Token em claro não é guardado na BD.
    const storedReset = await conn.pool.query("SELECT token_hash FROM password_reset_tokens");
    expect(storedReset.rows[0].token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(storedReset.rows[0].token_hash).not.toBe(req.token);

    await expect(auth.resetPasswordWithToken({ token: req.token!, password: "curta" })).rejects.toThrow();
    await auth.resetPasswordWithToken({ token: req.token!, password: "ResetPass123!" });
    expect(await auth.verifyCredentials({ email: w1.user.email, password: "ResetPass123!" })).toBeTruthy();
    const tvAfterReset = (await auth.getAuthUserById(w1.user.id))!.tokenVersion;
    expect(tvAfterReset).toBe(after!.tokenVersion + 1);
    // Reutilização do token -> erro.
    await expect(auth.resetPasswordWithToken({ token: req.token!, password: "OutraPass123!" })).rejects.toMatchObject({
      code: "TOKEN_USED",
    });

    // Token expirado.
    const req2 = await auth.requestPasswordReset({ email: w1.user.email });
    await conn.pool.query("UPDATE password_reset_tokens SET expires_at = now() - interval '1 minute' WHERE used_at IS NULL");
    await expect(auth.resetPasswordWithToken({ token: req2.token!, password: "OutraPass123!" })).rejects.toMatchObject({
      code: "TOKEN_EXPIRED",
    });

    // Convite DB: registo com role/requires_approval/obras e uso único.
    const invite = await backend.createInvite(adminActor, {
      label: "Convite 1",
      role: "worker",
      requires_approval: true,
      project_ids: [project.id],
    });
    expect((await backend.checkInvite(invite.code)).valid).toBe(true);
    const checked = await backend.checkInvite(invite.code.toLowerCase());
    expect(checked).toMatchObject({ valid: true, source: "db", requiresApproval: true, projectIds: [project.id] });
    const registered = await auth.registerWithInvite({
      code: invite.code,
      full_name: "Novo Worker",
      email: "novo@example.com",
      password: "NovoPass123!",
    });
    expect(registered.profile.role).toBe("worker");
    expect(registered.profile.requires_approval).toBe(true);
    expect(registered.profile.onboarded).toBe(true);
    expect((await auth.verifyCredentials({ email: "novo@example.com", password: "NovoPass123!" }))?.id).toBe(
      registered.user.id
    );
    const assignments = await backend.listWorkerProjects(adminActor, { worker_id: registered.user.id });
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).toMatchObject({ project_id: project.id, status: "approved" });
    expect((await backend.checkInvite(invite.code)).valid).toBe(false);
    await expect(
      auth.registerWithInvite({ code: invite.code, full_name: "Outro", email: "outro@example.com", password: "OutraPass123!" })
    ).rejects.toBeInstanceOf(InviteInvalidError);

    // Convite expirado / usado.
    const expiredInvite = await backend.createInvite(adminActor, {
      code: "EXPIRADO1",
      expires_at: new Date(Date.now() + 60_000),
    });
    await conn.pool.query("UPDATE invites SET expires_at = now() - interval '1 minute' WHERE id = $1", [expiredInvite.id]);
    expect(await backend.checkInvite("EXPIRADO1")).toMatchObject({ valid: false, reason: "expired" });
    await expect(
      auth.registerWithInvite({ code: "EXPIRADO1", full_name: "X", email: "x@example.com", password: "OutraPass123!" })
    ).rejects.toMatchObject({ code: "INVITE_EXPIRED" });

    // Fallback INVITE_CODE (env) e registo desativado sem código.
    const envConfigWithCode = envConfig({ INVITE_CODE: "ENVCODE123" });
    const authEnv = createAuthService(db, { config: envConfigWithCode, enforceRateLimit: false });
    expect(await backend.checkInvite("envcode123", envConfigWithCode)).toMatchObject({ valid: true, source: "env" });
    const envUser = await authEnv.registerWithInvite({
      code: "envcode123",
      full_name: "Worker Env",
      email: "env@example.com",
      password: "EnvPass123!",
    });
    expect(envUser.profile.role).toBe("worker");
    // Email duplicado -> Conflict.
    await expect(
      authEnv.registerWithInvite({ code: "envcode123", full_name: "Dup", email: "env@example.com", password: "EnvPass123!" })
    ).rejects.toThrow(ConflictError);

    const configNoInvite = envConfig({ INVITE_CODE: "" });
    const authNoInvite = createAuthService(db, { config: configNoInvite, enforceRateLimit: false });
    expect(await backend.checkInvite("CODIGOQUALQUER", configNoInvite)).toMatchObject({ valid: false, disabled: true });
    await expect(
      authNoInvite.registerWithInvite({ code: "CODIGOQUALQUER", full_name: "X", email: "sem@example.com", password: "SemPass123!" })
    ).rejects.toBeInstanceOf(RegistrationDisabledError);
    // Com INVITE_CODE definido mas código errado -> inválido (não "disabled").
    await expect(
      authEnv.registerWithInvite({ code: "ERRADO", full_name: "X", email: "errado@example.com", password: "SemPass123!" })
    ).rejects.toMatchObject({ code: "INVITE_INVALID" });

    // provisionInvite + consumeInviteToken (set-password) + resend invalida token antigo.
    const provisioned = await auth.provisionInvite(adminActor, {
      email: "provisionado@example.com",
      full_name: "Provisionado",
      role: "worker",
      project_ids: [project.id],
    });
    expect(provisioned.profile.onboarded).toBe(false);
    expect(provisioned.token).toBeTruthy();
    // Password temporária aleatória: não é conhecida; login com token define-a.
    await expect(
      auth.consumeInviteToken({ token: provisioned.token, password: "curta" })
    ).rejects.toThrow();
    const consumed = await auth.consumeInviteToken({ token: provisioned.token, password: "ProvPass123!" });
    expect(consumed.userId).toBe(provisioned.user.id);
    expect((await auth.getAuthUserById(provisioned.user.id))?.onboarded).toBe(true);
    expect((await auth.verifyCredentials({ email: "provisionado@example.com", password: "ProvPass123!" }))?.id).toBe(
      provisioned.user.id
    );
    await expect(auth.consumeInviteToken({ token: provisioned.token, password: "OutraPass123!" })).rejects.toMatchObject({
      code: "TOKEN_USED",
    });
    // Provisionar email já ativado -> Conflict; reenviar para ativado -> ValidationError.
    await expect(
      auth.provisionInvite(adminActor, { email: "provisionado@example.com", full_name: "Dup" })
    ).rejects.toThrow(ConflictError);
    await expect(auth.resendInvite(adminActor, provisioned.user.id)).rejects.toThrow(ValidationError);

    // Reenvio num utilizador ainda não ativado: token antigo é revogado.
    const p2 = await auth.provisionInvite(adminActor, {
      email: "pendente@example.com",
      full_name: "Pendente",
    });
    const resent = await auth.resendInvite(adminActor, p2.user.id);
    expect(resent.token).not.toBe(p2.token);
    await expect(auth.consumeInviteToken({ token: p2.token, password: "PendPass123!" })).rejects.toMatchObject({
      code: "TOKEN_USED",
    });
    await auth.consumeInviteToken({ token: resent.token, password: "PendPass123!" });
    expect((await auth.verifyCredentials({ email: "pendente@example.com", password: "PendPass123!" }))?.id).toBe(p2.user.id);

    // Token de convite expirado.
    const p3 = await auth.provisionInvite(adminActor, { email: "expira@example.com", full_name: "Expira" });
    await conn.pool.query("UPDATE invite_tokens SET expires_at = now() - interval '1 minute' WHERE email = 'expira@example.com'");
    await expect(auth.consumeInviteToken({ token: p3.token, password: "ExpPass123!" })).rejects.toMatchObject({
      code: "TOKEN_EXPIRED",
    });

    // revokeAllSessions invalida sessão atual.
    const tv = (await auth.getAuthUserById(registered.user.id))!.tokenVersion;
    await auth.revokeAllSessions(registered.user.id);
    expect(await auth.validateSession({ userId: registered.user.id, tokenVersion: tv })).toBeNull();
    expect(w1Actor.userId).toBe(w1.user.id);
  });

  // ── 8. Storage local ───────────────────────────────────────────────────────

  it("storage local: upload, leitura por dono/role, público, delete e validações", async () => {
    const { adminActor, hrActor, w1, w2, w1Actor, w2Actor } = await createActors();
    const root = await mkdtemp(path.join(os.tmpdir(), "ledger-storage-it-"));
    try {
      const storageService: StorageService = createStorageService({ root, db });

      // Upload pelo worker.
      const uploaded = await storageService.uploadRubrica(w1Actor, { data: PNG, mimeType: "image/png" });
      expect(uploaded.path).toMatch(new RegExp(`^${w1.user.id}/[0-9a-f-]{36}\\.png$`));
      expect(uploaded.url).toBe(`/api/storage/rubricas/${uploaded.path}`);
      expect(uploaded.record.owner_id).toBe(w1.user.id);
      expect(uploaded.record.is_public).toBe(false);

      // Leitura: dono, hr/admin e api key; outro worker e anónimo negados.
      const byOwner = await storageService.readRubrica(w1Actor, uploaded.path);
      expect(byOwner.data.equals(PNG)).toBe(true);
      expect(byOwner.mimeType).toBe("image/png");
      expect((await storageService.readRubrica(hrActor, uploaded.path)).data.equals(PNG)).toBe(true);
      expect((await storageService.readRubrica(adminActor, uploaded.path)).data.equals(PNG)).toBe(true);
      await expect(storageService.readRubrica(w2Actor, uploaded.path)).rejects.toThrow(ForbiddenError);
      await expect(storageService.readRubrica(null, uploaded.path)).rejects.toThrow(UnauthenticatedError);

      // Storage local não usa Supabase; ficheiro existe em STORAGE_DIR.
      const fileExists = await storageService.storage.exists("rubricas", uploaded.path);
      expect(fileExists).toBe(true);

      // Data URL para exportações.
      const dataUrl = await storageService.getRubricaDataUrl(uploaded.path);
      expect(dataUrl).toBe(`data:image/png;base64,${PNG.toString("base64")}`);
      expect(await storageService.getRubricaDataUrl("../fora.png")).toBeNull();

      // Rubrica pública: leitura anónima permitida.
      const publicPut = await storageService.storage.putRubrica(w2.user.id, { data: PNG, mimeType: "image/png" });
      await backend.createRubrica(SYSTEM_ACTOR, {
        bucket: "rubricas",
        path: publicPut.path,
        owner_id: w2.user.id,
        mime_type: "image/png",
        size_bytes: PNG.length,
        is_public: true,
      });
      expect((await storageService.readRubrica(null, publicPut.path)).data.equals(PNG)).toBe(true);
      await expect(storageService.readRubrica(w1Actor, publicPut.path)).resolves.toBeTruthy();

      // Worker deixa de poder apagar rubrica de outro; dono/admin apagam.
      await expect(storageService.deleteRubrica(w2Actor, uploaded.path)).rejects.toThrow(ForbiddenError);
      const deleted = await storageService.deleteRubrica(w1Actor, uploaded.path);
      expect(deleted.path).toBe(uploaded.path);
      await expect(storageService.readRubrica(w1Actor, uploaded.path)).rejects.toThrow(NotFoundError);
      expect(await storageService.storage.exists("rubricas", uploaded.path)).toBe(false);

      // Ficheiro inválido: tipo errado, conteúdo errado, oversized -> sem metadados.
      const countBefore = (await backend.listRubricas(adminActor)).length;
      await expect(
        storageService.uploadRubrica(w1Actor, { data: PNG, mimeType: "application/pdf" })
      ).rejects.toThrow(ValidationError);
      await expect(
        storageService.uploadRubrica(w1Actor, { data: Buffer.from("nao e png"), mimeType: "image/png" })
      ).rejects.toThrow(ValidationError);
      await expect(
        storageService.uploadRubrica(w1Actor, { data: Buffer.concat([PNG, Buffer.alloc(600 * 1024)]), mimeType: "image/png" })
      ).rejects.toThrow(ValidationError);
      expect((await backend.listRubricas(adminActor)).length).toBe(countBefore);

      // Path traversal.
      await expect(storageService.readRubrica(adminActor, "../../etc/passwd")).rejects.toThrow(ValidationError);

      // Branding público local.
      const brandPut = await storageService.putBranding(
        "logo.svg",
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
        "image/svg+xml"
      );
      expect(brandPut.url).toBe("/api/storage/branding/logo.svg");
      const brand = await storageService.getBranding("logo.svg");
      expect(brand.mimeType).toBe("image/svg+xml");
      expect(storageService.publicBrandingUrl("logo.svg")).toBe("/api/storage/branding/logo.svg");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // ── 9. Cron local ──────────────────────────────────────────────────────────

  it("cron local (digest): notificações, lembretes, resumos, dedup e sexta-feira", async () => {
    const { adminActor, w1, w2, w3Actor } = await createActors().then(async (a) => {
      const w3 = await backend.createUser(SYSTEM_ACTOR, {
        email: "w3@example.com",
        full_name: "Worker Three",
        role: "worker",
        password: "WorkerPass123!",
      });
      return { ...a, w3, w3Actor: { kind: "user", userId: w3.user.id, role: "worker" } as Extract<Actor, { kind: "user" }> };
    });
    const { client, project } = await createProject(adminActor, "1");
    // Semana de 2026-12-14: w1 submeteu, w2 rascunho, w3 sem folha.
    await backend.createWorkSheet(adminActor, {
      worker_id: w1.user.id,
      week_start: "2026-12-14",
      week_end: "2026-12-19",
      client: client.name,
      work_number: "OB-1",
      project_id: project.id,
      status: "submitted",
      entries: [{ day: "monday", shift: "morning", start_time: "08:00", end_time: "12:00" }],
    });
    await backend.createWorkSheet(adminActor, {
      worker_id: w2.user.id,
      week_start: "2026-12-14",
      week_end: "2026-12-19",
      client: client.name,
      work_number: "OB-1",
      project_id: project.id,
      status: "draft",
    });
    expect(await backend.listNotifications(adminActor)).toHaveLength(1);

    const digestConfig = envConfig({ ADMIN_DIGEST: "1" });
    const transport = createJsonTransport({ log: false });
    const mail = createEmailService(digestConfig, transport);
    const sunday = new Date(2026, 11, 20, 12, 0, 0); // 20/12/2026, domingo

    // POST em modo digest não envia (o cron agendado agrupa).
    const postResult = await runLocalCron({ method: "POST", now: sunday, config: digestConfig, db, emailService: mail });
    expect(postResult.skipped).toBe(true);
    expect(transport.messages).toHaveLength(0);

    const result = await runLocalCron({ method: "GET", now: sunday, config: digestConfig, db, emailService: mail });
    expect(result.notifications).toEqual({ sent: 1, failed: 0, grouped: 1 });
    expect(result.reminders).toEqual({ sent: 1, failed: 0 });
    expect(result.stats).toEqual({ sent: 3, failed: 0 });
    expect(transport.messages).toHaveLength(5);
    expect(transport.messages.some((m) => m.subject.includes("1 notificação(ões)"))).toBe(true);
    expect(transport.messages.some((m) => m.to === "w3@example.com" && m.subject.includes("pendente"))).toBe(true);
    // Todos os trabalhadores recebem resumo; w1 e w2 têm folha mas também recebem stats.
    expect(transport.messages.filter((m) => m.subject.includes("Resumo da semana"))).toHaveLength(3);
    // Notificação marcada como enviada.
    expect((await backend.listNotifications(adminActor))[0].emailed_at).not.toBeNull();

    // Segunda execução no mesmo dia: nada novo (dedup por emailed_at/weekly_email_log).
    const second = await runLocalCron({ method: "GET", now: sunday, config: digestConfig, db, emailService: mail });
    expect(second.notifications).toBeUndefined();
    expect(second.reminders).toEqual({ sent: 0, failed: 0 });
    expect(second.stats).toEqual({ sent: 0, failed: 0 });
    expect(transport.messages).toHaveLength(5);

    // Sexta-feira (18/12/2026): lembrete da semana atual (w3 é o único sem folha).
    const friday = new Date(2026, 11, 18, 12, 0, 0);
    const fri = await runLocalCron({ method: "GET", now: friday, config: digestConfig, db, emailService: mail });
    expect(fri.fridayReminders).toEqual({ sent: 1, failed: 0 });
    const friAgain = await runLocalCron({ method: "GET", now: friday, config: digestConfig, db, emailService: mail });
    expect(friAgain.fridayReminders).toEqual({ sent: 0, failed: 0 });
    expect(transport.messages.filter((m) => m.subject.includes("Lembrete")).length).toBe(1);

    // Registo semanal: 1 reminder + 3 stats + 1 reminder_friday.
    const log = await backend.listWeeklyEmailLog(SYSTEM_ACTOR, {});
    expect(log.filter((l) => l.email_type === "reminder")).toHaveLength(1);
    expect(log.filter((l) => l.email_type === "stats")).toHaveLength(3);
    expect(log.filter((l) => l.email_type === "reminder_friday")).toHaveLength(1);
    expect(w3Actor.userId).toBeTruthy();
  });

  it("cron local (sem digest): um email por notificação; sem transporte configurado não envia", async () => {
    const { adminActor, w1, w2 } = await createActors();
    const { client, project: p1 } = await createProject(adminActor, "1");
    const { project: p2 } = await createProject(adminActor, "2");
    const base = {
      week_start: "2026-12-14",
      week_end: "2026-12-19",
      client: client.name,
      work_number: "OB-1",
      status: "submitted" as const,
    };
    await backend.createWorkSheet(adminActor, { ...base, worker_id: w1.user.id, project_id: p1.id });
    await backend.createWorkSheet(adminActor, { ...base, worker_id: w2.user.id, project_id: p2.id });
    expect(await backend.listNotifications(adminActor)).toHaveLength(2);

    const plainConfig = envConfig({ ADMIN_DIGEST: "0" });
    const transport = createJsonTransport({ log: false });
    const mail = createEmailService(plainConfig, transport);
    const wednesday = new Date(2026, 11, 16, 12, 0, 0);
    const result = await runLocalCron({ now: wednesday, config: plainConfig, db, emailService: mail });
    expect(result.notifications).toEqual({ sent: 2, failed: 0 });
    expect(transport.messages).toHaveLength(2);
    expect(transport.messages.every((m) => m.to === "admin@example.com")).toBe(true);
    expect(transport.messages.every((m) => m.subject.startsWith("Ledger Test:"))).toBe(true);

    // Nada por enviar.
    const second = await runLocalCron({ now: wednesday, config: plainConfig, db, emailService: mail });
    expect(second.notifications).toBeUndefined();
    expect(second.reminders).toBeUndefined();
    expect(second.stats).toBeUndefined();
    expect(transport.messages).toHaveLength(2);

    // Sem transporte configurado: skipped (não lança).
    const noneMail = createEmailService(plainConfig, null);
    const noneResult = await runLocalCron({ now: wednesday, config: plainConfig, db, emailService: noneMail });
    expect(noneResult.skipped).toBe(true);
  });
});
