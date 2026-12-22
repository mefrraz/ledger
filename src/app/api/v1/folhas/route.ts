/**
 * API v1 - folhas de serviço.
 *
 * GET /api/v1/folhas?status=&week_start=&since=&limit=&offset=
 *
 * v10.8 (modo local): resposta aditiva com `submitted_at`, `updated_at`,
 * `hours` (total das entradas em horas), `worker` (id, full_name, email,
 * external_ref) e `project` (id, name, client_id, client_name); filtros
 * `since` (ISO, compara com COALESCE(submitted_at, updated_at, created_at)) e
 * `limit`/`offset`; ordenação mais recente primeiro. O ramo cloud (legado)
 * mantém o comportamento anterior e não expõe os campos novos.
 */
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { authenticateApiKey as authenticateCloud } from "@/lib/supabase/api-auth";
import { isLocalMode } from "@/lib/config";
import { getBackend } from "@/lib/backend";
import { toHttpError } from "@/lib/backend/http";
import { authenticateApiV1, NO_STORE_HEADERS } from "@/lib/api-v1";
import { ValidationError } from "@/lib/backend/errors";
import type { WorkSheetDTO } from "@/lib/backend/types";
import type { SheetStatus } from "@/lib/types";
import { calcHours } from "@/lib/utils";

const SHEET_STATUSES: SheetStatus[] = ["draft", "submitted", "reviewed"];
const DEFAULT_LIMIT = 100;
const CLOUD_DEFAULT_LIMIT = 200;
const MAX_LIMIT = 200;

function parseStatus(value: string | null): SheetStatus | undefined {
  const raw = value?.trim() ?? "";
  if (!raw) return undefined;
  if (!SHEET_STATUSES.includes(raw as SheetStatus)) {
    throw new ValidationError("Estado de folha inválido (draft, submitted ou reviewed).");
  }
  return raw as SheetStatus;
}

function parseWeekStart(value: string | null): string | undefined {
  const raw = value?.trim() ?? "";
  if (!raw) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    throw new ValidationError("Parâmetro week_start inválido (formato YYYY-MM-DD).");
  }
  const parsed = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) {
    throw new ValidationError("Parâmetro week_start inválido (data inexistente).");
  }
  return raw;
}

function parseSince(value: string | null): string | undefined {
  const raw = value?.trim() ?? "";
  if (!raw) return undefined;
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new ValidationError("Parâmetro since inválido (ISO 8601 esperado).");
  }
  return parsed.toISOString();
}

function parseLimit(value: string | null, fallback: number): number {
  const raw = value?.trim() ?? "";
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new ValidationError("Parâmetro limit inválido (inteiro positivo esperado).");
  }
  const parsed = Number.parseInt(raw, 10);
  if (parsed < 1) {
    throw new ValidationError("Parâmetro limit inválido (mínimo 1).");
  }
  return Math.min(parsed, MAX_LIMIT);
}

function parseOffset(value: string | null): number {
  const raw = value?.trim() ?? "";
  if (!raw) return 0;
  if (!/^\d+$/.test(raw)) {
    throw new ValidationError("Parâmetro offset inválido (inteiro >= 0 esperado).");
  }
  return Number.parseInt(raw, 10);
}

/** Total de horas da folha: soma das entradas (minutos / 60, 2 casas). */
function sheetHours(sheet: WorkSheetDTO): number {
  return calcHours(sheet.work_entries ?? []);
}

function toApiFolha(s: WorkSheetDTO) {
  return {
    id: s.id,
    worker_id: s.worker_id,
    week_start: s.week_start,
    week_end: s.week_end,
    client: s.client,
    work_number: s.work_number,
    status: s.status,
    created_at: s.created_at,
    submitted_at: s.submitted_at,
    updated_at: s.updated_at,
    hours: sheetHours(s),
    worker: s.worker
      ? {
          id: s.worker.id,
          full_name: s.worker.full_name,
          email: s.worker.email ?? null,
          external_ref: s.worker.external_ref ?? null,
        }
      : null,
    project: s.project
      ? {
          id: s.project.id,
          name: s.project.name,
          client_id: s.project.client_id ?? null,
          client_name: s.project.client_name ?? null,
        }
      : null,
  };
}

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);

  if (isLocalMode()) {
    try {
      const actor = await authenticateApiV1(request);
      const status = parseStatus(searchParams.get("status"));
      const weekStart = parseWeekStart(searchParams.get("week_start"));
      const since = parseSince(searchParams.get("since"));
      const limit = parseLimit(searchParams.get("limit"), DEFAULT_LIMIT);
      const offset = parseOffset(searchParams.get("offset"));
      const sheets = await getBackend().listWorkSheets(actor, {
        ...(status ? { status } : {}),
        ...(weekStart ? { week_start: weekStart } : {}),
        ...(since ? { since } : {}),
        include_entries: true,
        include_worker: true,
        include_project: true,
        order_by: "submitted_at",
        order_dir: "desc",
        offset,
        limit,
      });
      return NextResponse.json({ folhas: sheets.map(toApiFolha) }, { headers: NO_STORE_HEADERS });
    } catch (error) {
      const { status: httpStatus, body, headers } = toHttpError(error);
      return NextResponse.json(body, { status: httpStatus, headers });
    }
  }

  // Modo cloud (legado): Supabase.
  const auth = await authenticateCloud(request);
  if (!auth) return NextResponse.json({ error: "Não autorizado." }, { status: 401 });
  let status: SheetStatus | undefined;
  let weekStart: string | undefined;
  let since: string | undefined;
  let limit = CLOUD_DEFAULT_LIMIT;
  let offset = 0;
  try {
    status = parseStatus(searchParams.get("status"));
    weekStart = parseWeekStart(searchParams.get("week_start"));
    since = parseSince(searchParams.get("since"));
    limit = parseLimit(searchParams.get("limit"), CLOUD_DEFAULT_LIMIT);
    offset = parseOffset(searchParams.get("offset"));
  } catch (error) {
    const { status: httpStatus, body } = toHttpError(error);
    return NextResponse.json(body, { status: httpStatus });
  }
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  let query = supabase
    .from("work_sheets")
    .select("id, worker_id, week_start, week_end, client, work_number, status, created_at, worker:profiles!work_sheets_worker_id_fkey(full_name, email)")
    .order("week_start", { ascending: false })
    .range(offset, offset + limit - 1);
  if (weekStart) query = query.eq("week_start", weekStart);
  if (status) query = query.eq("status", status);
  // Cloud legado não tem `submitted_at`; usa `updated_at` como aproximação.
  if (since) query = query.gte("updated_at", since);
  const { data, error } = await query;
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ folhas: data });
}
