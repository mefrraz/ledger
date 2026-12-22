import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { authenticateApiKey as authenticateCloud } from "@/lib/supabase/api-auth";
import { isLocalMode } from "@/lib/config";
import { getApiKeyActor } from "@/lib/auth/session";
import { getBackend } from "@/lib/backend";
import { toHttpError } from "@/lib/backend/http";
import { NotFoundError } from "@/lib/backend/errors";

export async function GET(request: Request, { params }: { params: { id: string } }) {
  if (isLocalMode()) {
    try {
      const actor = await getApiKeyActor(request);
      if (!actor) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
      const folha = await getBackend().getWorkSheet(actor, params.id, {
        include_entries: true,
        include_worker: true,
        include_project: true,
      });
      return NextResponse.json({ folha });
    } catch (error) {
      if (error instanceof NotFoundError) {
        return NextResponse.json({ error: "Folha não encontrada.", code: "NOT_FOUND" }, { status: 404 });
      }
      const { status, body, headers } = toHttpError(error);
      return NextResponse.json(body, { status, headers });
    }
  }

  // Modo cloud (legado): Supabase.
  const auth = await authenticateCloud(request);
  if (!auth) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  const { data: sheet, error } = await supabase
    .from("work_sheets")
    .select("*, work_entries(*), worker:profiles!work_sheets_worker_id_fkey(full_name, email)")
    .eq("id", params.id)
    .single();
  if (error || !sheet) return NextResponse.json({ error: "Folha não encontrada." }, { status: 404 });
  return NextResponse.json({ folha: sheet });
}
