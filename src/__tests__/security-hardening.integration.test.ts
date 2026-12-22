/**
 * Hardening de segurança (revisão v10.12): A1 (X-Forwarded-For), M1 (último
 * admin/RH ativo e atomicidade), M4 (horas/entradas no servidor), M6
 * (logo_url) e M8 (MCP: password de eliminação e obras com cliente).
 *
 * Requer TEST_DATABASE_URL (BD descartável; nome com "test" ou
 * ALLOW_DESTRUCTIVE_DB_TESTS=1). Nunca apontar para produção/eqx_hr.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { and, count, desc, eq } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, createDatabase, type Database, type DatabaseConnection } from "@/lib/db";
import { auditLog, profiles, users } from "@/lib/db/schema";
import { createLocalBackend } from "@/lib/backend/local";
import type { Backend } from "@/lib/backend/types";
import { SYSTEM_ACTOR, type Actor } from "@/lib/backend/authz";
import { ConflictError, ForbiddenError, RateLimitError } from "@/lib/backend/errors";
import { resetRateLimits } from "@/lib/rate-limit";
import { callToolLocal } from "@/app/api/mcp/local";
import * as mcpRoute from "@/app/api/mcp/route";
import * as checkInviteRoute from "@/app/api/auth/check-invite/route";
import * as forgotPasswordRoute from "@/app/api/auth/forgot-password/route";
import * as trabalhadoresRoute from "@/app/api/v1/trabalhadores/route";
import * as clientesRoute from "@/app/api/v1/clientes/route";

const mcpState = vi.hoisted(() => ({ actor: null as any, error: null as Error | null }));

vi.mock("@/lib/auth/session", () => ({
  getApiKeyActor: async () => {
    if (mcpState.error) throw mcpState.error;
    return mcpState.actor;
  },
}));

// Evita carregar next-auth/next/server no ambiente Vitest (rotas de auth
// importam `@/lib/auth/config`, que referencia o provider Credentials).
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

const TRUNCATE_SQL = `TRUNCATE TABLE audit_log, email_log, user_sessions, email_verification_tokens,
  work_entries, work_sheets, worker_projects, notifications, invites,
  invite_tokens, password_reset_tokens, api_keys, weekly_email_log, rubricas,
  email_automation_settings, projects, clients, profiles, users RESTART IDENTITY CASCADE`;

describeDb("hardening v10.12: A1, M1, M4, M6 e M8", () => {
  let conn: DatabaseConnection;
  let db: Database;
  let backend: Backend;
  let adminActor: Extract<Actor, { kind: "user" }>;
  let adminKeyActor: Extract<Actor, { kind: "apiKey" }>;
  let ipSeq = 0;

  beforeAll(async () => {
    conn = createDatabase(TEST_DATABASE_URL!, { max: 10, applicationName: "ledger-hardening-test" });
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

    backend = createLocalBackend(db);
  });

  afterAll(async () => {
    try {
      await closeDb();
    } catch {
      // sem ligação singleton
    }
    if (conn) await conn.close();
  });

  beforeEach(async () => {
    await conn.pool.query(TRUNCATE_SQL);
    resetRateLimits();
    ipSeq = 0;
    mcpState.actor = null;
    mcpState.error = null;
    process.env.ADMIN_DELETE_PASSWORD = "delete-secret-123";
    process.env.EMAIL_TRANSPORT = "none";

    const created = await backend.createUser(SYSTEM_ACTOR, {
      email: "admin@example.com",
      full_name: "Admin Teste",
      role: "admin",
      password: "AdminPass123!",
    });
    adminActor = {
      kind: "user",
      userId: created.user.id,
      role: "admin",
      email: created.user.email,
      fullName: created.profile.full_name,
    };
    const key = await backend.createApiKey(adminActor, {
      client_name: "MCP Admin Teste",
      role: "admin",
    });
    adminKeyActor = (await backend.authenticateApiKey(key.key)) as Extract<Actor, { kind: "apiKey" }>;
    mcpState.actor = adminKeyActor;
  });

  async function createUserActor(
    email: string,
    role: "admin" | "hr" | "worker",
    options: { password?: string; externalRef?: string } = {}
  ): Promise<{ actor: Extract<Actor, { kind: "user" }>; userId: string; email: string }> {
    const created = await backend.createUser(SYSTEM_ACTOR, {
      email,
      full_name: `Teste ${role} ${email}`,
      role,
      password: options.password ?? "UserPass123!",
      external_ref: options.externalRef,
    });
    return {
      actor: {
        kind: "user",
        userId: created.user.id,
        role,
        email: created.user.email,
        fullName: created.profile.full_name,
      },
      userId: created.user.id,
      email: created.user.email,
    };
  }

  function nextIp(): string {
    ipSeq += 1;
    return `10.250.${Math.floor(ipSeq / 250) % 250}.${(ipSeq % 250) + 1}`;
  }

  async function activeAdminCount(): Promise<number> {
    const rows = await db
      .select({ n: count() })
      .from(profiles)
      .innerJoin(users, eq(users.id, profiles.id))
      .where(and(eq(users.disabled, false), eq(profiles.role, "admin")));
    const hr = await db
      .select({ n: count() })
      .from(profiles)
      .innerJoin(users, eq(users.id, profiles.id))
      .where(and(eq(users.disabled, false), eq(profiles.role, "hr")));
    return Number(rows[0]?.n ?? 0) + Number(hr[0]?.n ?? 0);
  }

  async function mcpPost(body: unknown): Promise<Response> {
    return mcpRoute.POST(
      new Request("http://localhost:3000/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": nextIp() },
        body: JSON.stringify(body),
      })
    );
  }

  async function mcpCall(name: string, args: Record<string, unknown>) {
    const res = await mcpPost({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    return JSON.parse(body.result.content[0].text) as Record<string, any>;
  }

  // ── A1: X-Forwarded-For / X-Real-IP ────────────────────────────────────────

  describe("A1: IP do cliente (rate limit e auditoria)", () => {
    function checkInviteRequest(headers: Record<string, string>): Request {
      return new Request("http://localhost:3000/api/auth/check-invite", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify({ code: "CODIGO-INEXISTENTE" }),
      });
    }

    it("rate limit usa X-Real-IP e ignora o primeiro X-Forwarded-For", async () => {
      // X-Real-IP fixo + primeiro XFF variável: 30 permitidos, 31.º -> 429.
      for (let i = 0; i < 30; i++) {
        const res = await checkInviteRoute.POST(
          checkInviteRequest({
            "x-real-ip": "203.0.113.50",
            "x-forwarded-for": `10.0.0.${i}`,
          })
        );
        expect(res.status, `pedido ${i + 1}`).toBe(200);
      }
      const limited = await checkInviteRoute.POST(
        checkInviteRequest({
          "x-real-ip": "203.0.113.50",
          "x-forwarded-for": "10.0.0.250",
        })
      );
      expect(limited.status).toBe(429);
      expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);

      // Sem X-Real-IP: usa o último salto do XFF.
      resetRateLimits();
      for (let i = 0; i < 30; i++) {
        const res = await checkInviteRoute.POST(
          checkInviteRequest({ "x-forwarded-for": `10.1.0.${i}, 198.51.100.60` })
        );
        expect(res.status, `pedido XFF ${i + 1}`).toBe(200);
      }
      const limitedXff = await checkInviteRoute.POST(
        checkInviteRequest({ "x-forwarded-for": "10.1.0.250, 198.51.100.60" })
      );
      expect(limitedXff.status).toBe(429);

      // Primeiro XFF fixo e último variável: IPs diferentes -> não bloqueia.
      resetRateLimits();
      for (let i = 0; i < 31; i++) {
        const res = await checkInviteRoute.POST(
          checkInviteRequest({ "x-forwarded-for": `203.0.113.99, 198.51.100.${i + 1}` })
        );
        expect(res.status, `pedido IP variável ${i + 1}`).toBe(200);
      }
    });

    it("api-v1 aplica o rate limit ao último salto/X-Real-IP, não ao primeiro XFF", async () => {
      const request = (headers: Record<string, string>) =>
        new Request("http://localhost:3000/api/v1/trabalhadores", {
          method: "GET",
          headers,
        });
      for (let i = 0; i < 60; i++) {
        const res = await trabalhadoresRoute.GET(
          request({ "x-real-ip": "203.0.113.80", "x-forwarded-for": `10.2.0.${i}` })
        );
        expect(res.status).toBe(401);
      }
      const limited = await trabalhadoresRoute.GET(
        request({ "x-real-ip": "203.0.113.80", "x-forwarded-for": "10.2.0.250" })
      );
      expect(limited.status).toBe(429);
    });

    it("auditoria regista o IP do último salto (ou X-Real-IP), não o primeiro XFF", async () => {
      const worker = await createUserActor("reset.ip@example.com", "worker");
      const first = await forgotPasswordRoute.POST(
        new Request("http://localhost:3000/api/auth/forgot-password", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "203.0.113.1, 198.51.100.2",
          },
          body: JSON.stringify({ email: worker.email }),
        })
      );
      expect(first.status).toBe(200);
      const firstAudit = await db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "user.password_reset.request"))
        .orderBy(desc(auditLog.createdAt))
        .limit(1);
      expect(firstAudit[0]?.ip).toBe("198.51.100.2");

      resetRateLimits();
      const second = await forgotPasswordRoute.POST(
        new Request("http://localhost:3000/api/auth/forgot-password", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-real-ip": "192.0.2.10",
            "x-forwarded-for": "203.0.113.1, 198.51.100.2",
          },
          body: JSON.stringify({ email: worker.email }),
        })
      );
      expect(second.status).toBe(200);
      const secondAudit = await db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "user.password_reset.request"))
        .orderBy(desc(auditLog.createdAt))
        .limit(1);
      expect(secondAudit[0]?.ip).toBe("192.0.2.10");
    });
  });

  // ── M1: último admin/RH ativo + atomicidade ────────────────────────────────

  describe("M1: último admin/RH ativo", () => {
    it("ignora admin/RH desativados e conta RH ativos; guarda também na eliminação", async () => {
      const adminB = await createUserActor("admin.b@example.com", "admin");
      // Admin B fica desativado: não pode servir de salvaguarda para remover A.
      await backend.setUserDisabled(SYSTEM_ACTOR, adminB.userId, true);
      await expect(
        backend.updateProfile(SYSTEM_ACTOR, adminActor.userId, { role: "worker" })
      ).rejects.toBeInstanceOf(ConflictError);
      await expect(
        backend.setUserDisabled(SYSTEM_ACTOR, adminActor.userId, true)
      ).rejects.toBeInstanceOf(ConflictError);
      await expect(backend.deleteUser(SYSTEM_ACTOR, adminActor.userId)).rejects.toBeInstanceOf(
        ConflictError
      );

      // Reativar B: com dois admins ativos, A pode ser despromovido.
      await backend.setUserDisabled(SYSTEM_ACTOR, adminB.userId, false);
      await backend.updateProfile(SYSTEM_ACTOR, adminActor.userId, { role: "worker" });
      // B é agora o último admin ativo: não pode ser eliminado.
      await expect(backend.deleteUser(SYSTEM_ACTOR, adminB.userId)).rejects.toBeInstanceOf(
        ConflictError
      );
      // Um RH ativo conta como salvaguarda: B já pode ser eliminado.
      const hr = await createUserActor("rh.ativo@example.com", "hr");
      await backend.deleteUser(SYSTEM_ACTOR, adminB.userId);
      expect(
        (await db.select().from(profiles).where(eq(profiles.id, adminB.userId)).limit(1)).length
      ).toBe(0);
      // RH ativo é o último: não pode ser despromovido nem eliminado.
      await expect(backend.updateProfile(SYSTEM_ACTOR, hr.userId, { role: "worker" })).rejects.toBeInstanceOf(
        ConflictError
      );
      await expect(backend.deleteUser(SYSTEM_ACTOR, hr.userId)).rejects.toBeInstanceOf(ConflictError);
      expect(await activeAdminCount()).toBe(1);
    });

    it("concorrência: duas despromoções/desativações simultâneas não removem os dois últimos admins", async () => {
      const a = await createUserActor("conc.a@example.com", "admin");
      const b = await createUserActor("conc.b@example.com", "admin");
      // O admin inicial sai (A e B ficam como os dois admin ativos).
      await backend.updateProfile(SYSTEM_ACTOR, adminActor.userId, { role: "worker" });
      expect(await activeAdminCount()).toBe(2);

      const demotions = await Promise.allSettled([
        backend.updateProfile(SYSTEM_ACTOR, a.userId, { role: "worker" }),
        backend.updateProfile(SYSTEM_ACTOR, b.userId, { role: "worker" }),
      ]);
      expect(demotions.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const rejected = demotions.filter(
        (result): result is PromiseRejectedResult => result.status === "rejected"
      );
      expect(rejected).toHaveLength(1);
      expect(rejected[0].reason).toBeInstanceOf(ConflictError);
      expect(await activeAdminCount()).toBe(1);

      // Reativar dois admins e testar desativação concorrente.
      await backend.updateProfile(SYSTEM_ACTOR, a.userId, { role: "admin" });
      await backend.updateProfile(SYSTEM_ACTOR, b.userId, { role: "admin" });
      expect(await activeAdminCount()).toBe(2);
      // Desativar A e B em simultâneo continua a deixar 1 admin ativo (o inicial).
      const disables = await Promise.allSettled([
        backend.setUserDisabled(SYSTEM_ACTOR, a.userId, true),
        backend.setUserDisabled(SYSTEM_ACTOR, b.userId, true),
      ]);
      expect(disables.filter((result) => result.status === "fulfilled")).toHaveLength(1);
      const disabledRejected = disables.filter(
        (result): result is PromiseRejectedResult => result.status === "rejected"
      );
      expect(disabledRejected[0].reason).toBeInstanceOf(ConflictError);
      expect(await activeAdminCount()).toBe(1);
    });

    it("não permite desativar a própria conta (regra existente mantida)", async () => {
      const other = await createUserActor("self.admin@example.com", "admin");
      await expect(
        backend.setUserDisabled(other.actor, other.userId, true)
      ).rejects.toBeInstanceOf(ForbiddenError);
    });
  });

  // ── M4: validação de horas no servidor ─────────────────────────────────────

  describe("M4: entradas/horários validados no servidor", () => {
    async function setupSheet() {
      const client = await backend.createClient(adminActor, { name: "Cliente Horas" });
      const project = await backend.createProject(adminActor, {
        name: "Obra Horas",
        number: "H1",
        client_id: client.id,
      });
      const worker = await createUserActor("horas.worker@example.com", "worker");
      return { client, project, worker };
    }

    function sheetInput(
      ctx: { client: { name: string }; project: { id: string }; worker: { userId: string } },
      entries: any[],
      weekStart = "2027-02-01"
    ) {
      return {
        worker_id: ctx.worker.userId,
        week_start: weekStart,
        week_end: "2027-02-28",
        client: ctx.client.name,
        work_number: "H1",
        project_id: ctx.project.id,
        status: "draft" as const,
        entries,
      };
    }

    it("rejeita start>=end, horas em falta/ inválidas, duplicados e sobreposição (rollback)", async () => {
      const ctx = await setupSheet();
      const invalidSets: { entries: any[]; message: RegExp }[] = [
        {
          entries: [{ day: "monday", shift: "morning", start_time: "12:00", end_time: "08:00" }],
          message: /anterior à de fim/,
        },
        {
          entries: [{ day: "monday", shift: "morning", start_time: "08:00", end_time: "08:00" }],
          message: /anterior à de fim/,
        },
        {
          entries: [{ day: "monday", shift: "morning", start_time: "08:00" }],
          message: /hora de fim obrigatória/,
        },
        {
          entries: [{ day: "monday", shift: "morning", end_time: "12:00" }],
          message: /hora de início obrigatória/,
        },
        {
          entries: [{ day: "monday", shift: "morning", start_time: "25:00", end_time: "26:00" }],
          message: /start_time|hora/i,
        },
        {
          entries: [
            { day: "monday", shift: "morning", start_time: "08:00", end_time: "13:30" },
            { day: "monday", shift: "afternoon", start_time: "13:00", end_time: "17:00" },
          ],
          message: /sobrepostos/,
        },
        {
          entries: [
            { day: "tuesday", shift: "morning", start_time: "08:00", end_time: "12:00" },
            { day: "tuesday", shift: "morning", start_time: "09:00", end_time: "11:00" },
          ],
          message: /duplicada/,
        },
      ];
      for (let index = 0; index < invalidSets.length; index++) {
        const item = invalidSets[index];
        await expect(
          backend.createWorkSheet(adminActor, sheetInput(ctx, item.entries, `2027-02-0${index + 1}`)),
          `caso ${index}`
        ).rejects.toMatchObject({ code: "VALIDATION", message: expect.stringMatching(item.message) });
      }
      // Nenhuma folha/entrada ficou criada (transação revertida).
      expect(await backend.listWorkSheets(adminActor)).toHaveLength(0);
      const entriesCount = await conn.pool.query<{ n: string }>(
        "SELECT count(*)::text AS n FROM work_entries"
      );
      expect(Number(entriesCount.rows[0].n)).toBe(0);

      // Limite permitido: manhã termina exatamente quando a tarde começa.
      const valid = await backend.createWorkSheet(
        adminActor,
        sheetInput(ctx, [
          { day: "monday", shift: "morning", start_time: "08:00", end_time: "13:00" },
          { day: "monday", shift: "afternoon", start_time: "13:00", end_time: "17:00" },
        ])
      );
      expect(valid.work_entries).toHaveLength(2);
      expect(valid.work_entries?.map((entry) => entry.start_time)).toEqual(["08:00:00", "13:00:00"]);
    });

    it("upsert valida o estado final e faz rollback em atualizações inválidas", async () => {
      const ctx = await setupSheet();
      const sheet = await backend.createWorkSheet(
        adminActor,
        sheetInput(ctx, [
          { day: "monday", shift: "morning", start_time: "08:00", end_time: "12:00" },
          { day: "monday", shift: "afternoon", start_time: "13:00", end_time: "17:00" },
        ])
      );
      const entries = sheet.work_entries ?? [];
      const morning = entries.find((entry) => entry.shift === "morning")!;
      const afternoon = entries.find((entry) => entry.shift === "afternoon")!;

      // Atualizar manhã para 14:00 cruza com a tarde (13:00) -> erro + rollback.
      await expect(
        backend.upsertWorkEntries(adminActor, sheet.id, [
          { id: morning.id, end_time: "14:00" },
        ])
      ).rejects.toMatchObject({ code: "VALIDATION", message: expect.stringMatching(/sobrepostos/) });
      const afterOverlap = await backend.listWorkEntries(adminActor, sheet.id);
      expect(afterOverlap.find((entry) => entry.id === morning.id)?.end_time).toBe("12:00:00");

      // Inserir segunda entrada na manhã (duplicado dia/turno) -> erro + rollback.
      await expect(
        backend.upsertWorkEntries(adminActor, sheet.id, [
          { day: "monday", shift: "morning", start_time: "09:00", end_time: "10:00" },
        ])
      ).rejects.toMatchObject({ code: "VALIDATION", message: expect.stringMatching(/duplicada/) });
      expect(await backend.listWorkEntries(adminActor, sheet.id)).toHaveLength(2);

      // Atualizar só a descrição continua válido.
      await backend.upsertWorkEntries(adminActor, sheet.id, [
        { id: afternoon.id, work_description: "Tarde editada" },
      ]);
      const afterEdit = await backend.listWorkEntries(adminActor, sheet.id);
      expect(afterEdit.find((entry) => entry.id === afternoon.id)?.work_description).toBe(
        "Tarde editada"
      );

      // saveWorkSheetWithEntries inválido não cria folha nem entradas.
      const before = await backend.listWorkSheets(adminActor);
      await expect(
        backend.saveWorkSheetWithEntries(adminActor, {
          sheet: {
            week_start: "2027-03-01",
            week_end: "2027-03-06",
            client: ctx.client.name,
            work_number: "H1",
            project_id: ctx.project.id,
            status: "draft",
          },
          entries: [
            { day: "monday", shift: "morning", start_time: "12:00", end_time: "08:00" },
          ],
        })
      ).rejects.toMatchObject({ code: "VALIDATION" });
      expect(await backend.listWorkSheets(adminActor)).toHaveLength(before.length);
    });
  });

  // ── M6: logo_url seguro ────────────────────────────────────────────────────

  describe("M6: logo_url", () => {
    it("rejeita http, /\\host e hosts não públicos na API/backend e aceita https público/local", async () => {
      const client = await backend.createClient(adminActor, { name: "Cliente Logo" });
      for (const bad of [
        "http://example.com/logo.png",
        "/\\evil.example/logo.png",
        "https://localhost/logo.png",
        "https://127.0.0.1/logo.png",
      ]) {
        await expect(
          backend.updateClient(adminActor, client.id, { logo_url: bad })
        ).rejects.toMatchObject({ code: "VALIDATION" });
      }
      // A API REST usa a mesma validação (parseClientCreateInput/backend).
      const key = await backend.createApiKey(adminActor, {
        client_name: "API Logo",
        role: "admin",
      });
      const apiKey = key.key;
      const badRes = await clientesRoute.POST(
        new Request("http://localhost:3000/api/v1/clientes", {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            "x-forwarded-for": nextIp(),
          },
          body: JSON.stringify({ name: "Cliente API Logo Inválido", logo_url: "/\\evil.example/x.png" }),
        })
      );
      expect(badRes.status).toBe(400);
      expect((await badRes.json()).code).toBe("VALIDATION");

      const okBackend = await backend.updateClient(adminActor, client.id, {
        logo_url: "https://cdn.example.pt/logo.png",
      });
      expect(okBackend.logo_url).toBe("https://cdn.example.pt/logo.png");
      const local = await backend.updateClient(adminActor, client.id, {
        logo_url: "/api/storage/branding/logo.png",
      });
      expect(local.logo_url).toBe("/api/storage/branding/logo.png");
    });
  });

  // ── M8: MCP ────────────────────────────────────────────────────────────────

  describe("M8: MCP (eliminação com password e obras com cliente)", () => {
    it("rate limit excedido no MCP devolve 429 com Retry-After (JSON-RPC -32029)", async () => {
      mcpState.error = new RateLimitError(37, "Limite de pedidos excedido.");
      try {
        const res = await mcpPost({ jsonrpc: "2.0", id: 1, method: "ping" });
        expect(res.status).toBe(429);
        expect(res.headers.get("retry-after")).toBe("37");
        const body = await res.json();
        expect(body.error).toMatchObject({ code: -32029 });
      } finally {
        mcpState.error = null;
      }
    });

    it("tools/list exige password na eliminação e cliente_id nas obras", async () => {
      const res = await mcpPost({ jsonrpc: "2.0", id: 1, method: "tools/list" });
      expect(res.status).toBe(200);
      const body = await res.json();
      const tools = body.result.tools as { name: string; inputSchema: { required?: string[] } }[];
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      expect(byName.get("apagar_trabalhador")?.inputSchema.required).toEqual(
        expect.arrayContaining(["id", "password"])
      );
      expect(byName.get("apagar_trabalhadores_em_massa")?.inputSchema.required).toEqual(
        expect.arrayContaining(["ids", "password"])
      );
      expect(byName.get("criar_obra")?.inputSchema.required).toEqual(
        expect.arrayContaining(["nome", "cliente_id"])
      );
      expect(byName.get("criar_obras_em_massa")?.inputSchema.required).toEqual(
        expect.arrayContaining(["nomes", "cliente_id"])
      );
    });

    it("apagar_trabalhador exige ADMIN_DELETE_PASSWORD (single e lote com erro por item)", async () => {
      const w1 = await createUserActor("mcp.w1@example.com", "worker");
      const w2 = await createUserActor("mcp.w2@example.com", "worker");
      const w3 = await createUserActor("mcp.w3@example.com", "worker");

      const noPassword = await mcpCall("apagar_trabalhador", { id: w1.userId });
      expect(noPassword.error).toMatch(/Password de confirmação obrigatória/);
      const wrongPassword = await mcpCall("apagar_trabalhador", {
        id: w1.userId,
        password: "errada",
      });
      expect(wrongPassword.error).toMatch(/Password de confirmação inválida/);
      expect(
        (await db.select().from(profiles).where(eq(profiles.id, w1.userId)).limit(1)).length
      ).toBe(1);

      const ok = await mcpCall("apagar_trabalhador", {
        id: w1.userId,
        password: "delete-secret-123",
      });
      expect(ok.success).toBe(true);
      expect(
        (await db.select().from(profiles).where(eq(profiles.id, w1.userId)).limit(1)).length
      ).toBe(0);
      const deleteAudit = await db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "user.delete"));
      expect(deleteAudit).toHaveLength(1);
      expect(deleteAudit[0].actorType).toBe("apiKey");

      // Sem ADMIN_DELETE_PASSWORD configurada -> recusa e não apaga.
      delete process.env.ADMIN_DELETE_PASSWORD;
      const unconfigured = await mcpCall("apagar_trabalhador", {
        id: w2.userId,
        password: "delete-secret-123",
      });
      expect(unconfigured.error).toMatch(/ADMIN_DELETE_PASSWORD não configurada/);
      expect(
        (await db.select().from(profiles).where(eq(profiles.id, w2.userId)).limit(1)).length
      ).toBe(1);
      process.env.ADMIN_DELETE_PASSWORD = "delete-secret-123";

      // Lote: sem password -> nada apagado; com password -> erro por item.
      const bulkNoPassword = await mcpCall("apagar_trabalhadores_em_massa", {
        ids: [w2.userId, w3.userId],
      });
      expect(bulkNoPassword.error).toMatch(/Password de confirmação obrigatória/);
      expect(
        (await db.select().from(profiles).where(eq(profiles.id, w2.userId)).limit(1)).length
      ).toBe(1);

      const adminOnly = await createUserActor("mcp.admin.target@example.com", "admin");
      // Desativar o admin inicial para que o novo admin seja o último ativo?
      // Não é necessário: o lote inclui o admin inicial (ativo) e o novo admin;
      // o alvo de teste é o admin inicial (único admin ativo se desativarmos o outro).
      await backend.updateProfile(SYSTEM_ACTOR, adminOnly.userId, { role: "worker" });
      const missingId = "99999999-9999-4999-8999-999999999999";
      const bulk = await mcpCall("apagar_trabalhadores_em_massa", {
        ids: [w2.userId, adminActor.userId, missingId, w3.userId],
        password: "delete-secret-123",
      });
      expect(bulk).toMatchObject({ success: false, apagados: 2, falhados: 2, total: 4 });
      const results = new Map(
        (bulk.resultados as { id: string; success: boolean; error?: string }[]).map((item) => [
          item.id,
          item,
        ])
      );
      expect(results.get(w2.userId)).toMatchObject({ success: true });
      expect(results.get(w3.userId)).toMatchObject({ success: true });
      // O admin inicial é o último admin/RH ativo (o adminOnly foi despromovido).
      expect(results.get(adminActor.userId)?.success).toBe(false);
      expect(results.get(adminActor.userId)?.error).toMatch(/último administrador\/RH ativo/);
      expect(results.get(missingId)?.success).toBe(false);
      expect(results.get(missingId)?.error).toMatch(/não encontrado/i);

      // O lote não apagou o último admin ativo; o worker ficou apagado.
      expect(
        (await db.select().from(profiles).where(eq(profiles.id, adminActor.userId)).limit(1))
          .length
      ).toBe(1);
      expect(
        (await db.select().from(profiles).where(eq(profiles.id, w2.userId)).limit(1)).length
      ).toBe(0);
    });

    it("obras no MCP exigem cliente existente (criar, lote e editar), tal como no REST", async () => {
      const c1 = await backend.createClient(adminActor, { name: "Cliente MCP Um" });
      const c2 = await backend.createClient(adminActor, { name: "Cliente MCP Dois" });

      const noClient = await callToolLocal("criar_obra", { nome: "Sem Cliente" }, adminKeyActor);
      expect(JSON.parse(noClient).error).toMatch(/cliente_id é obrigatório/);
      const noClientRoute = await mcpCall("criar_obra", { nome: "Sem Cliente" });
      expect(noClientRoute.error).toMatch(/cliente_id é obrigatório/);

      const created = await mcpCall("criar_obra", {
        nome: "Obra MCP",
        cliente_id: c1.id,
        numero: "M1",
        localizacao: "Gaia",
      });
      expect(created.success).toBe(true);
      const obraId = created.obra.id as string;
      expect(created.obra.client_id).toBe(c1.id);

      const badClient = await mcpCall("criar_obra", {
        nome: "Obra Cliente Inválido",
        cliente_id: "99999999-9999-4999-8999-999999999999",
      });
      expect(badClient.error).toBeTruthy();

      const bulkNoClient = await mcpCall("criar_obras_em_massa", { nomes: ["A", "B"] });
      expect(bulkNoClient.error).toMatch(/cliente_id é obrigatório/);
      const bulk = await mcpCall("criar_obras_em_massa", {
        nomes: ["Obra Lote 1", "Obra Lote 2"],
        cliente_id: c1.id,
      });
      expect(bulk).toMatchObject({ success: true, criadas: 2 });
      expect(bulk.obras.every((obra: { id: string }) => Boolean(obra.id))).toBe(true);

      // Editar: não pode limpar o cliente; cliente existente é validado; omitir mantém.
      const clearClient = await mcpCall("editar_obra", { id: obraId, cliente_id: "" });
      expect(clearClient.error).toMatch(/cliente_id não pode ser vazio/);
      const invalidClient = await mcpCall("editar_obra", {
        id: obraId,
        cliente_id: "99999999-9999-4999-8999-999999999999",
      });
      expect(invalidClient.error).toBeTruthy();
      const editOk = await mcpCall("editar_obra", { id: obraId, nome: "Obra MCP Editada" });
      expect(editOk.success).toBe(true);
      const stillC1 = await backend.getProject(adminActor, obraId);
      expect(stillC1.client_id).toBe(c1.id);
      expect(stillC1.name).toBe("Obra MCP Editada");
      const moveClient = await mcpCall("editar_obra", { id: obraId, cliente_id: c2.id });
      expect(moveClient.success).toBe(true);
      const moved = await backend.getProject(adminActor, obraId);
      expect(moved.client_id).toBe(c2.id);
    });
  });
});
