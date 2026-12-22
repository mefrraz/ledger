#!/usr/bin/env node
/**
 * Smoke HTTP real da API admin de colaboradores (REST v1 + MCP).
 *
 * Contra uma app Ledger local (modo local) e uma BD DESCARTavel:
 *   API_BASE=http://127.0.0.1:3101 \
 *   DATABASE_URL=postgresql://ledger:pass@127.0.0.1:55432/ledger_test \
 *   ADMIN_DELETE_PASSWORD=... node scripts/smoke-admin-api.mjs
 *
 * Seguranca: recusa correr se o nome da BD nao contiver "test" (ou
 * ALLOW_DESTRUCTIVE_DB_TESTS=1). Apaga os dados das tabelas do dominio.
 * Nunca imprime tokens nem URLs completas de convite/reset.
 */
import crypto from "node:crypto";
import pg from "pg";

const API_BASE = (process.env.API_BASE || "http://127.0.0.1:3101").replace(/\/+$/, "");
const DATABASE_URL = process.env.DATABASE_URL || "";
const DELETE_PASSWORD = process.env.ADMIN_DELETE_PASSWORD || "delete-secret-123";
const EXPECT_SENT = process.env.SMOKE_EXPECT_SENT === "1";

function dbName(url) {
  try {
    return new URL(url).pathname.replace(/^\//, "");
  } catch {
    return "";
  }
}

const name = dbName(DATABASE_URL);
const safe =
  Boolean(DATABASE_URL) && (/test/i.test(name) || process.env.ALLOW_DESTRUCTIVE_DB_TESTS === "1");
if (!safe) {
  console.error("[smoke] DATABASE_URL obrigatorio e o nome da BD tem de conter 'test' (BD descartavel).");
  process.exit(1);
}

let checks = 0;
function ok(condition, label, detail = "") {
  checks++;
  if (!condition) {
    console.error(`[smoke] FALHOU: ${label}${detail ? ` (${detail})` : ""}`);
    process.exitCode = 1;
    throw new Error(label);
  }
  console.log(`[smoke] ok ${checks}: ${label}`);
}

function sha(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function generateKey() {
  return `ldg_${crypto.randomBytes(24).toString("hex")}`;
}

let ipSeq = 0;
function ip() {
  ipSeq++;
  return `10.77.${Math.floor(ipSeq / 250)}.${(ipSeq % 250) + 1}`;
}

async function call(method, path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.key) headers.authorization = `Bearer ${options.key}`;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  headers["x-forwarded-for"] = options.ip || ip();
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // resposta nao JSON
  }
  return { status: res.status, headers: res.headers, text, json };
}

function tokenFromUrl(url) {
  const token = new URL(url).searchParams.get("token");
  if (!token) throw new Error("URL sem token");
  return token;
}

