"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { runCronNow, saveEmailAutomationSettings } from "@/app/hr/actions";
import {
  describeCronSchedule,
  nextCronOccurrences,
  validateCronSchedule,
} from "@/lib/cron/schedule";
import {
  formatZonedDateTime,
  RUN_MODE_LABELS,
  RUN_STATUS_LABELS,
  SOURCE_LABELS,
  TRANSPORT_LABELS,
  transportWarning,
  type DisplayEmailTransport,
} from "@/lib/cron/display";
import type {
  EmailAutomationRunMode,
  EmailAutomationRunStatus,
  EmailAutomationScheduleSource,
} from "@/lib/types";

export interface EmailAutomationCardData {
  enabled: boolean;
  cronSchedule: string;
  timezone: string;
  source: EmailAutomationScheduleSource;
  persisted: boolean;
  updatedAt: string | null;
  lastRunAt: string | null;
  lastRunStatus: EmailAutomationRunStatus | null;
  lastRunDetail: string | null;
  lastRunMode: EmailAutomationRunMode | null;
}

interface EmailAutomationCardProps {
  initialSettings: EmailAutomationCardData;
  transport: { kind: DisplayEmailTransport; configured: boolean };
  initialPreview: string[];
  initialDescription: string;
}

const EXAMPLES = [
  { label: "Diário às 09:00", cron: "0 9 * * *" },
  { label: "Dias úteis às 09:00", cron: "0 9 * * 1-5" },
  { label: "Mensal (dia 1 às 09:00)", cron: "0 9 1 * *" },
];

function settingsFromDTO(dto: {
  enabled: boolean;
  cron_schedule: string;
  timezone: string;
  source: EmailAutomationScheduleSource;
  persisted: boolean;
  updated_at: Date | string | null;
  last_run_at: Date | string | null;
  last_run_status: EmailAutomationRunStatus | null;
  last_run_detail: string | null;
  last_run_mode: EmailAutomationRunMode | null;
}): EmailAutomationCardData {
  return {
    enabled: dto.enabled,
    cronSchedule: dto.cron_schedule,
    timezone: dto.timezone,
    source: dto.source,
    persisted: dto.persisted,
    updatedAt: dto.updated_at ? new Date(dto.updated_at).toISOString() : null,
    lastRunAt: dto.last_run_at ? new Date(dto.last_run_at).toISOString() : null,
    lastRunStatus: dto.last_run_status,
    lastRunDetail: dto.last_run_detail,
    lastRunMode: dto.last_run_mode,
  };
}

