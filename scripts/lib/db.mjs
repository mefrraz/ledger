/** Ligação Postgres para scripts (pg + Drizzle). */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { requireEnv } from "./env.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export function createPool() {
  const connectionString = requireEnv(
    "DATABASE_URL",
    "Exemplo: postgresql://ledger:ledger@localhost:5432/ledger"
  );
  const pool = new pg.Pool({ connectionString, max: 5, application_name: "ledger-script" });
  pool.on("error", (err) => console.error("[db] erro:", err.message));
  return pool;
}

export function createDrizzle(pool) {
  return drizzle(pool);
}

export async function runMigrations(pool) {
  const db = createDrizzle(pool);
  const migrationsFolder = path.join(REPO_ROOT, "drizzle");
  if (!existsSync(migrationsFolder)) {
    throw new Error(`Pasta de migrações não encontrada: ${migrationsFolder}`);
  }
  await migrate(db, { migrationsFolder });
}
