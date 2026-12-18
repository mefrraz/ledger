/**
 * Monitorização operacional mínima (admin/RH): estado do transporte de email,
 * última execução do cron, falhas recentes em `email_log`, alertas registados
 * em `audit_log` e estado dos emails nas últimas 24 horas.
 *
 * Também contém a lógica de alerta persistente do cron agendado: após
 * `CRON_FAILURE_ALERT_THRESHOLD` execuções consecutivas com falha (`error` ou
 * `partial`), regista `cron.run.alert` em `audit_log` e tenta enviar um único
 * email ao admin (`ADMIN_EMAIL`). O alerta só é tentado quando o transporte
 * está configurado e nunca é repetido enquanto a sequência de falhas não for
 * interrompida por uma execução bem-sucedida (evita loops com SMTP em baixo).
 *
 * O estado da sequência é derivado de `audit_log` (sem migração de schema):
 * - `cron.run.scheduled` com `status=error|partial` = falha;
 * - `cron.run.scheduled` com `status=success` = recuperação (fecha a sequência);
 * - `cron.run.alert` = alerta já emitido na sequência atual.
 */
import { count, desc, eq, gte, inArray } from "drizzle-orm";
import {
  getConfig,
  isEmailConfigured,
  resolveEmailTransport,
  type AppConfig,
  type EffectiveEmailTransport,
} from "@/lib/config";
import type { Database } from "@/lib/db";
import { auditLog, emailLog, type AuditLogRow } from "@/lib/db/schema";
import { requireAdmin, SYSTEM_ACTOR, type Actor } from "@/lib/backend/authz";
import { listEmailLogs, sanitizeEmailError } from "@/lib/email-log";
import { recordAudit } from "@/lib/audit";
import { getEffectiveEmailAutomationSettings } from "@/lib/backend/local/email-automation";
import {
  describeCronSchedule,
  nextCronOccurrences,
} from "@/lib/cron/schedule";
import type { EmailService } from "@/lib/email";
import type {
  EmailAutomationRunMode,
  EmailAutomationRunStatus,
  EmailAutomationScheduleSource,
} from "@/lib/types";
import type { EmailLogDTO } from "@/lib/backend/types";

export const CRON_FAILURE_ALERT_THRESHOLD = 3;
export const CRON_RUNNING_STALE_MS = 10 * 60 * 1000;
export const CRON_SCHEDULED_ACTION = "cron.run.scheduled";
export const CRON_ALERT_ACTION = "cron.run.alert";
const STALE_GRACE_MS = 10 * 60 * 1000;
const STREAK_AUDIT_LIMIT = 50;
const LATEST_FAILED_LIMIT = 15;
const RECENT_ALERTS_LIMIT = 5;
const LAST_24H_MS = 24 * 60 * 60 * 1000;

export type CronState =
  | "ok"
  | "degraded"
  | "error"
  | "skipped"
  | "disabled"
  | "running"
  | "stale"
  | "unknown";

export const CRON_STATE_LABELS: Record<CronState, string> = {
  ok: "Operacional",
  degraded: "Parcial (alguns envios falharam)",
  error: "Erro na última execução",
  skipped: "Ignorada (sem envio)",
  disabled: "Emails automáticos desativados",
  running: "Em curso",
  stale: "Sem execuções recentes",
  unknown: "Sem execuções registadas",
};

export interface CronFailureStreak {
  consecutive_failures: number;
  alert_recorded: boolean;
  last_alert_at: Date | null;
}

export interface CronStatusView {
  enabled: boolean;
  schedule: string;
  schedule_source: EmailAutomationScheduleSource;
  schedule_invalid: boolean;
  description: string;
  timezone: string;
  last_run_at: Date | null;
  last_run_status: EmailAutomationRunStatus | null;
  last_run_mode: EmailAutomationRunMode | null;
  last_run_detail: string | null;
  state: CronState;
  state_label: string;
  stale: boolean;
  stale_reason: string | null;
  consecutive_failures: number;
  alert_raised: boolean;
  last_alert_at: Date | null;
  next_occurrences: Date[];
}

export interface TransportStatusView {
  kind: EffectiveEmailTransport;
  configured: boolean;
  admin_alert_email: string | null;
  alert_configured: boolean;
  reply_to_configured: boolean;
}

