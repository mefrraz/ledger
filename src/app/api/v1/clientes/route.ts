/**
 * API v1 - clientes.
 *
 * GET  /api/v1/clientes?q=&sort=&order=
 * POST /api/v1/clientes            (chave API admin)
 *
 * Modo local (v10.10): leitura com pesquisa/ordenação e `projects_count`;
 * criação validada, com nome único (409) e auditoria. O ramo cloud legado
 * mantém o GET anterior e responde 501 aos endpoints administrativos novos.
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
  parseClientCreateInput,
  parseClientListQuery,
  toApiCliente,
} from "@/lib/api-v1-catalog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request);
      const query = parseClientListQuery(new URL(request.url).searchParams);
      const clients = await getBackend().listClients(actor, {
        include_project_count: true,
        ...(query.q ? { q: query.q } : {}),
        sort: query.sort,
        order: query.order,
      });
      return NextResponse.json(
        { ok: true, clientes: clients.map(toApiCliente) },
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
  const { data, error } = await supabase.from("clients").select("id, name, logo_url, created_at").order("name");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ clientes: data });
}

export async function POST(request: Request) {
  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request, { admin: true });
      const body = await readJsonObject(request);
      const input = parseClientCreateInput(body);
      const cliente = await getBackend().createClient(actor, input);
      return NextResponse.json(
        { ok: true, cliente: toApiCliente(cliente) },
        { status: 201, headers: NO_STORE_HEADERS }
      );
    } catch (error) {
      return catalogErrorResponse(error);
    }
  }

  // Modo cloud (legado): a gestão de clientes com validação/auditoria é apenas local.
  const auth = await authenticateCloud(request);
  if (!auth) {
    return NextResponse.json(
      { error: "Não autorizado.", code: "UNAUTHENTICATED" },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }
  return catalogNotImplementedResponse("Gestão de clientes disponível apenas no modo local.");
}
