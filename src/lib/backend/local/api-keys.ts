import crypto from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { apiKeys } from "@/lib/db/schema";
import { hashApiKey } from "@/lib/auth/tokens";
import { requireAdminUser } from "../authz";
import type { Actor } from "../authz";
import { NotFoundError, ValidationError } from "../errors";
import type { ApiKeyDTO, ApiKeyInput } from "../types";
import { requireString, requireUuid } from "../validation";
import type { DbExecutor } from "./executor";
import { toApiKeyDTO } from "./mappers";
import { recordAudit } from "@/lib/audit";

const API_KEY_PREFIX = "ldg_";

export async function authenticateApiKey(db: DbExecutor, rawKey: string): Promise<Actor | null> {
  if (typeof rawKey !== "string") return null;
  const key = rawKey.trim();
  if (!key) return null;
  const keyHash = hashApiKey(key);
  const rows = await db.select().from(apiKeys).where(eq(apiKeys.keyHash, keyHash)).limit(1);
  if (rows.length === 0 || rows[0].revoked) return null;
  const row = rows[0];
  await db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, row.id));
  return { kind: "apiKey", role: row.role, keyId: row.id, clientName: row.clientName };
}

export async function listApiKeys(db: DbExecutor, actor: Actor): Promise<ApiKeyDTO[]> {
  // Gestão de chaves: apenas sessão hr/admin (ou system); API keys não gerem chaves.
  requireAdminUser(actor, { allowApiKeyAdmin: false, allowSystem: true });
  const rows = await db.select().from(apiKeys).orderBy(desc(apiKeys.createdAt));
  return rows.map(toApiKeyDTO);
}

export async function createApiKey(
  db: DbExecutor,
  actor: Actor,
  input: ApiKeyInput
): Promise<{ key: string; record: ApiKeyDTO }> {
  requireAdminUser(actor, { allowApiKeyAdmin: false, allowSystem: true });
  const clientName = requireString(input.client_name, "client_name", { max: 120 });
  const role = input.role === "admin" ? "admin" : "read";
  if (input.role !== undefined && input.role !== "read" && input.role !== "admin") {
    throw new ValidationError("Role de API key inválido (read ou admin).");
  }
  // Formato: ldg_<48 hex> (24 bytes aleatórios). Só o SHA-256 fica na BD.
  const key = `${API_KEY_PREFIX}${crypto.randomBytes(24).toString("hex")}`;
  const keyHash = hashApiKey(key);
  const [row] = await db.insert(apiKeys).values({ clientName, keyHash, role }).returning();
  await recordAudit(db, {
    actor,
    action: "api_key.create",
    entityType: "api_key",
    entityId: row.id,
    details: { client_name: row.clientName, role: row.role },
  });
  return { key, record: toApiKeyDTO(row) };
}

export async function revokeApiKey(db: DbExecutor, actor: Actor, id: string): Promise<ApiKeyDTO> {
  requireAdminUser(actor, { allowApiKeyAdmin: false, allowSystem: true });
  const targetId = requireUuid(id, "id");
  const [updated] = await db
    .update(apiKeys)
    .set({ revoked: true })
    .where(eq(apiKeys.id, targetId))
    .returning();
  if (!updated) throw new NotFoundError("API key não encontrada.");
  await recordAudit(db, {
    actor,
    action: "api_key.revoke",
    entityType: "api_key",
    entityId: targetId,
    details: { client_name: updated.clientName, role: updated.role },
  });
  return toApiKeyDTO(updated);
}

export { API_KEY_PREFIX };
