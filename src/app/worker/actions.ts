"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { requireActor } from "@/lib/auth";
import { getBackend } from "@/lib/backend";
import { toBackendError } from "@/lib/backend/errors";
import { isLocalMode } from "@/lib/config";

export interface SaveWorkerSheetEntry {
  id?: string;
  day: string;
  shift: string;
  work_description?: string;
  work_type?: string;
  date?: string | null;
  evaluation?: string;
  signature?: string;
  observations?: string;
  start_time?: string | null;
  end_time?: string | null;
}

export interface SaveWorkerSheetInput {
  sheet_id?: string;
  sheet: {
    week_start: string;
    week_end: string;
    client: string;
    work_number: string;
    project_id?: string | null;
    status: "draft" | "submitted";
    notes?: string | null;
  };
  entries: SaveWorkerSheetEntry[];
}

export interface SaveWorkerSheetResult {
  success?: boolean;
  error?: string;
  sheetId?: string;
}

/**
 * Guarda/submete uma folha do trabalhador autenticado.
 * Local: backend.saveWorkSheetWithEntries (upsert por chave, transacional, trigger de notificação).
 * Cloud: Supabase com o cliente de sessão (comportamento legado).
 */
export async function saveWorkerSheet(input: SaveWorkerSheetInput): Promise<SaveWorkerSheetResult> {
  if (isLocalMode()) {
    try {
      const actor = await requireActor();
      const result = await getBackend().saveWorkSheetWithEntries(actor, {
        sheet_id: input.sheet_id,
        sheet: {
          week_start: input.sheet.week_start,
          week_end: input.sheet.week_end,
          client: input.sheet.client,
          work_number: input.sheet.work_number,
          project_id: input.sheet.project_id ?? null,
          status: input.sheet.status,
          notes: input.sheet.notes ?? null,
        },
        entries: input.entries.map((entry) => ({
          id: entry.id,
          day: entry.day,
          shift: entry.shift,
          work_description: entry.work_description ?? "",
          work_type: entry.work_type ?? "",
          date: entry.date ?? null,
          evaluation: entry.evaluation ?? "",
          signature: entry.signature ?? "",
          observations: entry.observations ?? "",
          start_time: entry.start_time ?? null,
          end_time: entry.end_time ?? null,
        })),
      });
      revalidatePath("/worker", "layout");
      revalidatePath("/hr", "layout");
      return { success: true, sheetId: result.sheet.id };
    } catch (error) {
      return { error: toBackendError(error).message };
    }
  }

  // Modo cloud (legado): Supabase.
  try {
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return { error: "Sessão expirada." };

    const payload = {
      worker_id: user.id,
      week_start: input.sheet.week_start,
      week_end: input.sheet.week_end,
      client: input.sheet.client,
      work_number: input.sheet.work_number,
      status: input.sheet.status,
      project_id: input.sheet.project_id ?? null,
    };

    let sid = input.sheet_id;
    if (!sid) {
      const { data: existing } = await supabase
        .from("work_sheets")
        .select("id")
        .eq("worker_id", user.id)
        .eq("week_start", input.sheet.week_start)
        .eq("project_id", input.sheet.project_id ?? null)
        .maybeSingle();
      if (existing) sid = existing.id;
    }

    if (sid) {
      const { error } = await supabase.from("work_sheets").update(payload).eq("id", sid);
      if (error) return { error: "Erro: " + error.message };
    } else {
      const { data, error } = await supabase.from("work_sheets").insert(payload).select("id").single();
      if (error) return { error: "Erro: " + error.message };
      sid = data.id;
    }

    for (const e of input.entries) {
      const ep = {
        sheet_id: sid,
        day: e.day,
        shift: e.shift,
        work_description: e.work_description ?? "",
        work_type: e.work_type ?? "",
        date: e.date || null,
        evaluation: e.evaluation ?? "",
        signature: e.signature ?? "",
        observations: e.observations ?? "",
        start_time: e.start_time || null,
        end_time: e.end_time || null,
      };
      if (e.id) {
        await supabase.from("work_entries").update(ep).eq("id", e.id);
      } else {
        await supabase.from("work_entries").insert(ep);
      }
    }

    revalidatePath("/worker", "layout");
    revalidatePath("/hr", "layout");
    return { success: true, sheetId: sid };
  } catch (error) {
    return { error: error instanceof Error ? error.message : "Erro ao guardar a folha." };
  }
}
