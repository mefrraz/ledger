/**
 * Storage local em disco (sem Supabase Storage).
 * Layout: <STORAGE_DIR>/rubricas/<ownerId>/<uuid>.<ext> (privado)
 *         <STORAGE_DIR>/branding/<nome> (público)
 * Paths validados; leitura rejeita symlinks e travessia; escrita atómica e 0600.
 */
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, lstat, mkdir, readFile, realpath, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { ConflictError, NotFoundError, ValidationError } from "@/lib/backend/errors";
import {
  BRANDING_BUCKET,
  RUBRICA_BUCKET,
  assertBrandingName,
  assertSafeSegment,
  brandingUrl,
  buildRubricaPath,
  extensionForMime,
  mimeForExtension,
  normalizeStoragePath,
  resolveWithinRoot,
  rubricaUrl,
  validateRubricaFile,
  type ValidatedRubricaFile,
} from "./paths";

export interface StoredObject {
  data: Buffer;
  contentType: string;
  size: number;
  path: string;
}

export interface LocalStorage {
  root: string;
  /** put/get/delete genéricos (bucket + key relativa). */
  put(bucket: string, key: string, data: Uint8Array, contentType: string): Promise<{ path: string; url: string }>;
  get(bucket: string, key: string): Promise<StoredObject>;
  delete(bucket: string, key: string): Promise<boolean>;
  exists(bucket: string, key: string): Promise<boolean>;
  publicUrl(bucket: string, key: string): string;
  // Rubricas (imagens de assinatura)
  putRubrica(ownerId: string, file: { data: Uint8Array; mimeType: string; maxBytes?: number }): Promise<{
    path: string;
    url: string;
    mimeType: string;
    extension: string;
    size: number;
  }>;
  getRubrica(relativePath: string): Promise<StoredObject>;
  deleteRubrica(relativePath: string): Promise<boolean>;
  // Branding (logos públicos)
  putBranding(name: string, data: Uint8Array, contentType: string): Promise<{ name: string; url: string }>;
  getBranding(name: string): Promise<StoredObject>;
}

const BRANDING_MAX_BYTES = 2 * 1024 * 1024;
const BRANDING_MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
};

async function ensureRoot(root: string): Promise<string> {
  const absolute = path.resolve(root);
  await mkdir(absolute, { recursive: true, mode: 0o700 });
  return absolute;
}

function bucketRoot(root: string, bucket: string): string {
  const safeBucket = assertSafeSegment(bucket, "bucket");
  if (safeBucket !== RUBRICA_BUCKET && safeBucket !== BRANDING_BUCKET) {
    throw new ValidationError("Bucket inválido.");
  }
  return path.join(root, safeBucket);
}

async function safeExistingFile(root: string, bucket: string, key: string): Promise<string> {
  const normalized = normalizeStoragePath(key);
  const base = bucketRoot(root, bucket);
  const target = resolveWithinRoot(base, normalized);
  let stat;
  try {
    stat = await lstat(target);
  } catch {
    throw new NotFoundError("Ficheiro não encontrado.");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new NotFoundError("Ficheiro não encontrado.");
  // Confirma que o caminho real continua dentro da raiz (proteção extra).
  const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(target)]);
  if (!realTarget.startsWith(realRoot + path.sep)) throw new NotFoundError("Ficheiro não encontrado.");
  return target;
}

export function createLocalStorage(options: { root: string }): LocalStorage {
  const root = path.resolve(options.root);

  async function put(
    bucket: string,
    key: string,
    data: Uint8Array,
    contentType: string
  ): Promise<{ path: string; url: string }> {
    const normalized = normalizeStoragePath(key);
    await ensureRoot(root);
    const base = bucketRoot(root, bucket);
    const target = resolveWithinRoot(base, normalized);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    try {
      // `wx` evita sobrescrever ficheiros existentes (colisão de chave).
      await writeFile(target, data, { flag: "wx", mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new ConflictError("Já existe um ficheiro com esse caminho.");
      }
      throw error;
    }
    return { path: normalized, url: publicUrl(bucket, normalized) };
  }

  async function get(bucket: string, key: string): Promise<StoredObject> {
    const normalized = normalizeStoragePath(key);
    const target = await safeExistingFile(root, bucket, normalized);
    const data = await readFile(target);
    const ext = path.extname(normalized).slice(1);
    return {
      data,
      contentType: mimeForExtension(ext),
      size: data.length,
      path: normalized,
    };
  }

  async function del(bucket: string, key: string): Promise<boolean> {
    const normalized = normalizeStoragePath(key);
    const base = bucketRoot(root, bucket);
    const target = resolveWithinRoot(base, normalized);
    try {
      await unlink(target);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  async function exists(bucket: string, key: string): Promise<boolean> {
    try {
      await access(await safeExistingFile(root, bucket, key), fsConstants.R_OK);
      return true;
    } catch {
      return false;
    }
  }

  function publicUrl(bucket: string, key: string): string {
    const normalized = normalizeStoragePath(key);
    if (bucket === RUBRICA_BUCKET) return rubricaUrl(normalized);
    if (bucket === BRANDING_BUCKET) return brandingUrl(normalized);
    throw new ValidationError("Bucket inválido.");
  }

  async function putRubrica(
    ownerId: string,
    file: { data: Uint8Array; mimeType: string; maxBytes?: number }
  ) {
    const validated: ValidatedRubricaFile = validateRubricaFile(file);
    const relativePath = buildRubricaPath(ownerId, validated.extension);
    const stored = await put(RUBRICA_BUCKET, relativePath, validated.data, validated.mimeType);
    return {
      path: stored.path,
      url: stored.url,
      mimeType: validated.mimeType,
      extension: validated.extension,
      size: validated.size,
    };
  }

  async function getRubrica(relativePath: string): Promise<StoredObject> {
    const normalized = normalizeStoragePath(relativePath);
    if (normalized.split("/").length !== 2) throw new ValidationError("Caminho de rubrica inválido.");
    return get(RUBRICA_BUCKET, normalized);
  }

  async function deleteRubrica(relativePath: string): Promise<boolean> {
    const normalized = normalizeStoragePath(relativePath);
    return del(RUBRICA_BUCKET, normalized);
  }

  async function putBranding(name: string, data: Uint8Array, contentType: string): Promise<{ name: string; url: string }> {
    const safeName = assertBrandingName(name);
    const mime = (contentType || "").split(";")[0].trim().toLowerCase();
    if (!BRANDING_MIME_EXTENSIONS[mime]) {
      throw new ValidationError("Tipo de ficheiro de marca não permitido (png, jpg, gif, webp, svg).");
    }
    if (data.byteLength === 0) throw new ValidationError("Ficheiro vazio.");
    if (data.byteLength > BRANDING_MAX_BYTES) throw new ValidationError("Ficheiro de marca demasiado grande (máximo 2 MB).");
    const stored = await put(BRANDING_BUCKET, safeName, data, mime);
    return { name: safeName, url: stored.url };
  }

  async function getBranding(name: string): Promise<StoredObject> {
    const safeName = assertBrandingName(name);
    const object = await get(BRANDING_BUCKET, safeName);
    const ext = path.extname(safeName).slice(1).toLowerCase();
    if (BRANDING_MIME_EXTENSIONS[object.contentType]) return object;
    if (ext === "svg") return { ...object, contentType: "image/svg+xml" };
    return object;
  }

  return {
    root,
    put,
    get,
    delete: del,
    exists,
    publicUrl,
    putRubrica,
    getRubrica,
    deleteRubrica,
    putBranding,
    getBranding,
  };
}

export { extensionForMime, randomUUID };
