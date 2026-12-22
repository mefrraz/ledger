#!/usr/bin/env node
/**
 * Cria/garante um utilizador local (admin por omissão). Idempotente.
 *
 * Uso:
 *   npm run create-admin -- --email admin@example.com --password 'S3gura...' --role admin --name "Admin"
 *   ADMIN_EMAIL=admin@example.com ADMIN_PASSWORD='S3gura...' npm run create-admin
 *
 * Flags:
 *   --email <email>            (ou env ADMIN_EMAIL)
 *   --password <password>      (ou env ADMIN_PASSWORD) - só necessária ao criar
 *   --role admin|hr|worker     (ou env ADMIN_ROLE; default admin)
 *   --name "Nome Completo"     (ou env ADMIN_NAME)
 *   --reset-password           reescreve a password de um utilizador existente
 *                              (ou env ADMIN_RESET_PASSWORD=1)
 *   --help
 *
 * Se o utilizador já existir: garante o profile/role, reativa a conta e não
 * reescreve a password sem --reset-password. Nunca imprime a password.
 */
import { loadEnv } from "./lib/env.mjs";
import { createPool } from "./lib/db.mjs";
import { hashPassword } from "./lib/argon2.mjs";

const ROLES = new Set(["admin", "hr", "worker"]);
const MIN_PASSWORD_LENGTH = 10;
const MAX_PASSWORD_LENGTH = 128;

// Espelha src/lib/password-policy.ts (v10.7): 10..128 e pelo menos 3 de 4 tipos.
function passwordPolicyError(password) {
  if (typeof password !== "string" || password.length === 0) return "A password é obrigatória.";
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `A password deve ter pelo menos ${MIN_PASSWORD_LENGTH} caracteres.`;
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return `A password não pode exceder ${MAX_PASSWORD_LENGTH} caracteres.`;
  }
  let classes = 0;
  if (/[a-z]/.test(password)) classes += 1;
  if (/[A-Z]/.test(password)) classes += 1;
  if (/[0-9]/.test(password)) classes += 1;
  if (/[^A-Za-z0-9\s]/.test(password)) classes += 1;
  if (classes < 3) {
    return "A password deve incluir pelo menos 3 destes 4 tipos: letras minúsculas, letras maiúsculas, números e símbolos.";
  }
  return null;
}

function parseArgs(argv) {
  const args = { resetPassword: false };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === "--help" || raw === "-h") args.help = true;
    else if (raw === "--reset-password") args.resetPassword = true;
    else if (raw.startsWith("--")) {
      const eq = raw.indexOf("=");
      const key = eq === -1 ? raw.slice(2) : raw.slice(2, eq);
      const value = eq === -1 ? argv[++i] : raw.slice(eq + 1);
      if (key === "email") args.email = value;
      else if (key === "password") args.password = value;
      else if (key === "role") args.role = value;
      else if (key === "name") args.name = value;
      else {
        console.error(`[erro] Opção desconhecida: ${raw}`);
        process.exit(1);
      }
    }
  }
  return args;
}

function usage() {
  console.log(`Cria ou atualiza um utilizador local (idempotente).

  npm run create-admin -- --email <email> --password <password> [--role admin|hr|worker] [--name "Nome"] [--reset-password]

Variáveis de ambiente equivalentes: ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_ROLE, ADMIN_NAME, ADMIN_RESET_PASSWORD=1.

Se o utilizador já existir, o profile/role é garantido e a password só é alterada com --reset-password.`);
}

