/**
 * Definições dos emails automáticos (tabela singleton `email_automation_settings`).
 *
 * - Leitura: admin/RH (ou sistema). Se não existir linha, usa o fallback
 *   `CRON_SCHEDULE` do ambiente (default `0 9 * * *`) com `enabled = true`.
 * - Escrita: admin/RH. Valida a agenda no servidor (5 campos, intervalos,
 *   limite de tamanho, sem metacaracteres, pelo menos uma ocorrência futura).
 * - `claimScheduledRun` faz o claim atómico do minuto local (dedupe) e cria a
 *   linha com o fallback se ainda não existir. `finalizeAutomationRun` grava o
 *   estado da última execução.
 */
import { and, eq, sql } from "drizzle-orm";
import { getConfig, type AppConfig } from "@/lib/config";
import { emailAutomationSettings } from "@/lib/db/schema";
import type { EmailAutomationSettingsRow } from "@/lib/db/schema";
import {
  CronScheduleError,
  validateCronSchedule,
} from "@/lib/cron/schedule";
import type {
  EmailAutomationRunMode,
  EmailAutomationRunStatus,
  EmailAutomationScheduleSource,
} from "@/lib/types";
import { requireAdmin } from "../authz";
import type { Actor } from "../authz";
import { ValidationError } from "../errors";
import { recordAudit } from "@/lib/audit";
import type {
  EmailAutomationSettingsDTO,
  EmailAutomationSettingsInput,
} from "../types";
import type { DbExecutor } from "./executor";

const SETTINGS_ID = 1;
const DETAIL_MAX_LENGTH = 500;

export interface EffectiveEmailAutomationSettings {
  enabled: boolean;
  cronSchedule: string;
  timezone: string;
  source: EmailAutomationScheduleSource;
  persisted: boolean;
  row: EmailAutomationSettingsRow | null;
}

function toDTO(effective: EffectiveEmailAutomationSettings): EmailAutomationSettingsDTO {
  const row = effective.row;
  return {
    enabled: effective.enabled,
    cron_schedule: effective.cronSchedule,
    timezone: effective.timezone,
    source: effective.source,
    persisted: effective.persisted,
    updated_at: row?.updatedAt ?? null,
    updated_by: row?.updatedBy ?? null,
    last_run_at: row?.lastRunAt ?? null,
    last_run_status: row?.lastRunStatus ?? null,
    last_run_detail: row?.lastRunDetail ?? null,
    last_run_mode: row?.lastRunMode ?? null,
  };
}

async function readRow(db: DbExecutor): Promise<EmailAutomationSettingsRow | null> {
  const rows = await db
    .select()
    .from(emailAutomationSettings)
    .where(eq(emailAutomationSettings.id, SETTINGS_ID))
    .limit(1);
  return rows[0] ?? null;
}

/**
 * Definições efetivas (BD ou fallback do ambiente). Não exige ator: usar
 * apenas em código interno (cron/UI já autenticada). Para a API pública usar
 * `getEmailAutomationSettings`.
 */
export async function getEffectiveEmailAutomationSettings(
  db: DbExecutor,
  config: AppConfig = getConfig()
): Promise<EffectiveEmailAutomationSettings> {
  const row = await readRow(db);
  if (row) {
    return {
      enabled: row.enabled,
      cronSchedule: row.cronSchedule,
      timezone: config.timezone,
      source: "db",
      persisted: true,
      row,
    };
  }
  return {
    enabled: true,
    cronSchedule: config.cronSchedule,
    timezone: config.timezone,
    source: config.cronScheduleSource,
    persisted: false,
    row: null,
  };
}

/** Lê as definições (admin/RH ou sistema). Worker recebe 403. */
export async function getEmailAutomationSettings(
  db: DbExecutor,
  actor: Actor,
  options: { config?: AppConfig } = {}
): Promise<EmailAutomationSettingsDTO> {
  requireAdmin(actor, { allowApiKeyAdmin: false, allowSystem: true });
  const effective = await getEffectiveEmailAutomationSettings(db, options.config ?? getConfig());
  return toDTO(effective);
}

/**
 * Guarda as definições (admin/RH). Mantém o histórico de execuções e o
 * `last_scheduled_slot`; só atualiza `enabled`, `cron_schedule`, `updated_at`
 * e `updated_by`.
 */
