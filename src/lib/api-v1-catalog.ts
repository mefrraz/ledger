/**
 * Helpers da API REST v1 para clientes e obras (modo local).
 *
 * Validação de corpo/query, mapeamento das respostas `{ok, cliente|obra}` e
 * erros `{error, code}` com `Cache-Control: no-store`. O ramo cloud legado
 * continua nas rotas e responde `501` aos endpoints administrativos novos.
 */
import { NextResponse } from "next/server";
import { NO_STORE_HEADERS, isUuid } from "@/lib/api-v1";
import { toHttpError } from "@/lib/backend/http";
import { ValidationError } from "@/lib/backend/errors";
import type {
  ClientDTO,
  ClientInput,
  ProjectDTO,
  ProjectInput,
  UpdateProjectPatch,
} from "@/lib/backend/types";
import {
  optionalLogoUrl,
  optionalString,
  requireString,
  requireUuid,
} from "@/lib/backend/validation";

export const MAX_SEARCH_LENGTH = 200;

export const CLIENT_SORT_VALUES = ["name", "created_at", "updated_at"] as const;
export type ClientSort = (typeof CLIENT_SORT_VALUES)[number];

export const PROJECT_SORT_VALUES = ["name", "number", "created_at", "updated_at"] as const;
export type ProjectSort = (typeof PROJECT_SORT_VALUES)[number];

export interface ClientListQuery {
  q?: string;
  sort: ClientSort;
  order: "asc" | "desc";
}

export interface ProjectListQuery {
  q?: string;
  sort: ProjectSort;
  order: "asc" | "desc";
  client_id?: string;
}

function parseSearch(searchParams: URLSearchParams): string | undefined {
  const raw = searchParams.get("q");
  if (raw === null) return undefined;
  const value = raw.trim();
  if (!value) return undefined;
  if (value.length > MAX_SEARCH_LENGTH) {
    throw new ValidationError(`Parâmetro q inválido (máximo ${MAX_SEARCH_LENGTH} caracteres).`);
  }
  return value;
}

function parseOrder(searchParams: URLSearchParams): "asc" | "desc" {
  const raw = (searchParams.get("order") ?? "").trim().toLowerCase();
  if (!raw) return "asc";
  if (raw !== "asc" && raw !== "desc") {
    throw new ValidationError("Parâmetro order inválido (asc ou desc).");
  }
  return raw;
}

export function parseClientListQuery(searchParams: URLSearchParams): ClientListQuery {
  const q = parseSearch(searchParams);
  const rawSort = (searchParams.get("sort") ?? "").trim();
  let sort: ClientSort = "name";
  if (rawSort) {
    if (!(CLIENT_SORT_VALUES as readonly string[]).includes(rawSort)) {
      throw new ValidationError("Parâmetro sort inválido (name, created_at ou updated_at).");
    }
    sort = rawSort as ClientSort;
  }
  return { ...(q ? { q } : {}), sort, order: parseOrder(searchParams) };
}

export function parseProjectListQuery(searchParams: URLSearchParams): ProjectListQuery {
  const q = parseSearch(searchParams);
  const rawSort = (searchParams.get("sort") ?? "").trim();
  let sort: ProjectSort = "name";
  if (rawSort) {
    if (!(PROJECT_SORT_VALUES as readonly string[]).includes(rawSort)) {
      throw new ValidationError("Parâmetro sort inválido (name, number, created_at ou updated_at).");
    }
    sort = rawSort as ProjectSort;
  }
  const rawClientId = (searchParams.get("client_id") ?? "").trim();
  if (rawClientId && !isUuid(rawClientId)) {
    throw new ValidationError("Parâmetro client_id inválido (UUID esperado).");
  }
  return {
    ...(q ? { q } : {}),
    sort,
    order: parseOrder(searchParams),
    ...(rawClientId ? { client_id: rawClientId } : {}),
  };
}

