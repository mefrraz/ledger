/**
 * Ponto de entrada da camada de backend.
 *
 * `getBackend()` devolve a implementação `local` (Drizzle/Postgres) quando
 * DATA_BACKEND=local. Com DATA_BACKEND=supabase, as páginas/rotas existentes
 * continuam a usar diretamente o cliente Supabase (fase de transição); o
 * adapter Supabase para esta interface não faz parte desta fase.
 */
import { getConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import { NotImplementedError } from "./errors";
import { createLocalBackend } from "./local";
import type { Backend } from "./types";

export * from "./types";
export * from "./errors";
export * from "./authz";
export { createLocalBackend } from "./local";

let cachedDb: unknown = null;
let cachedBackend: Backend | null = null;

export function getBackend(): Backend {
  const config = getConfig();
  if (config.dataBackend === "local") {
    const db = getDb();
    if (cachedBackend && cachedDb === db) return cachedBackend;
    cachedDb = db;
    cachedBackend = createLocalBackend(db);
    return cachedBackend;
  }
  throw new NotImplementedError(
    "DATA_BACKEND=supabase: usa o cliente Supabase existente (src/lib/supabase/*) até à migração das páginas/rotas."
  );
}
