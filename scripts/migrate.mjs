#!/usr/bin/env node
/**
 * Aplica as migrações Drizzle (`drizzle/`), incluindo triggers.
 * Idempotente: o migrator da Drizzle registra o que já foi aplicado em
 * `drizzle.__drizzle_migrations`; correr duas vezes não repete SQL.
 *
 * Uso: npm run db:migrate
 */
import { loadEnv } from "./lib/env.mjs";
import { createPool, runMigrations } from "./lib/db.mjs";

async function main() {
  loadEnv();
  const pool = createPool();
  try {
    await runMigrations(pool);
    console.log("[db:migrate] Migrações aplicadas com sucesso.");
  } finally {
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[db:migrate] Falhou:", err?.message || err);
  if (String(err?.message || "").includes("ECONNREFUSED")) {
    console.error("  A base de dados não está acessível. Verifica DATABASE_URL e se o Postgres está a correr.");
  }
  process.exit(1);
});
