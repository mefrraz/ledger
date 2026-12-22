"use client";

import { useState } from "react";
import { saveWorkerSheet } from "@/app/worker/actions";
import { useRouter } from "next/navigation";
import { format, startOfWeek, addDays } from "date-fns";
import { pt } from "date-fns/locale";
import toast from "react-hot-toast";
import type { WorkEntry } from "@/lib/types";
import { calcMinutes, validateSheet } from "@/lib/utils";
import SheetTable from "@/components/SheetTable";
import SheetMobileCards from "@/components/SheetMobileCards";

const DAYS = [
  { key: "monday", label: "2ª Feira" },
  { key: "tuesday", label: "3ª Feira" },
  { key: "wednesday", label: "4ª Feira" },
  { key: "thursday", label: "5ª Feira" },
  { key: "friday", label: "6ª Feira" },
  { key: "saturday", label: "Sábado" },
] as const;

const SHIFTS = ["morning", "afternoon"] as const;

/** Composite key identifying one row: day + shift */
type EntryKey = `${typeof DAYS[number]["key"]}-${typeof SHIFTS[number]}`;

function emptyEntry(day: WorkEntry["day"], shift: WorkEntry["shift"]): WorkEntry {
  return {
    day,
    shift,
    work_description: "",
    work_type: "",
    date: "",
    evaluation: "",
    signature: "",
    observations: "",
    start_time: "",
    end_time: "",
  };
}

function getWeekDates(ws: Date) {
  return DAYS.map((d, i) => ({ ...d, date: format(addDays(ws, i), "yyyy-MM-dd") }));
}

interface ExistingSheet {
  id: string;
  week_start: string;
  week_end: string;
  status: "draft" | "submitted" | "reviewed";
  client?: string;
  work_number?: string;
  entries?: WorkEntry[];
  work_entries?: WorkEntry[];
}

function toUiEntry(input: Partial<WorkEntry> & { day: WorkEntry["day"]; shift: WorkEntry["shift"] }): WorkEntry {
  return {
    ...emptyEntry(input.day, input.shift),
    ...input,
    work_description: input.work_description ?? "",
    work_type: (input.work_type ?? "") as WorkEntry["work_type"],
    date: input.date ?? "",
    evaluation: input.evaluation ?? "",
    signature: input.signature ?? "",
    observations: input.observations ?? "",
    start_time: input.start_time ?? "",
    end_time: input.end_time ?? "",
  };
}

