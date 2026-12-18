import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { authenticateApiKey as authenticateCloud } from "@/lib/supabase/api-auth";
import { isLocalMode } from "@/lib/config";
import { getBackend } from "@/lib/backend";
import { toHttpError } from "@/lib/backend/http";
import { authenticateApiV1 } from "@/lib/api-v1";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request);
      const projects = await getBackend().listProjects(actor, { include_client: true });
      return NextResponse.json({
        obras: projects.map((p) => ({
          id: p.id,
          name: p.name,
          number: p.number,
          location: p.location,
          client_id: p.client_id,
          client_name: p.client?.name ?? null,
          client: p.client ?? null,
        })),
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
  const { data, error } = await supabase
    .from("projects")
    .select("id, name, number, location, client_id, client:clients(name)")
    .order("name");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  const obras = (data || []).map((obra: Record<string, unknown>) => {
    const client = (obra.client as { name?: string } | null) ?? null;
    return { ...obra, client_name: client?.name ?? null };
  });
  return NextResponse.json({ obras });
}