async function waitForHealth() {
  for (let attempt = 1; attempt <= 40; attempt++) {
    try {
      const res = await fetch(`${API_BASE}/api/health`, { signal: AbortSignal.timeout(3000) });
      if (res.ok) return;
    } catch {
      // tenta novamente
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("Servidor nao respondeu em /api/health");
}

async function main() {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 5, application_name: "ledger-smoke-admin" });
  const adminKey = generateKey();
  const readKey = generateKey();
  try {
    await pool.query(
      `TRUNCATE TABLE audit_log, email_log, user_sessions, email_verification_tokens,
        work_entries, work_sheets, worker_projects, notifications, invites,
        invite_tokens, password_reset_tokens, api_keys, weekly_email_log, rubricas,
        projects, clients, profiles, users RESTART IDENTITY CASCADE`
    );
    // Admin/RH unico (para testar a guarda de ultimo admin) e obras/clientes.
    const adminInsert = await pool.query(
      `INSERT INTO users (email, password_hash) VALUES ('smoke.admin@example.com', 'smoke') RETURNING id`
    );
    const adminId = adminInsert.rows[0].id;
    await pool.query(
      `INSERT INTO profiles (id, full_name, email, role, onboarded) VALUES ($1, 'Smoke Admin', 'smoke.admin@example.com', 'admin', true)`,
      [adminId]
    );
    const c1 = (await pool.query(`INSERT INTO clients (name) VALUES ('Cliente Smoke Um') RETURNING id`)).rows[0].id;
    const c2 = (await pool.query(`INSERT INTO clients (name) VALUES ('Cliente Smoke Dois') RETURNING id`)).rows[0].id;
    const p1 = (
      await pool.query(`INSERT INTO projects (name, number, client_id) VALUES ('Obra Smoke A', 'SA', $1) RETURNING id`, [c1])
    ).rows[0].id;
    const p2 = (
      await pool.query(`INSERT INTO projects (name, number, client_id) VALUES ('Obra Smoke B', 'SB', $1) RETURNING id`, [c2])
    ).rows[0].id;
    const p3 = (await pool.query(`INSERT INTO projects (name, number) VALUES ('Obra Smoke C', 'SC') RETURNING id`)).rows[0].id;
    await pool.query(
      `INSERT INTO api_keys (client_name, key_hash, role) VALUES
        ('Smoke Admin', $1, 'admin'), ('Smoke Read', $2, 'read')`,
      [sha(adminKey), sha(readKey)]
    );

    await waitForHealth();
    ok(true, "health 200");
    const health = await call("GET", "/api/health");
    ok(
      health.status === 200 &&
        health.json?.checks?.db === "ok" &&
        typeof health.json?.checks?.cron === "string" &&
        typeof health.json?.cron?.state === "string" &&
        typeof health.json?.cron?.last_run_at !== "undefined" &&
        !health.text.includes(DELETE_PASSWORD) &&
        (!process.env.SMTP_PASS || !health.text.includes(process.env.SMTP_PASS)),
      "health com checks/cron sem segredos"
    );

    // ── 401 / 403 ──
    const noKey = await call("GET", "/api/v1/trabalhadores");
    ok(noKey.status === 401, "GET sem chave -> 401", `status=${noKey.status}`);
    const readPost = await call("POST", "/api/v1/trabalhadores", {
      key: readKey,
      body: { full_name: "X", email: "x@example.com", external_ref: "X" },
    });
    ok(readPost.status === 403, "POST com chave read -> 403", `status=${readPost.status}`);

    // ── POST criar worker ──
    const invalidProject = await call("POST", "/api/v1/trabalhadores", {
      key: adminKey,
      body: {
        full_name: "Invalido",
        email: "smoke.invalido@example.com",
        external_ref: "EQX-SMOKE-0",
        project_ids: ["99999999-9999-4999-8999-999999999999"],
      },
    });
    ok(invalidProject.status === 400, "POST com obra inexistente -> 400", `status=${invalidProject.status}`);
    const missingRef = await call("POST", "/api/v1/trabalhadores", {
      key: adminKey,
      body: { full_name: "Sem Ref", email: "smoke.semref@example.com" },
    });
    ok(missingRef.status === 400, "POST sem external_ref -> 400", `status=${missingRef.status}`);

    const created = await call("POST", "/api/v1/trabalhadores", {
      key: adminKey,
      body: {
        full_name: "Trabalhador Smoke",
        email: "Smoke.Trabalhador@Example.com",
        external_ref: "EQX-SMOKE-1",
        project_ids: [p1, p3],
      },
    });
    ok(created.status === 201, "POST cria worker -> 201", `status=${created.status}`);
    const createdJson = created.json;
    const workerId = createdJson.trabalhador.id;
    ok(createdJson.ok === true, "POST ok=true");
    ok(
      createdJson.trabalhador.email === "smoke.trabalhador@example.com" &&
        createdJson.trabalhador.external_ref === "EQX-SMOKE-1" &&
        createdJson.trabalhador.role === "worker" &&
        createdJson.trabalhador.disabled === false,
      "POST campos do trabalhador corretos"
    );
    ok(
      createdJson.trabalhador.projects.length === 2 &&
        createdJson.trabalhador.projects[0].client_name === "Cliente Smoke Um" &&
        createdJson.trabalhador.projects[1].client_name === null,
      "POST projects com client_id/client_name"
    );
    ok(
      typeof createdJson.invite.url === "string" &&
        createdJson.invite.url.startsWith(`${API_BASE}/auth/set-password?token=`) &&
        createdJson.invite.sent === false &&
        (EXPECT_SENT
          ? createdJson.invite.pending === true && createdJson.invite.error === undefined
          : createdJson.invite.pending === undefined && typeof createdJson.invite.error === "string"),
      EXPECT_SENT
        ? "POST invite em segundo plano (pending=true, sent=false) + url"
        : "POST invite fallback sent=false + url"
    );
    const token0 = tokenFromUrl(createdJson.invite.url);
    ok(!JSON.stringify(createdJson.trabalhador).includes(token0), "token fora do objeto trabalhador");
    ok(
      !("token" in createdJson.trabalhador) &&
        !("password" in createdJson.trabalhador) &&
        !("password_hash" in createdJson.trabalhador),
      "sem password/token no trabalhador"
    );

    const dupRef = await call("POST", "/api/v1/trabalhadores", {
      key: adminKey,
      body: { full_name: "Dup", email: "smoke.dup@example.com", external_ref: "EQX-SMOKE-1" },
    });
    ok(dupRef.status === 409, "POST external_ref duplicado -> 409", `status=${dupRef.status}`);
    const dupEmail = await call("POST", "/api/v1/trabalhadores", {
      key: adminKey,
      body: { full_name: "Dup", email: "smoke.trabalhador@example.com", external_ref: "EQX-SMOKE-DUP" },
    });
    ok(dupEmail.status === 409, "POST email duplicado -> 409", `status=${dupEmail.status}`);

    // ── GET list / include / obras ──
    const listInclude = await call("GET", "/api/v1/trabalhadores?external_ref=EQX-SMOKE-1&include=projects", {
      key: readKey,
    });
    ok(
      listInclude.status === 200 &&
        listInclude.json.trabalhadores.length === 1 &&
        listInclude.json.trabalhadores[0].projects.length === 2 &&
        listInclude.json.trabalhadores[0].projects[0].client_id === c1,
      "GET ?external_ref&include=projects"
    );
    ok(listInclude.json.trabalhador.projects.length === 2, "GET devolve tambem trabalhador");
    const listPlain = await call("GET", "/api/v1/trabalhadores?external_ref=EQX-SMOKE-1", { key: readKey });
    ok(
      listPlain.status === 200 && !("projects" in listPlain.json.trabalhadores[0]),
      "GET sem include mantem resposta atual"
    );
    const byRef = await call("GET", "/api/v1/trabalhadores/EQX-SMOKE-1?include=projects", { key: readKey });
    ok(byRef.status === 200 && byRef.json.trabalhador.id === workerId, "GET /trabalhadores/:external_ref");

    const obras = await call("GET", "/api/v1/obras", { key: readKey });
    ok(
      obras.status === 200 &&
        obras.json.obras.length === 3 &&
        obras.json.obras[0].client_id === c1 &&
        obras.json.obras[0].client_name === "Cliente Smoke Um" &&
        obras.json.obras[0].client?.name === "Cliente Smoke Um" &&
        obras.json.obras[2].client_name === null,
      "GET /obras com client_id, client_name e client"
    );

    // ── PATCH email / disabled / external_ref ──
    const rolePatch = await call("PATCH", `/api/v1/trabalhadores/${workerId}`, {
      key: adminKey,
      body: { role: "admin" },
    });
    ok(rolePatch.status === 400, "PATCH role -> 400", `status=${rolePatch.status}`);
    const tvBefore = (await pool.query("SELECT token_version FROM users WHERE id = $1", [workerId])).rows[0]
      .token_version;
    const emailPatch = await call("PATCH", `/api/v1/trabalhadores/${workerId}`, {
      key: adminKey,
      body: { email: "smoke.novo@example.com" },
    });
    ok(
      emailPatch.status === 200 &&
        emailPatch.json.trabalhador.email === "smoke.novo@example.com" &&
        emailPatch.json.trabalhador.external_ref === "EQX-SMOKE-1",
      "PATCH email normalizado"
    );
    const tvAfterEmail = (await pool.query("SELECT token_version FROM users WHERE id = $1", [workerId])).rows[0]
      .token_version;
    ok(tvAfterEmail === tvBefore + 1, "PATCH email incrementa token_version");
    const profileEmail = (await pool.query("SELECT email FROM profiles WHERE id = $1", [workerId])).rows[0].email;
    ok(profileEmail === "smoke.novo@example.com", "PATCH email atualiza profiles.email");

    const worker2 = await call("POST", "/api/v1/trabalhadores", {
      key: adminKey,
      body: { full_name: "Worker Dois", email: "smoke.dois@example.com", external_ref: "EQX-SMOKE-2" },
    });
    ok(worker2.status === 201, "POST segundo worker -> 201");
    const worker2Id = worker2.json.trabalhador.id;
    const dupEmailPatch = await call("PATCH", `/api/v1/trabalhadores/${worker2Id}`, {
      key: adminKey,
      body: { email: "smoke.novo@example.com" },
    });
    ok(dupEmailPatch.status === 409, "PATCH email duplicado -> 409", `status=${dupEmailPatch.status}`);

    const disableWorker = await call("PATCH", `/api/v1/trabalhadores/${workerId}`, {
      key: adminKey,
      body: { disabled: true },
    });
    ok(
      disableWorker.status === 200 && disableWorker.json.trabalhador.disabled === true,
      "PATCH disabled=true"
    );
    const tvDisabled = (await pool.query("SELECT disabled, token_version FROM users WHERE id = $1", [workerId]))
      .rows[0];
    ok(tvDisabled.disabled === true && tvDisabled.token_version === tvAfterEmail + 1, "disable invalida sessoes");
    const reactivate = await call("PATCH", `/api/v1/trabalhadores/${workerId}`, {
      key: adminKey,
      body: { disabled: false },
    });
    ok(
      reactivate.status === 200 && reactivate.json.trabalhador.disabled === false,
      "PATCH disabled=false"
    );
    const lastAdmin = await call("PATCH", `/api/v1/trabalhadores/${adminId}`, {
      key: adminKey,
      body: { disabled: true },
    });
    ok(lastAdmin.status === 409, "PATCH desativar ultimo admin -> 409", `status=${lastAdmin.status}`);
    const unknownPatch = await call("PATCH", "/api/v1/trabalhadores/99999999-9999-4999-8999-999999999999", {
      key: adminKey,
      body: { disabled: true },
    });
    ok(unknownPatch.status === 404, "PATCH inexistente -> 404", `status=${unknownPatch.status}`);

    // ── Convites / resets (rotas reais de auth) ──
    const resend = await call("POST", `/api/v1/trabalhadores/${workerId}/resend-invite`, { key: adminKey });
    ok(
      resend.status === 200 &&
        resend.json.ok === true &&
        resend.json.sent === EXPECT_SENT &&
        typeof resend.json.url === "string" &&
        (EXPECT_SENT ? resend.json.error === undefined : typeof resend.json.error === "string"),
      "resend-invite pendente devolve url"
    );
    const tokenResent = tokenFromUrl(resend.json.url);
    const oldToken = await call("POST", "/api/auth/set-password", {
      body: { token: token0, password: "SmokePass123!" },
    });
    ok(oldToken.status === 400, "token de convite antigo invalidado -> 400", `status=${oldToken.status}`);
    const activated = await call("POST", "/api/auth/set-password", {
      body: { token: tokenResent, password: "SmokePass123!" },
    });
    ok(activated.status === 200, "consumir convite novo -> 200", `status=${activated.status}`);

    const reset1 = await call("POST", `/api/v1/trabalhadores/${workerId}/reset-password`, { key: adminKey });
    ok(
      reset1.status === 200 &&
        reset1.json.sent === EXPECT_SENT &&
        typeof reset1.json.url === "string" &&
        reset1.json.url.startsWith(`${API_BASE}/auth/reset-password?token=`),
      "reset-password ativo devolve url de reset"
    );
    const resetToken1 = tokenFromUrl(reset1.json.url);
    const consumedReset = await call("POST", "/api/auth/reset-password", {
      body: { token: resetToken1, password: "SmokeNova123!" },
    });
    ok(consumedReset.status === 200, "consumir reset -> 200", `status=${consumedReset.status}`);
    const reusedReset = await call("POST", "/api/auth/reset-password", {
      body: { token: resetToken1, password: "SmokeOutra123!" },
    });
    ok(reusedReset.status === 400, "reset de uso unico -> 400", `status=${reusedReset.status}`);

    const linkActive = await call("POST", `/api/v1/trabalhadores/${workerId}/invite-link`, { key: adminKey });
    ok(
      linkActive.status === 200 &&
        Object.keys(linkActive.json).sort().join(",") === "ok,url" &&
        linkActive.json.url.startsWith(`${API_BASE}/auth/reset-password?token=`),
      "invite-link ativo devolve reset"
    );
    const consumedLink = await call("POST", "/api/auth/reset-password", {
      body: { token: tokenFromUrl(linkActive.json.url), password: "SmokeLink123!" },
    });
    ok(consumedLink.status === 200, "consumir reset do invite-link -> 200", `status=${consumedLink.status}`);

    const linkPending = await call("POST", `/api/v1/trabalhadores/${worker2Id}/invite-link`, { key: adminKey });
    ok(
      linkPending.status === 200 &&
        linkPending.json.url.startsWith(`${API_BASE}/auth/set-password?token=`),
      "invite-link pendente devolve convite"
    );
    const activated2 = await call("POST", "/api/auth/set-password", {
      body: { token: tokenFromUrl(linkPending.json.url), password: "SmokeDois123!" },
    });
    ok(activated2.status === 200, "consumir convite do invite-link -> 200", `status=${activated2.status}`);

    const worker3 = await call("POST", "/api/v1/trabalhadores", {
      key: adminKey,
      body: { full_name: "Worker Tres", email: "smoke.tres@example.com", external_ref: "EQX-SMOKE-3" },
    });
    const worker3Id = worker3.json.trabalhador.id;
    const resetPending = await call("POST", `/api/v1/trabalhadores/${worker3Id}/reset-password`, { key: adminKey });
    ok(resetPending.status === 409, "reset-password pendente -> 409", `status=${resetPending.status}`);

    // Desativar worker2 e confirmar 409 nas acoes de convite/reset.
    const disable2 = await call("PATCH", `/api/v1/trabalhadores/${worker2Id}`, {
      key: adminKey,
      body: { disabled: true },
    });
    ok(disable2.status === 200, "desativar worker2");
    const disabledResend = await call("POST", `/api/v1/trabalhadores/${worker2Id}/resend-invite`, { key: adminKey });
    ok(disabledResend.status === 409, "resend-invite desativado -> 409", `status=${disabledResend.status}`);
    const disabledLink = await call("POST", `/api/v1/trabalhadores/${worker2Id}/invite-link`, { key: adminKey });
    ok(disabledLink.status === 409, "invite-link desativado -> 409", `status=${disabledLink.status}`);
    await call("PATCH", `/api/v1/trabalhadores/${worker2Id}`, { key: adminKey, body: { disabled: false } });

    // ── PUT obras ──
    const putAdd = await call("PUT", `/api/v1/trabalhadores/${workerId}/obras`, {
      key: adminKey,
      body: { project_ids: [p1, p2] },
    });
    ok(
      putAdd.status === 200 &&
        putAdd.json.projects.length === 2 &&
        putAdd.json.projects[0].name === "Obra Smoke A" &&
        putAdd.json.projects[1].client_name === "Cliente Smoke Dois",
      "PUT obras adiciona/atualiza"
    );
    const putOnlyP2 = await call("PUT", `/api/v1/trabalhadores/${workerId}/obras`, {
      key: adminKey,
      body: { project_ids: [p2] },
    });
    ok(
      putOnlyP2.status === 200 &&
        putOnlyP2.json.projects.length === 1 &&
        putOnlyP2.json.projects[0].id === p2,
      "PUT obras remove so as retiradas"
    );
    const putInvalid = await call("PUT", `/api/v1/trabalhadores/${workerId}/obras`, {
      key: adminKey,
      body: { project_ids: ["nao-uuid"] },
    });
    ok(putInvalid.status === 400, "PUT obras com id invalido -> 400", `status=${putInvalid.status}`);
    const putMissing = await call("PUT", `/api/v1/trabalhadores/${workerId}/obras`, {
      key: adminKey,
      body: { project_ids: ["99999999-9999-4999-8999-999999999999"] },
    });
    ok(putMissing.status === 400, "PUT obras inexistente -> 400", `status=${putMissing.status}`);
    const readPut = await call("PUT", `/api/v1/trabalhadores/${workerId}/obras`, {
      key: readKey,
      body: { project_ids: [p1] },
    });
    ok(readPut.status === 403, "PUT obras com chave read -> 403", `status=${readPut.status}`);

    // ── DELETE ──
    const delNoPass = await call("DELETE", `/api/v1/trabalhadores/${worker3Id}`, { key: adminKey });
    ok(delNoPass.status === 400, "DELETE sem password -> 400", `status=${delNoPass.status}`);
    const delWrong = await call("DELETE", `/api/v1/trabalhadores/${worker3Id}`, {
      key: adminKey,
      body: { password: "errada" },
    });
    ok(delWrong.status === 403, "DELETE password errada -> 403", `status=${delWrong.status}`);
    const delLastAdmin = await call("DELETE", `/api/v1/trabalhadores/${adminId}`, {
      key: adminKey,
      body: { password: DELETE_PASSWORD },
    });
    ok(delLastAdmin.status === 409, "DELETE ultimo admin -> 409", `status=${delLastAdmin.status}`);
    const delOk = await call("DELETE", `/api/v1/trabalhadores/${worker3Id}`, {
      key: adminKey,
      headers: { "x-admin-delete-password": DELETE_PASSWORD },
    });
    ok(delOk.status === 200 && delOk.json.ok === true, "DELETE com header password -> 200");
    const gone = await call("GET", "/api/v1/trabalhadores?external_ref=EQX-SMOKE-3", { key: readKey });
    ok(gone.json.trabalhador === null, "DELETE removeu o trabalhador");

    // Token nunca aparece em listagens.
    const listAll = await call("GET", "/api/v1/trabalhadores?role=worker", { key: readKey });
    const allTokens = [token0, tokenResent, resetToken1];
    ok(
      allTokens.every((token) => !listAll.text.includes(token)),
      "listagem nao expoe tokens"
    );

    // ── MCP ──
    const tools = await call("POST", "/api/mcp", {
      key: adminKey,
      ip: ip(),
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    const toolNames = (tools.json?.result?.tools || []).map((t) => t.name);
    ok(
      tools.status === 200 &&
        toolNames.includes("listar_trabalhadores") &&
        toolNames.includes("listar_obras") &&
        toolNames.includes("criar_trabalhador"),
      "MCP tools/list"
    );
    const mcpObras = await call("POST", "/api/mcp", {
      key: readKey,
      ip: ip(),
      body: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "listar_obras", arguments: {} } },
    });
    const mcpObrasJson = JSON.parse(mcpObras.json.result.content[0].text);
    ok(
      mcpObrasJson.obras[0].client_id === c1 && mcpObrasJson.obras[0].client_name === "Cliente Smoke Um",
      "MCP listar_obras com client_id/client_name"
    );
    const mcpList = await call("POST", "/api/mcp", {
      key: readKey,
      ip: ip(),
      body: {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "listar_trabalhadores",
          arguments: { external_ref: "EQX-SMOKE-1", include_projects: true },
        },
      },
    });
    const mcpListJson = JSON.parse(mcpList.json.result.content[0].text);
    ok(
      mcpListJson.perfis.length === 1 &&
        mcpListJson.perfis[0].disabled === false &&
        Array.isArray(mcpListJson.perfis[0].projects) &&
        mcpListJson.perfis[0].projects.length === 1,
      "MCP listar_trabalhadores com disabled/projects"
    );
    const mcpCreate = await call("POST", "/api/mcp", {
      key: adminKey,
      ip: ip(),
      body: {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "criar_trabalhador",
          arguments: { nome: "MCP Worker", email: "smoke.mcp@example.com", external_ref: "EQX-SMOKE-MCP" },
        },
      },
    });
    const mcpCreateJson = JSON.parse(mcpCreate.json.result.content[0].text);
    ok(
      mcpCreateJson.success === true && mcpCreateJson.external_ref === "EQX-SMOKE-MCP",
      "MCP criar_trabalhador com external_ref"
    );
    const mcpFind = await call("GET", "/api/v1/trabalhadores?external_ref=EQX-SMOKE-MCP", { key: readKey });
    ok(mcpFind.json.trabalhador?.external_ref === "EQX-SMOKE-MCP", "MCP external_ref visivel na API");

    // ── API admin de clientes e obras (v10.10) ──
    const noKeyClientes = await call("GET", "/api/v1/clientes");
    ok(
      noKeyClientes.status === 401 && noKeyClientes.json?.code === "UNAUTHENTICATED",
      "GET /clientes sem chave -> 401"
    );
    const readPostCliente = await call("POST", "/api/v1/clientes", {
      key: readKey,
      body: { name: "Sem Permissao" },
    });
    ok(
      readPostCliente.status === 403 && readPostCliente.json?.code === "FORBIDDEN",
      "POST /clientes com chave read -> 403"
    );
    const invalidCliente = await call("POST", "/api/v1/clientes", {
      key: adminKey,
      body: { name: "Cliente Invalido", logo_url: "javascript:alert(1)" },
    });
    ok(
      invalidCliente.status === 400 && invalidCliente.json?.code === "VALIDATION",
      "POST /clientes logo invalido -> 400"
    );
    const clienteRes = await call("POST", "/api/v1/clientes", {
      key: adminKey,
      body: { name: "Cliente Smoke API", logo_url: "https://example.com/smoke.png" },
    });
    ok(
      clienteRes.status === 201 &&
        clienteRes.json?.ok === true &&
        clienteRes.json.cliente?.name === "Cliente Smoke API" &&
        clienteRes.json.cliente?.projects_count === 0 &&
        clienteRes.headers.get("cache-control") === "no-store",
      "POST /clientes -> 201 {ok,cliente} com no-store"
    );
    const cNew = clienteRes.json.cliente.id;
    ok(!clienteRes.text.includes(adminKey), "resposta /clientes nao expoe chave");
    const dupCliente = await call("POST", "/api/v1/clientes", {
      key: adminKey,
      body: { name: " cliente smoke api " },
    });
    ok(
      dupCliente.status === 409 && dupCliente.json?.code === "CONFLICT",
      "POST /clientes duplicado -> 409"
    );

    const invalidObra = await call("POST", "/api/v1/obras", {
      key: adminKey,
      body: { name: "Obra Sem Cliente" },
    });
    ok(
      invalidObra.status === 400 && invalidObra.json?.code === "VALIDATION",
      "POST /obras sem client_id -> 400"
    );
    const obraRes = await call("POST", "/api/v1/obras", {
      key: adminKey,
      body: { name: "Obra Smoke API", number: "API-1", client_id: cNew, location: "Gaia" },
    });
    ok(
      obraRes.status === 201 &&
        obraRes.json?.ok === true &&
        obraRes.json.obra?.client_id === cNew &&
        obraRes.json.obra?.client_name === "Cliente Smoke API" &&
        obraRes.json.obra?.sheets_count === 0,
      "POST /obras -> 201 {ok,obra} com client_id/client_name"
    );
    const pNew = obraRes.json.obra.id;

    const listClientes = await call("GET", "/api/v1/clientes?q=smoke%20api", { key: readKey });
    ok(
      listClientes.status === 200 &&
        listClientes.json?.ok === true &&
        listClientes.json.clientes.length === 1 &&
        listClientes.json.clientes[0].id === cNew &&
        listClientes.json.clientes[0].projects_count === 1,
      "GET /clientes?q= com projects_count"
    );
    const listObras = await call("GET", `/api/v1/obras?client_id=${cNew}&q=api`, { key: readKey });
    ok(
      listObras.status === 200 &&
        listObras.json.obras.length === 1 &&
        listObras.json.obras[0].id === pNew &&
        listObras.json.obras[0].sheets_count === 0,
      "GET /obras?client_id&q com sheets_count"
    );
    const badSort = await call("GET", "/api/v1/obras?sort=invalido", { key: readKey });
    ok(
      badSort.status === 400 && badSort.json?.code === "VALIDATION",
      "GET /obras sort invalido -> 400"
    );

    const patchCliente = await call("PATCH", `/api/v1/clientes/${cNew}`, {
      key: adminKey,
      body: { logo_url: "/api/storage/branding/logo.png" },
    });
    ok(
      patchCliente.status === 200 &&
        patchCliente.json?.ok === true &&
        patchCliente.json.cliente?.logo_url === "/api/storage/branding/logo.png",
      "PATCH /clientes parcial"
    );
    const patchClienteConflict = await call("PATCH", `/api/v1/clientes/${cNew}`, {
      key: adminKey,
      body: { name: "Cliente Smoke Um" },
    });
    ok(
      patchClienteConflict.status === 409 && patchClienteConflict.json?.code === "CONFLICT",
      "PATCH /clientes nome duplicado -> 409"
    );
    const patchObra = await call("PATCH", `/api/v1/obras/${pNew}`, {
      key: adminKey,
      body: { location: "Porto", number: "API-2" },
    });
    ok(
      patchObra.status === 200 &&
        patchObra.json?.ok === true &&
        patchObra.json.obra?.location === "Porto" &&
        patchObra.json.obra?.number === "API-2",
      "PATCH /obras parcial"
    );
    const patchObraBadClient = await call("PATCH", `/api/v1/obras/${pNew}`, {
      key: adminKey,
      body: { client_id: "nao-e-uuid" },
    });
    ok(
      patchObraBadClient.status === 400 && patchObraBadClient.json?.code === "VALIDATION",
      "PATCH /obras client_id invalido -> 400"
    );

    // ── MCP hardening: obras exigem cliente (v10.12) ──
    const mcpObraNoClient = await call("POST", "/api/mcp", {
      key: adminKey,
      ip: ip(),
      body: {
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: { name: "criar_obra", arguments: { nome: "Obra MCP Sem Cliente" } },
      },
    });
    const mcpObraNoClientJson = JSON.parse(mcpObraNoClient.json.result.content[0].text);
    ok(
      typeof mcpObraNoClientJson.error === "string" && mcpObraNoClientJson.error.includes("cliente_id"),
      "MCP criar_obra sem cliente_id -> erro"
    );
    const mcpObra = await call("POST", "/api/mcp", {
      key: adminKey,
      ip: ip(),
      body: {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "criar_obra", arguments: { nome: "Obra MCP Smoke", cliente_id: cNew } },
      },
    });
    const mcpObraJson = JSON.parse(mcpObra.json.result.content[0].text);
    ok(
      mcpObraJson.success === true && mcpObraJson.obra?.client_id === cNew,
      "MCP criar_obra com cliente_id"
    );
    const mcpObraId = mcpObraJson.obra.id;
    const mcpObraClearClient = await call("POST", "/api/mcp", {
      key: adminKey,
      ip: ip(),
      body: {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: { name: "editar_obra", arguments: { id: mcpObraId, cliente_id: "" } },
      },
    });
    const mcpObraClearJson = JSON.parse(mcpObraClearClient.json.result.content[0].text);
    ok(
      typeof mcpObraClearJson.error === "string" && mcpObraClearJson.error.includes("cliente_id"),
      "MCP editar_obra nao permite remover cliente"
    );
    const mcpObraDel = await call("POST", "/api/mcp", {
      key: adminKey,
      ip: ip(),
      body: {
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: { name: "apagar_obra", arguments: { id: mcpObraId } },
      },
    });
    ok(
      JSON.parse(mcpObraDel.json.result.content[0].text).success === true,
      "MCP apagar_obra"
    );

    // Guardas de eliminacao (sem orfaos nem perda de historico).
    const delClienteComObra = await call("DELETE", `/api/v1/clientes/${cNew}`, { key: adminKey });
    ok(
      delClienteComObra.status === 409 && delClienteComObra.json?.code === "CONFLICT",
      "DELETE /clientes com obra -> 409"
    );
    const delObraComAtribuicao = await call("DELETE", `/api/v1/obras/${p2}`, { key: adminKey });
    ok(
      delObraComAtribuicao.status === 409 && delObraComAtribuicao.json?.code === "CONFLICT",
      "DELETE /obras com atribuicao -> 409"
    );
    const delObraLivre = await call("DELETE", `/api/v1/obras/${pNew}`, { key: adminKey });
    ok(
      delObraLivre.status === 200 && delObraLivre.json?.ok === true,
      "DELETE /obras sem dependencias -> 200"
    );
    const delClienteLivre = await call("DELETE", `/api/v1/clientes/${cNew}`, { key: adminKey });
    ok(
      delClienteLivre.status === 200 && delClienteLivre.json?.ok === true,
      "DELETE /clientes sem obras -> 200"
    );

    // Auditoria das operacoes admin (ator apiKey, sem chaves/tokens).
    const auditCreate = await pool.query(
      `SELECT actor_type, action, entity_type, entity_id, details FROM audit_log
       WHERE action = 'client.create' AND entity_id = $1`,
      [cNew]
    );
    ok(
      auditCreate.rows.length === 1 &&
        auditCreate.rows[0].actor_type === "apiKey" &&
        auditCreate.rows[0].entity_type === "client",
      "auditoria client.create (ator apiKey)"
    );
    const auditDelete = await pool.query(
      `SELECT actor_type, action, entity_type FROM audit_log
       WHERE action = 'project.delete' AND entity_id = $1`,
      [pNew]
    );
    ok(
      auditDelete.rows.length === 1 &&
        auditDelete.rows[0].actor_type === "apiKey" &&
        auditDelete.rows[0].entity_type === "project",
      "auditoria project.delete (ator apiKey)"
    );
    const auditLeak = await pool.query(
      `SELECT count(*)::int AS n FROM audit_log
       WHERE strpos(details::text, $1) > 0 OR strpos(coalesce(actor_label, ''), $1) > 0`,
      [adminKey]
    );
    ok(auditLeak.rows[0].n === 0, "auditoria sem chaves/tokens");

    // ── MCP hardening: apagar trabalhador exige ADMIN_DELETE_PASSWORD (v10.12) ──
    const mcpDelWorker = await call("POST", "/api/v1/trabalhadores", {
      key: adminKey,
      body: {
        full_name: "MCP Apagar",
        email: "smoke.mcpdelete@example.com",
        external_ref: "EQX-SMOKE-MCPDEL",
      },
    });
    const mcpDelWorkerId = mcpDelWorker.json.trabalhador.id;
    const mcpDelNoPass = await call("POST", "/api/mcp", {
      key: adminKey,
      ip: ip(),
      body: {
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: { name: "apagar_trabalhador", arguments: { id: mcpDelWorkerId } },
      },
    });
    const mcpDelNoPassJson = JSON.parse(mcpDelNoPass.json.result.content[0].text);
    ok(
      typeof mcpDelNoPassJson.error === "string" &&
        mcpDelNoPassJson.error.includes("Password de confirma"),
      "MCP apagar_trabalhador sem password -> erro"
    );
    const mcpDelWrongPass = await call("POST", "/api/mcp", {
      key: adminKey,
      ip: ip(),
      body: {
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: { name: "apagar_trabalhador", arguments: { id: mcpDelWorkerId, password: "errada" } },
      },
    });
    const mcpDelWrongJson = JSON.parse(mcpDelWrongPass.json.result.content[0].text);
    ok(
      typeof mcpDelWrongJson.error === "string" &&
        mcpDelWrongJson.error.includes("Password de confirma"),
      "MCP apagar_trabalhador com password errada -> erro"
    );
    const mcpDelOk = await call("POST", "/api/mcp", {
      key: adminKey,
      ip: ip(),
      body: {
        jsonrpc: "2.0",
        id: 32,
        method: "tools/call",
        params: {
          name: "apagar_trabalhador",
          arguments: { id: mcpDelWorkerId, password: DELETE_PASSWORD },
        },
      },
    });
    ok(
      JSON.parse(mcpDelOk.json.result.content[0].text).success === true,
      "MCP apagar_trabalhador com ADMIN_DELETE_PASSWORD"
    );
    const mcpDelGone = await call("GET", "/api/v1/trabalhadores?external_ref=EQX-SMOKE-MCPDEL", {
      key: readKey,
    });
    ok(mcpDelGone.json.trabalhador === null, "MCP apagar_trabalhador removeu a conta");

    // ── Importacao CSV (v10.12) ──
    const importCsv = [
      "full_name,email,external_ref,projects,role",
      `Import Smoke,smoke.import@example.com,EQX-SMOKE-IMPORT,${p1},admin`,
      "Import Invalido,email-invalido,EQX-SMOKE-IMPORT-BAD,,worker",
    ].join("\n");
    const importPreview = await call("POST", "/api/v1/import/trabalhadores", {
      key: adminKey,
      ip: ip(),
      body: { csv: importCsv },
    });
    ok(
      importPreview.status === 200 &&
        importPreview.json?.ok === true &&
        importPreview.json.dry_run === true &&
        importPreview.json.summary?.valid_rows === 1 &&
        importPreview.json.summary?.error_rows === 1,
      "POST /import/trabalhadores pre-visualizacao (dry_run por omissao)"
    );
    const importPreviewUser = await call("GET", "/api/v1/trabalhadores?external_ref=EQX-SMOKE-IMPORT", {
      key: readKey,
    });
    ok(importPreviewUser.json.trabalhador === null, "import dry_run nao cria conta");
    const importCommit = await call("POST", "/api/v1/import/trabalhadores", {
      key: adminKey,
      ip: ip(),
      body: { csv: importCsv, dry_run: false },
    });
    ok(
      importCommit.status === 201 &&
        importCommit.json?.ok === true &&
        importCommit.json.dry_run === false &&
        importCommit.json.summary?.created === 1 &&
        importCommit.json.summary?.failed === 1 &&
        typeof importCommit.json.rows?.[0]?.invite?.url === "string",
      "POST /import/trabalhadores commit -> 201"
    );
    const importWorker = await call("GET", "/api/v1/trabalhadores?external_ref=EQX-SMOKE-IMPORT&include=projects", {
      key: readKey,
    });
    ok(
      importWorker.json.trabalhador?.email === "smoke.import@example.com" &&
        importWorker.json.trabalhador?.projects?.length === 1,
      "import criou conta worker com obra"
    );
    const importAudit = await pool.query(
      `SELECT actor_type, details FROM audit_log WHERE action = 'import.workers' ORDER BY created_at DESC LIMIT 1`
    );
    ok(
      importAudit.rows.length === 1 && importAudit.rows[0].actor_type === "apiKey",
      "import auditado (import.workers, ator apiKey)"
    );
    const importToken = tokenFromUrl(importCommit.json.rows[0].invite.url);
    const importTokenLeak = await pool.query(
      `SELECT count(*)::int AS n FROM audit_log WHERE strpos(details::text, $1) > 0`,
      [importToken]
    );
    ok(importTokenLeak.rows[0].n === 0, "import: token fora da auditoria");
    const importRepeat = await call("POST", "/api/v1/import/trabalhadores", {
      key: adminKey,
      ip: ip(),
      body: { csv: importCsv, mode: "commit" },
    });
    ok(
      importRepeat.status === 200 &&
        importRepeat.json.summary?.created === 0 &&
        importRepeat.json.summary?.failed === 2,
      "import reenvio nao duplica (200, created=0)"
    );

    // ── Rate limit (IP dedicado) ──
    const rlIp = "10.99.77.77";
    for (let i = 0; i < 60; i++) {
      const res = await call("GET", "/api/v1/trabalhadores", { key: readKey, ip: rlIp });
      if (res.status !== 200) {
        ok(false, `rate limit: pedido ${i + 1} devia ser 200`, `status=${res.status}`);
      }
    }
    const limited = await call("GET", "/api/v1/trabalhadores", { key: readKey, ip: rlIp });
    ok(
      limited.status === 429 && Number(limited.headers.get("retry-after")) >= 1,
      "rate limit 60/min -> 429 com Retry-After",
      `status=${limited.status}`
    );
    // Chave admin: mais de 60 pedidos no mesmo IP continuam permitidos (limite por chave).
    const adminRlIp = "10.99.77.79";
    let adminRlOk = true;
    for (let i = 0; i < 61; i++) {
      const res = await call("GET", "/api/v1/trabalhadores", { key: adminKey, ip: adminRlIp });
      if (res.status !== 200) {
        adminRlOk = false;
        break;
      }
    }
    ok(adminRlOk, "rate limit admin: 61 pedidos no mesmo IP -> 200");

    console.log(`[smoke] OK: ${checks} verificacoes passaram contra ${API_BASE}`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error("[smoke] Falhou:", error?.message || error);
  process.exit(1);
});
