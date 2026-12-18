#!/usr/bin/env node
/**
 * Gere chaves API do Ledger (formato `ldg_...`) na base de dados local.
 *
 * A chave em claro so e mostrada uma vez: com `--output <ficheiro>` e escrita
 * nesse ficheiro (modo 600) e nunca impressa; sem `--output` e impressa uma
 * unica vez no stdout. Na BD fica apenas o SHA-256.
 *
 * Uso:
 *   DATABASE_URL=postgresql://... node scripts/create-api-key.mjs \
 *     --name "DSH Colaboradores" --role admin --output /home/dsh/eqx/.ledger_admin_token
 *
 * Flags:
 *   --name <nome>          nome do cliente/chave (obrigatorio para criar/revogar por nome)
 *   --role admin|read      role da chave (default: admin)
 *   --output <ficheiro>    escreve a chave nesse ficheiro (modo 600); se ja existir
 *                          e corresponder a uma chave ativa, reutiliza-a sem criar outra
 *   --rotate               revoga as chaves ativas com o mesmo nome e cria uma nova
 *   --revoke               revoga as chaves ativas com o nome indicado em --name
 *   --revoke-id <uuid>     revoga uma chave pelo id
 *   --list                 lista metadados das chaves (sem hash nem token)
 *   --help
 *
 * Exemplos:
 *   node scripts/create-api-key.mjs --name "DSH Colaboradores" --role admin --output /home/dsh/eqx/.ledger_admin_token
 *   node scripts/create-api-key.mjs --name "DSH Colaboradores" --rotate --output /home/dsh/eqx/.ledger_admin_token
 *   node scripts/create-api-key.mjs --name "DSH Colaboradores" --revoke
 *   node scripts/create-api-key.mjs --list
 */
import crypto from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadEnv } from "./lib/env.mjs";
import { createPool } from "./lib/db.mjs";

const API_KEY_PREFIX = "ldg_";
const ROLES = new Set(["admin", "read"]);

function parseArgs(argv) {
  const args = { role: "admin" };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === "--help" || raw === "-h") args.help = true;
    else if (raw === "--rotate") args.rotate = true;
    else if (raw === "--revoke") args.revoke = true;
    else if (raw === "--list") args.list = true;
    else if (raw.startsWith("--")) {
      const eq = raw.indexOf("=");
      const key = eq === -1 ? raw.slice(2) : raw.slice(2, eq);
      const value = eq === -1 ? argv[++i] : raw.slice(eq + 1);
      if (key === "name") args.name = value;
      else if (key === "role") args.role = value;
      else if (key === "output") args.output = value;
      else if (key === "revoke-id") args.revokeId = value;
      else {
        console.error(`[erro] Opcao desconhecida: ${raw}`);
        process.exit(1);
      }
    } else {
      console.error(`[erro] Argumento desconhecido: ${raw}`);
      process.exit(1);
    }
  }
  return args;
}

function usage() {
  console.log(`Gere chaves API do Ledger (ldg_...).

  node scripts/create-api-key.mjs --name "<nome>" [--role admin|read] [--output <ficheiro>] [--rotate]
  node scripts/create-api-key.mjs --name "<nome>" --revoke
  node scripts/create-api-key.mjs --revoke-id <uuid>
  node scripts/create-api-key.mjs --list

Usa DATABASE_URL (ou .env.local/.env). A chave em claro nao e guardada na BD.
Com --output, o ficheiro e criado com permissoes 600 e a chave nao e impressa.`);
}

function hashKey(key) {
  return crypto.createHash("sha256").update(key, "utf8").digest("hex");
}

function generateKey() {
  return `${API_KEY_PREFIX}${crypto.randomBytes(24).toString("hex")}`;
}

function readTokenFile(file) {
  try {
    const value = readFileSync(file, "utf8").trim();
    return value || null;
  } catch {
    return null;
  }
}

