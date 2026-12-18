import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { authenticateApiKey as authenticateCloud, canWrite as canWriteCloud } from "@/lib/supabase/api-auth";
import { isLocalMode } from "@/lib/config";
import { getApiKeyActor } from "@/lib/auth/session";
import { getBackend } from "@/lib/backend";
import { toHttpError } from "@/lib/backend/http";

export async function POST(request: Request, { params }: { params: { id: string } }) {
  if (isLocalMode()) {
    try {
      const actor = await getApiKeyActor(request);
      if (!actor) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
      await getBackend().validateWorkSheet(actor, params.id);
      return NextResponse.json({ success: true, message: "Folha validada." });
    } catch (error) {
      const { status, body, headers } = toHttpError(error);
      return NextResponse.json(body, { status, headers });
    }
  }

  // Modo cloud (legado): Supabase.
  const auth = await authenticateCloud(request);
  if (!auth) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  if (!canWriteCloud(auth.role)) return NextResponse.json({ error: "Permissão insuficiente (requer admin/RH)." }, { status: 403 });
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  const { error } = await supabase.from("work_sheets").update({ status: "reviewed" }).eq("id", params.id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ success: true, message: "Folha validada." });
}
