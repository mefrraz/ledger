/**
 * API v1 - trabalhador individual (modo local).
 *
 * GET    /api/v1/trabalhadores/:external_ref  (ou :id UUID, como fallback)
 * PATCH  /api/v1/trabalhadores/:id            (chave API admin)
 * DELETE /api/v1/trabalhadores/:id            (chave API admin + ADMIN_DELETE_PASSWORD)
 *
 * O ramo cloud (legado, Supabase) mantem-se inalterado.
 */
import { NextResponse } from "next/server";
import { isLocalMode, getConfig } from "@/lib/config";
import { getBackend } from "@/lib/backend";
import { toHttpError } from "@/lib/backend/http";
import { checkAdminDeletePassword } from "@/lib/admin-delete";
import { authenticateApiKey as authenticateCloud } from "@/lib/supabase/api-auth";
import {
  authenticateApiV1,
  isUuid,
  NO_STORE_HEADERS,
  readJsonObject,
  readOptionalJsonObject,
} from "@/lib/api-v1";
import { getEmployeeAdminService } from "@/lib/employees-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function includeProjectsFrom(searchParams: URLSearchParams): boolean {
  return (searchParams.get("include") || "")
    .toLowerCase()
    .split(",")
    .map((part) => part.trim())
    .includes("projects");
}

export async function GET(request: Request, { params }: { params: { id: string } }) {
  const value = decodeURIComponent(params.id || "").trim();
  if (!value) {
    return NextResponse.json(
      { error: "external_ref obrigatório.", code: "VALIDATION" },
      { status: 400 }
    );
  }
  const includeProjects = includeProjectsFrom(new URL(request.url).searchParams);

  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request);
      const service = getEmployeeAdminService();
      let found = await service.getByExternalRef(actor, value, { includeProjects });
      // Fallback de conveniencia: se o valor for um UUID, procura por id interno.
      if (!found && isUuid(value)) {
        try {
          found = await service.getById(actor, value, { includeProjects });
        } catch (error) {
          const { status } = toHttpError(error);
          if (status !== 404) throw error;
        }
      }
      if (!found) {
        return NextResponse.json({ error: "Trabalhador não encontrado.", code: "NOT_FOUND" }, { status: 404 });
      }
      return NextResponse.json({ trabalhador: found }, { headers: NO_STORE_HEADERS });
    } catch (error) {
      const { status, body, headers } = toHttpError(error);
      return NextResponse.json(body, { status, headers });
    }
  }

  // Modo cloud (legado): o schema Supabase não tem external_ref.
  const auth = await authenticateCloud(request);
  if (!auth) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  return NextResponse.json(
    { error: "Lookup por external_ref disponível apenas no modo local.", code: "NOT_IMPLEMENTED" },
    { status: 501 }
  );
}

export async function PATCH(request: Request, { params }: { params: { id: string } }) {
  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request, { admin: true });
      const body = await readJsonObject(request);
      const { employee, verification } = await getEmployeeAdminService().update(actor, params.id, body);
      return NextResponse.json(
        { ok: true, trabalhador: employee, ...(verification ? { verification } : {}) },
        { headers: NO_STORE_HEADERS }
      );
    } catch (error) {
      const { status, body, headers } = toHttpError(error);
      return NextResponse.json(body, { status, headers: { ...headers, ...NO_STORE_HEADERS } });
    }
  }

  const auth = await authenticateCloud(request);
  if (!auth) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  return NextResponse.json(
    { error: "Edição de trabalhadores com external_ref disponível apenas no modo local.", code: "NOT_IMPLEMENTED" },
    { status: 501 }
  );
}

export async function DELETE(request: Request, { params }: { params: { id: string } }) {
  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request, { admin: true });
      const expected = getConfig().adminDeletePassword;
      const body = await readOptionalJsonObject(request);
      const bodyCandidates = [body.password, body.admin_delete_password, body.adminDeletePassword];
      const bodyPassword = bodyCandidates.find(
        (value): value is string => typeof value === "string" && value.trim().length > 0
      );
      const headerPassword =
        request.headers.get("x-admin-delete-password") || request.headers.get("x-admin-password") || "";
      const candidate = bodyPassword ? bodyPassword.trim() : headerPassword.trim();
      const check = checkAdminDeletePassword(expected, candidate);
      if (!check.ok) {
        return NextResponse.json(
          { error: check.message, code: check.code },
          { status: check.status, headers: NO_STORE_HEADERS }
        );
      }
      await getBackend().deleteUser(actor, params.id);
      return NextResponse.json({ ok: true }, { headers: NO_STORE_HEADERS });
    } catch (error) {
      const { status, body, headers } = toHttpError(error);
      return NextResponse.json(body, { status, headers: { ...headers, ...NO_STORE_HEADERS } });
    }
  }

  const auth = await authenticateCloud(request);
  if (!auth) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  return NextResponse.json(
    { error: "Eliminação de trabalhadores disponível apenas no modo local.", code: "NOT_IMPLEMENTED" },
    { status: 501 }
  );
}
