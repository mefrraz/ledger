import type { Database } from "@/lib/db";

/**
 * Operações de query disponíveis tanto numa ligação normal como numa
 * transação (`tx`). Usar para helpers que podem correr dentro de transações.
 */
export type QueryExecutor = Pick<Database, "select" | "insert" | "update" | "delete" | "execute">;

/**
 * Alias histórico: por omissão os helpers aceitam qualquer QueryExecutor.
 * Funções que abrem transações (`db.transaction`) recebem `Database`.
 */
export type DbExecutor = QueryExecutor;

export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
