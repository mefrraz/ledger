/**
 * API v1 - obras.
 *
 * GET  /api/v1/obras?q=&client_id=&sort=&order=
 * POST /api/v1/obras              (chave API admin)
 *
 * Modo local (v10.10): leitura com pesquisa/ordenação, filtro por cliente e
 * `sheets_count`; criação validada (cliente existente obrigatório) e auditada.
 * O ramo cloud legado mantém o GET anterior e responde 501 ao POST.
 */
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { authenticateApiKey as authenticateCloud } from "@/lib/supabase/api-auth";
import { isLocalMode } from "@/lib/config";
import { getBackend } from "@/lib/backend";
import { authenticateApiV1, NO_STORE_HEADERS, readJsonObject } from "@/lib/api-v1";
import {
  catalogErrorResponse,
  catalogNotImplementedResponse,
  parseProjectCreateInput,
  parseProjectListQuery,
  toApiObra,
} from "@/lib/api-v1-catalog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request);
      const query = parseProjectListQuery(new URL(request.url).searchParams);
      const projects = await getBackend().listProjects(actor, {
        include_client: true,
        include_sheet_count: true,
        ...(query.q ? { q: query.q } : {}),
        ...(query.client_id ? { client_id: query.client_id } : {}),
        sort: query.sort,
        order: query.order,
      });
      return NextResponse.json(
        { ok: true, obras: projects.map(toApiObra) },
        { headers: NO_STORE_HEADERS }
      );
    } catch (error) {
      return catalogErrorResponse(error);
    }
  }

  // Modo cloud (legado): Supabase.
  const auth = await authenticateCloud(request);
  if (!auth) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  const { data, error } = await supabase
    .from("projects")
    .select("id, name, number, location, client_id, client:clients(name)")
    .order("name");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const obras = (data || []).map((obra: Record<string, unknown>) => {
    const client = (obra.client as { name?: string } | null) ?? null;
    return { ...obra, client_name: client?.name ?? null };
  });
  return NextResponse.json({ obras });
}

export async function POST(request: Request) {
  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request, { admin: true });
      const body = await readJsonObject(request);
      const input = parseProjectCreateInput(body);
      const obra = await getBackend().createProject(actor, input);
      return NextResponse.json(
        { ok: true, obra: toApiObra(obra) },
        { status: 201, headers: NO_STORE_HEADERS }
      );
    } catch (error) {
      return catalogErrorResponse(error);
    }
  }

  // Modo cloud (legado): a gestão de obras com validação/auditoria é apenas local.
  const auth = await authenticateCloud(request);
  if (!auth) {
    return NextResponse.json(
      { error: "Não autorizado.", code: "UNAUTHENTICATED" },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }
  return catalogNotImplementedResponse("Gestão de obras disponível apenas no modo local.");
}
