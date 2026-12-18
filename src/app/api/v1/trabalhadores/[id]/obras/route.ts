/**
 * PUT /api/v1/trabalhadores/:id/obras (chave API admin)
 * Corpo: { project_ids: string[] }. Adiciona as novas (approved) e remove
 * apenas as retiradas, numa transacao. Devolve as obras atuais do trabalhador.
 */
import { NextResponse } from "next/server";
import { isLocalMode } from "@/lib/config";
import { toHttpError } from "@/lib/backend/http";
import { authenticateApiKey as authenticateCloud } from "@/lib/supabase/api-auth";
import { authenticateApiV1, NO_STORE_HEADERS, readJsonObject } from "@/lib/api-v1";
import { getEmployeeAdminService } from "@/lib/employees-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PUT(request: Request, { params }: { params: { id: string } }) {
  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request, { admin: true });
      const body = await readJsonObject(request);
      const { projects } = await getEmployeeAdminService().setProjects(actor, params.id, body);
      return NextResponse.json({ ok: true, projects }, { headers: NO_STORE_HEADERS });
    } catch (error) {
      const { status, body, headers } = toHttpError(error);
      return NextResponse.json(body, { status, headers: { ...headers, ...NO_STORE_HEADERS } });
    }
  }

  const auth = await authenticateCloud(request);
  if (!auth) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  return NextResponse.json(
    { error: "Gestão de obras do trabalhador disponível apenas no modo local.", code: "NOT_IMPLEMENTED" },
    { status: 501 }
  );
}
