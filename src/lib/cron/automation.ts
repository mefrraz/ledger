/**
 * Orquestração dos emails automáticos: decide se é devida uma execução
 * agendada, faz o claim do minuto (dedupe), executa `runLocalCron` e grava o
 * estado da última execução.
 *
 * - Agendada (`runScheduledCron`): usada pelo sidecar via
 *   `/api/cron/notify-emails` (chamado a cada minuto) e pelo `runCronIfDue`.
 *   Respeita `enabled`, a agenda guardada (ou fallback `CRON_SCHEDULE`) e o
 *   fuso `TZ`; não repete no mesmo minuto; após erro tenta de novo no minuto
 *   seguinte do cron.
 * - Manual (`runManualCron`): usada por `runCronNow` e `?force=1`. Executa
 *   sempre, mesmo fora da agenda; se os emails automáticos estiverem
 *   desativados, executa na mesma e devolve um aviso explícito.
 */
import { getConfig, type AppConfig } from "@/lib/config";
import { getDb, type Database } from "@/lib/db";
import { getEmailService, type EmailService } from "@/lib/email";
import { requireAdmin, type Actor } from "@/lib/backend/authz";
import {
  claimScheduledRun,
  ensureEmailAutomationRow,
  finalizeAutomationRun,
  getEffectiveEmailAutomationSettings,
} from "@/lib/backend/local/email-automation";
import { cronSlotKey, matchesCron } from "./schedule";
import { runLocalCron, type LocalCronResult } from "./local";
import type { EmailAutomationRunStatus } from "@/lib/types";
import { recordAudit } from "@/lib/audit";
import { SYSTEM_ACTOR } from "@/lib/backend/authz";
import { recordScheduledCronOutcome } from "@/lib/monitoring";

export type AutomationRunMode = "scheduled" | "manual";

/** Considera `running` antigo (processo interrompido) após 10 minutos. */
const RUNNING_STALE_MS = 10 * 60 * 1000;

export interface AutomationRunOptions {
  method?: "GET" | "POST";
  now?: Date;
  config?: AppConfig;
  db?: Database;
  emailService?: EmailService;
  /** Ator que pediu a execução manual (admin/RH). Omitido em chamadas internas. */
  actor?: Actor;
  timeZone?: string;
}

export interface AutomationRunResult extends LocalCronResult {
  mode: AutomationRunMode;
  /** `true` quando `runLocalCron` foi efetivamente executado. */
  ran: boolean;
  schedule: string;
  timezone: string;
  warning?: string;
  lastRunStatus?: EmailAutomationRunStatus;
  slot?: string;
}

export interface ScheduledDueInput {
  schedule: string;
  now: Date;
  timeZone: string;
  lastScheduledSlot: string | null;
  lastRunStatus: string | null;
  lastRunMode: string | null;
  lastRunAt?: Date | null;
}

export interface ScheduledDueResult {
  due: boolean;
  slot: string;
  reason?: string;
  /** `true` quando a execução é uma nova tentativa após erro anterior. */
  retry?: boolean;
}

/**
 * Decide se o minuto atual deve executar o cron agendado.
 * - Dedupe: se o minuto local já foi reclamado (`lastScheduledSlot`), não corre.
 * - Agenda: corre se o minuto local corresponder ao cron no fuso.
 * - Retry: se a última execução agendada terminou em erro (ou com falhas
 *   parciais), o minuto seguinte tenta de novo (mesmo que a agenda não
 *   corresponda a esse minuto).
 */
export function evaluateScheduledRun(input: ScheduledDueInput): ScheduledDueResult {
  const slot = cronSlotKey(input.now, input.timeZone);
  if (input.lastScheduledSlot === slot) {
    return { due: false, slot, reason: "já executado neste minuto" };
  }
  // Evita sobreposição quando uma execução anterior ainda está a decorrer
  // (por exemplo, agenda a cada minuto com muitos emails). Se o estado
  // `running` for antigo (processo interrompido), permite retomar.
  if (input.lastRunStatus === "running" && input.lastRunAt) {
    const elapsed = input.now.getTime() - new Date(input.lastRunAt).getTime();
    if (elapsed < RUNNING_STALE_MS) {
      return { due: false, slot, reason: "execução anterior ainda em curso" };
    }
  }
  if (matchesCron(input.schedule, input.now, input.timeZone)) {
    return { due: true, slot };
  }
  if (
    input.lastRunMode === "scheduled" &&
    (input.lastRunStatus === "error" ||
      input.lastRunStatus === "partial" ||
      input.lastRunStatus === "running")
  ) {
    return { due: true, slot, retry: true };
  }
  return { due: false, slot, reason: "fora da agenda" };
}

