/**
 * v10.7 - migração 0003 (backfill de email_verified_at), scripts de
 * create-admin (política de password) e limpeza de auditoria.
 *
 * Requer TEST_DATABASE_URL (BD descartável; nome com "test" ou
 * ALLOW_DESTRUCTIVE_DB_TESTS=1). Nunca apontar para produção/eqx_hr.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, copyFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { createDatabase, type DatabaseConnection } from "@/lib/db";
import { closeDb } from "@/lib/db";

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

describeDb("v10.7: migração 0003, create-admin e limpeza de auditoria", () => {
  let conn: DatabaseConnection;
  const repoRoot = process.cwd();

  beforeAll(async () => {
    conn = createDatabase(TEST_DATABASE_URL!, { max: 4, applicationName: "ledger-v107-scripts-test" });
    await conn.pool.query("DROP SCHEMA IF EXISTS drizzle CASCADE");
    await conn.pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await conn.pool.query("CREATE SCHEMA public");
    await migrate(conn.db, { migrationsFolder: path.resolve(repoRoot, "drizzle") });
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
  });

  it("migração 0003 faz backfill das contas existentes e deixa contas novas não verificadas", async () => {
    const migDb = "ledger_v107_mig_test";
    const migUrl = urlForDatabase(TEST_DATABASE_URL!, migDb);
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "ledger-v107-mig-"));
    const partialDir = path.join(tmpRoot, "drizzle");
    await mkdir(path.join(partialDir, "meta"), { recursive: true });

    // Apenas as migrações 0000..0002, como numa instalação v10.6.
    const before = path.resolve(repoRoot, "drizzle");
    for (const file of [
      "0000_init_local.sql",
      "0001_triggers.sql",
      "0002_email_automation_settings.sql",
    ]) {
      await copyFile(path.join(before, file), path.join(partialDir, file));
    }
    const journal = JSON.parse(
      await (await import("node:fs/promises")).readFile(path.join(before, "meta", "_journal.json"), "utf8")
    ) as { entries: unknown[] };
    await writeFile(
      path.join(partialDir, "meta", "_journal.json"),
      JSON.stringify({ ...journal, entries: journal.entries.slice(0, 3) }, null, 2)
    );

    await conn.pool.query(`DROP DATABASE IF EXISTS ${migDb} WITH (FORCE)`);
    await conn.pool.query(`CREATE DATABASE ${migDb}`);
    const migConn = createDatabase(migUrl, { max: 2, applicationName: "ledger-v107-mig-test" });
    try {
      await migrate(migConn.db, { migrationsFolder: partialDir });
      const legacy = await migConn.pool.query(
        `INSERT INTO users (email, password_hash, created_at, updated_at)
         VALUES ('legacy@example.com', 'hash', now() - interval '10 days', now() - interval '5 days')
         RETURNING id, created_at, updated_at`
      );
      const legacyId = legacy.rows[0].id;
      const legacyUpdatedAt = new Date(legacy.rows[0].updated_at).getTime();

      // Aplica a 0003 (já com o backfill).
      await migrate(migConn.db, { migrationsFolder: before });
      const migrated = await migConn.pool.query(
        `SELECT email_verified_at, created_at, updated_at FROM users WHERE id = $1`,
        [legacyId]
      );
      expect(migrated.rows[0].email_verified_at).toBeInstanceOf(Date);
      expect(new Date(migrated.rows[0].email_verified_at).getTime()).toBe(
        new Date(migrated.rows[0].created_at).getTime()
      );
      // v10.13: o backfill da 0003 não pode alterar users.updated_at.
      expect(new Date(migrated.rows[0].updated_at).getTime()).toBe(legacyUpdatedAt);

      // Conta criada depois da migração começa não verificada.
      const fresh = await migConn.pool.query(
        `INSERT INTO users (email, password_hash) VALUES ('fresh@example.com', 'hash') RETURNING email_verified_at`
      );
      expect(fresh.rows[0].email_verified_at).toBeNull();

      const tables = await migConn.pool.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`
      );
      const names = tables.rows.map((row) => row.table_name);
      expect(names).toEqual(
        expect.arrayContaining([
          "audit_log",
          "email_log",
          "email_verification_tokens",
          "user_sessions",
        ])
      );
    } finally {
      await migConn.close();
      await conn.pool.query(`DROP DATABASE IF EXISTS ${migDb} WITH (FORCE)`);
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it("create-admin aplica a política de password e marca o admin como verificado", async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DATABASE_URL! };
    const runAdmin = (args: string[]) =>
      execFileSync(process.execPath, ["scripts/create-admin.mjs", ...args], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
        stdio: "pipe",
      });

    // Password fraca -> rejeitada, nada criado.
    let weakFailed = false;
    try {
      runAdmin(["--email", "script-admin@example.com", "--password", "curta"]);
    } catch (error) {
      weakFailed = true;
      const stderr = String((error as { stderr?: string }).stderr || "");
      expect(stderr).toMatch(/pelo menos 10/);
    }
    expect(weakFailed).toBe(true);
    expect(
      (await conn.pool.query("SELECT 1 FROM users WHERE email = 'script-admin@example.com'")).rowCount
    ).toBe(0);

    // Password válida -> criado, verificado e com role pedido.
    const output = runAdmin([
      "--email",
      "script-admin@example.com",
      "--password",
      "ScriptAdmin123!",
      "--role",
      "admin",
      "--name",
      "Script Admin",
    ]);
    expect(output).toContain("criado");
    const row = (
      await conn.pool.query(
        `SELECT u.email_verified_at, p.role, p.full_name
           FROM users u JOIN profiles p ON p.id = u.id
          WHERE u.email = 'script-admin@example.com'`
      )
    ).rows[0];
    expect(row.email_verified_at).toBeInstanceOf(Date);
    expect(row.role).toBe("admin");
    expect(row.full_name).toBe("Script Admin");

    // Idempotente: correr sem --reset-password não reescreve a password.
    const hashBefore = (
      await conn.pool.query("SELECT password_hash FROM users WHERE email = 'script-admin@example.com'")
    ).rows[0].password_hash;
    const second = runAdmin(["--email", "script-admin@example.com"]);
    expect(second).toContain("já existia");
    const hashAfter = (
      await conn.pool.query("SELECT password_hash FROM users WHERE email = 'script-admin@example.com'")
    ).rows[0].password_hash;
    expect(hashAfter).toBe(hashBefore);
  });

  it("prune-audit-log simula por omissão e só apaga com --confirm", async () => {
    await conn.pool.query(
      `INSERT INTO audit_log (action, created_at) VALUES
        ('old.event', now() - interval '400 days'),
        ('recent.event', now() - interval '10 days')`
    );
    const env = { ...process.env, DATABASE_URL: TEST_DATABASE_URL! };
    const runPrune = (args: string[]) =>
      execFileSync(process.execPath, ["scripts/prune-audit-log.mjs", ...args], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
        stdio: "pipe",
      });

    const dry = runPrune(["--days", "365"]);
    expect(dry).toContain("1 registo");
    expect(dry).toContain("Simulação");
    expect((await conn.pool.query("SELECT count(*)::int AS n FROM audit_log")).rows[0].n).toBe(2);

    const applied = runPrune(["--days", "365", "--confirm"]);
    expect(applied).toContain("Apagados: audit_log=1");
    const remaining = await conn.pool.query("SELECT action FROM audit_log");
    expect(remaining.rows.map((r) => r.action)).toEqual(["recent.event"]);

    expect(() => runPrune(["--days", "0", "--confirm"])).toThrow();
  });

  it("prune-audit-log --all limpa email_log, sessões e tokens antigos e preserva recentes", async () => {
    const env = { ...process.env, DATABASE_URL: TEST_DATABASE_URL! };
    const runPrune = (args: string[]) =>
      execFileSync(process.execPath, ["scripts/prune-audit-log.mjs", ...args], {
        cwd: repoRoot,
        env,
        encoding: "utf8",
        stdio: "pipe",
      });

    const user = (
      await conn.pool.query<{ id: string }>(
        `INSERT INTO users (email, password_hash, created_at) VALUES ('prune@example.com', 'hash', now()) RETURNING id`
      )
    ).rows[0].id;
    await conn.pool.query(
      `INSERT INTO audit_log (action, created_at) VALUES
        ('old.event', now() - interval '400 days'),
        ('recent.event', now() - interval '10 days')`
    );
    await conn.pool.query(
      `INSERT INTO email_log (type, recipient, subject, status, provider, created_at) VALUES
        ('invite', 'old@example.com', 'old', 'sent', 'json', now() - interval '400 days'),
        ('invite', 'recent@example.com', 'recent', 'sent', 'json', now() - interval '10 days')`
    );
    await conn.pool.query(
      `INSERT INTO user_sessions (user_id, expires_at, revoked_at) VALUES
        ($1, now() - interval '40 days', NULL),
        ($1, now() - interval '5 days', NULL),
        ($1, now() + interval '5 days', NULL),
        ($1, now() + interval '5 days', now() - interval '40 days')`,
      [user]
    );
    await conn.pool.query(
      `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at, used_at) VALUES
        ($1, 'reset-old-expired', now() - interval '40 days', NULL),
        ($1, 'reset-old-used', now() + interval '1 day', now() - interval '40 days'),
        ($1, 'reset-active', now() + interval '1 day', NULL)`,
      [user]
    );
    await conn.pool.query(
      `INSERT INTO email_verification_tokens (user_id, email, token_hash, expires_at, used_at) VALUES
        ($1, 'prune@example.com', 'verify-old', now() - interval '40 days', NULL),
        ($1, 'prune@example.com', 'verify-active', now() + interval '1 day', NULL)`,
      [user]
    );
    await conn.pool.query(
      `INSERT INTO invite_tokens (email, full_name, token, expires_at, used_at) VALUES
        ('old@example.com', 'Old', 'invite-old', now() - interval '40 days', NULL),
        ('new@example.com', 'New', 'invite-active', now() + interval '1 day', NULL)`
    );

    const dry = runPrune(["--all", "--days", "365"]);
    expect(dry).toContain("Simulação");
    expect(dry).toContain("audit_log com mais de 365 dias: 1 registo");
    expect(dry).toContain("email_log com mais de 365 dias: 1 registo");
    expect(dry).toContain("user_sessions expiradas/revogadas ha mais de 30 dias: 2 registo");
    expect(dry).toContain("tokens expirados/usados ha mais de 30 dias: 4 registo");
    // Nada foi apagado na simulação.
    expect((await conn.pool.query("SELECT count(*)::int AS n FROM email_log")).rows[0].n).toBe(2);
    expect((await conn.pool.query("SELECT count(*)::int AS n FROM user_sessions")).rows[0].n).toBe(4);

    const applied = runPrune(["--all", "--days", "365", "--confirm"]);
    expect(applied).toContain("Apagados: audit_log=1");
    expect(applied).toContain("email_log=1");
    expect(applied).toContain("user_sessions=2");
    expect(applied).toContain("tokens=4");

    expect((await conn.pool.query("SELECT action FROM audit_log")).rows.map((r) => r.action)).toEqual([
      "recent.event",
    ]);
    expect((await conn.pool.query("SELECT recipient FROM email_log")).rows.map((r) => r.recipient)).toEqual([
      "recent@example.com",
    ]);
    expect((await conn.pool.query("SELECT count(*)::int AS n FROM user_sessions")).rows[0].n).toBe(2);
    expect((await conn.pool.query("SELECT token_hash FROM password_reset_tokens")).rows[0].token_hash).toBe(
      "reset-active"
    );
    expect((await conn.pool.query("SELECT token_hash FROM email_verification_tokens")).rows[0].token_hash).toBe(
      "verify-active"
    );
    expect((await conn.pool.query("SELECT token FROM invite_tokens")).rows[0].token).toBe("invite-active");

    // Carencia configurável: com 0 dias, expiradas há 5 dias também saem.
    const graceZero = runPrune([
      "--include-sessions",
      "--session-grace-days",
      "0",
      "--confirm",
    ]);
    expect(graceZero).toContain("user_sessions=1");
  });
});
