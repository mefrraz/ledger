import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { authenticateApiKey } from "@/lib/api-auth";
import { authenticateApiKey as authenticateCloud } from "@/lib/supabase/api-auth";
import { isLocalMode } from "@/lib/config";
import { getApiKeyActor } from "@/lib/auth/session";
import { getBackend } from "@/lib/backend";
import { toHttpError } from "@/lib/backend/http";

export async function GET(request: Request) {
  if (isLocalMode()) {
    try {
      const actor = await getApiKeyActor(request);
      if (!actor) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
      const clients = await getBackend().listClients(actor, { include_project_count: false });
      return NextResponse.json({
        clientes: clients.map((c) => ({ id: c.id, name: c.name, logo_url: c.logo_url, created_at: c.created_at })),
      });
    } catch (error) {
      const { status, body, headers } = toHttpError(error);
      return NextResponse.json(body, { status, headers });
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