function writeTokenFile(file, key) {
  const dir = path.dirname(path.resolve(file));
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `${key}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // melhor esforco (ex.: sistemas de ficheiros sem chmod)
  }
}

async function main() {
  loadEnv();
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }

  if (args.role && !ROLES.has(args.role)) {
    console.error(`[erro] Role invalido: ${args.role} (use admin ou read).`);
    process.exit(1);
  }

  const pool = createPool();
  const client = await pool.connect();
  try {
    if (args.list) {
      const rows = await client.query(
        `SELECT id, client_name, role, revoked, created_at, last_used_at
           FROM api_keys
          ORDER BY created_at DESC`
      );
      if (rows.rowCount === 0) {
        console.log("[api-keys] Sem chaves registadas.");
      } else {
        for (const row of rows.rows) {
          const used = row.last_used_at ? `last_used=${new Date(row.last_used_at).toISOString()}` : "last_used=-";
          console.log(
            `${row.id}  ${row.client_name}  role=${row.role}  revoked=${row.revoked}  created=${new Date(
              row.created_at
            ).toISOString()}  ${used}`
          );
        }
      }
      return;
    }

    if (args.revokeId) {
      const updated = await client.query(
        `UPDATE api_keys SET revoked = true WHERE id = $1 AND revoked = false RETURNING id, client_name, role`,
        [args.revokeId]
      );
      if (updated.rowCount === 0) {
        console.error("[erro] Chave nao encontrada ou ja revogada.");
        process.exitCode = 1;
      } else {
        const row = updated.rows[0];
        console.log(`[api-keys] Chave revogada: id=${row.id} nome="${row.client_name}" role=${row.role}.`);
      }
      return;
    }

    if (args.revoke) {
      if (!args.name) {
        console.error("[erro] --revoke exige --name ou --revoke-id.");
        process.exit(1);
      }
      const updated = await client.query(
        `UPDATE api_keys SET revoked = true WHERE client_name = $1 AND revoked = false RETURNING id`,
        [args.name]
      );
      console.log(`[api-keys] ${updated.rowCount} chave(s) revogada(s) com o nome "${args.name}".`);
      return;
    }

    if (!args.name) {
      console.error("[erro] --name obrigatorio para criar uma chave.");
      process.exit(1);
    }

    const output = args.output ? path.resolve(args.output) : null;
    if (output && !args.rotate && existsSync(output)) {
      const existing = readTokenFile(output);
      if (existing) {
        const found = await client.query(
          `SELECT id, client_name, role FROM api_keys
            WHERE key_hash = $1 AND revoked = false AND client_name = $2 AND role = $3
            LIMIT 1`,
          [hashKey(existing), args.name, args.role]
        );
        if (found.rowCount > 0) {
          try {
            chmodSync(output, 0o600);
          } catch {
            // melhor esforco
          }
          console.log(
            `[api-keys] Chave existente reutilizada: id=${found.rows[0].id} nome="${found.rows[0].client_name}" role=${found.rows[0].role} ficheiro=${output}.`
          );
          return;
        }
      }
      console.log("[api-keys] Ficheiro de saida existe mas nao corresponde a uma chave admin ativa; a criar nova.");
    }

    if (args.rotate) {
      const revoked = await client.query(
        `UPDATE api_keys SET revoked = true WHERE client_name = $1 AND revoked = false RETURNING id`,
        [args.name]
      );
      if (revoked.rowCount > 0) {
        console.log(`[api-keys] ${revoked.rowCount} chave(s) anterior(es) revogada(s) com o nome "${args.name}".`);
      }
    }

    const key = generateKey();
    const inserted = await client.query(
      `INSERT INTO api_keys (client_name, key_hash, role) VALUES ($1, $2, $3) RETURNING id, client_name, role, created_at`,
      [args.name, hashKey(key), args.role]
    );
    const row = inserted.rows[0];

    if (output) {
      writeTokenFile(output, key);
      console.log(
        `[api-keys] Chave criada: id=${row.id} nome="${row.client_name}" role=${row.role} ficheiro=${output} (600). Token nao impresso.`
      );
    } else {
      console.log(`[api-keys] Chave criada: id=${row.id} nome="${row.client_name}" role=${row.role}.`);
      console.log("Guarda esta chave agora; nao volta a ser mostrada:");
      console.log(key);
    }
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[api-keys] Falhou:", err?.message || err);
  process.exit(1);
});
