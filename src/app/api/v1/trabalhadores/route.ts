/**
 * API v1 - trabalhadores (modo local).
 *
 * GET  /api/v1/trabalhadores?external_ref=&email=&role=&include=projects
 * POST /api/v1/trabalhadores (chave API admin)
 *
 * O ramo cloud (legado, Supabase) mantem-se inalterado.
 */
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { authenticateApiKey as authenticateCloud } from "@/lib/supabase/api-auth";
import { isLocalMode } from "@/lib/config";
import { toHttpError } from "@/lib/backend/http";
import type { ListProfilesFilter } from "@/lib/backend/types";
import { authenticateApiV1, NO_STORE_HEADERS, readJsonObject } from "@/lib/api-v1";
import { getEmployeeAdminService } from "@/lib/employees-admin";

function mapProfile(p: {
  id: string;
  full_name: string;
  email: string | null;
  role: string;
  external_ref?: string | null;
  company?: string | null;
  created_at: Date | string | null;
}) {
  return {
    id: p.id,
    full_name: p.full_name,
    email: p.email,
    role: p.role,
    external_ref: p.external_ref ?? null,
    company: p.company ?? null,
    created_at: p.created_at,
  };
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);

  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request);

      const externalRef = searchParams.get("external_ref")?.trim() || "";
      const email = searchParams.get("email")?.trim().toLowerCase() || "";
      const roleParam = searchParams.get("role");
      const role: "worker" | "admin" | "hr" | undefined =
        roleParam === "worker" || roleParam === "admin" || roleParam === "hr" ? roleParam : undefined;
      const includeProjects = (searchParams.get("include") || "")
        .toLowerCase()
        .split(",")
        .map((part) => part.trim())
        .includes("projects");

      const filter: ListProfilesFilter = role
        ? { role }
        : externalRef || email
          ? {}
          : { role: "worker" };
      const trabalhadores = await getEmployeeAdminService().list(actor, {
        filter: { ...filter, orderBy: "full_name", orderDir: "asc" },
        externalRef,
        email,
        includeProjects,
      });
      return NextResponse.json({
        trabalhadores,
        ...(externalRef ? { trabalhador: trabalhadores.length === 1 ? trabalhadores[0] : null } : {}),
      });
    } catch (error) {
      const { status, body, headers } = toHttpError(error);
      return NextResponse.json(body, { status, headers });
    }
  }

  // Modo cloud (legado): Supabase.
  const auth = await authenticateCloud(request);
  if (!auth) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  const externalRef = searchParams.get("external_ref")?.trim() || "";
  const { data, error } = await supabase
    .from("profiles")
    .select("id, full_name, email, role, created_at")
    .eq("role", "worker")
    .order("full_name");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  // No modo cloud o schema legado não tem external_ref; devolve lista vazia se pedido.
  const trabalhadores = externalRef ? [] : (data || []).map(mapProfile);
  return NextResponse.json({
    trabalhadores,
    ...(externalRef ? { trabalhador: null } : {}),
  });
}

export async function POST(request: Request) {
  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request, { admin: true });
      const body = await readJsonObject(request);
      // v10.13: com transporte de email configurado, o convite e entregue em
      // segundo plano; a conta e o `invite.url` ficam disponiveis de imediato.
      const { employee, invite } = await getEmployeeAdminService().create(actor, body, {
        asyncInvite: true,
      });
      return NextResponse.json(
        { ok: true, trabalhador: employee, invite },
        { status: 201, headers: NO_STORE_HEADERS }
      );
    } catch (error) {
      const { status, body, headers } = toHttpError(error);
      return NextResponse.json(body, { status, headers: { ...headers, ...NO_STORE_HEADERS } });
    }
  }

  // Modo cloud (legado): a gestao de contas com external_ref e apenas local.
  const auth = await authenticateCloud(request);
  if (!auth) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  return NextResponse.json(
    { error: "Criação de trabalhadores com external_ref disponível apenas no modo local.", code: "NOT_IMPLEMENTED" },
    { status: 501 }
  );
}