async function main() {
  loadEnv();
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }

  const email = (args.email || process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const role = (args.role || process.env.ADMIN_ROLE || "admin").trim().toLowerCase();
  const resetPassword = args.resetPassword || ["1", "true", "yes"].includes(String(process.env.ADMIN_RESET_PASSWORD || "").toLowerCase());
  const password = args.password || process.env.ADMIN_PASSWORD;
  const name = args.name || process.env.ADMIN_NAME;

  if (!email) {
    console.error("[erro] Email obrigatório: --email ou ADMIN_EMAIL.");
    process.exit(1);
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.error(`[erro] Email inválido: ${email}`);
    process.exit(1);
  }
  if (!ROLES.has(role)) {
    console.error(`[erro] Role inválido: ${role} (use admin, hr ou worker).`);
    process.exit(1);
  }

  const pool = createPool();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const existing = await client.query(
      `SELECT u.id, u.token_version, u.disabled, u.password_hash, p.full_name, p.role
         FROM users u
         LEFT JOIN profiles p ON p.id = u.id
        WHERE lower(u.email) = $1
        FOR UPDATE OF u`,
      [email]
    );

    let userId;
    let outcome;
    let passwordChanged = false;
    let roleChanged = false;

    if (existing.rowCount === 0) {
      if (!password) {
        throw new Error("Password obrigatória para criar o utilizador: --password ou ADMIN_PASSWORD.");
      }
      const policyError = passwordPolicyError(password);
      if (policyError) throw new Error(policyError);
      const passwordHash = await hashPassword(password);
      const fullName = name?.trim() || email.split("@")[0];
      const inserted = await client.query(
        `INSERT INTO users (email, password_hash, email_verified_at) VALUES ($1, $2, now()) RETURNING id`,
        [email, passwordHash]
      );
      userId = inserted.rows[0].id;
      await client.query(
        `INSERT INTO profiles (id, full_name, email, role, onboarded)
         VALUES ($1, $2, $3, $4, true)
         ON CONFLICT (id) DO UPDATE
           SET full_name = EXCLUDED.full_name, email = EXCLUDED.email, role = EXCLUDED.role, onboarded = true, updated_at = now()`,
        [userId, fullName, email, role]
      );
      outcome = "criado";
      passwordChanged = true;
    } else {
      const row = existing.rows[0];
      userId = row.id;
      const currentRole = row.role || "worker";
      const fullName = name?.trim() || row.full_name || email.split("@")[0];

      if (row.disabled) {
        await client.query(`UPDATE users SET disabled = false, token_version = token_version + 1 WHERE id = $1`, [userId]);
      }

      if (resetPassword) {
        if (!password) throw new Error("--reset-password exige --password/ADMIN_PASSWORD.");
        const policyError = passwordPolicyError(password);
        if (policyError) throw new Error(policyError);
        const passwordHash = await hashPassword(password);
        await client.query(
          `UPDATE users SET password_hash = $2, token_version = token_version + 1 WHERE id = $1`,
          [userId, passwordHash]
        );
        passwordChanged = true;
      }

      if (currentRole !== role || row.full_name !== fullName || row.disabled) {
        roleChanged = currentRole !== role;
        if (roleChanged) {
          await client.query(`UPDATE users SET token_version = token_version + 1 WHERE id = $1`, [userId]);
        }
        await client.query(
          `INSERT INTO profiles (id, full_name, email, role, onboarded)
           VALUES ($1, $2, $3, $4, true)
           ON CONFLICT (id) DO UPDATE
             SET full_name = EXCLUDED.full_name, email = EXCLUDED.email, role = EXCLUDED.role, onboarded = true, updated_at = now()`,
          [userId, fullName, email, role]
        );
      }

      outcome = "já existia";
    }

    await client.query("COMMIT");

    console.log(`[create-admin] Utilizador ${outcome}: ${email} (role=${role}, id=${userId}).`);
    if (existing.rowCount > 0) {
      if (passwordChanged) console.log("[create-admin] Password reescrita e sessões invalidadas.");
      else if (password) console.log("[create-admin] Password fornecida ignorada (usa --reset-password para a alterar).");
      else console.log("[create-admin] Password mantida.");
    }
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[create-admin] Falhou:", err?.message || err);
  process.exit(1);
});