export default function SheetForm({ project, existingSheet }: { project: { id: string; name: string; number?: string; client?: { name?: string } | null }; existingSheet?: ExistingSheet | null }) {
  const router = useRouter();
  const [saving, setSaving] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [skipped, setSkipped] = useState<Set<string>>(new Set());

  const today = new Date();
  const weekStart = startOfWeek(today, { weekStartsOn: 1 });
  const [client, setClient] = useState(existingSheet?.client || project?.client?.name || "");
  const [workNumber, setWorkNumber] = useState(existingSheet?.work_number || project?.number || "");

  /** Toggle a shift as "não trabalhei" (fades fields, keeps them visible) */
  const toggleSkip = (key: string) => {
    setSkipped((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const [entries, setEntries] = useState<WorkEntry[]>(() => {
    // Build 12 entries: 6 days × 2 shifts
    const existingEntries: WorkEntry[] = existingSheet?.entries ?? existingSheet?.work_entries ?? [];
    const flat: WorkEntry[] = [];
    for (const d of DAYS) {
      for (const s of SHIFTS) {
        const found = existingEntries.find((e) => e.day === d.key && e.shift === s);
        flat.push(found ? toUiEntry(found) : emptyEntry(d.key, s));
      }
    }
    return flat;
  });

  const weekDates = getWeekDates(
    existingSheet ? new Date(existingSheet.week_start + "T00:00:00") : weekStart
  );

  /** Update a single field on an entry, identified by "day-shift" key */
  const upd = (key: string, f: keyof WorkEntry, v: string) => {
    const [day, shift] = key.split("-") as [WorkEntry["day"], WorkEntry["shift"]];
    setEntries((p) =>
      p.map((e) => (e.day === day && e.shift === shift ? { ...e, [f]: v } : e))
    );
  };

  /** Validate shifts don't overlap: morning.end <= afternoon.start */
  function validateShifts(): string | null {
    return validateSheet(entries, skipped);
  }

  const isLocked = existingSheet?.status === "reviewed";

  const handleSave = async (status: "draft" | "submitted") => {
    if (isLocked) { toast.error("Folha validada não pode ser alterada."); return; }
    if (status === "submitted") {
      if (!project?.id) { toast.error("Folha sem obra. Contacte o administrador."); return; }
      if (!client.trim()) { toast.error("Cliente é obrigatório para submeter."); return; }
      if (!workNumber.trim()) { toast.error("Nº Obra é obrigatório para submeter."); return; }
      const overlapError = validateShifts();
      if (overlapError) { toast.error(overlapError); return; }
      setSubmitting(true);
    } else {
      setSaving(true);
    }

    const ws = weekDates[0].date;
    const payloadEntries = entries.map((e) => {
      const isSkipped = skipped.has(`${e.day}-${e.shift}`);
      return {
        id: e.id,
        day: e.day,
        shift: e.shift,
        work_description: isSkipped ? "" : e.work_description,
        work_type: isSkipped ? "" : e.work_type,
        date: e.date || weekDates.find((d) => d.key === e.day)?.date || null,
        evaluation: isSkipped ? "" : e.evaluation,
        signature: isSkipped ? "" : e.signature,
        observations: isSkipped ? "" : e.observations,
        start_time: isSkipped ? null : e.start_time || null,
        end_time: isSkipped ? null : e.end_time || null,
      };
    });

    const result = await saveWorkerSheet({
      sheet_id: existingSheet?.id,
      sheet: {
        week_start: ws,
        week_end: weekDates[5].date,
        client,
        work_number: workNumber,
        project_id: project?.id ?? null,
        status,
      },
      entries: payloadEntries,
    });

    if (result.error) {
      toast.error(result.error);
      setSaving(false);
      setSubmitting(false);
      if (result.error === "Não autenticado.") router.push("/auth/login");
      return;
    }

    toast.success(status === "submitted" ? "Folha submetida!" : "Rascunho guardado!");
    router.push("/worker/dashboard");
    router.refresh();
  };

  const mins = calcMinutes(entries.filter((e) => !skipped.has(`${e.day}-${e.shift}`)));
  const hrs = Math.floor(mins / 60);
  const min = mins % 60;

  /** Real-time overlap check — returns the first day with overlapping shifts */
  const liveOverlap = validateSheet(entries, skipped);

  return (
    <div className="space-y-6">
      <div className="card">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-6">
          <div>
            <h2 className="text-xl font-bold text-brand-dark">Folha de Serviço</h2>
            <p className="text-sm text-brand-soft mt-1">
              Semana de{" "}
              {format(new Date(weekDates[0].date + "T00:00:00"), "dd/MM", { locale: pt })} a{" "}
              {format(new Date(weekDates[5].date + "T00:00:00"), "dd/MM/yyyy", { locale: pt })}
            </p>
          </div>
          {existingSheet && (
            <span className="badge-draft">
              {existingSheet.status === "draft"
                ? "Rascunho"
                : existingSheet.status === "submitted"
                  ? "Submetida"
                  : "Validada"}
            </span>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-6">
          <div>
            <label className="label-field">Obra</label>
            <input type="text" value={project?.name || "—"} readOnly className="input-field bg-brand-gold/5" />
          </div>
          <div>
            <label className="label-field">Cliente</label>
            <input
              type="text"
              value={client}
              onChange={(e) => setClient(e.target.value)}
              className="input-field"
              placeholder="Nome do cliente"
            />
          </div>
          <div>
            <label className="label-field">Nº Obra</label>
            <input
              type="text"
              value={workNumber}
              onChange={(e) => setWorkNumber(e.target.value)}
              className="input-field"
              placeholder="Livre"
            />
          </div>
        </div>

        {/* Desktop table */}
        <SheetTable entries={entries} weekDates={weekDates} upd={upd} />

        {/* Mobile cards */}
        <SheetMobileCards
          entries={entries}
          weekDates={weekDates}
          upd={upd}
          skipped={skipped}
          onToggleSkip={toggleSkip}
        />

        {/* Desktop observations row */}
        <div className="hidden lg:block mt-4">
          <h4 className="text-sm font-semibold text-brand-soft mb-2">Observações</h4>
          <div className="grid grid-cols-3 gap-2">
            {DAYS.map((d) => (
              <div key={d.key}>
                <label className="text-xs text-brand-muted">{d.label}</label>
                <input
                  type="text"
                  value={entries.find((e) => e.day === d.key && e.shift === "morning")?.observations || ""}
                  onChange={(ev) => upd(`${d.key}-morning`, "observations", ev.target.value)}
                  className="input-field !py-1.5 !px-2 text-xs"
                  placeholder="Obs."
                />
              </div>
            ))}
          </div>
        </div>

        <div className="mt-6 pt-4 border-t border-brand-light/30 flex items-center justify-between">
          <p className="text-sm text-brand-soft">
            Total de horas esta semana:{" "}
            <span className="font-bold font-mono text-brand-dark">
              {hrs}h{min > 0 ? ` ${min}m` : ""}
            </span>
          </p>
        </div>

        {liveOverlap && (
          <div className="mt-3 rounded-xl border-2 border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700">
            ⚠️ {liveOverlap}
          </div>
        )}
      </div>

      {isLocked ? (
        <div className="card text-center text-sm text-brand-soft">Esta folha foi validada e já não pode ser alterada.</div>
      ) : (
        <div className="flex flex-col sm:flex-row gap-3 justify-end">
          <button
            type="button"
            onClick={() => handleSave("draft")}
            disabled={saving || submitting}
            className="btn-secondary"
          >
            {saving ? "A guardar..." : "Guardar rascunho"}
          </button>
          <button
            type="button"
            onClick={() => handleSave("submitted")}
            disabled={submitting || saving}
            className="btn-primary"
          >
            {submitting ? "A submeter..." : "Submeter folha"}
          </button>
        </div>
      )}
    </div>
  );
}