export interface EmailStatsView {
  last_24h: { sent: number; failed: number; skipped: number };
  failed_total: number;
  failed_last_24h: number;
}

export interface RecentAlertView {
  id: string;
  created_at: Date;
  actor_label: string | null;
  details: Record<string, unknown> | null;
}

export interface OperationsSnapshot {
  generated_at: Date;
  transport: TransportStatusView;
  cron: CronStatusView;
  email_stats: EmailStatsView;
  latest_failed_emails: EmailLogDTO[];
  recent_alerts: RecentAlertView[];
}

export interface HealthCronView {
  enabled: boolean;
  last_run_at: string | null;
  last_run_status: EmailAutomationRunStatus | null;
  last_run_mode: EmailAutomationRunMode | null;
  consecutive_failures: number;
  stale: boolean;
  state: CronState;
}

function detailsOf(row: AuditLogRow): Record<string, unknown> | null {
  if (!row.details || typeof row.details !== "object" || Array.isArray(row.details)) return null;
  return row.details as Record<string, unknown>;
}

function formatAge(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60000));
  if (minutes < 60) return `${minutes} minuto(s)`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hora(s)`;
  return `${Math.round(hours / 24)} dia(s)`;
}

/**
 * Limiar de "sem execuções recentes": maior intervalo entre ocorrências da
 * agenda (próximas 10) + 10 minutos. Para uma agenda diária fica ~24h10m;
 * para uma agenda mensal fica ~31 dias. Devolve null se a agenda for inválida.
 */
export function cronStaleThresholdMs(
  schedule: string,
  now: Date,
  timeZone: string
): number | null {
  try {
    const occurrences = nextCronOccurrences(schedule, now, { timeZone, count: 10 });
    if (occurrences.length === 0) return null;
    let maxGap = Math.max(60_000, occurrences[0].getTime() - now.getTime());
    for (let i = 1; i < occurrences.length; i++) {
      maxGap = Math.max(maxGap, occurrences[i].getTime() - occurrences[i - 1].getTime());
    }
    return maxGap + STALE_GRACE_MS;
  } catch {
    return null;
  }
}

/** Sequência atual de falhas agendadas, derivada de `audit_log`. */
export async function getCronFailureStreak(db: Database): Promise<CronFailureStreak> {
  const rows = await db
    .select()
    .from(auditLog)
    .where(inArray(auditLog.action, [CRON_SCHEDULED_ACTION, CRON_ALERT_ACTION]))
    .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
    .limit(STREAK_AUDIT_LIMIT);
  let consecutiveFailures = 0;
  let alertRecorded = false;
  let lastAlertAt: Date | null = null;
  for (const row of rows) {
    if (row.action === CRON_ALERT_ACTION) {
      alertRecorded = true;
      if (!lastAlertAt) lastAlertAt = row.createdAt;
      continue;
    }
    const status = detailsOf(row)?.status;
    if (status === "success") break;
    if (status === "partial" || status === "error") consecutiveFailures++;
  }
  return {
    consecutive_failures: consecutiveFailures,
    alert_recorded: alertRecorded,
    last_alert_at: lastAlertAt,
  };
}

/** Estado efetivo do cron + agendamento, sem dados sensíveis. */
export function buildCronStatus(
  effective: Awaited<ReturnType<typeof getEffectiveEmailAutomationSettings>>,
  streak: CronFailureStreak,
  now: Date
): CronStatusView {
  const row = effective.row;
  const enabled = effective.enabled;
  const schedule = effective.cronSchedule;
  const timeZone = effective.timezone;
  const lastRunAt = row?.lastRunAt ?? null;
  const lastRunStatus = row?.lastRunStatus ?? null;
  const lastRunMode = row?.lastRunMode ?? null;

  let description = "Agenda inválida.";
  let scheduleInvalid = false;
  try {
    description = describeCronSchedule(schedule);
  } catch {
    scheduleInvalid = true;
  }
  let nextOccurrences: Date[] = [];
  try {
    nextOccurrences = nextCronOccurrences(schedule, now, { timeZone, count: 5 });
  } catch {
    scheduleInvalid = true;
  }

  const threshold = scheduleInvalid ? null : cronStaleThresholdMs(schedule, now, timeZone);
  const age = lastRunAt ? Math.max(0, now.getTime() - lastRunAt.getTime()) : null;
  let stale = false;
  let staleReason: string | null = null;
  if (enabled) {
    if (!lastRunAt) {
      stale = true;
      staleReason = "Ainda sem execuções registadas.";
    } else if (threshold !== null && age !== null && age > threshold) {
      stale = true;
      staleReason = `Última execução registada há ${formatAge(age)}.`;
    }
  }

  let state: CronState;
  if (!enabled) state = "disabled";
  else if (lastRunStatus === null) state = "unknown";
  else if (lastRunStatus === "error") state = "error";
  else if (lastRunStatus === "partial") state = "degraded";
  else if (lastRunStatus === "running") {
    state = age !== null && age > CRON_RUNNING_STALE_MS ? "stale" : "running";
  } else if (lastRunStatus === "skipped") state = "skipped";
  else state = stale ? "stale" : "ok";

  return {
    enabled,
    schedule,
    schedule_source: effective.source,
    schedule_invalid: scheduleInvalid,
    description,
    timezone: timeZone,
    last_run_at: lastRunAt,
    last_run_status: lastRunStatus,
    last_run_mode: lastRunMode,
    last_run_detail: row?.lastRunDetail ?? null,
    state,
    state_label: CRON_STATE_LABELS[state],
    stale,
    stale_reason: staleReason,
    consecutive_failures: streak.consecutive_failures,
    alert_raised: streak.alert_recorded,
    last_alert_at: streak.last_alert_at,
    next_occurrences: nextOccurrences,
  };
}

export function getTransportStatus(config: AppConfig): TransportStatusView {
  const adminEmail = config.email.adminEmail || config.adminEmail || null;
  return {
    kind: resolveEmailTransport(config),
    configured: isEmailConfigured(config),
    admin_alert_email: adminEmail,
    alert_configured: Boolean(adminEmail),
    reply_to_configured: Boolean(config.email.replyTo),
  };
}

export interface OperationsSnapshotOptions {
  config?: AppConfig;
  now?: Date;
}

/** Snapshot da monitorização (admin/RH). Não expõe segredos nem detalhes SMTP. */
export async function getOperationsSnapshot(
  db: Database,
  actor: Actor,
  options: OperationsSnapshotOptions = {}
): Promise<OperationsSnapshot> {
  requireAdmin(actor, { allowApiKeyAdmin: false, allowSystem: true });
  const config = options.config ?? getConfig();
  const now = options.now ?? new Date();
  const effective = await getEffectiveEmailAutomationSettings(db, config);
  const [streak, failedPage, recentAlertRows, statusRows, failedTotalRows] = await Promise.all([
    getCronFailureStreak(db),
    listEmailLogs(db, actor, { status: "failed", pageSize: LATEST_FAILED_LIMIT }),
    db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, CRON_ALERT_ACTION))
      .orderBy(desc(auditLog.createdAt), desc(auditLog.id))
      .limit(RECENT_ALERTS_LIMIT),
    db
      .select({ status: emailLog.status, n: count() })
      .from(emailLog)
      .where(gte(emailLog.createdAt, new Date(now.getTime() - LAST_24H_MS)))
      .groupBy(emailLog.status),
    db.select({ n: count() }).from(emailLog).where(eq(emailLog.status, "failed")),
  ]);

  const last24h = { sent: 0, failed: 0, skipped: 0 };
  for (const row of statusRows) {
    if (row.status === "sent") last24h.sent = Number(row.n);
    else if (row.status === "failed") last24h.failed = Number(row.n);
    else if (row.status === "skipped") last24h.skipped = Number(row.n);
  }

  return {
    generated_at: now,
    transport: getTransportStatus(config),
    cron: buildCronStatus(effective, streak, now),
    email_stats: {
      last_24h: last24h,
      failed_total: Number(failedTotalRows[0]?.n ?? 0),
      failed_last_24h: last24h.failed,
    },
    latest_failed_emails: failedPage.entries,
    recent_alerts: recentAlertRows.map((row) => ({
      id: row.id,
      created_at: row.createdAt,
      actor_label: row.actorLabel,
      details: detailsOf(row),
    })),
  };
}

/** Vista segura do cron para `/api/health` (sem detalhes de erro nem segredos). */
export async function getHealthCronView(
  db: Database,
  config: AppConfig,
  now: Date = new Date()
): Promise<HealthCronView> {
  const effective = await getEffectiveEmailAutomationSettings(db, config);
  const streak = await getCronFailureStreak(db);
  const view = buildCronStatus(effective, streak, now);
  return {
    enabled: view.enabled,
    last_run_at: view.last_run_at ? view.last_run_at.toISOString() : null,
    last_run_status: view.last_run_status,
    last_run_mode: view.last_run_mode,
    consecutive_failures: view.consecutive_failures,
    stale: view.stale,
    state: view.state,
  };
}

export interface ScheduledCronOutcome {
  status: EmailAutomationRunStatus;
  detail: string;
  previousStatus: EmailAutomationRunStatus | null;
  at: Date;
}

export interface ScheduledCronOutcomeResult {
  consecutive_failures: number;
  alert_raised: boolean;
  email_sent: boolean | null;
}

/**
 * Regista o resultado de uma execução agendada em `audit_log` e emite o
 * alerta persistente quando aplicável. Nunca lança por falha de email; erros
 * de BD são propagados ao chamador (que os deve proteger).
 */
export async function recordScheduledCronOutcome(params: {
  db: Database;
  config: AppConfig;
  email: EmailService;
  outcome: ScheduledCronOutcome;
}): Promise<ScheduledCronOutcomeResult> {
  const { db, config, email, outcome } = params;
  const at = outcome.at;
  if (outcome.status === "skipped") {
    return { consecutive_failures: 0, alert_raised: false, email_sent: null };
  }
  if (outcome.status === "success") {
    if (
      outcome.previousStatus &&
      outcome.previousStatus !== "success" &&
      outcome.previousStatus !== "skipped"
    ) {
      await recordAudit(db, {
        actor: SYSTEM_ACTOR,
        action: CRON_SCHEDULED_ACTION,
        entityType: "cron",
        entityId: "notify-emails",
        details: {
          status: "success",
          mode: "scheduled",
          recovered_from: outcome.previousStatus,
          recovered_at: at.toISOString(),
        },
        now: at,
      });
    }
    return { consecutive_failures: 0, alert_raised: false, email_sent: null };
  }

  const detail = outcome.detail.slice(0, 300);
  await recordAudit(db, {
    actor: SYSTEM_ACTOR,
    action: CRON_SCHEDULED_ACTION,
    entityType: "cron",
    entityId: "notify-emails",
    details: {
      status: outcome.status,
      mode: "scheduled",
      detail,
      finished_at: at.toISOString(),
    },
    now: at,
  });

  const streak = await getCronFailureStreak(db);
  if (
    streak.consecutive_failures < CRON_FAILURE_ALERT_THRESHOLD ||
    streak.alert_recorded
  ) {
    return {
      consecutive_failures: streak.consecutive_failures,
      alert_raised: false,
      email_sent: null,
    };
  }

  const adminEmail = config.email.adminEmail || config.adminEmail || null;
  let emailSent: boolean | null = null;
  let emailError: string | null = null;
  if (email.configured && adminEmail) {
    try {
      const result = await email.sendCronAlert(
        {
          to: adminEmail,
          consecutiveFailures: streak.consecutive_failures,
          lastStatus: outcome.status,
          lastDetail: detail,
          lastRunAt: at,
        },
        {
          actor: SYSTEM_ACTOR,
          context: {
            source: "cron",
            kind: "cron_alert",
            consecutive_failures: streak.consecutive_failures,
          },
        }
      );
      emailSent = result.sent;
      if (!result.sent) emailError = result.reason ?? "Email não enviado.";
    } catch (error) {
      emailSent = false;
      emailError = sanitizeEmailError(error);
      console.error("[cron] falha ao enviar alerta ao admin:", emailError);
    }
  } else {
    emailSent = false;
    emailError = !email.configured
      ? "Transporte de email não configurado."
      : "ADMIN_EMAIL não definido.";
  }

  await recordAudit(db, {
    actor: SYSTEM_ACTOR,
    action: CRON_ALERT_ACTION,
    entityType: "cron",
    entityId: "notify-emails",
    details: {
      consecutive_failures: streak.consecutive_failures,
      last_status: outcome.status,
      last_detail: detail,
      email_sent: emailSent,
      email_error: emailError,
    },
    now: at,
  });
  return {
    consecutive_failures: streak.consecutive_failures,
    alert_raised: true,
    email_sent: emailSent,
  };
}
