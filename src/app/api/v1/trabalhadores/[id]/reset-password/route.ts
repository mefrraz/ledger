/**
 * POST /api/v1/trabalhadores/:id/reset-password (chave API admin)
 * Gera um link de reset (token de uso unico, 1 hora) para conta ativa.
 */
import { NextResponse } from "next/server";
import { isLocalMode } from "@/lib/config";
import { toHttpError } from "@/lib/backend/http";
import { authenticateApiKey as authenticateCloud } from "@/lib/supabase/api-auth";
import { authenticateApiV1, NO_STORE_HEADERS } from "@/lib/api-v1";
import { getEmployeeAdminService } from "@/lib/employees-admin";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request, { params }: { params: { id: string } }) {
  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request, { admin: true });
      const delivery = await getEmployeeAdminService().resetPassword(actor, params.id);
      return NextResponse.json({ ok: true, ...delivery }, { headers: NO_STORE_HEADERS });
    } catch (error) {
      const { status, body, headers } = toHttpError(error);
      return NextResponse.json(body, { status, headers: { ...headers, ...NO_STORE_HEADERS } });
    }
  }

  const auth = await authenticateCloud(request);
  if (!auth) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  return NextResponse.json(
    { error: "Reset de password disponível apenas no modo local.", code: "NOT_IMPLEMENTED" },
    { status: 501 }
  );
}
