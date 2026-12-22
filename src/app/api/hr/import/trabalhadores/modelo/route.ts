/**
 * Modelo CSV para importação de trabalhadores (admin/RH, sessão).
 * GET /api/hr/import/trabalhadores/modelo
 */
import { NextResponse } from "next/server";
import { isLocalMode } from "@/lib/config";
import { requireUser } from "@/lib/auth/session";
import { isAdminRole } from "@/lib/backend/authz";
import { ForbiddenError, NotImplementedError } from "@/lib/backend/errors";
import { toHttpError } from "@/lib/backend/http";
import { buildTemplateCsv } from "@/lib/csv-import";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET() {
  try {
    if (!isLocalMode()) {
      throw new NotImplementedError("Importação CSV disponível apenas no modo local.");
    }
    const user = await requireUser();
    if (!isAdminRole(user.role)) throw new ForbiddenError("Apenas administradores/RH.");
    return new NextResponse(buildTemplateCsv(), {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="modelo-importacao-trabalhadores.csv"',
        ...NO_STORE,
      },
    });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers: { ...headers, ...NO_STORE } });
  }
}