export default function EmailAutomationCard({
  initialSettings,
  transport,
  initialPreview,
  initialDescription,
}: EmailAutomationCardProps) {
  const router = useRouter();
  const [settings, setSettings] = useState(initialSettings);
  const [enabled, setEnabled] = useState(initialSettings.enabled);
  const [schedule, setSchedule] = useState(initialSettings.cronSchedule);
  const [preview, setPreview] = useState<string[]>(initialPreview);
  const [description, setDescription] = useState(initialDescription);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [manualFeedback, setManualFeedback] = useState<{ kind: "success" | "info" | "error"; text: string } | null>(null);

  // Mantém o estado da última execução sincronizado após refresh do servidor.
  useEffect(() => {
    setSettings(initialSettings);
  }, [initialSettings]);

  // Pré-visualização calculada no cliente (evita diferenças de hidratação).
  useEffect(() => {
    try {
      const normalized = validateCronSchedule(schedule, { timeZone: initialSettings.timezone });
      const runs = nextCronOccurrences(normalized, new Date(), {
        timeZone: initialSettings.timezone,
        count: 5,
      });
      setPreview(
        runs.map((date) =>
          formatZonedDateTime(date, initialSettings.timezone, { weekday: true })
        )
      );
      setDescription(describeCronSchedule(normalized));
      setScheduleError(null);
    } catch (error) {
      setScheduleError(
        error instanceof Error ? error.message : "Agenda cron inválida."
      );
      setPreview([]);
      setDescription("");
    }
  }, [schedule, initialSettings.timezone]);

  const warning = transportWarning(transport.kind, transport.configured);

  const handleSave = async () => {
    setFeedback(null);
    let normalized: string;
    try {
      normalized = validateCronSchedule(schedule, { timeZone: settings.timezone });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Agenda cron inválida.";
      setScheduleError(message);
      setFeedback({ kind: "error", text: message });
      return;
    }
    setSaving(true);
    try {
      const result = await saveEmailAutomationSettings({ enabled, cron_schedule: normalized });
      if (result.error || !result.settings) {
        const message = result.error || "Erro ao guardar as definições.";
        setFeedback({ kind: "error", text: message });
        toast.error(message);
        return;
      }
      const saved = settingsFromDTO(result.settings);
      setSettings(saved);
      setEnabled(saved.enabled);
      setSchedule(saved.cronSchedule);
      setFeedback({
        kind: "success",
        text: "Definições guardadas. A nova agenda entra em vigor sem reiniciar o cron nem a aplicação.",
      });
      toast.success("Definições guardadas.");
      router.refresh();
    } catch {
      const message = "Erro de rede ao guardar as definições.";
      setFeedback({ kind: "error", text: message });
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const handleRunNow = async () => {
    setManualFeedback(null);
    setRunning(true);
    try {
      const result = await runCronNow();
      if (result.error) {
        setManualFeedback({ kind: "error", text: result.error });
        toast.error(result.error);
        return;
      }
      if (result.settings) setSettings(settingsFromDTO(result.settings));
      const parts: string[] = [];
      if (result.warning) parts.push(result.warning);
      if (result.skipped) {
        parts.push(`Não foi enviado nenhum email: ${result.reason || "execução ignorada"}.`);
      } else {
        parts.push(
          `Execução manual concluída (${result.count ?? 0} notificação(ões) enviada(s)).`
        );
      }
      setManualFeedback({ kind: result.warning ? "info" : "success", text: parts.join(" ") });
      toast.success(result.skipped ? "Execução manual concluída." : "Emails enviados.");
      router.refresh();
    } catch {
      const message = "Erro de rede ao executar manualmente.";
      setManualFeedback({ kind: "error", text: message });
      toast.error(message);
    } finally {
      setRunning(false);
    }
  };

  return (
    <section className="card space-y-5" aria-labelledby="email-automation-title">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 id="email-automation-title" className="text-sm font-semibold text-brand-dark">
            Emails automáticos
          </h3>
          <p className="text-xs text-brand-soft mt-1">
            Agenda das notificações de submissão, lembretes de domingo/sexta e resumos semanais.
            Convites, reenvios e reposições de password manuais continuam a funcionar
            independentemente desta agenda.
          </p>
        </div>
        <span
          className={`badge shrink-0 ${
            enabled ? "bg-success/20 text-green-700" : "bg-brand-light/30 text-brand-soft"
          }`}
        >
          {enabled ? "Ativos" : "Desativados"}
        </span>
      </div>

      <div className="space-y-2">
        <p className="text-xs text-brand-soft">
          <span className="font-semibold">Estado do transporte:</span>{" "}
          <span className="font-mono">{TRANSPORT_LABELS[transport.kind]}</span>
        </p>
        {warning && (
          <div
            role="alert"
            className={`rounded-xl border px-4 py-3 text-xs ${
              transport.kind === "none" || !transport.configured
                ? "border-red-200 bg-red-50 text-red-800"
                : "border-amber-300 bg-amber-50 text-amber-900"
            }`}
          >
            {warning}
          </div>
        )}
      </div>

      <div className="rounded-xl bg-brand-light/10 px-4 py-3 text-xs text-brand-soft space-y-1">
        {settings.lastRunAt ? (
          <>
            <p>
              <span className="font-semibold text-brand-dark">Última execução:</span>{" "}
              {formatZonedDateTime(settings.lastRunAt, settings.timezone)}
              {settings.lastRunStatus
                ? ` - ${RUN_STATUS_LABELS[settings.lastRunStatus]}`
                : ""}
              {settings.lastRunMode ? ` (${RUN_MODE_LABELS[settings.lastRunMode]})` : ""}
            </p>
            {settings.lastRunDetail && (
              <p className="text-brand-muted">{settings.lastRunDetail}</p>
            )}
          </>
        ) : (
          <p>Ainda sem execuções registadas.</p>
        )}
        <p className="text-brand-muted">
          <span className="font-semibold text-brand-soft">Origem da agenda:</span>{" "}
          {SOURCE_LABELS[settings.source]}.
        </p>
      </div>

      <div className="space-y-4">
        <label htmlFor="email-automation-enabled" className="flex items-center gap-3 text-sm text-brand-dark cursor-pointer">
          <input
            id="email-automation-enabled"
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
            className="h-4 w-4"
            aria-describedby="email-automation-enabled-help"
          />
          <span className="font-medium">Ativar emails automáticos</span>
        </label>
        <p id="email-automation-enabled-help" className="text-xs text-brand-muted -mt-2">
          Com esta opção desligada, o cron não envia emails; a agenda e o transporte ficam
          guardados. Pode continuar a executar manualmente em baixo.
        </p>

        <div>
          <label htmlFor="email-automation-cron" className="label-field">
            Agenda cron (5 campos: minuto hora dia do mês mês dia da semana)
          </label>
          <input
            id="email-automation-cron"
            type="text"
            value={schedule}
            onChange={(event) => setSchedule(event.target.value)}
            className="input-field font-mono"
            placeholder="0 9 * * *"
            maxLength={100}
            spellCheck={false}
            autoComplete="off"
            aria-invalid={scheduleError ? true : undefined}
            aria-describedby={
              scheduleError
                ? "email-automation-cron-help email-automation-cron-error"
                : "email-automation-cron-help"
            }
          />
          {scheduleError && (
            <p
              id="email-automation-cron-error"
              role="alert"
              className="text-xs text-red-700 mt-1"
            >
              {scheduleError}
            </p>
          )}
          <p id="email-automation-cron-help" className="text-xs text-brand-muted mt-1.5">
            Fuso horário: <span className="font-mono">{settings.timezone}</span>. O sidecar cron
            chama o endpoint a cada minuto e a aplicação decide se é hora; alterar a agenda ou
            ativar/desativar não exige reiniciar o cron.
          </p>
          <div className="flex flex-wrap gap-2 mt-2">
            {EXAMPLES.map((example) => (
              <button
                key={example.cron}
                type="button"
                onClick={() => setSchedule(example.cron)}
                className="rounded-full border border-brand-light/60 px-3 py-1 text-[11px] text-brand-soft hover:border-brand-gold hover:text-brand-dark transition-colors"
              >
                {example.label} (<span className="font-mono">{example.cron}</span>)
              </button>
            ))}
          </div>
        </div>

        <div className="rounded-xl border border-brand-light/40 px-4 py-3">
          <p className="text-xs font-semibold text-brand-dark">Pré-visualização</p>
          {description && (
            <p className="text-xs text-brand-soft mt-1">{description}</p>
          )}
          {preview.length > 0 ? (
            <>
              <p className="text-[11px] text-brand-muted mt-2">Próximas execuções:</p>
              <ul className="mt-1 space-y-0.5 text-xs text-brand-soft">
                {preview.map((item, index) => (
                  <li key={`${item}-${index}`}>{item}</li>
                ))}
              </ul>
            </>
          ) : (
            !scheduleError && (
              <p className="text-xs text-brand-muted mt-1">
                Sem execuções futuras no horizonte analisado.
              </p>
            )
          )}
        </div>

        {feedback && (
          <p
            role={feedback.kind === "error" ? "alert" : "status"}
            aria-live="polite"
            className={`text-xs rounded-xl px-3 py-2 ${
              feedback.kind === "error"
                ? "bg-red-50 text-red-800 border border-red-200"
                : "bg-green-50 text-green-800 border border-green-200"
            }`}
          >
            {feedback.text}
          </p>
        )}

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handleSave}
            disabled={saving || Boolean(scheduleError)}
            className="btn-primary text-sm"
            aria-busy={saving}
          >
            {saving ? "A guardar..." : "Guardar"}
          </button>
          <span className="text-xs text-brand-muted">
            Guarda na base de dados; sem segredos nem reinícios.
          </span>
        </div>
      </div>

      <div className="border-t border-brand-light/40 pt-4 space-y-2">
        <p className="text-xs font-semibold text-brand-dark">Execução manual (fora da agenda)</p>
        <p className="text-xs text-brand-muted">
          Executa notificações e lembretes agora, mesmo fora da agenda e mesmo com os emails
          automáticos desativados (mostra um aviso nesse caso). Não altera a agenda nem o
          estado ativado/desativado.
        </p>
        {manualFeedback && (
          <p
            role={manualFeedback.kind === "error" ? "alert" : "status"}
            aria-live="polite"
            className={`text-xs rounded-xl px-3 py-2 ${
              manualFeedback.kind === "error"
                ? "bg-red-50 text-red-800 border border-red-200"
                : "bg-brand-light/20 text-brand-soft border border-brand-light/40"
            }`}
          >
            {manualFeedback.text}
          </p>
        )}
        <button
          type="button"
          onClick={handleRunNow}
          disabled={running}
          className="btn-secondary text-xs !py-2 !px-4"
          aria-busy={running}
        >
          {running ? "A executar..." : "Executar agora"}
        </button>
      </div>
    </section>
  );
}
