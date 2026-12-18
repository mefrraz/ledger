/**
 * Importação CSV de trabalhadores - rota da UI admin/RH (sessão).
 *
 * POST /api/hr/import/trabalhadores (multipart/form-data; campo `file`)
 *   - `mode=preview` (por omissão) ou `mode=commit`/`dry_run=false`
 *   - `mapping` opcional (JSON)
 * Responde com `Cache-Control: no-store`; nunca guarda tokens/URLs em logs.
 * A API pública equivalente é `POST /api/v1/import/trabalhadores` (chave admin).
 */
import { NextResponse } from "next/server";
import { isLocalMode } from "@/lib/config";
import { requireUser } from "@/lib/auth/session";
import { isAdminRole } from "@/lib/backend/authz";
import { ForbiddenError, NotImplementedError } from "@/lib/backend/errors";
import { toHttpError } from "@/lib/backend/http";
import { parseImportRequest } from "@/lib/import-http";
import { getWorkersImportService } from "@/lib/workers-import";
import type { Actor } from "@/lib/backend/authz";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function POST(request: Request) {
  try {
    if (!isLocalMode()) {
      throw new NotImplementedError("Importação CSV disponível apenas no modo local.");
    }
    const user = await requireUser();
    if (!isAdminRole(user.role)) throw new ForbiddenError("Apenas administradores/RH.");
    const actor: Actor = {
      kind: "user",
      userId: user.id,
      role: user.role,
      email: user.email,
      fullName: user.fullName,
    };
    const parsed = await parseImportRequest(request);
    const service = getWorkersImportService();
    if (parsed.dryRun) {
      const result = await service.preview(actor, parsed);
      return NextResponse.json({ ok: true, ...result }, { headers: NO_STORE });
    }
    const result = await service.commit(actor, parsed);
    return NextResponse.json(
      { ok: true, ...result },
      { status: result.summary.created > 0 ? 201 : 200, headers: NO_STORE }
    );
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers: { ...headers, ...NO_STORE } });
  }
}