export async function updateEmailAutomationSettings(
  db: DbExecutor,
  actor: Actor,
  input: EmailAutomationSettingsInput,
  options: { config?: AppConfig; now?: Date } = {}
): Promise<EmailAutomationSettingsDTO> {
  requireAdmin(actor, { allowApiKeyAdmin: false, allowSystem: true });
  const config = options.config ?? getConfig();
  if (!input || typeof input !== "object") {
    throw new ValidationError("Dados das definições inválidos.");
  }
  if (typeof input.enabled !== "boolean") {
    throw new ValidationError("Campo enabled inválido (booleano esperado).");
  }
  let cronSchedule: string;
  try {
    cronSchedule = validateCronSchedule(input.cron_schedule, { timeZone: config.timezone });
  } catch (error) {
    if (error instanceof CronScheduleError) {
      throw new ValidationError(error.message);
    }
    throw error;
  }

  const now = options.now ?? new Date();
  const updatedBy = actor.kind === "user" ? actor.userId : null;
  const beforeRow = await readRow(db);
  const [row] = await db
    .insert(emailAutomationSettings)
    .values({
      id: SETTINGS_ID,
      enabled: input.enabled,
      cronSchedule,
      updatedAt: now,
      updatedBy,
    })
    .onConflictDoUpdate({
      target: emailAutomationSettings.id,
      set: {
        enabled: input.enabled,
        cronSchedule,
        updatedAt: now,
        updatedBy,
      },
    })
    .returning();

  await recordAudit(db, {
    actor,
    action: "settings.email_automation.update",
    entityType: "email_automation_settings",
    entityId: String(SETTINGS_ID),
    details: {
      before: beforeRow
        ? { enabled: beforeRow.enabled, cron_schedule: beforeRow.cronSchedule }
        : { enabled: null, cron_schedule: null },
      after: { enabled: row.enabled, cron_schedule: row.cronSchedule },
      timezone: config.timezone,
    },
  });

  return toDTO({
    enabled: row.enabled,
    cronSchedule: row.cronSchedule,
    timezone: config.timezone,
    source: "db",
    persisted: true,
    row,
  });
}

/** Garante que a linha singleton existe (usado antes de execuções manuais). */
export async function ensureEmailAutomationRow(
  db: DbExecutor,
  fallback: Pick<EffectiveEmailAutomationSettings, "enabled" | "cronSchedule">
): Promise<void> {
  await db
    .insert(emailAutomationSettings)
    .values({
      id: SETTINGS_ID,
      enabled: fallback.enabled,
      cronSchedule: fallback.cronSchedule,
    })
    .onConflictDoNothing({ target: emailAutomationSettings.id });
}

export interface ClaimScheduledRunInput {
  /** Minuto local (`YYYY-MM-DDTHH:mm`) no fuso configurado. */
  slot: string;
  now: Date;
  fallback: Pick<EffectiveEmailAutomationSettings, "enabled" | "cronSchedule">;
}

/**
 * Claim atómico do minuto agendado. Só devolve `true` se:
 * - a linha foi criada agora (a partir do fallback) com este slot; ou
 * - a linha existente está ativa e o último slot agendado é diferente.
 *
 * Assim, chamadas repetidas/concorrentes no mesmo minuto executam uma só vez.
 */
export async function claimScheduledRun(
  db: DbExecutor,
  input: ClaimScheduledRunInput
): Promise<boolean> {
  const rows = await db
    .insert(emailAutomationSettings)
    .values({
      id: SETTINGS_ID,
      enabled: input.fallback.enabled,
      cronSchedule: input.fallback.cronSchedule,
      lastRunAt: input.now,
      lastRunStatus: "running",
      lastRunMode: "scheduled",
      lastRunDetail: null,
      lastScheduledSlot: input.slot,
    })
    .onConflictDoUpdate({
      target: emailAutomationSettings.id,
      set: {
        lastRunAt: input.now,
        lastRunStatus: "running",
        lastRunMode: "scheduled",
        lastRunDetail: null,
        lastScheduledSlot: input.slot,
      },
      where: and(
        eq(emailAutomationSettings.enabled, true),
        sql`${emailAutomationSettings.lastScheduledSlot} IS DISTINCT FROM ${input.slot}`
      ),
    })
    .returning({ id: emailAutomationSettings.id });
  return rows.length > 0;
}

export interface FinalizeAutomationRunInput {
  now: Date;
  mode: EmailAutomationRunMode;
  status: EmailAutomationRunStatus;
  detail?: string | null;
  /** Apenas em execuções agendadas: atualiza o slot de dedupe. */
  slot?: string;
}

/** Grava o estado da última execução (sem tocar em `updated_at`/config). */
export async function finalizeAutomationRun(
  db: DbExecutor,
  input: FinalizeAutomationRunInput
): Promise<boolean> {
  const detail = input.detail ? input.detail.slice(0, DETAIL_MAX_LENGTH) : null;
  const set: Partial<typeof emailAutomationSettings.$inferInsert> = {
    lastRunAt: input.now,
    lastRunStatus: input.status,
    lastRunDetail: detail,
    lastRunMode: input.mode,
  };
  if (input.slot) set.lastScheduledSlot = input.slot;
  const updated = await db
    .update(emailAutomationSettings)
    .set(set)
    .where(eq(emailAutomationSettings.id, SETTINGS_ID))
    .returning({ id: emailAutomationSettings.id });
  return updated.length > 0;
}
