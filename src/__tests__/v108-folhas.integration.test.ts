/**
 * v10.8 - folhas de servico: `submitted_at`, API `GET /api/v1/folhas` e
 * pagina admin `/hr/folhas/[id]` (deep link do DSH).
 *
 * Requer TEST_DATABASE_URL (BD descartavel; o nome tem de conter "test" ou
 * ALLOW_DESTRUCTIVE_DB_TESTS=1). Nunca apontar para producao/eqx_hr.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import React from "react";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { renderToStaticMarkup } from "react-dom/server";
import { closeDb, createDatabase, type Database, type DatabaseConnection } from "@/lib/db";
import { createLocalBackend } from "@/lib/backend/local";
import type { Backend } from "@/lib/backend/types";
import { SYSTEM_ACTOR, type Actor } from "@/lib/backend/authz";
import { resetRateLimits } from "@/lib/rate-limit";
import * as folhasRoute from "@/app/api/v1/folhas/route";
import * as folhaRoute from "@/app/api/v1/folhas/[id]/route";
import HRSheetDetailPage from "@/app/hr/folhas/[id]/page";

// O JSX do projeto e compilado pelo Next; no Vitest (esbuild) o transform
// classico precisa de `React` em escopo ao renderizar o Server Component.
(globalThis as typeof globalThis & { React?: typeof React }).React = React;

const guardMock = vi.hoisted(() => ({
  user: null as null | { id: string; email: string; role: "admin" | "hr" | "worker"; fullName: string; tokenVersion: number },
  calls: 0,
  error: null as Error | null,
}));

vi.mock("@/lib/auth/guards", () => ({
  requireAdminPage: async () => {
    guardMock.calls += 1;
    if (guardMock.error) throw guardMock.error;
    return guardMock.user;
  },
  actorFromAuthUser: (user: { id: string; email: string; role: string; fullName: string }) => ({
    kind: "user",
    userId: user.id,
    role: user.role,
    email: user.email,
    fullName: user.fullName,
  }),
}));

vi.mock("next/navigation", () => ({
  notFound: () => {
    const error = new Error("NEXT_NOT_FOUND") as Error & { digest?: string };
    error.digest = "NEXT_NOT_FOUND";
    throw error;
  },
  redirect: (url: string) => {
    const error = new Error("NEXT_REDIRECT") as Error & { digest?: string };
    error.digest = `NEXT_REDIRECT;replace;${url};307;`;
    throw error;
  },
}));

// Evita carregar next-auth/next/server no ambiente Vitest (a rota de detalhe
// importa `@/lib/auth/session`, que reexporta o barrel `./next-auth`).
vi.mock("@/lib/auth/next-auth", () => ({
  auth: async () => null,
  handlers: {},
  signIn: async () => {},
  signOut: async () => {},
}));
vi.mock("next-auth", () => ({
  default: () => ({ handlers: {}, auth: async () => null, signIn: async () => {}, signOut: async () => {} }),
  CredentialsSignin: class CredentialsSignin extends Error {
    code = "credentials";
  },
}));
vi.mock("next-auth/providers/credentials", () => ({
  default: (config: unknown) => config,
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

function urlForDatabase(baseUrl: string, name: string): string {
  const parsed = new URL(baseUrl);
  parsed.pathname = `/${name}`;
  return parsed.toString();
}

const TRUNCATE_SQL = `TRUNCATE TABLE audit_log, email_log, user_sessions, email_verification_tokens,
  work_entries, work_sheets, worker_projects, notifications, invites,
  invite_tokens, password_reset_tokens, api_keys, weekly_email_log, rubricas,
  email_automation_settings, projects, clients, profiles, users RESTART IDENTITY CASCADE`;

// ── Migracao 0004 (backfill de submitted_at) ────────────────────────────────

describeDb("v10.8: migracao 0004 (work_sheets.submitted_at + backfill)", () => {
  let conn: DatabaseConnection;
  const repoRoot = process.cwd();

  beforeAll(async () => {
    conn = createDatabase(TEST_DATABASE_URL!, { max: 4, applicationName: "ledger-v108-mig-test" });
  });

  afterAll(async () => {
    if (conn) await conn.close();
  });

  it("adiciona submitted_at e preenche folhas submitted/reviewed sem alterar updated_at", async () => {
    const migDb = "ledger_v108_mig_test";
    const migUrl = urlForDatabase(TEST_DATABASE_URL!, migDb);
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "ledger-v108-mig-"));
    const partialDir = path.join(tmpRoot, "drizzle");
    await mkdir(path.join(partialDir, "meta"), { recursive: true });

    // Apenas as migracoes 0000..0003, como numa instalacao v10.7.
    const before = path.resolve(repoRoot, "drizzle");
    for (const file of [
      "0000_init_local.sql",
      "0001_triggers.sql",
      "0002_email_automation_settings.sql",
      "0003_account_security_audit_email.sql",
    ]) {
      await copyFile(path.join(before, file), path.join(partialDir, file));
    }
    const journal = JSON.parse(
      await readFile(path.join(before, "meta", "_journal.json"), "utf8")
    ) as { entries: unknown[] };
    await writeFile(
      path.join(partialDir, "meta", "_journal.json"),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, 4) }, null, 2)
    );

    await conn.pool.query(`DROP DATABASE IF EXISTS ${migDb} WITH (FORCE)`);
    await conn.pool.query(`CREATE DATABASE ${migDb}`);
    const migConn = createDatabase(migUrl, { max: 2, applicationName: "ledger-v108-mig-test-db" });
    try {
      await migrate(migConn.db, { migrationsFolder: partialDir });

      const userId = "11111111-1111-4111-8111-111111111111";
      await migConn.pool.query(
        `INSERT INTO users (id, email, password_hash) VALUES ($1, 'w@example.com', 'hash')`,
        [userId]
      );
      await migConn.pool.query(
        `INSERT INTO profiles (id, full_name, role) VALUES ($1, 'Trabalhador Migracao', 'worker')`,
        [userId]
      );

      const insertSheet = async (status: string, createdAt: string, updatedAt: string | null) => {
        const rows = await migConn.pool.query<{ id: string }>(
          `INSERT INTO work_sheets (worker_id, week_start, week_end, client, work_number, status, created_at, updated_at)
           VALUES ($1, '2026-12-14', '2026-12-19', 'Cliente', 'OB-1', $2, $3, $4)
           RETURNING id`,
          [userId, status, createdAt, updatedAt]
        );
        return rows.rows[0].id;
      };

      const submittedId = await insertSheet("submitted", "2026-12-01T10:00:00Z", "2026-12-02T11:30:00Z");
      const reviewedId = await insertSheet("reviewed", "2026-11-01T09:00:00Z", "2026-11-03T15:45:00Z");
      const draftId = await insertSheet("draft", "2026-12-05T08:00:00Z", "2026-12-06T09:00:00Z");
      // Caso extremo: updated_at NULL -> usa created_at.
      const submittedNoUpdatedId = await insertSheet("submitted", "2026-10-20T07:00:00Z", null);

      // Aplica a 0004 (ja com o backfill).
      await migrate(migConn.db, { migrationsFolder: before });

      const rows = await migConn.pool.query<{
        id: string;
        submitted_at: Date | null;
        updated_at: Date | null;
        created_at: Date | null;
      }>(`SELECT id, submitted_at, updated_at, created_at FROM work_sheets`);
      const byId = new Map(rows.rows.map((row) => [row.id, row]));

      const submitted = byId.get(submittedId)!;
      expect(submitted.submitted_at).toBeInstanceOf(Date);
      expect(submitted.submitted_at!.toISOString()).toBe("2026-12-02T11:30:00.000Z");
      // updated_at original preservado (trigger suspenso durante o backfill).
      expect(submitted.updated_at!.toISOString()).toBe("2026-12-02T11:30:00.000Z");

      const reviewed = byId.get(reviewedId)!;
      expect(reviewed.submitted_at!.toISOString()).toBe("2026-11-03T15:45:00.000Z");
      expect(reviewed.updated_at!.toISOString()).toBe("2026-11-03T15:45:00.000Z");

      const draft = byId.get(draftId)!;
      expect(draft.submitted_at).toBeNull();
      expect(draft.updated_at!.toISOString()).toBe("2026-12-06T09:00:00.000Z");

      const submittedNoUpdated = byId.get(submittedNoUpdatedId)!;
      expect(submittedNoUpdated.submitted_at!.toISOString()).toBe("2026-10-20T07:00:00.000Z");
      expect(submittedNoUpdated.updated_at).toBeNull();

      // A coluna e timestamptz nullable e so work_sheets foi alterada.
      const column = await migConn.pool.query<{ data_type: string; is_nullable: string }>(
        `SELECT data_type, is_nullable FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = 'work_sheets' AND column_name = 'submitted_at'`
      );
      expect(column.rows[0]).toEqual({ data_type: "timestamp with time zone", is_nullable: "YES" });
      const tables = await migConn.pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`
      );
      expect(tables.rows).toHaveLength(19);
    } finally {
      await migConn.close();
      await conn.pool.query(`DROP DATABASE IF EXISTS ${migDb} WITH (FORCE)`);
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

// ── Backend, API e pagina ────────────────────────────────────────────────────

describeDb("v10.8: submitted_at, API /api/v1/folhas e pagina /hr/folhas/[id]", () => {
  let conn: DatabaseConnection;
  let db: Database;
  let backend: Backend;
  let adminKey: string;
  let readKey: string;
  let adminActor: Extract<Actor, { kind: "user" }>;
  let adminUser: { id: string; email: string; fullName: string };

  beforeAll(async () => {
    conn = createDatabase(TEST_DATABASE_URL!, { max: 8, applicationName: "ledger-v108-folhas-test" });
    db = conn.db;
    await conn.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
    await conn.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await conn.pool.query("CREATE SCHEMA public");
    await migrate(db, { migrationsFolder: path.resolve(process.cwd(), "drizzle") });
    await migrate(db, { migrationsFolder: path.resolve(process.cwd(), "drizzle") });

    process.env.DATA_BACKEND = "local";
    process.env.DATABASE_URL = TEST_DATABASE_URL!;
    process.env.AUTH_SECRET = "t".repeat(48);
    process.env.APP_URL = "http://localhost:3000";
    process.env.EMAIL_TRANSPORT = "none";
    process.env.EMAIL_FROM = "no-reply@example.com";
    process.env.ADMIN_EMAIL = "admin@example.com";
    process.env.NEXT_PUBLIC_APP_NAME = "Ledger Test";
    process.env.TZ = "Europe/Lisbon";

    backend = createLocalBackend(db);
  });

  afterAll(async () => {
    await closeDb();
    if (conn) await conn.close();
  });

  beforeEach(async () => {
    await conn.pool.query(TRUNCATE_SQL);
    resetRateLimits();
    guardMock.calls = 0;
    guardMock.error = null;
    guardMock.user = null;

    const createdAdmin = await backend.createUser(SYSTEM_ACTOR, {
      email: "admin@example.com",
      full_name: "Admin Teste",
      role: "admin",
      password: "AdminPass123!",
    });
    adminUser = { id: createdAdmin.user.id, email: createdAdmin.user.email, fullName: createdAdmin.profile.full_name };
    adminActor = {
      kind: "user",
      userId: createdAdmin.user.id,
      role: "admin",
      email: createdAdmin.user.email,
      fullName: createdAdmin.profile.full_name,
    };
    const createdAdminKey = await backend.createApiKey(adminActor, { client_name: "DSH Colaboradores", role: "admin" });
    adminKey = createdAdminKey.key;
    const createdReadKey = await backend.createApiKey(adminActor, { client_name: "DSH Leitura", role: "read" });
    readKey = createdReadKey.key;
  });

  // ── Helpers ────────────────────────────────────────────────────────────────

  function req(url: string, options: { key?: string; ip?: string } = {}): Request {
    const headers = new Headers();
    if (options.key) headers.set("authorization", `Bearer ${options.key}`);
    headers.set("x-forwarded-for", options.ip ?? "10.88.0.1");
    return new Request(`http://localhost:3000${url}`, { method: "GET", headers });
  }

  async function jsonOf(res: Response): Promise<any> {
    return res.json();
  }

  async function createWorker(
    suffix: string,
    externalRef: string | null = `EQX-000${suffix}`
  ): Promise<{ id: string; email: string; fullName: string; actor: Extract<Actor, { kind: "user" }> }> {
    const created = await backend.createUser(SYSTEM_ACTOR, {
      email: `worker${suffix}@example.com`,
      full_name: `Trabalhador ${suffix}`,
      role: "worker",
      password: "WorkerPass123!",
      external_ref: externalRef,
    });
    return {
      id: created.user.id,
      email: created.user.email,
      fullName: created.profile.full_name,
      actor: {
        kind: "user",
        userId: created.user.id,
        role: "worker",
        email: created.user.email,
        fullName: created.profile.full_name,
      },
    };
  }

  async function createClientProject(suffix: string) {
    const client = await backend.createClient(adminActor, { name: `Cliente ${suffix}` });
    const project = await backend.createProject(adminActor, {
      name: `Obra ${suffix}`,
      number: `OB-${suffix}`,
      client_id: client.id,
    });
    return { client, project };
  }

  /** Define datas controladas (trigger de updated_at suspenso) para testar since/ordenacao. */
  async function setSheetTimes(
    id: string,
    times: { submitted_at?: string | null; updated_at?: string; created_at?: string }
  ): Promise<void> {
    await conn.pool.query(`ALTER TABLE work_sheets DISABLE TRIGGER "work_sheets_updated_at"`);
    try {
      await conn.pool.query(
        `UPDATE work_sheets
         SET submitted_at = COALESCE($2, submitted_at),
             updated_at = COALESCE($3, updated_at),
             created_at = COALESCE($4, created_at)
         WHERE id = $1`,
        [id, times.submitted_at ?? null, times.updated_at ?? null, times.created_at ?? null]
      );
      if (times.submitted_at === null) {
        await conn.pool.query(`UPDATE work_sheets SET submitted_at = NULL WHERE id = $1`, [id]);
      }
    } finally {
      await conn.pool.query(`ALTER TABLE work_sheets ENABLE TRIGGER "work_sheets_updated_at"`);
    }
  }

  // ── 1. Backend: submitted_at ────────────────────────────────────────────────

  it("backend: submitted_at preenche no submit, mantem em edicoes/reviewed e limpa em rascunho", async () => {
    const worker = await createWorker("1");
    const { client, project } = await createClientProject("1");
    await backend.assignWorkerProject(adminActor, {
      worker_id: worker.id,
      project_id: project.id,
      status: "approved",
    });

    const baseSheet = {
      week_start: "2027-01-04",
      week_end: "2027-01-09",
      client: client.name,
      work_number: "OB-1",
      project_id: project.id,
    };

    // Rascunho: sem submitted_at.
    const draft = await backend.saveWorkSheetWithEntries(worker.actor, {
      sheet: { ...baseSheet, status: "draft" },
      entries: [
        { day: "monday", shift: "morning", work_description: "A", start_time: "08:00", end_time: "12:00" },
      ],
    });
    expect(draft.sheet.status).toBe("draft");
    expect(draft.sheet.submitted_at).toBeNull();

    // Submit: preenche submitted_at.
    const beforeSubmit = Date.now();
    const submitted = await backend.saveWorkSheetWithEntries(worker.actor, {
      sheet_id: draft.sheet.id,
      sheet: { ...baseSheet, status: "submitted" },
      entries: [
        { day: "tuesday", shift: "morning", work_description: "B", start_time: "08:00", end_time: "10:00" },
      ],
    });
    const firstSubmittedAt = submitted.sheet.submitted_at;
    expect(firstSubmittedAt).toBeInstanceOf(Date);
    expect(firstSubmittedAt!.getTime()).toBeGreaterThanOrEqual(beforeSubmit);
    expect(firstSubmittedAt!.getTime()).toBeLessThanOrEqual(Date.now());

    // getWorkSheet tambem expoe submitted_at.
    const fetched = await backend.getWorkSheet(adminActor, submitted.sheet.id);
    expect(fetched.submitted_at?.getTime()).toBe(firstSubmittedAt!.getTime());

    // Editar/submeter outra vez mantem a primeira data de submissao.
    const resubmitted = await backend.saveWorkSheetWithEntries(worker.actor, {
      sheet_id: submitted.sheet.id,
      sheet: { ...baseSheet, status: "submitted" },
      entries: [
        { day: "wednesday", shift: "afternoon", work_description: "C", start_time: "13:00", end_time: "16:00" },
      ],
    });
    expect(resubmitted.sheet.submitted_at?.getTime()).toBe(firstSubmittedAt!.getTime());

    // Validar (reviewed) mantem submitted_at.
    const reviewed = await backend.validateWorkSheet(adminActor, submitted.sheet.id);
    expect(reviewed.status).toBe("reviewed");
    expect(reviewed.submitted_at?.getTime()).toBe(firstSubmittedAt!.getTime());

    // createWorkSheet ja como submitted preenche submitted_at.
    const createdSubmitted = await backend.createWorkSheet(adminActor, {
      worker_id: worker.id,
      week_start: "2027-01-11",
      week_end: "2027-01-16",
      client: client.name,
      work_number: "OB-1",
      project_id: project.id,
      status: "submitted",
    });
    expect(createdSubmitted.submitted_at).toBeInstanceOf(Date);

    // Voltar a rascunho limpa; nova submissao regista nova data.
    const roundtrip = await backend.saveWorkSheetWithEntries(worker.actor, {
      sheet: {
        week_start: "2027-01-18",
        week_end: "2027-01-23",
        client: client.name,
        work_number: "OB-1",
        project_id: project.id,
        status: "submitted",
      },
      entries: [],
    });
    expect(roundtrip.sheet.submitted_at).toBeInstanceOf(Date);
    const reverted = await backend.saveWorkSheetWithEntries(worker.actor, {
      sheet_id: roundtrip.sheet.id,
      sheet: {
        week_start: "2027-01-18",
        week_end: "2027-01-23",
        client: client.name,
        work_number: "OB-1",
        project_id: project.id,
        status: "draft",
      },
      entries: [],
    });
    expect(reverted.sheet.status).toBe("draft");
    expect(reverted.sheet.submitted_at).toBeNull();
    const resubmittedAgain = await backend.saveWorkSheetWithEntries(worker.actor, {
      sheet_id: roundtrip.sheet.id,
      sheet: {
        week_start: "2027-01-18",
        week_end: "2027-01-23",
        client: client.name,
        work_number: "OB-1",
        project_id: project.id,
        status: "submitted",
      },
      entries: [],
    });
    expect(resubmittedAgain.sheet.submitted_at).toBeInstanceOf(Date);
  });

  // ── 2. API GET /api/v1/folhas ───────────────────────────────────────────────

  it("API /api/v1/folhas: formato aditivo, hours, external_ref, project, filtros, since, limit e auth", async () => {
    const worker1 = await createWorker("1", "EQX-0001");
    const worker2 = await createWorker("2", "EQX-0002");
    const worker3 = await createWorker("3", null);
    const { client: c1, project: p1 } = await createClientProject("1");
    const { client: c2, project: p2 } = await createClientProject("2");

    // S1: submitted, 8h30 (4h + 4h30), submetida a 15/12 e atualizada a 20/12.
    const s1 = await backend.createWorkSheet(adminActor, {
      worker_id: worker1.id,
      week_start: "2026-12-14",
      week_end: "2026-12-19",
      client: c1.name,
      work_number: "OB-1",
      project_id: p1.id,
      status: "submitted",
    });
    await backend.upsertWorkEntries(adminActor, s1.id, [
      { day: "monday", shift: "morning", work_description: "Trabalho A", start_time: "08:00", end_time: "12:00" },
      { day: "monday", shift: "afternoon", work_description: "Trabalho B", start_time: "13:00", end_time: "17:30" },
    ]);
    await setSheetTimes(s1.id, {
      submitted_at: "2026-12-15T10:00:00.000Z",
      updated_at: "2026-12-20T09:00:00.000Z",
      created_at: "2026-12-14T08:00:00.000Z",
    });

    // S2: reviewed, 8h20 (500 min -> 8.33 h), submetida a 16/12 e atualizada a 17/12.
    const s2 = await backend.createWorkSheet(adminActor, {
      worker_id: worker2.id,
      week_start: "2026-12-07",
      week_end: "2026-12-12",
      client: c2.name,
      work_number: "OB-2",
      project_id: p2.id,
      status: "submitted",
    });
    await backend.upsertWorkEntries(adminActor, s2.id, [
      { day: "tuesday", shift: "morning", work_description: "Trabalho C", start_time: "08:00", end_time: "12:20" },
      { day: "tuesday", shift: "afternoon", work_description: "Trabalho D", start_time: "13:00", end_time: "17:00" },
    ]);
    await backend.validateWorkSheet(adminActor, s2.id);
    await setSheetTimes(s2.id, {
      submitted_at: "2026-12-16T10:00:00.000Z",
      updated_at: "2026-12-17T09:00:00.000Z",
      created_at: "2026-12-07T08:00:00.000Z",
    });

    // S3: submitted sem obra e sem entradas (hours 0, project null).
    const s3 = await backend.createWorkSheet(adminActor, {
      worker_id: worker1.id,
      week_start: "2026-12-14",
      week_end: "2026-12-19",
      client: c1.name,
      work_number: "OB-1",
      project_id: null,
      status: "draft",
    });
    await conn.pool.query(`UPDATE work_sheets SET status = 'submitted' WHERE id = $1`, [s3.id]);
    await setSheetTimes(s3.id, {
      submitted_at: "2026-12-14T10:00:00.000Z",
      updated_at: "2026-12-14T10:00:00.000Z",
    });

    // S4: submitted de trabalhador sem external_ref.
    const s4 = await backend.createWorkSheet(adminActor, {
      worker_id: worker3.id,
      week_start: "2026-11-30",
      week_end: "2026-12-05",
      client: c1.name,
      work_number: "OB-1",
      project_id: p1.id,
      status: "submitted",
    });
    await backend.upsertWorkEntries(adminActor, s4.id, [
      { day: "monday", shift: "morning", work_description: "Trabalho E", start_time: "09:00", end_time: "10:00" },
    ]);
    await setSheetTimes(s4.id, {
      submitted_at: "2026-12-13T10:00:00.000Z",
      updated_at: "2026-12-13T10:00:00.000Z",
    });

    // S5: rascunho (excluido por status=submitted/reviewed), noutra semana.
    const s5 = await backend.createWorkSheet(adminActor, {
      worker_id: worker2.id,
      week_start: "2026-11-23",
      week_end: "2026-11-28",
      client: c2.name,
      work_number: "OB-2",
      project_id: p2.id,
      status: "draft",
    });
    await setSheetTimes(s5.id, {
      submitted_at: null,
      updated_at: "2026-12-18T09:00:00.000Z",
      created_at: "2026-11-23T08:00:00.000Z",
    });

    // Sem auth -> 401; chave invalida -> 401.
    const noAuth = await folhasRoute.GET(req("/api/v1/folhas?status=submitted"));
    expect(noAuth.status).toBe(401);
    expect((await jsonOf(noAuth)).code).toBe("UNAUTHENTICATED");
    const badKey = await folhasRoute.GET(req("/api/v1/folhas?status=submitted", { key: "ldg_invalida" }));
    expect(badKey.status).toBe(401);

    // Chave read pode ler; status=submitted devolve S1, S3, S4 por ordem de submissao.
    const submittedRes = await folhasRoute.GET(
      req("/api/v1/folhas?status=submitted", { key: readKey, ip: "10.88.0.2" })
    );
    expect(submittedRes.status).toBe(200);
    const submittedBody = await jsonOf(submittedRes);
    expect(submittedBody.folhas.map((f: any) => f.id)).toEqual([s1.id, s3.id, s4.id]);

    // Formato: campos atuais + aditivos, sem notas/entradas/assinaturas.
    const first = submittedBody.folhas[0];
    expect(Object.keys(first).sort()).toEqual(
      [
        "client",
        "created_at",
        "hours",
        "id",
        "project",
        "status",
        "submitted_at",
        "updated_at",
        "week_end",
        "week_start",
        "work_number",
        "worker",
        "worker_id",
      ].sort()
    );
    expect(first.id).toBe(s1.id);
    expect(first.worker_id).toBe(worker1.id);
    expect(first.week_start).toBe("2026-12-14");
    expect(first.week_end).toBe("2026-12-19");
    expect(first.client).toBe(c1.name);
    expect(first.work_number).toBe("OB-1");
    expect(first.status).toBe("submitted");
    expect(first.submitted_at).toBe("2026-12-15T10:00:00.000Z");
    expect(first.updated_at).toBe("2026-12-20T09:00:00.000Z");
    expect(first.created_at).toBe("2026-12-14T08:00:00.000Z");
    expect(first.hours).toBe(8.5);
    expect(first.worker).toEqual({
      id: worker1.id,
      full_name: "Trabalhador 1",
      email: "worker1@example.com",
      external_ref: "EQX-0001",
    });
    expect(first.project).toEqual({
      id: p1.id,
      name: "Obra 1",
      client_id: c1.id,
      client_name: "Cliente 1",
    });

    // Sem obra -> project null; sem entradas -> hours 0.
    const noProject = submittedBody.folhas.find((f: any) => f.id === s3.id);
    expect(noProject.project).toBeNull();
    expect(noProject.hours).toBe(0);

    // external_ref null quando o perfil nao tem associacao.
    const noRef = submittedBody.folhas.find((f: any) => f.id === s4.id);
    expect(noRef.worker.external_ref).toBeNull();
    expect(noRef.hours).toBe(1);

    // status=reviewed: S2 com submitted_at e updated_at distintos e hours arredondado.
    const reviewedRes = await folhasRoute.GET(
      req("/api/v1/folhas?status=reviewed", { key: adminKey, ip: "10.88.0.3" })
    );
    expect(reviewedRes.status).toBe(200);
    const reviewedBody = await jsonOf(reviewedRes);
    expect(reviewedBody.folhas.map((f: any) => f.id)).toEqual([s2.id]);
    expect(reviewedBody.folhas[0].status).toBe("reviewed");
    expect(reviewedBody.folhas[0].submitted_at).toBe("2026-12-16T10:00:00.000Z");
    expect(reviewedBody.folhas[0].updated_at).toBe("2026-12-17T09:00:00.000Z");
    expect(reviewedBody.folhas[0].hours).toBe(8.33);

    // week_start.
    const weekRes = await folhasRoute.GET(
      req("/api/v1/folhas?status=submitted&week_start=2026-12-14", { key: readKey, ip: "10.88.0.4" })
    );
    expect(weekRes.status).toBe(200);
    expect((await jsonOf(weekRes)).folhas.map((f: any) => f.id)).toEqual([s1.id, s3.id]);

    // since: filtra por COALESCE(submitted_at, updated_at, created_at) >= since.
    const sinceRes = await folhasRoute.GET(
      req("/api/v1/folhas?status=submitted&since=2026-12-14T12:00:00.000Z", { key: readKey, ip: "10.88.0.5" })
    );
    expect(sinceRes.status).toBe(200);
    expect((await jsonOf(sinceRes)).folhas.map((f: any) => f.id)).toEqual([s1.id]);

    // limit e offset (limit maximo 200; default seguro).
    const limitRes = await folhasRoute.GET(
      req("/api/v1/folhas?status=submitted&limit=1", { key: readKey, ip: "10.88.0.6" })
    );
    expect((await jsonOf(limitRes)).folhas.map((f: any) => f.id)).toEqual([s1.id]);
    const offsetRes = await folhasRoute.GET(
      req("/api/v1/folhas?status=submitted&limit=2&offset=1", { key: readKey, ip: "10.88.0.7" })
    );
    expect((await jsonOf(offsetRes)).folhas.map((f: any) => f.id)).toEqual([s3.id, s4.id]);
    const bigLimitRes = await folhasRoute.GET(
      req("/api/v1/folhas?status=submitted&limit=999", { key: readKey, ip: "10.88.0.8" })
    );
    expect(bigLimitRes.status).toBe(200);
    expect((await jsonOf(bigLimitRes)).folhas).toHaveLength(3);

    // Validacoes: 400 com code VALIDATION.
    const invalidCases = [
      "/api/v1/folhas?status=invalido",
      "/api/v1/folhas?status=submitted&since=nao-e-data",
      "/api/v1/folhas?status=submitted&week_start=2026-13-40",
      "/api/v1/folhas?status=submitted&week_start=14-12-2026",
      "/api/v1/folhas?status=submitted&limit=0",
      "/api/v1/folhas?status=submitted&limit=abc",
      "/api/v1/folhas?status=submitted&offset=-1",
    ];
    for (let index = 0; index < invalidCases.length; index += 1) {
      const url = invalidCases[index];
      const res = await folhasRoute.GET(req(url, { key: readKey, ip: `10.88.1.${index + 1}` }));
      expect(res.status, url).toBe(400);
      expect((await jsonOf(res)).code, url).toBe("VALIDATION");
    }

    // Detalhe existente mantem campos atuais e passa a expor submitted_at.
    const detailRes = await folhaRoute.GET(
      req(`/api/v1/folhas/${s1.id}`, { key: readKey, ip: "10.88.2.1" }),
      { params: { id: s1.id } }
    );
    expect(detailRes.status).toBe(200);
    const detailBody = await jsonOf(detailRes);
    expect(detailBody.folha.submitted_at).toBe("2026-12-15T10:00:00.000Z");
    expect(detailBody.folha.worker.external_ref).toBe("EQX-0001");
    expect(detailBody.folha.project.client_id).toBe(c1.id);
    expect(detailBody.folha.project.client_name).toBe("Cliente 1");
    expect(detailBody.folha.work_entries).toHaveLength(2);
  });

  // ── 3. Pagina admin /hr/folhas/[id] ─────────────────────────────────────────

  it("pagina /hr/folhas/[id]: renderiza detalhe (admin/RH), 404 e propaga redirect", async () => {
    const worker = await createWorker("1", "EQX-0001");
    const { client, project } = await createClientProject("1");
    const sheet = await backend.createWorkSheet(adminActor, {
      worker_id: worker.id,
      week_start: "2026-12-14",
      week_end: "2026-12-19",
      client: client.name,
      work_number: "OB-1",
      project_id: project.id,
      status: "submitted",
    });
    await backend.upsertWorkEntries(adminActor, sheet.id, [
      {
        day: "monday",
        shift: "morning",
        work_description: "Instalacao de quadro",
        work_type: "new_installation",
        date: "2026-12-14",
        start_time: "08:00",
        end_time: "12:00",
      },
      {
        day: "tuesday",
        shift: "afternoon",
        work_description: "Manutencao preventiva",
        work_type: "preventive_maintenance",
        date: "2026-12-15",
        start_time: "13:00",
        end_time: "17:30",
      },
    ]);

    guardMock.user = { ...adminUser, role: "admin", tokenVersion: 0 };
    const element = await HRSheetDetailPage({ params: { id: sheet.id } });
    const html = renderToStaticMarkup(element);
    expect(guardMock.calls).toBeGreaterThan(0);

    // Cabecalho: trabalhador, semana, horas, estado, empresa/obra.
    expect(html).toContain("Trabalhador 1");
    expect(html).toContain("EQX-0001");
    expect(html).toContain("worker1@example.com");
    expect(html).toContain("14/12/2026");
    expect(html).toContain("19/12/2026");
    expect(html).toContain("8h 30m");
    expect(html).toContain("Submetida");
    expect(html).toContain("Cliente 1");
    expect(html).toContain("Obra 1");
    expect(html).toContain("OB-1");

    // Entradas: dia, turno, horario, descricao, obra.
    expect(html).toContain("2ª Feira");
    expect(html).toContain("3ª Feira");
    expect(html).toContain("Manhã");
    expect(html).toContain("Tarde");
    expect(html).toContain("08:00 - 12:00");
    expect(html).toContain("13:00 - 17:30");
    expect(html).toContain("Instalacao de quadro");
    expect(html).toContain("Manutencao preventiva");
    expect(html).toContain("Nova Instalação");

    // Link para a ficha do trabalhador; sem acoes novas de edicao/validacao.
    expect(html).toContain(`/hr/users/${worker.id}`);
    expect(html).toContain("Ver ficha do trabalhador");
    expect(html).not.toContain("Validar");
    expect(html).not.toContain("Guardar");

    // RH tambem pode ver; estado validado aparece como "Validada".
    guardMock.user = { ...adminUser, id: randomUUID(), role: "hr", tokenVersion: 0 };
    await backend.validateWorkSheet(adminActor, sheet.id);
    const hrHtml = renderToStaticMarkup(await HRSheetDetailPage({ params: { id: sheet.id } }));
    expect(hrHtml).toContain("Validada");

    // Folha inexistente (UUID valido e id invalido) -> notFound.
    for (const missingId of [randomUUID(), "nao-e-um-uuid"]) {
      let thrown: unknown;
      try {
        await HRSheetDetailPage({ params: { id: missingId } });
      } catch (error) {
        thrown = error;
      }
      expect((thrown as { digest?: string } | undefined)?.digest, missingId).toBe("NEXT_NOT_FOUND");
    }

    // Erro de guarda (ex.: redirect de worker/sem sessao) nao e apanhado pela pagina.
    guardMock.error = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;replace;/worker/dashboard;307;",
    });
    let guardError: unknown;
    try {
      await HRSheetDetailPage({ params: { id: sheet.id } });
    } catch (error) {
      guardError = error;
    }
    expect((guardError as { digest?: string } | undefined)?.digest).toContain("/worker/dashboard");
  });
});
