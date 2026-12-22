/**
 * Ligação Postgres local (Drizzle + node-postgres).
 * A pool é criada de forma lazy e reutilizada (singleton em globalThis para
 * sobreviver a hot reload em desenvolvimento).
 */
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { getConfig } from "@/lib/config";
import * as schema from "./schema";

export type Database = NodePgDatabase<typeof schema>;

export interface DatabaseConnection {
  db: Database;
  pool: Pool;
  close: () => Promise<void>;
}

/** Cria uma ligação independente (usada pelos testes e por scripts). */
export function createDatabase(
  connectionString: string,
  options: { max?: number; applicationName?: string } = {}
): DatabaseConnection {
  const pool = new Pool({
    connectionString,
    max: options.max ?? 10,
    application_name: options.applicationName ?? "ledger",
  });
  // Sem este handler, um erro de idle client derruba o processo.
  pool.on("error", (err) => {
    console.error("[db] idle client error:", err.message);
  });
  const db = drizzle(pool, { schema });
  return {
    db,
    pool,
    close: async () => {
      await pool.end();
    },
  };
}

type GlobalDb = {
  __ledgerConnection?: DatabaseConnection;
};

const globalForDb = globalThis as unknown as GlobalDb;

/**
 * Obtém a ligação da aplicação (singleton). Só deve ser chamada com
 * DATA_BACKEND=local; lança ConfigError se DATABASE_URL faltar.
 */
export function getDbConnection(): DatabaseConnection {
  if (globalForDb.__ledgerConnection) return globalForDb.__ledgerConnection;
  const config = getConfig();
  if (config.dataBackend !== "local") {
    throw new Error("getDb() só está disponível com DATA_BACKEND=local");
  }
  if (!config.databaseUrl) {
    throw new Error("DATABASE_URL não configurado");
  }
  const connection = createDatabase(config.databaseUrl);
  globalForDb.__ledgerConnection = connection;
  return connection;
}

export function getDb(): Database {
  return getDbConnection().db;
}

/** Fecha a ligação singleton (usado em testes/scripts e shutdown). */
export async function closeDb(): Promise<void> {
  const connection = globalForDb.__ledgerConnection;
  globalForDb.__ledgerConnection = undefined;
  if (connection) await connection.close();
}

/** Verifica se a base de dados responde (healthcheck). */
export async function pingDatabase(): Promise<boolean> {
  const connection = getDbConnection();
  await connection.pool.query("select 1");
  return true;
}

export { schema };
