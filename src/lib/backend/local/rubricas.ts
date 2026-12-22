import { and, desc, eq } from "drizzle-orm";
import { rubricas } from "@/lib/db/schema";
import { isAdminRole, requireRead } from "../authz";
import type { Actor } from "../authz";
import { ForbiddenError, NotFoundError, UnauthenticatedError, ValidationError } from "../errors";
import type { ListRubricasFilter, RubricaDTO, RubricaInput } from "../types";
import { requireString, requireUuid } from "../validation";
import type { DbExecutor } from "./executor";
import { toRubricaDTO } from "./mappers";

const BUCKET_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function assertBucket(bucket: string): string {
  if (!BUCKET_RE.test(bucket)) throw new ValidationError("Bucket inválido.");
  return bucket;
}

function assertPath(path: string): string {
  const value = requireString(path, "path", { max: 512 });
  if (value.startsWith("/") || value.includes("\\") || value.includes("..") || value.includes("\0")) {
    throw new ValidationError("Caminho inválido.");
  }
  return value;
}

function canManageRubrica(actor: Actor, ownerId: string | null): boolean {
  if (actor.kind === "system") return true;
  if (actor.kind === "apiKey") return actor.role === "admin";
  if (isAdminRole(actor.role)) return true;
  return ownerId !== null && ownerId === actor.userId;
}

export async function getRubrica(
  db: DbExecutor,
  actor: Actor | null,
  bucket: string,
  path: string
): Promise<RubricaDTO> {
  const b = assertBucket(bucket);
  const p = assertPath(path);
  const rows = await db
    .select()
    .from(rubricas)
    .where(and(eq(rubricas.bucket, b), eq(rubricas.path, p)))
    .limit(1);
  if (rows.length === 0) throw new NotFoundError("Ficheiro não encontrado.");
  const row = rows[0];
  if (row.isPublic) return toRubricaDTO(row);
  if (!actor) throw new UnauthenticatedError();
  if (actor.kind === "apiKey") return toRubricaDTO(row);
  if (actor.kind === "system" || isAdminRole(actor.role)) return toRubricaDTO(row);
  if (actor.userId !== row.ownerId) throw new ForbiddenError("Sem acesso a este ficheiro.");
  return toRubricaDTO(row);
}

export async function listRubricas(
  db: DbExecutor,
  actor: Actor,
  filter: ListRubricasFilter = {}
): Promise<RubricaDTO[]> {
  requireRead(actor);
  const conditions = [];
  if (filter.bucket) conditions.push(eq(rubricas.bucket, assertBucket(filter.bucket)));
  let ownerFilter = filter.owner_id;
  if (actor.kind === "user" && !isAdminRole(actor.role)) {
    if (ownerFilter && ownerFilter !== actor.userId) throw new ForbiddenError("Sem acesso a ficheiros de outro utilizador.");
    ownerFilter = actor.userId;
  }
  if (ownerFilter) conditions.push(eq(rubricas.ownerId, requireUuid(ownerFilter, "owner_id")));
  const rows = await db
    .select()
    .from(rubricas)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(rubricas.createdAt));
  return rows.map(toRubricaDTO);
}

export async function createRubrica(
  db: DbExecutor,
  actor: Actor | null,
  input: RubricaInput
): Promise<RubricaDTO> {
  if (!actor) throw new UnauthenticatedError();
  if (actor.kind === "user") {
    // Workers podem criar as suas próprias rubricas (privadas); hr/admin qualquer.
    if (!isAdminRole(actor.role) && actor.role !== "worker") throw new ForbiddenError();
  } else if (actor.kind === "apiKey") {
    if (actor.role !== "admin") throw new ForbiddenError("API key sem permissão de escrita.");
  }
  const bucket = assertBucket(input.bucket ?? "rubricas");
  const path = assertPath(input.path);
  const mimeType = requireString(input.mime_type, "mime_type", { max: 120 });
  if (!Number.isInteger(input.size_bytes) || input.size_bytes < 0) {
    throw new ValidationError("size_bytes inválido.");
  }
  let ownerId: string | null = input.owner_id ? requireUuid(input.owner_id, "owner_id") : null;
  let isPublic = Boolean(input.is_public);
  if (actor.kind === "user" && !isAdminRole(actor.role)) {
    if (ownerId && ownerId !== actor.userId) throw new ForbiddenError("Só pode criar ficheiros para si.");
    ownerId = actor.userId;
    isPublic = false; // rubricas de trabalhadores são privadas
  }
  const [row] = await db
    .insert(rubricas)
    .values({ bucket, path, ownerId, mimeType, sizeBytes: input.size_bytes, isPublic })
    .returning();
  return toRubricaDTO(row);
}

export async function deleteRubricaMetadata(
  db: DbExecutor,
  actor: Actor | null,
  bucket: string,
  path: string
): Promise<RubricaDTO> {
  const record = await getRubrica(db, actor, bucket, path);
  if (!actor) throw new UnauthenticatedError();
  if (!canManageRubrica(actor, record.owner_id)) throw new ForbiddenError("Sem permissão para apagar este ficheiro.");
  await db.delete(rubricas).where(and(eq(rubricas.bucket, record.bucket), eq(rubricas.path, record.path)));
  return record;
}