const CLIENT_FIELDS = ["name", "logo_url"] as const;
const PROJECT_FIELDS = ["name", "number", "client_id", "location"] as const;

function presentKeys(body: Record<string, unknown>, allowed: readonly string[]): string[] {
  return allowed.filter((key) => Object.prototype.hasOwnProperty.call(body, key));
}

function parseRequiredClientId(value: unknown): string {
  if (value === undefined || value === null || (typeof value === "string" && value.trim() === "")) {
    throw new ValidationError("Campo client_id obrigatório.");
  }
  return requireUuid(typeof value === "string" ? value.trim() : value, "client_id");
}

export function parseClientCreateInput(body: Record<string, unknown>): ClientInput {
  const name = requireString(body.name, "name", { max: 200 });
  const logoUrl = optionalLogoUrl(body.logo_url);
  return { name, logo_url: logoUrl };
}

export function parseClientPatchInput(body: Record<string, unknown>): Partial<ClientInput> {
  const keys = presentKeys(body, CLIENT_FIELDS);
  if (keys.length === 0) {
    throw new ValidationError("Nenhum campo para atualizar (name, logo_url).");
  }
  const patch: Partial<ClientInput> = {};
  if (keys.includes("name")) patch.name = requireString(body.name, "name", { max: 200 });
  if (keys.includes("logo_url")) patch.logo_url = optionalLogoUrl(body.logo_url);
  return patch;
}

export function parseProjectCreateInput(body: Record<string, unknown>): ProjectInput {
  const name = requireString(body.name, "name", { max: 200 });
  const number = optionalString(body.number, "number", { max: 100 });
  const location = optionalString(body.location, "location", { max: 200 });
  const clientId = parseRequiredClientId(body.client_id);
  return { name, number, client_id: clientId, location };
}

export function parseProjectPatchInput(body: Record<string, unknown>): UpdateProjectPatch {
  const keys = presentKeys(body, PROJECT_FIELDS);
  if (keys.length === 0) {
    throw new ValidationError("Nenhum campo para atualizar (name, number, client_id, location).");
  }
  const patch: UpdateProjectPatch = {};
  if (keys.includes("name")) patch.name = requireString(body.name, "name", { max: 200 });
  if (keys.includes("number")) patch.number = optionalString(body.number, "number", { max: 100 });
  if (keys.includes("location")) patch.location = optionalString(body.location, "location", { max: 200 });
  if (keys.includes("client_id")) patch.client_id = parseRequiredClientId(body.client_id);
  return patch;
}

/** Resposta pública de um cliente (campos atuais + `updated_at`/`projects_count`). */
export function toApiCliente(c: ClientDTO) {
  return {
    id: c.id,
    name: c.name,
    logo_url: c.logo_url,
    created_at: c.created_at,
    updated_at: c.updated_at,
    projects_count: c.projects?.[0]?.count ?? 0,
  };
}

/** Resposta pública de uma obra (campos atuais + `sheets_count`/datas). */
export function toApiObra(p: ProjectDTO) {
  const client = p.client ? { name: p.client.name } : null;
  return {
    id: p.id,
    name: p.name,
    number: p.number,
    location: p.location,
    client_id: p.client_id,
    client_name: client?.name ?? null,
    client,
    sheets_count: p.sheets_count ?? 0,
    created_at: p.created_at,
    updated_at: p.updated_at,
  };
}

/** Erro JSON `{error, code}` com `Cache-Control: no-store` (inclui `Retry-After`). */
export function catalogErrorResponse(error: unknown): NextResponse {
  const { status, body, headers } = toHttpError(error);
  return NextResponse.json(body, { status, headers: { ...headers, ...NO_STORE_HEADERS } });
}

/** Resposta 501 dos endpoints administrativos no modo cloud legado. */
export function catalogNotImplementedResponse(message: string): NextResponse {
  return NextResponse.json(
    { error: message, code: "NOT_IMPLEMENTED" },
    { status: 501, headers: NO_STORE_HEADERS }
  );
}
