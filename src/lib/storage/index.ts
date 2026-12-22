/**
 * Storage local + backend (metadados e autorização).
 *
 * - `getStorageService()`: usado pelas rotas e exportações (Node runtime).
 * - `getStorage()`: apenas ficheiros (sem BD), para scripts/testes.
 * - Cliente (browser): importar `@/lib/storage/client` (sem fs/pg).
 */
import path from "node:path";
import type { Database } from "@/lib/db";
import { getDb } from "@/lib/db";
import { getConfig } from "@/lib/config";
import { createLocalBackend } from "@/lib/backend/local";
import { NotFoundError, ValidationError } from "@/lib/backend/errors";
import { requireUserActor } from "@/lib/backend/authz";
import type { Actor } from "@/lib/backend/authz";
import type { RubricaDTO } from "@/lib/backend/types";
import { createLocalStorage, type LocalStorage } from "./local";
import {
  BRANDING_BUCKET,
  RUBRICA_BUCKET,
  assertBrandingName,
  brandingUrl,
  normalizeStoragePath,
  rubricaUrl,
} from "./paths";

export * from "./paths";
export { createLocalStorage, type LocalStorage } from "./local";

export interface RubricaUploadInput {
  data: Uint8Array;
  mimeType: string;
}

export interface StoredRubrica {
  path: string;
  url: string;
  record: RubricaDTO;
}

export interface StorageService {
  storage: LocalStorage;
  /** put: valida, grava em disco e regista metadados; owner = utilizador autenticado. */
  uploadRubrica(actor: Actor, file: RubricaUploadInput): Promise<StoredRubrica>;
  /** get: verifica dono/role via backend e lê o ficheiro. */
  readRubrica(actor: Actor | null, relativePath: string): Promise<{
    data: Buffer;
    mimeType: string;
    filename: string;
    record: RubricaDTO;
  }>;
  /** delete: verifica dono/role, apaga ficheiro e metadados. */
  deleteRubrica(actor: Actor | null, relativePath: string): Promise<RubricaDTO>;
  /** publicUrl (relativo) de uma rubrica. */
  publicUrl(relativePath: string): string;
  /** Data URL para exports/Word (server-side; sem verificação de sessão). */
  getRubricaDataUrl(relativePath: string): Promise<string | null>;
  getRubricaBuffer(relativePath: string): Promise<{ data: Buffer; mimeType: string } | null>;
  /** Branding público local. */
  putBranding(name: string, data: Uint8Array, contentType: string): Promise<{ name: string; url: string }>;
  getBranding(name: string): Promise<{ data: Buffer; mimeType: string; name: string }>;
  publicBrandingUrl(name: string): string;
}

export function createStorageService(options: { root: string; db: Database }): StorageService {
  const storage = createLocalStorage({ root: options.root });
  const backend = createLocalBackend(options.db);

  return {
    storage,

    async uploadRubrica(actor, file) {
      const user = requireUserActor(actor);
      const put = await storage.putRubrica(user.userId, file);
      try {
        const record = await backend.createRubrica(actor, {
          bucket: RUBRICA_BUCKET,
          path: put.path,
          owner_id: user.userId,
          mime_type: put.mimeType,
          size_bytes: put.size,
          is_public: false,
        });
        return { path: put.path, url: put.url, record };
      } catch (error) {
        await storage.deleteRubrica(put.path).catch(() => {});
        throw error;
      }
    },

    async readRubrica(actor, relativePath) {
      const normalized = normalizeStoragePath(relativePath);
      const record = await backend.getRubrica(actor, RUBRICA_BUCKET, normalized);
      let object;
      try {
        object = await storage.getRubrica(normalized);
      } catch (error) {
        if (error instanceof NotFoundError) throw new NotFoundError("Ficheiro não encontrado.");
        throw error;
      }
      return {
        data: object.data,
        mimeType: record.mime_type || object.contentType,
        filename: path.basename(normalized),
        record,
      };
    },

    async deleteRubrica(actor, relativePath) {
      const normalized = normalizeStoragePath(relativePath);
      await backend.getRubrica(actor, RUBRICA_BUCKET, normalized);
      await storage.deleteRubrica(normalized);
      return backend.deleteRubricaMetadata(actor, RUBRICA_BUCKET, normalized);
    },

    publicUrl(relativePath) {
      return rubricaUrl(relativePath);
    },

    async getRubricaDataUrl(relativePath) {
      try {
        const normalized = normalizeStoragePath(relativePath);
        const object = await storage.getRubrica(normalized);
        return `data:${object.contentType};base64,${object.data.toString("base64")}`;
      } catch (error) {
        if (error instanceof ValidationError || error instanceof NotFoundError) return null;
        throw error;
      }
    },

    async getRubricaBuffer(relativePath) {
      try {
        const normalized = normalizeStoragePath(relativePath);
        const object = await storage.getRubrica(normalized);
        return { data: object.data, mimeType: object.contentType };
      } catch (error) {
        if (error instanceof ValidationError || error instanceof NotFoundError) return null;
        throw error;
      }
    },

    async putBranding(name, data, contentType) {
      return storage.putBranding(assertBrandingName(name), data, contentType);
    },

    async getBranding(name) {
      const safeName = assertBrandingName(name);
      const object = await storage.getBranding(safeName);
      return { data: object.data, mimeType: object.contentType, name: safeName };
    },

    publicBrandingUrl(name) {
      return brandingUrl(name);
    },
  };
}

let storageCache: { root: string; db: Database; service: StorageService } | null = null;

export function getStorageService(): StorageService {
  const config = getConfig();
  const db = getDb();
  const root = path.resolve(process.cwd(), config.storageDir);
  if (storageCache && storageCache.root === root && storageCache.db === db) return storageCache.service;
  const service = createStorageService({ root, db });
  storageCache = { root, db, service };
  return service;
}

export function getStorageRoot(): string {
  return path.resolve(process.cwd(), getConfig().storageDir);
}

export { BRANDING_BUCKET, RUBRICA_BUCKET };
