import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { authenticateApiKey as authenticateCloud } from "@/lib/supabase/api-auth";
import { isLocalMode } from "@/lib/config";
import { getApiKeyActor } from "@/lib/auth/session";
import { getBackend } from "@/lib/backend";
import { toHttpError } from "@/lib/backend/http";
import type { SheetStatus } from "@/lib/types";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const weekStart = searchParams.get("week_start");
  const status = searchParams.get("status");

  if (isLocalMode()) {
    try {
      const actor = await getApiKeyActor(request);
      if (!actor) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
      const sheets = await getBackend().listWorkSheets(actor, {
        ...(weekStart ? { week_start: weekStart } : {}),
        ...(status ? { status: status as SheetStatus } : {}),
        include_worker: true,
        limit: 200,
      });
      return NextResponse.json({
        folhas: sheets.map((s) => ({
          id: s.id,
          worker_id: s.worker_id,
          week_start: s.week_start,
          week_end: s.week_end,
          client: s.client,
          work_number: s.work_number,
          status: s.status,
          created_at: s.created_at,
          worker: s.worker ?? null,
        })),
      });
    } catch (error) {
      const { status: httpStatus, body, headers } = toHttpError(error);
      return NextResponse.json(body, { status: httpStatus, headers });
    }
  }

  // Modo cloud (legado): Supabase.
  const auth = await authenticateCloud(request);
  if (!auth) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  let query = supabase
    .from("work_sheets")
    .select("id, worker_id, week_start, week_end, client, work_number, status, created_at, worker:profiles!work_sheets_worker_id_fkey(full_name, email)")
    .order("week_start", { ascending: false })
    .limit(200);
  if (weekStart) query = query.eq("week_start", weekStart);
  if (status) query = query.eq("status", status);
  const { data, error } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ folhas: data });
}
