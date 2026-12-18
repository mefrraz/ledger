/**
 * API v1 - importação CSV de trabalhadores (modo local).
 *
 * POST /api/v1/import/trabalhadores (chave API admin)
 * Corpo JSON: { csv, dry_run?, commit?, mode?, mapping?, file_name? }
 *   - `dry_run` por omissão true (pré-visualização sem escrever);
 *   - confirmar: `dry_run: false`, `commit: true` ou `mode: "commit"`.
 * Resposta `{ok:true, dry_run, ...}`; nunca guarda tokens em logs/auditoria.
 * O ramo cloud legado responde 501 (importação só existe no modo local).
 */
import { NextResponse } from "next/server";
import { authenticateApiKey as authenticateCloud } from "@/lib/supabase/api-auth";
import { isLocalMode } from "@/lib/config";
import { authenticateApiV1, NO_STORE_HEADERS } from "@/lib/api-v1";
import { toHttpError } from "@/lib/backend/http";
import { parseImportRequest } from "@/lib/import-http";
import { getWorkersImportService } from "@/lib/workers-import";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request, { admin: true });
      const parsed = await parseImportRequest(request);
      const service = getWorkersImportService();
      if (parsed.dryRun) {
        const result = await service.preview(actor, parsed);
        return NextResponse.json(
          { ok: true, ...result },
          { headers: NO_STORE_HEADERS }
        );
      }
      const result = await service.commit(actor, parsed);
      return NextResponse.json(
        { ok: true, ...result },
        {
          status: result.summary.created > 0 ? 201 : 200,
          headers: NO_STORE_HEADERS,
        }
      );
    } catch (error) {
      const { status, body, headers } = toHttpError(error);
      return NextResponse.json(body, { status, headers: { ...headers, ...NO_STORE_HEADERS } });
    }
  }

  // Modo cloud (legado): a importação CSV é apenas local.
  const auth = await authenticateCloud(request);
  if (!auth) {
    return NextResponse.json(
      { error: "Não autorizado.", code: "UNAUTHENTICATED" },
      { status: 401, headers: NO_STORE_HEADERS }
    );
  }
  return NextResponse.json(
    { error: "Importação CSV disponível apenas no modo local.", code: "NOT_IMPLEMENTED" },
    { status: 501, headers: NO_STORE_HEADERS }
  );
}

