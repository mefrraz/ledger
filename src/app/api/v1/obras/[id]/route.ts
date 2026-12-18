/**
 * API v1 - obra individual (modo local).
 *
 * PATCH  /api/v1/obras/:id  (chave API admin)
 * DELETE /api/v1/obras/:id  (chave API admin; 409 se tiver folhas ou atribuições)
 *
 * O ramo cloud legado responde 501 a estes endpoints administrativos.
 */
import { NextResponse } from "next/server";
import { authenticateApiKey as authenticateCloud } from "@/lib/supabase/api-auth";
import { isLocalMode } from "@/lib/config";
import { getBackend } from "@/lib/backend";
import { authenticateApiV1, NO_STORE_HEADERS, readJsonObject } from "@/lib/api-v1";
import {
  catalogErrorResponse,
  catalogNotImplementedResponse,
  parseProjectPatchInput,
  toApiObra,
} from "@/lib/api-v1-catalog";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PATCH(request: Request, { params }: { params: { id: string } }) {
  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request, { admin: true });
      const body = await readJsonObject(request);
      const patch = parseProjectPatchInput(body);
      await getBackend().updateProject(actor, params.id, patch);
      const obra = await getBackend().getProject(actor, params.id, { include_sheet_count: true });
      return NextResponse.json({ ok: true, obra: toApiObra(obra) }, { headers: NO_STORE_HEADERS });
    } catch (error) {
      return catalogErrorResponse(error);
    }
  }

  const auth = await authenticateCloud(request);
  if (!auth) {
    return NextResponse.json(
      { error: "Não autorizado.", code: "UNAUTHENTICATED" },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }
  return catalogNotImplementedResponse("Edição de obras disponível apenas no modo local.");
}

export async function DELETE(request: Request, { params }: { params: { id: string } }) {
  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request, { admin: true });
      await getBackend().deleteProject(actor, params.id);
      return NextResponse.json({ ok: true }, { headers: NO_STORE_HEADERS });
    } catch (error) {
      return catalogErrorResponse(error);
    }
  }

  const auth = await authenticateCloud(request);
  if (!auth) {
    return NextResponse.json(
      { error: "Não autorizado.", code: "UNAUTHENTICATED" },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }
  return catalogNotImplementedResponse("Eliminação de obras disponível apenas no modo local.");
}
