/**
 * v10.10 - API REST admin de clientes e obras (lado Ledger).
 *
 * Cobre CRUD, permissoes (chave admin/read/ausente), validacoes, unicidade de
 * cliente, 404/409, guardas de eliminacao (sem orfaos nem perda de historico),
 * listagens com contagens/pesquisa/ordenacao, auditoria sem tokens e o ramo
 * cloud legado (501 nos endpoints administrativos novos).
 *
 * Requer TEST_DATABASE_URL (BD descartavel; o nome tem de conter "test" ou
 * ALLOW_DESTRUCTIVE_DB_TESTS=1). Nunca apontar para producao/eqx_hr.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, createDatabase, type Database, type DatabaseConnection } from "@/lib/db";
import { auditLog, clients, projects, workerProjects } from "@/lib/db/schema";
import { createLocalBackend } from "@/lib/backend/local";
import type { Backend } from "@/lib/backend/types";
import { SYSTEM_ACTOR, type Actor } from "@/lib/backend/authz";
import { resetRateLimits } from "@/lib/rate-limit";
import * as clientesRoute from "@/app/api/v1/clientes/route";
import * as clienteRoute from "@/app/api/v1/clientes/[id]/route";
import * as obrasRoute from "@/app/api/v1/obras/route";
import * as obraRoute from "@/app/api/v1/obras/[id]/route";

// O ramo cloud legado e testado sem Supabase real: autenticacao simulada.
vi.mock("@/lib/supabase/api-auth", () => ({
  authenticateApiKey: async (request: Request) => {
    const header = request.headers.get("authorization") ?? "";
    if (!header.startsWith("Bearer ")) return null;
    return { role: "admin" };
  },
  canWrite: (role: string) => role === "admin",
  RATE_LIMITED: -32029,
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describeDb("v10.10: API admin de clientes e obras", () => {
  let conn: DatabaseConnection;
  let db: Database;
  let backend: Backend;
  let adminKey: string;
  let readKey: string;
  let adminKeyId: string;
  let adminUserId: string;
  let adminActor: Extract<Actor, { kind: "user" }>;
  let ipSeq = 0;

  beforeAll(async () => {
    conn = createDatabase(TEST_DATABASE_URL!, { max: 8, applicationName: "ledger-v110-catalogo-test" });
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
    ipSeq = 0;

    const createdAdmin = await backend.createUser(SYSTEM_ACTOR, {
      email: "admin@example.com",
      full_name: "Admin Teste",
      role: "admin",
      password: "AdminPass123!",
    });
    adminUserId = createdAdmin.user.id;
    adminActor = {
      kind: "user",
      userId: createdAdmin.user.id,
      role: "admin",
      email: createdAdmin.user.email,
      fullName: createdAdmin.profile.full_name,
    };
    const createdAdminKey = await backend.createApiKey(adminActor, {
      client_name: "DSH Colaboradores",
      role: "admin",
    });
    adminKey = createdAdminKey.key;
    adminKeyId = createdAdminKey.record.id;
    const createdReadKey = await backend.createApiKey(adminActor, {
      client_name: "DSH Leitura",
      role: "read",
    });
    readKey = createdReadKey.key;
  });

  // ── Helpers ────────────────────────────────────────────────────────────────

  function nextIp(): string {
    ipSeq += 1;
    return `10.110.${Math.floor(ipSeq / 250) % 250}.${(ipSeq % 250) + 1}`;
  }

  function req(
    method: string,
    url: string,
    options: { key?: string; body?: unknown; rawBody?: string; ip?: string } = {}
  ): Request {
    const headers = new Headers();
    if (options.key) headers.set("authorization", `Bearer ${options.key}`);
    if (options.body !== undefined || options.rawBody !== undefined) {
      headers.set("content-type", "application/json");
    }
    headers.set("x-forwarded-for", options.ip ?? nextIp());
    return new Request(url.startsWith("http") ? url : `http://localhost:3000${url}`, {
      method,
      headers,
      body:
        options.rawBody !== undefined
          ? options.rawBody
          : options.body !== undefined
            ? JSON.stringify(options.body)
            : undefined,
    });
  }

  async function jsonOf(res: Response): Promise<any> {
    return res.json();
  }

  async function auditFor(action: string, entityId?: string) {
    const condition = entityId
      ? and(eq(auditLog.action, action), eq(auditLog.entityId, entityId))
      : eq(auditLog.action, action);
    return db.select().from(auditLog).where(condition);
  }

  async function apiCreateCliente(body: Record<string, unknown>) {
    return clientesRoute.POST(req("POST", "/api/v1/clientes", { key: adminKey, body }));
  }

  async function apiCreateObra(body: Record<string, unknown>) {
    return obrasRoute.POST(req("POST", "/api/v1/obras", { key: adminKey, body }));
  }

  async function createWorker(): Promise<{ id: string; actor: Extract<Actor, { kind: "user" }> }> {
    const created = await backend.createUser(SYSTEM_ACTOR, {
      email: "worker1@example.com",
      full_name: "Trabalhador 1",
      role: "worker",
      password: "WorkerPass123!",
      external_ref: "EQX-110-1",
    });
    return {
      id: created.user.id,
      actor: {
        kind: "user",
        userId: created.user.id,
        role: "worker",
        email: created.user.email,
        fullName: created.profile.full_name,
      },
    };
  }

  async function createSheet(
    workerId: string,
    projectId: string,
    clientName: string,
    weekStart: string
  ) {
    const weekEnd = new Date(`${weekStart}T00:00:00Z`);
    weekEnd.setUTCDate(weekEnd.getUTCDate() + 5);
    return backend.createWorkSheet(adminActor, {
      worker_id: workerId,
      week_start: weekStart,
      week_end: weekEnd.toISOString().slice(0, 10),
      client: clientName,
      work_number: "OB",
      project_id: projectId,
    });
  }

  // ── 1. Autenticacao e permissoes ────────────────────────────────────────────

  it("auth: 401 sem chave/invalida, 403 com chave read, erros {error,code} e no-store", async () => {
    // Leitura sem chave.
    const noKeyClientes = await clientesRoute.GET(req("GET", "/api/v1/clientes"));
    expect(noKeyClientes.status).toBe(401);
    expect(await jsonOf(noKeyClientes)).toEqual({ error: "Não autorizado.", code: "UNAUTHENTICATED" });
    expect(noKeyClientes.headers.get("cache-control")).toBe("no-store");

    const noKeyObras = await obrasRoute.GET(req("GET", "/api/v1/obras"));
    expect(noKeyObras.status).toBe(401);
    expect(await jsonOf(noKeyObras)).toEqual({ error: "Não autorizado.", code: "UNAUTHENTICATED" });
    expect(noKeyObras.headers.get("cache-control")).toBe("no-store");

    // Chave invalida.
    expect((await clientesRoute.GET(req("GET", "/api/v1/clientes", { key: "ldg_invalida" }))).status).toBe(401);
    expect((await obrasRoute.GET(req("GET", "/api/v1/obras", { key: "ldg_invalida" }))).status).toBe(401);

    // Chave read pode ler (listas vazias) e recebe 200 com ok=true.
    const readClientes = await clientesRoute.GET(req("GET", "/api/v1/clientes", { key: readKey }));
    expect(readClientes.status).toBe(200);
    expect(await jsonOf(readClientes)).toEqual({ ok: true, clientes: [] });
    expect(readClientes.headers.get("cache-control")).toBe("no-store");

    const readObras = await obrasRoute.GET(req("GET", "/api/v1/obras", { key: readKey }));
    expect(readObras.status).toBe(200);
    expect(await jsonOf(readObras)).toEqual({ ok: true, obras: [] });

    const writeCases: { label: string; call: () => Promise<Response> }[] = [
      {
        label: "POST clientes",
        call: () => clientesRoute.POST(req("POST", "/api/v1/clientes", { key: readKey, body: { name: "X" } })),
      },
      {
        label: "POST obras",
        call: () =>
          obrasRoute.POST(
            req("POST", "/api/v1/obras", {
              key: readKey,
              body: { name: "Obra X", client_id: randomUUID() },
            })
          ),
      },
      {
        label: "PATCH cliente",
        call: () =>
          clienteRoute.PATCH(
            req("PATCH", `/api/v1/clientes/${randomUUID()}`, { key: readKey, body: { name: "X" } }),
            { params: { id: randomUUID() } }
          ),
      },
      {
        label: "DELETE cliente",
        call: () =>
          clienteRoute.DELETE(
            req("DELETE", `/api/v1/clientes/${randomUUID()}`, { key: readKey }),
            { params: { id: randomUUID() } }
          ),
      },
      {
        label: "PATCH obra",
        call: () =>
          obraRoute.PATCH(
            req("PATCH", `/api/v1/obras/${randomUUID()}`, { key: readKey, body: { name: "X" } }),
            { params: { id: randomUUID() } }
          ),
      },
      {
        label: "DELETE obra",
        call: () =>
          obraRoute.DELETE(
            req("DELETE", `/api/v1/obras/${randomUUID()}`, { key: readKey }),
            { params: { id: randomUUID() } }
          ),
      },
    ];
    for (const c of writeCases) {
      const res = await c.call();
      expect(res.status, c.label).toBe(403);
      expect(await jsonOf(res), c.label).toMatchObject({ code: "FORBIDDEN" });
      expect(res.headers.get("cache-control"), c.label).toBe("no-store");
    }

    // Sem chave em escritas -> 401.
    const noKeyPost = await clientesRoute.POST(req("POST", "/api/v1/clientes", { body: { name: "X" } }));
    expect(noKeyPost.status).toBe(401);
    expect(await jsonOf(noKeyPost)).toMatchObject({ code: "UNAUTHENTICATED" });

    // Chave read nao e exposta em respostas nem em auditoria.
    const serializedAudit = JSON.stringify(await db.select().from(auditLog));
    expect(serializedAudit).not.toContain(readKey);
    expect(serializedAudit).not.toContain(adminKey);
  });

  // ── 2. Clientes: CRUD, validacoes, unicidade e auditoria ────────────────────

  it("clientes: POST/PATCH/DELETE com validacoes, nome unico, 404/409 e auditoria", async () => {
    // Validacoes de criacao.
    const invalidBodies: { label: string; body: unknown }[] = [
      { label: "sem name", body: {} },
      { label: "name vazio", body: { name: "   " } },
      { label: "name nao string", body: { name: 123 } },
      { label: "name longo", body: { name: "x".repeat(201) } },
      { label: "logo javascript", body: { name: "Cliente X", logo_url: "javascript:alert(1)" } },
      { label: "logo data", body: { name: "Cliente X", logo_url: "data:image/png;base64,AAAA" } },
      { label: "logo protocol-relative", body: { name: "Cliente X", logo_url: "//evil.example/logo.png" } },
      { label: "logo ftp", body: { name: "Cliente X", logo_url: "ftp://example.com/logo.png" } },
      { label: "logo com espacos", body: { name: "Cliente X", logo_url: "https://example.com/a b.png" } },
      { label: "logo longo", body: { name: "Cliente X", logo_url: `https://example.com/${"a".repeat(2040)}` } },
    ];
    for (const item of invalidBodies) {
      const res = await clientesRoute.POST(req("POST", "/api/v1/clientes", { key: adminKey, body: item.body }));
      expect(res.status, item.label).toBe(400);
      expect(await jsonOf(res), item.label).toMatchObject({ code: "VALIDATION" });
      expect(res.headers.get("cache-control"), item.label).toBe("no-store");
    }
    const badJson = await clientesRoute.POST(
      req("POST", "/api/v1/clientes", { key: adminKey, rawBody: "{nao-e-json" })
    );
    expect(badJson.status).toBe(400);
    expect(await jsonOf(badJson)).toMatchObject({ code: "VALIDATION" });
    const arrayBody = await clientesRoute.POST(
      req("POST", "/api/v1/clientes", { key: adminKey, body: ["Cliente"] })
    );
    expect(arrayBody.status).toBe(400);
    expect((await db.select().from(clients))).toHaveLength(0);

    // Criacao valida (nome com espacos nas pontas e campo desconhecido ignorado).
    const created = await apiCreateCliente({
      name: "  Cliente Um  ",
      logo_url: "https://example.com/logo.png",
      ignorado: true,
    });
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    const createdBody = await jsonOf(created);
    expect(createdBody.ok).toBe(true);
    expect(Object.keys(createdBody.cliente).sort()).toEqual(
      ["created_at", "id", "logo_url", "name", "projects_count", "updated_at"].sort()
    );
    expect(createdBody.cliente).toMatchObject({
      name: "Cliente Um",
      logo_url: "https://example.com/logo.png",
      projects_count: 0,
    });
    expect(createdBody.cliente.id).toMatch(UUID_RE);
    expect(Date.parse(createdBody.cliente.created_at)).not.toBeNaN();
    expect(Date.parse(createdBody.cliente.updated_at)).not.toBeNaN();
    expect(createdBody.cliente).not.toHaveProperty("ignorado");
    expect(JSON.stringify(createdBody)).not.toContain(adminKey);
    const clientId = createdBody.cliente.id as string;

    // Auditoria da criacao.
    const createAudit = await auditFor("client.create", clientId);
    expect(createAudit).toHaveLength(1);
    expect(createAudit[0]).toMatchObject({
      actorType: "apiKey",
      actorId: adminKeyId,
      actorRole: "admin",
      entityType: "client",
      entityId: clientId,
    });
    expect(createAudit[0].details).toEqual({
      name: "Cliente Um",
      logo_url: "https://example.com/logo.png",
    });
    expect(JSON.stringify(createAudit[0])).not.toContain(adminKey);

    // Logo relativo, vazio e null.
    const relative = await apiCreateCliente({ name: "Cliente Relativo", logo_url: "/api/storage/branding/logo.png" });
    expect(relative.status).toBe(201);
    expect((await jsonOf(relative)).cliente.logo_url).toBe("/api/storage/branding/logo.png");
    const emptyLogo = await apiCreateCliente({ name: "Cliente Sem Logo", logo_url: "" });
    expect(emptyLogo.status).toBe(201);
    expect((await jsonOf(emptyLogo)).cliente.logo_url).toBeNull();
    const nullLogo = await apiCreateCliente({ name: "Cliente Null Logo", logo_url: null });
    expect(nullLogo.status).toBe(201);
    const nullLogoBody = await jsonOf(nullLogo);
    expect(nullLogoBody.cliente.logo_url).toBeNull();

    // Nome duplicado (sem distinguir maiusculas/espacos) -> 409, sem nova linha nem auditoria.
    const createAuditBefore = await auditFor("client.create");
    const duplicate = await apiCreateCliente({ name: " cliente um " });
    expect(duplicate.status).toBe(409);
    expect(duplicate.headers.get("cache-control")).toBe("no-store");
    const duplicateBody = await jsonOf(duplicate);
    expect(duplicateBody.code).toBe("CONFLICT");
    expect(duplicateBody.error).toContain("Já existe um cliente");
    expect(await auditFor("client.create")).toHaveLength(createAuditBefore.length);
    expect((await db.select().from(clients)).filter((c) => c.name.toLowerCase() === "cliente um")).toHaveLength(1);

    // PATCH: nome + logo.
    const patched = await clienteRoute.PATCH(
      req("PATCH", `/api/v1/clientes/${clientId}`, {
        key: adminKey,
        body: { name: "Cliente Um Editado", logo_url: "/api/storage/branding/novo.png" },
      }),
      { params: { id: clientId } }
    );
    expect(patched.status).toBe(200);
    expect(patched.headers.get("cache-control")).toBe("no-store");
    const patchedBody = await jsonOf(patched);
    expect(patchedBody.ok).toBe(true);
    expect(patchedBody.cliente).toMatchObject({
      id: clientId,
      name: "Cliente Um Editado",
      logo_url: "/api/storage/branding/novo.png",
      projects_count: 0,
    });
    expect(patchedBody.cliente.created_at).toBe(createdBody.cliente.created_at);
    const updateAudit = await auditFor("client.update", clientId);
    expect(updateAudit).toHaveLength(1);
    expect(updateAudit[0].details).toEqual({
      before: { name: "Cliente Um", logo_url: "https://example.com/logo.png" },
      after: { name: "Cliente Um Editado", logo_url: "/api/storage/branding/novo.png" },
    });

    // PATCH parcial: limpar logo mantem nome; alterar nome mantem logo.
    const clearLogo = await clienteRoute.PATCH(
      req("PATCH", `/api/v1/clientes/${clientId}`, { key: adminKey, body: { logo_url: null } }),
      { params: { id: clientId } }
    );
    expect(clearLogo.status).toBe(200);
    expect((await jsonOf(clearLogo)).cliente).toMatchObject({
      name: "Cliente Um Editado",
      logo_url: null,
      projects_count: 0,
    });

    // Conflito de nome no PATCH -> 409; nao altera o registo.
    const renameConflict = await clienteRoute.PATCH(
      req("PATCH", `/api/v1/clientes/${clientId}`, {
        key: adminKey,
        body: { name: "cliente relativo" },
      }),
      { params: { id: clientId } }
    );
    expect(renameConflict.status).toBe(409);
    expect((await jsonOf(renameConflict)).code).toBe("CONFLICT");
    expect((await db.select().from(clients).where(eq(clients.id, clientId)))[0].name).toBe("Cliente Um Editado");

    // PATCH vazio/desconhecido/invalido -> 400.
    for (const body of [{}, { foo: "bar" }, { name: "   " }, { logo_url: "javascript:alert(1)" }]) {
      const res = await clienteRoute.PATCH(
        req("PATCH", `/api/v1/clientes/${clientId}`, { key: adminKey, body }),
        { params: { id: clientId } }
      );
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await jsonOf(res)).code).toBe("VALIDATION");
    }

    // PATCH 404 (UUID inexistente) e 400 (id invalido).
    const missingId = randomUUID();
    const patchMissing = await clienteRoute.PATCH(
      req("PATCH", `/api/v1/clientes/${missingId}`, { key: adminKey, body: { name: "Nada" } }),
      { params: { id: missingId } }
    );
    expect(patchMissing.status).toBe(404);
    expect((await jsonOf(patchMissing)).code).toBe("NOT_FOUND");
    const patchBadId = await clienteRoute.PATCH(
      req("PATCH", "/api/v1/clientes/nao-e-uuid", { key: adminKey, body: { name: "Nada" } }),
      { params: { id: "nao-e-uuid" } }
    );
    expect(patchBadId.status).toBe(400);
    expect((await jsonOf(patchBadId)).code).toBe("VALIDATION");

    // DELETE de cliente sem obras -> 200, auditoria e 404 na repeticao.
    const deleteId = nullLogoBody.cliente.id as string;
    const deleted = await clienteRoute.DELETE(
      req("DELETE", `/api/v1/clientes/${deleteId}`, { key: adminKey }),
      { params: { id: deleteId } }
    );
    expect(deleted.status).toBe(200);
    expect(deleted.headers.get("cache-control")).toBe("no-store");
    expect(await jsonOf(deleted)).toEqual({ ok: true });
    const deleteAudit = await auditFor("client.delete", deleteId);
    expect(deleteAudit).toHaveLength(1);
    expect(deleteAudit[0].details).toEqual({ name: "Cliente Null Logo" });
    expect(await db.select().from(clients).where(eq(clients.id, deleteId))).toHaveLength(0);
    const deleteAgain = await clienteRoute.DELETE(
      req("DELETE", `/api/v1/clientes/${deleteId}`, { key: adminKey }),
      { params: { id: deleteId } }
    );
    expect(deleteAgain.status).toBe(404);
    expect((await jsonOf(deleteAgain)).code).toBe("NOT_FOUND");
    const deleteBadId = await clienteRoute.DELETE(
      req("DELETE", "/api/v1/clientes/nao-e-uuid", { key: adminKey }),
      { params: { id: "nao-e-uuid" } }
    );
    expect(deleteBadId.status).toBe(400);
  });

  // ── 3. Clientes: lista com contagens, pesquisa e ordenacao ──────────────────

  it("clientes GET: projetos_count, q sem acentos, sort/order e validacoes", async () => {
    const alfa = (await jsonOf(await apiCreateCliente({ name: "Alfa", logo_url: "https://example.com/a.png" }))).cliente;
    const beta = (await jsonOf(await apiCreateCliente({ name: "Beta Construção" }))).cliente;
    const aguas = (await jsonOf(await apiCreateCliente({ name: "Águas do Norte" }))).cliente;

    // Obras para contar: Alfa com 2, Beta com 1, Aguas com 0.
    await backend.createProject(adminActor, { name: "Obra A1", client_id: alfa.id });
    await backend.createProject(adminActor, { name: "Obra A2", client_id: alfa.id });
    await backend.createProject(adminActor, { name: "Obra B1", client_id: beta.id });

    // Datas de criacao controladas para testar sort=created_at.
    await conn.pool.query(`UPDATE clients SET created_at = $2 WHERE id = $1`, [alfa.id, "2026-01-01T10:00:00Z"]);
    await conn.pool.query(`UPDATE clients SET created_at = $2 WHERE id = $1`, [beta.id, "2026-01-03T10:00:00Z"]);
    await conn.pool.query(`UPDATE clients SET created_at = $2 WHERE id = $1`, [aguas.id, "2026-01-02T10:00:00Z"]);

    const list = await clientesRoute.GET(req("GET", "/api/v1/clientes", { key: readKey }));
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("no-store");
    const listBody = await jsonOf(list);
    expect(listBody.ok).toBe(true);
    expect(Object.keys(listBody.clientes[0]).sort()).toEqual(
      ["created_at", "id", "logo_url", "name", "projects_count", "updated_at"].sort()
    );
    // Ordenacao por omissao: nome (pt), igual ao contrato anterior.
    const expectedByName = ["Alfa", "Beta Construção", "Águas do Norte"].sort((a, b) =>
      a.localeCompare(b, "pt")
    );
    expect(listBody.clientes.map((c: any) => c.name)).toEqual(expectedByName);
    const byName = new Map<string, any>(listBody.clientes.map((c: any) => [c.name, c]));
    expect(byName.get("Alfa").projects_count).toBe(2);
    expect(byName.get("Beta Construção").projects_count).toBe(1);
    expect(byName.get("Águas do Norte").projects_count).toBe(0);
    expect(byName.get("Alfa").logo_url).toBe("https://example.com/a.png");
    expect(byName.get("Beta Construção").logo_url).toBeNull();

    const desc = await clientesRoute.GET(
      req("GET", "/api/v1/clientes?sort=name&order=desc", { key: readKey })
    );
    expect(desc.status).toBe(200);
    expect((await jsonOf(desc)).clientes.map((c: any) => c.name)).toEqual([...expectedByName].reverse());

    const byCreatedDesc = await clientesRoute.GET(
      req("GET", "/api/v1/clientes?sort=created_at&order=desc", { key: readKey })
    );
    expect(byCreatedDesc.status).toBe(200);
    expect((await jsonOf(byCreatedDesc)).clientes.map((c: any) => c.name)).toEqual([
      "Beta Construção",
      "Águas do Norte",
      "Alfa",
    ]);

    // Pesquisa sem distinguir acentos/maiusculas.
    const qAlfa = await clientesRoute.GET(
      req("GET", "/api/v1/clientes?q=ALFA", { key: readKey })
    );
    expect(qAlfa.status).toBe(200);
    expect((await jsonOf(qAlfa)).clientes.map((c: any) => c.name)).toEqual(["Alfa"]);

    const qAguas = await clientesRoute.GET(
      req("GET", "/api/v1/clientes?q=aguas", { key: readKey })
    );
    expect(qAguas.status).toBe(200);
    expect((await jsonOf(qAguas)).clientes.map((c: any) => c.name)).toEqual(["Águas do Norte"]);

    const qAccent = await clientesRoute.GET(
      req("GET", "/api/v1/clientes?q=construcao", { key: readKey })
    );
    expect(qAccent.status).toBe(200);
    expect((await jsonOf(qAccent)).clientes.map((c: any) => c.name)).toEqual(["Beta Construção"]);

    const qNone = await clientesRoute.GET(
      req("GET", "/api/v1/clientes?q=inexistente", { key: readKey })
    );
    expect((await jsonOf(qNone)).clientes).toEqual([]);

    // Parametros invalidos -> 400 VALIDATION.
    const invalidQueries = [
      "/api/v1/clientes?sort=invalido",
      "/api/v1/clientes?order=up",
      `/api/v1/clientes?q=${"a".repeat(201)}`,
    ];
    for (const url of invalidQueries) {
      const res = await clientesRoute.GET(req("GET", url, { key: readKey }));
      expect(res.status, url).toBe(400);
      expect((await jsonOf(res)).code, url).toBe("VALIDATION");
    }
  });

  // ── 4. Obras: CRUD, validacoes e auditoria ──────────────────────────────────

  it("obras: POST/PATCH/DELETE com cliente obrigatorio, validacoes, 404/409 e auditoria", async () => {
    const c1 = (await jsonOf(await apiCreateCliente({ name: "Cliente Um" }))).cliente;
    const c2 = (await jsonOf(await apiCreateCliente({ name: "Cliente Dois" }))).cliente;

    // Validacoes de criacao.
    const invalidBodies: { label: string; body: Record<string, unknown> }[] = [
      { label: "sem name", body: { client_id: c1.id } },
      { label: "name vazio", body: { name: "  ", client_id: c1.id } },
      { label: "sem client_id", body: { name: "Obra X" } },
      { label: "client_id null", body: { name: "Obra X", client_id: null } },
      { label: "client_id vazio", body: { name: "Obra X", client_id: "" } },
      { label: "client_id nao UUID", body: { name: "Obra X", client_id: "nao-e-uuid" } },
      { label: "client_id inexistente", body: { name: "Obra X", client_id: randomUUID() } },
      { label: "number longo", body: { name: "Obra X", client_id: c1.id, number: "n".repeat(101) } },
      { label: "location longa", body: { name: "Obra X", client_id: c1.id, location: "l".repeat(201) } },
    ];
    for (const item of invalidBodies) {
      const res = await obrasRoute.POST(req("POST", "/api/v1/obras", { key: adminKey, body: item.body }));
      expect(res.status, item.label).toBe(400);
      expect(await jsonOf(res), item.label).toMatchObject({ code: "VALIDATION" });
      expect(res.headers.get("cache-control"), item.label).toBe("no-store");
    }
    expect((await db.select().from(projects))).toHaveLength(0);

    // Criacao valida.
    const created = await apiCreateObra({
      name: "Obra Alfa",
      number: "OB-1",
      client_id: c1.id,
      location: "Porto",
      ignorado: true,
    });
    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("no-store");
    const createdBody = await jsonOf(created);
    expect(createdBody.ok).toBe(true);
    expect(Object.keys(createdBody.obra).sort()).toEqual(
      [
        "client",
        "client_id",
        "client_name",
        "created_at",
        "id",
        "location",
        "name",
        "number",
        "sheets_count",
        "updated_at",
      ].sort()
    );
    expect(createdBody.obra).toMatchObject({
      name: "Obra Alfa",
      number: "OB-1",
      location: "Porto",
      client_id: c1.id,
      client_name: "Cliente Um",
      client: { name: "Cliente Um" },
      sheets_count: 0,
    });
    expect(createdBody.obra.id).toMatch(UUID_RE);
    expect(Date.parse(createdBody.obra.created_at)).not.toBeNaN();
    expect(createdBody.obra).not.toHaveProperty("ignorado");
    const obraId = createdBody.obra.id as string;

    const createAudit = await auditFor("project.create", obraId);
    expect(createAudit).toHaveLength(1);
    expect(createAudit[0]).toMatchObject({
      actorType: "apiKey",
      actorId: adminKeyId,
      actorRole: "admin",
      entityType: "project",
      entityId: obraId,
    });
    expect(createAudit[0].details).toEqual({
      name: "Obra Alfa",
      number: "OB-1",
      client_id: c1.id,
      location: "Porto",
    });

    // number/location vazios ou null ficam null.
    const minimal = await apiCreateObra({ name: "Obra Beta", client_id: c2.id, number: "", location: null });
    expect(minimal.status).toBe(201);
    const minimalObra = (await jsonOf(minimal)).obra;
    expect(minimalObra).toMatchObject({
      name: "Obra Beta",
      number: null,
      location: null,
      client_id: c2.id,
      client_name: "Cliente Dois",
      client: { name: "Cliente Dois" },
      sheets_count: 0,
    });

    // PATCH parcial: nome.
    const patchName = await obraRoute.PATCH(
      req("PATCH", `/api/v1/obras/${obraId}`, { key: adminKey, body: { name: "Obra Alfa Editada" } }),
      { params: { id: obraId } }
    );
    expect(patchName.status).toBe(200);
    expect(patchName.headers.get("cache-control")).toBe("no-store");
    const patchNameBody = await jsonOf(patchName);
    expect(patchNameBody.ok).toBe(true);
    expect(patchNameBody.obra).toMatchObject({
      id: obraId,
      name: "Obra Alfa Editada",
      number: "OB-1",
      location: "Porto",
      client_id: c1.id,
      client_name: "Cliente Um",
      sheets_count: 0,
    });
    const updateAudit = await auditFor("project.update", obraId);
    expect(updateAudit).toHaveLength(1);
    expect(updateAudit[0].details).toEqual({
      before: { name: "Obra Alfa", number: "OB-1", client_id: c1.id, location: "Porto" },
      after: { name: "Obra Alfa Editada", number: "OB-1", client_id: c1.id, location: "Porto" },
    });

    // PATCH: mudar cliente, numero e localizacao; limpar numero/localizacao.
    const patchAll = await obraRoute.PATCH(
      req("PATCH", `/api/v1/obras/${obraId}`, {
        key: adminKey,
        body: { client_id: c2.id, number: "OB-9", location: "Gaia" },
      }),
      { params: { id: obraId } }
    );
    expect(patchAll.status).toBe(200);
    expect((await jsonOf(patchAll)).obra).toMatchObject({
      name: "Obra Alfa Editada",
      number: "OB-9",
      location: "Gaia",
      client_id: c2.id,
      client_name: "Cliente Dois",
      client: { name: "Cliente Dois" },
      sheets_count: 0,
    });
    const clearFields = await obraRoute.PATCH(
      req("PATCH", `/api/v1/obras/${obraId}`, { key: adminKey, body: { number: null, location: "" } }),
      { params: { id: obraId } }
    );
    expect(clearFields.status).toBe(200);
    expect((await jsonOf(clearFields)).obra).toMatchObject({
      name: "Obra Alfa Editada",
      number: null,
      location: null,
      client_id: c2.id,
    });

    // PATCH invalido -> 400.
    const invalidPatches: { label: string; body: Record<string, unknown> }[] = [
      { label: "vazio", body: {} },
      { label: "desconhecido", body: { foo: "bar" } },
      { label: "name vazio", body: { name: "  " } },
      { label: "client_id null", body: { client_id: null } },
      { label: "client_id vazio", body: { client_id: "" } },
      { label: "client_id nao UUID", body: { client_id: "nao-e-uuid" } },
      { label: "client_id inexistente", body: { client_id: randomUUID() } },
      { label: "number longo", body: { number: "n".repeat(101) } },
      { label: "location longa", body: { location: "l".repeat(201) } },
    ];
    for (const item of invalidPatches) {
      const res = await obraRoute.PATCH(
        req("PATCH", `/api/v1/obras/${obraId}`, { key: adminKey, body: item.body }),
        { params: { id: obraId } }
      );
      expect(res.status, item.label).toBe(400);
      expect((await jsonOf(res)).code, item.label).toBe("VALIDATION");
    }
    expect((await db.select().from(projects).where(eq(projects.id, obraId)))[0]).toMatchObject({
      name: "Obra Alfa Editada",
      clientId: c2.id,
      number: null,
      location: null,
    });

    // PATCH 404 / 400.
    const missingId = randomUUID();
    const patchMissing = await obraRoute.PATCH(
      req("PATCH", `/api/v1/obras/${missingId}`, { key: adminKey, body: { name: "Nada" } }),
      { params: { id: missingId } }
    );
    expect(patchMissing.status).toBe(404);
    expect((await jsonOf(patchMissing)).code).toBe("NOT_FOUND");
    const patchBadId = await obraRoute.PATCH(
      req("PATCH", "/api/v1/obras/nao-e-uuid", { key: adminKey, body: { name: "Nada" } }),
      { params: { id: "nao-e-uuid" } }
    );
    expect(patchBadId.status).toBe(400);

    // DELETE de obra sem folhas nem atribuicoes -> 200 e auditoria.
    const cleanId = minimalObra.id as string;
    const deleted = await obraRoute.DELETE(
      req("DELETE", `/api/v1/obras/${cleanId}`, { key: adminKey }),
      { params: { id: cleanId } }
    );
    expect(deleted.status).toBe(200);
    expect(deleted.headers.get("cache-control")).toBe("no-store");
    expect(await jsonOf(deleted)).toEqual({ ok: true });
    const deleteAudit = await auditFor("project.delete", cleanId);
    expect(deleteAudit).toHaveLength(1);
    expect(deleteAudit[0].details).toEqual({ name: "Obra Beta", number: null });
    expect(await db.select().from(projects).where(eq(projects.id, cleanId))).toHaveLength(0);
    const deleteAgain = await obraRoute.DELETE(
      req("DELETE", `/api/v1/obras/${cleanId}`, { key: adminKey }),
      { params: { id: cleanId } }
    );
    expect(deleteAgain.status).toBe(404);
    const deleteBadId = await obraRoute.DELETE(
      req("DELETE", "/api/v1/obras/nao-e-uuid", { key: adminKey }),
      { params: { id: "nao-e-uuid" } }
    );
    expect(deleteBadId.status).toBe(400);
  });

  // ── 5. Obras: lista com contagens, pesquisa, filtro e ordenacao ─────────────

  it("obras GET: sheets_count, q (nome/numero/cliente), client_id, sort/order e validacoes", async () => {
    const c1 = (await jsonOf(await apiCreateCliente({ name: "Cliente Um" }))).cliente;
    const c2 = (await jsonOf(await apiCreateCliente({ name: "Beta Construção" }))).cliente;

    const p1 = (await jsonOf(await apiCreateObra({ name: "Obra Alfa", number: "OB-2", client_id: c1.id, location: "Porto" }))).obra;
    const p2 = (await jsonOf(await apiCreateObra({ name: "Obra Beta", number: "OB-10", client_id: c2.id }))).obra;
    const p3 = (await jsonOf(await apiCreateObra({ name: "Obra Gama", client_id: c1.id }))).obra;

    // Folhas: p1 com 2, p2 com 1, p3 com 0.
    const worker = await createWorker();
    await createSheet(worker.id, p1.id, "Cliente Um", "2026-12-07");
    await createSheet(worker.id, p1.id, "Cliente Um", "2026-12-14");
    await createSheet(worker.id, p2.id, "Beta Construção", "2026-12-07");

    // Datas de criacao controladas para testar sort=created_at.
    await conn.pool.query(`UPDATE projects SET created_at = $2 WHERE id = $1`, [p1.id, "2026-01-01T10:00:00Z"]);
    await conn.pool.query(`UPDATE projects SET created_at = $2 WHERE id = $1`, [p2.id, "2026-01-03T10:00:00Z"]);
    await conn.pool.query(`UPDATE projects SET created_at = $2 WHERE id = $1`, [p3.id, "2026-01-02T10:00:00Z"]);

    const list = await obrasRoute.GET(req("GET", "/api/v1/obras", { key: readKey }));
    expect(list.status).toBe(200);
    expect(list.headers.get("cache-control")).toBe("no-store");
    const listBody = await jsonOf(list);
    expect(listBody.ok).toBe(true);
    expect(listBody.obras.map((o: any) => o.name)).toEqual(["Obra Alfa", "Obra Beta", "Obra Gama"]);
    expect(Object.keys(listBody.obras[0]).sort()).toEqual(
      [
        "client",
        "client_id",
        "client_name",
        "created_at",
        "id",
        "location",
        "name",
        "number",
        "sheets_count",
        "updated_at",
      ].sort()
    );
    const byName = new Map<string, any>(listBody.obras.map((o: any) => [o.name, o]));
    expect(byName.get("Obra Alfa")).toMatchObject({
      id: p1.id,
      number: "OB-2",
      location: "Porto",
      client_id: c1.id,
      client_name: "Cliente Um",
      client: { name: "Cliente Um" },
      sheets_count: 2,
    });
    expect(byName.get("Obra Beta")).toMatchObject({
      id: p2.id,
      number: "OB-10",
      location: null,
      client_id: c2.id,
      client_name: "Beta Construção",
      client: { name: "Beta Construção" },
      sheets_count: 1,
    });
    expect(byName.get("Obra Gama")).toMatchObject({
      id: p3.id,
      number: null,
      location: null,
      client_id: c1.id,
      client_name: "Cliente Um",
      client: { name: "Cliente Um" },
      sheets_count: 0,
    });

    // Pesquisa por nome, numero e nome do cliente (sem acentos/maiusculas).
    const qName = await obrasRoute.GET(req("GET", "/api/v1/obras?q=alfa", { key: readKey }));
    expect((await jsonOf(qName)).obras.map((o: any) => o.name)).toEqual(["Obra Alfa"]);
    const qNumber = await obrasRoute.GET(req("GET", "/api/v1/obras?q=OB-10", { key: readKey }));
    expect((await jsonOf(qNumber)).obras.map((o: any) => o.name)).toEqual(["Obra Beta"]);
    const qClient = await obrasRoute.GET(req("GET", "/api/v1/obras?q=construcao", { key: readKey }));
    expect((await jsonOf(qClient)).obras.map((o: any) => o.name)).toEqual(["Obra Beta"]);
    const qNone = await obrasRoute.GET(req("GET", "/api/v1/obras?q=inexistente", { key: readKey }));
    expect((await jsonOf(qNone)).obras).toEqual([]);

    // Filtro por client_id.
    const byClient = await obrasRoute.GET(
      req("GET", `/api/v1/obras?client_id=${c1.id}`, { key: readKey })
    );
    expect(byClient.status).toBe(200);
    expect((await jsonOf(byClient)).obras.map((o: any) => o.name)).toEqual(["Obra Alfa", "Obra Gama"]);
    const clientNoResults = await obrasRoute.GET(
      req("GET", `/api/v1/obras?client_id=${randomUUID()}`, { key: readKey })
    );
    expect((await jsonOf(clientNoResults)).obras).toEqual([]);

    // Ordenacao por numero (numerica, nulls no fim) e por data.
    const byNumberAsc = await obrasRoute.GET(
      req("GET", "/api/v1/obras?sort=number&order=asc", { key: readKey })
    );
    expect(byNumberAsc.status).toBe(200);
    expect((await jsonOf(byNumberAsc)).obras.map((o: any) => o.name)).toEqual([
      "Obra Alfa",
      "Obra Beta",
      "Obra Gama",
    ]);
    const byNumberDesc = await obrasRoute.GET(
      req("GET", "/api/v1/obras?sort=number&order=desc", { key: readKey })
    );
    expect((await jsonOf(byNumberDesc)).obras.map((o: any) => o.name)).toEqual([
      "Obra Beta",
      "Obra Alfa",
      "Obra Gama",
    ]);
    const byCreatedDesc = await obrasRoute.GET(
      req("GET", "/api/v1/obras?sort=created_at&order=desc", { key: readKey })
    );
    expect((await jsonOf(byCreatedDesc)).obras.map((o: any) => o.name)).toEqual([
      "Obra Beta",
      "Obra Gama",
      "Obra Alfa",
    ]);

    // Parametros invalidos -> 400.
    const invalidQueries = [
      "/api/v1/obras?sort=invalido",
      "/api/v1/obras?order=up",
      "/api/v1/obras?client_id=nao-e-uuid",
      `/api/v1/obras?q=${"a".repeat(201)}`,
    ];
    for (const url of invalidQueries) {
      const res = await obrasRoute.GET(req("GET", url, { key: readKey }));
      expect(res.status, url).toBe(400);
      expect((await jsonOf(res)).code, url).toBe("VALIDATION");
    }
  });

  // ── 6. Guardas de eliminacao (409, sem orfaos nem perda de historico) ───────

  it("guardas: cliente com obras e obra com folhas/atribuicoes devolvem 409 e preservam dados", async () => {
    const c1 = (await jsonOf(await apiCreateCliente({ name: "Cliente Um" }))).cliente;
    const c2 = (await jsonOf(await apiCreateCliente({ name: "Cliente Dois" }))).cliente;
    const p1 = (await jsonOf(await apiCreateObra({ name: "Obra Um", number: "U1", client_id: c1.id }))).obra;
    const p2 = (await jsonOf(await apiCreateObra({ name: "Obra Dois", number: "U2", client_id: c2.id }))).obra;
    const p3 = (await jsonOf(await apiCreateObra({ name: "Obra Tres", number: "U3", client_id: c2.id }))).obra;

    const worker = await createWorker();
    const sheet = await createSheet(worker.id, p1.id, c1.name, "2026-12-14");
    await backend.assignWorkerProject(adminActor, {
      worker_id: worker.id,
      project_id: p1.id,
      status: "approved",
    });
    await backend.assignWorkerProject(adminActor, {
      worker_id: worker.id,
      project_id: p2.id,
      status: "approved",
    });

    // Cliente com obra -> 409 com indicacao; obra e cliente intactos.
    const deleteClientBlocked = await clienteRoute.DELETE(
      req("DELETE", `/api/v1/clientes/${c1.id}`, { key: adminKey }),
      { params: { id: c1.id } }
    );
    expect(deleteClientBlocked.status).toBe(409);
    expect(deleteClientBlocked.headers.get("cache-control")).toBe("no-store");
    const blockedClientBody = await jsonOf(deleteClientBlocked);
    expect(blockedClientBody.code).toBe("CONFLICT");
    expect(blockedClientBody.error).toContain("1 obra associada");
    expect(await auditFor("client.delete", c1.id)).toHaveLength(0);
    expect(await db.select().from(clients).where(eq(clients.id, c1.id))).toHaveLength(1);
    expect((await db.select().from(projects).where(eq(projects.id, p1.id)))[0].clientId).toBe(c1.id);

    // Obra com folha e atribuicao -> 409 com indicacao; historico e atribuicao intactos.
    const deleteObraBlocked = await obraRoute.DELETE(
      req("DELETE", `/api/v1/obras/${p1.id}`, { key: adminKey }),
      { params: { id: p1.id } }
    );
    expect(deleteObraBlocked.status).toBe(409);
    const blockedObraBody = await jsonOf(deleteObraBlocked);
    expect(blockedObraBody.code).toBe("CONFLICT");
    expect(blockedObraBody.error).toContain("1 folha de serviço");
    expect(blockedObraBody.error).toContain("1 atribuição a trabalhador");
    expect(await auditFor("project.delete", p1.id)).toHaveLength(0);
    expect(await db.select().from(projects).where(eq(projects.id, p1.id))).toHaveLength(1);
    expect((await backend.getWorkSheet(adminActor, sheet.id)).project_id).toBe(p1.id);
    expect(await backend.listWorkerProjects(adminActor, { project_id: p1.id })).toHaveLength(1);

    // Obra so com atribuicao -> 409; removida a atribuicao, pode ser apagada.
    const deleteP2Blocked = await obraRoute.DELETE(
      req("DELETE", `/api/v1/obras/${p2.id}`, { key: adminKey }),
      { params: { id: p2.id } }
    );
    expect(deleteP2Blocked.status).toBe(409);
    expect((await jsonOf(deleteP2Blocked)).error).toContain("1 atribuição a trabalhador");
    expect(await db.select().from(workerProjects).where(eq(workerProjects.projectId, p2.id))).toHaveLength(1);
    await backend.removeWorkerProject(adminActor, worker.id, p2.id);
    const deleteP2 = await obraRoute.DELETE(
      req("DELETE", `/api/v1/obras/${p2.id}`, { key: adminKey }),
      { params: { id: p2.id } }
    );
    expect(deleteP2.status).toBe(200);
    expect(await auditFor("project.delete", p2.id)).toHaveLength(1);
    expect(await db.select().from(projects).where(eq(projects.id, p2.id))).toHaveLength(0);

    // c2 continua com p3: cliente bloqueado. Apagada p3 sem historico, cliente apaga.
    const c2StillBlocked = await clienteRoute.DELETE(
      req("DELETE", `/api/v1/clientes/${c2.id}`, { key: adminKey }),
      { params: { id: c2.id } }
    );
    expect(c2StillBlocked.status).toBe(409);
    expect((await jsonOf(c2StillBlocked)).error).toContain("1 obra associada");
    expect((await db.select().from(projects).where(eq(projects.id, p3.id)))[0].clientId).toBe(c2.id);
    const deleteP3 = await obraRoute.DELETE(
      req("DELETE", `/api/v1/obras/${p3.id}`, { key: adminKey }),
      { params: { id: p3.id } }
    );
    expect(deleteP3.status).toBe(200);
    const deleteC2 = await clienteRoute.DELETE(
      req("DELETE", `/api/v1/clientes/${c2.id}`, { key: adminKey }),
      { params: { id: c2.id } }
    );
    expect(deleteC2.status).toBe(200);
    expect(await auditFor("client.delete", c2.id)).toHaveLength(1);
    expect(await db.select().from(clients).where(eq(clients.id, c2.id))).toHaveLength(0);

    // Desbloquear c1/p1: eliminar folha + atribuicao, apagar obra, apagar cliente.
    await backend.deleteWorkSheet(adminActor, sheet.id);
    await backend.removeWorkerProject(adminActor, worker.id, p1.id);
    const deleteP1 = await obraRoute.DELETE(
      req("DELETE", `/api/v1/obras/${p1.id}`, { key: adminKey }),
      { params: { id: p1.id } }
    );
    expect(deleteP1.status).toBe(200);
    const deleteC1 = await clienteRoute.DELETE(
      req("DELETE", `/api/v1/clientes/${c1.id}`, { key: adminKey }),
      { params: { id: c1.id } }
    );
    expect(deleteC1.status).toBe(200);
    expect(await db.select().from(clients)).toHaveLength(0);
    expect(await db.select().from(projects)).toHaveLength(0);
    expect(await db.select().from(workerProjects)).toHaveLength(0);
  });

  // ── 7. Cloud legado: 401 sem chave e 501 nos endpoints admin novos ──────────

  it("cloud legado: GET mantem 401 sem chave; POST/PATCH/DELETE responder 501", async () => {
    const previous = process.env.DATA_BACKEND;
    process.env.DATA_BACKEND = "supabase";
    try {
      // GET sem chave continua a responder 401 (autenticacao cloud simulada).
      const noKeyClientes = await clientesRoute.GET(req("GET", "/api/v1/clientes"));
      expect(noKeyClientes.status).toBe(401);
      const noKeyObras = await obrasRoute.GET(req("GET", "/api/v1/obras"));
      expect(noKeyObras.status).toBe(401);

      const cloudKey = "cloud-key";
      const id = randomUUID();
      const cases: { label: string; call: () => Promise<Response> }[] = [
        {
          label: "POST clientes",
          call: () =>
            clientesRoute.POST(req("POST", "/api/v1/clientes", { key: cloudKey, body: { name: "X" } })),
        },
        {
          label: "PATCH cliente",
          call: () =>
            clienteRoute.PATCH(
              req("PATCH", `/api/v1/clientes/${id}`, { key: cloudKey, body: { name: "X" } }),
              { params: { id } }
            ),
        },
        {
          label: "DELETE cliente",
          call: () =>
            clienteRoute.DELETE(req("DELETE", `/api/v1/clientes/${id}`, { key: cloudKey }), {
              params: { id },
            }),
        },
        {
          label: "POST obras",
          call: () =>
            obrasRoute.POST(
              req("POST", "/api/v1/obras", {
                key: cloudKey,
                body: { name: "Obra X", client_id: randomUUID() },
              })
            ),
        },
        {
          label: "PATCH obra",
          call: () =>
            obraRoute.PATCH(
              req("PATCH", `/api/v1/obras/${id}`, { key: cloudKey, body: { name: "X" } }),
              { params: { id } }
            ),
        },
        {
          label: "DELETE obra",
          call: () =>
            obraRoute.DELETE(req("DELETE", `/api/v1/obras/${id}`, { key: cloudKey }), {
              params: { id },
            }),
        },
      ];
      for (const c of cases) {
        const res = await c.call();
        expect(res.status, c.label).toBe(501);
        expect(await jsonOf(res), c.label).toEqual({
          error: expect.any(String),
          code: "NOT_IMPLEMENTED",
        });
        expect(res.headers.get("cache-control"), c.label).toBe("no-store");
      }

      // Sem chave nos endpoints admin -> 401 com code.
      const noKeyPost = await clientesRoute.POST(
        req("POST", "/api/v1/clientes", { body: { name: "X" } })
      );
      expect(noKeyPost.status).toBe(401);
      expect((await jsonOf(noKeyPost)).code).toBe("UNAUTHENTICATED");
    } finally {
      process.env.DATA_BACKEND = previous;
    }
  });
});