function totalFailures(result: LocalCronResult): number {
  return (
    (result.notifications?.failed ?? 0) +
    (result.reminders?.failed ?? 0) +
    (result.stats?.failed ?? 0) +
    (result.fridayReminders?.failed ?? 0)
  );
}

export function computeRunStatus(result: LocalCronResult): EmailAutomationRunStatus {
  if (result.skipped) return "skipped";
  return totalFailures(result) > 0 ? "partial" : "success";
}

/** Resumo legível (sem segredos) para `last_run_detail` e para a UI. */
export function formatRunDetail(result: LocalCronResult): string {
  if (result.skipped) return result.reason ?? "Execução ignorada.";
  const parts: string[] = [];

  const add = (
    label: string,
    value:
      | { sent: number; failed: number; grouped?: number; skipped?: boolean; reason?: string }
      | undefined
  ) => {
    if (!value) return;
    if (value.skipped) {
      parts.push(`${label}: ignorado${value.reason ? ` (${value.reason})` : ""}`);
      return;
    }
    const bits = [`${value.sent} enviado(s)`];
    if (value.failed > 0) bits.push(`${value.failed} falha(s)`);
    if (value.grouped) bits.push(`${value.grouped} agrupada(s)`);
    parts.push(`${label}: ${bits.join(", ")}`);
  };

  add("Notificações", result.notifications);
  add("Lembretes", result.reminders);
  add("Resumos", result.stats);
  add("Lembretes de sexta", result.fridayReminders);

  return parts.length > 0 ? parts.join("; ") : "Sem emails pendentes.";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function baseResult(
  mode: AutomationRunMode,
  effective: { cronSchedule: string },
  timeZone: string,
  extra: Partial<AutomationRunResult> = {}
): AutomationRunResult {
  return {
    mode,
    ran: false,
    skipped: true,
    schedule: effective.cronSchedule,
    timezone: timeZone,
    ...extra,
  };
}

/**
 * Execução agendada (sidecar a cada minuto / `runCronIfDue`).
 * Não lança em skips; em erro regista o estado e relança para a rota responder
 * com erro (o minuto seguinte tenta de novo).
 */
export async function runScheduledCron(
  options: AutomationRunOptions = {}
): Promise<AutomationRunResult> {
  const config = options.config ?? getConfig();
  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  const timeZone = options.timeZone ?? config.timezone;
  if (options.actor) {
    requireAdmin(options.actor, { allowApiKeyAdmin: false, allowSystem: true });
  }
  const effective = await getEffectiveEmailAutomationSettings(db, config);

  if (!effective.enabled) {
    return baseResult("scheduled", effective, timeZone, {
      reason: "emails automáticos desativados",
      slot: cronSlotKey(now, timeZone),
    });
  }

  // Compatibilidade com o POST em tempo real (pg_net) em modo digest: não
  // envia nem reclama o minuto; o cron agendado (GET) envia o resumo.
  if ((options.method ?? "GET") === "POST" && config.adminDigest) {
    return baseResult("scheduled", effective, timeZone, {
      reason: "digest mode - o cron envia o resumo",
      slot: cronSlotKey(now, timeZone),
    });
  }

  const row = effective.row;
  const due = evaluateScheduledRun({
    schedule: effective.cronSchedule,
    now,
    timeZone,
    lastScheduledSlot: row?.lastScheduledSlot ?? null,
    lastRunStatus: row?.lastRunStatus ?? null,
    lastRunMode: row?.lastRunMode ?? null,
    lastRunAt: row?.lastRunAt ?? null,
  });
  if (!due.due) {
    return baseResult("scheduled", effective, timeZone, {
      reason: due.reason ?? "fora da agenda",
      slot: due.slot,
    });
  }

  const claimed = await claimScheduledRun(db, {
    slot: due.slot,
    now,
    fallback: effective,
  });
  if (!claimed) {
    return baseResult("scheduled", effective, timeZone, {
      reason: "já executado neste minuto",
      slot: due.slot,
    });
  }

  try {
    const result = await runLocalCron({
      method: options.method ?? "GET",
      now,
      config,
      db,
      emailService: options.emailService,
    });
    const status = computeRunStatus(result);
    const detail = formatRunDetail(result);
    await finalizeAutomationRun(db, {
      now,
      mode: "scheduled",
      status,
      detail,
      slot: due.slot,
    });
    try {
      await recordScheduledCronOutcome({
        db,
        config,
        email: options.emailService ?? getEmailService(),
        outcome: {
          status,
          detail,
          previousStatus: effective.row?.lastRunStatus ?? null,
          at: now,
        },
      });
    } catch (alertError) {
      console.error(
        "[cron] erro ao registar resultado/alerta da execução agendada:",
        errorMessage(alertError)
      );
    }
    return {
      ...result,
      mode: "scheduled",
      ran: true,
      schedule: effective.cronSchedule,
      timezone: timeZone,
      lastRunStatus: status,
      slot: due.slot,
    };
  } catch (error) {
    const message = errorMessage(error);
    console.error("[cron] erro na execução agendada:", message);
    try {
      await finalizeAutomationRun(db, {
        now,
        mode: "scheduled",
        status: "error",
        detail: `Erro: ${message}`,
        slot: due.slot,
      });
    } catch (recordError) {
      console.error(
        "[cron] erro ao registar estado da execução agendada:",
        errorMessage(recordError)
      );
    }
    try {
      await recordScheduledCronOutcome({
        db,
        config,
        email: options.emailService ?? getEmailService(),
        outcome: {
          status: "error",
          detail: `Erro: ${message}`,
          previousStatus: effective.row?.lastRunStatus ?? null,
          at: now,
        },
      });
    } catch (alertError) {
      console.error(
        "[cron] erro ao registar alerta de falha da execução agendada:",
        errorMessage(alertError)
      );
    }
    throw error;
  }
}

/**
 * Execução manual: corre sempre, mesmo fora da agenda. Se `enabled=false`,
 * executa na mesma e devolve `warning`. Regista `last_run_*` com
 * `last_run_mode = manual` sem alterar o dedupe do cron agendado.
 */
export async function runManualCron(
  options: AutomationRunOptions = {}
): Promise<AutomationRunResult> {
  const config = options.config ?? getConfig();
  const now = options.now ?? new Date();
  const db = options.db ?? getDb();
  const timeZone = options.timeZone ?? config.timezone;
  if (options.actor) {
    requireAdmin(options.actor, { allowApiKeyAdmin: false, allowSystem: true });
  }

  const effective = await getEffectiveEmailAutomationSettings(db, config);
  await ensureEmailAutomationRow(db, effective);
  const warning = effective.enabled
    ? undefined
    : "Emails automáticos estão desativados; esta execução manual foi feita na mesma.";

  try {
    const result = await runLocalCron({
      method: "GET",
      now,
      config,
      db,
      emailService: options.emailService,
    });
    const status = computeRunStatus(result);
    let detail = formatRunDetail(result);
    if (warning) detail = `${warning} ${detail}`;
    await finalizeAutomationRun(db, { now, mode: "manual", status, detail });
    await recordAudit(db, {
      actor: options.actor ?? SYSTEM_ACTOR,
      action: "cron.run.manual",
      entityType: "cron",
      entityId: "notify-emails",
      details: {
        status,
        schedule: effective.cronSchedule,
        timezone: timeZone,
        warnings: warning ? [warning] : [],
        notifications: result.notifications ?? null,
        reminders: result.reminders ?? null,
        stats: result.stats ?? null,
        friday_reminders: result.fridayReminders ?? null,
      },
      now,
    });
    return {
      ...result,
      mode: "manual",
      ran: true,
      schedule: effective.cronSchedule,
      timezone: timeZone,
      warning,
      lastRunStatus: status,
    };
  } catch (error) {
    const message = errorMessage(error);
    console.error("[cron] erro na execução manual:", message);
    try {
      await finalizeAutomationRun(db, {
        now,
        mode: "manual",
        status: "error",
        detail: `Erro: ${message}`,
      });
      await recordAudit(db, {
        actor: options.actor ?? SYSTEM_ACTOR,
        action: "cron.run.manual",
        entityType: "cron",
        entityId: "notify-emails",
        details: { status: "error", error: message },
        now,
      });
    } catch (recordError) {
      console.error(
        "[cron] erro ao registar estado da execução manual:",
        errorMessage(recordError)
      );
    }
    throw error;
  }
}
