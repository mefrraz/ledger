/**
 * Textos e formatação (PT-PT) para a UI dos emails automáticos.
 * Sem dependências de browser/Node: pode ser importado por Server e Client
 * Components. As datas são sempre apresentadas no fuso configurado (TZ).
 */
import type {
  EmailAutomationRunMode,
  EmailAutomationRunStatus,
  EmailAutomationScheduleSource,
} from "@/lib/types";

export const RUN_STATUS_LABELS: Record<EmailAutomationRunStatus, string> = {
  running: "Em execução",
  success: "Concluída",
  partial: "Concluída com erros",
  error: "Erro",
  skipped: "Ignorada",
};

export const RUN_MODE_LABELS: Record<EmailAutomationRunMode, string> = {
  scheduled: "Agendada",
  manual: "Manual",
};

export const SOURCE_LABELS: Record<EmailAutomationScheduleSource, string> = {
  db: "Agenda em vigor guardada na base de dados",
  env: "Fallback CRON_SCHEDULE do ambiente",
  default: "Agenda por omissão (0 9 * * *)",
};

export type DisplayEmailTransport = "smtp" | "gmail" | "json" | "none";

export const TRANSPORT_LABELS: Record<DisplayEmailTransport, string> = {
  smtp: "SMTP",
  gmail: "Gmail",
  json: "json (registo local; não envia emails reais)",
  none: "none (desativado)",
};

/** Aviso a mostrar na UI quando o transporte não envia emails reais. */
export function transportWarning(
  kind: DisplayEmailTransport,
  configured: boolean
): string | null {
  if (kind === "none" || !configured) {
    return "Emails automáticos não serão enviados; configurar SMTP/Gmail.";
  }
  if (kind === "json") {
    return "O transporte json não envia emails reais; configurar SMTP/Gmail para envio efetivo.";
  }
  return null;
}

/** Data/hora no fuso indicado: `18/12/2026 às 09:00` (ou com dia da semana). */
export function formatZonedDateTime(
  date: Date | string,
  timeZone: string,
  options: { weekday?: boolean } = {}
): string {
  const value = typeof date === "string" ? new Date(date) : date;
  if (Number.isNaN(value.getTime())) return "";
  try {
    const parts = new Intl.DateTimeFormat("pt-PT", {
      timeZone,
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      ...(options.weekday ? { weekday: "long" } : {}),
    }).formatToParts(value);
    const map: Record<string, string> = {};
    for (const part of parts) {
      if (part.type !== "literal") map[part.type] = part.value;
    }
    const datePart = `${map.day}/${map.month}/${map.year}`;
    const timePart = `${map.hour}:${map.minute}`;
    const weekday = map.weekday ? `${map.weekday}, ` : "";
    return `${weekday}${datePart} às ${timePart}`;
  } catch {
    return value.toISOString();
  }
}
