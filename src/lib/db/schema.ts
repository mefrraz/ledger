/**
 * Schema local (Postgres + Drizzle) - derivado de supabase/migrations/001..020
 * (v10.5) e do schema consolidado. Sem RLS: a autorização é feita na camada
 * `src/lib/backend` (e nas rotas/helpers de auth).
 *
 * Notas de fidelidade:
 * - Não existe tabela `shifts` no v10.5: o turno é a coluna
 *   `work_entries.shift` ('morning' | 'afternoon'), criada na migration 012.
 * - `profiles.email` existe no schema consolidado (não nas migrations 001..020),
 *   e é espelhada de `users.email` pelos serviços.
 * - `invite_tokens.token` guarda o SHA-256 (hex) do token enviado ao utilizador;
 *   `password_reset_tokens.token_hash` idem. O token em claro nunca é guardado.
 * - Colunas/constraints/índices/FKs seguem os nomes e semântica do Supabase.
 */
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  time,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  ApiKeyRole,
  AssignmentStatus,
  EmailAutomationRunMode,
  EmailAutomationRunStatus,
  EmailLogType,
  SheetStatus,
  UserRole,
} from "../types";

const timestamps = {
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
};

// ── Auth local ──────────────────────────────────────────────────────────────

/**
 * Identidade local. `profiles` estende `users` (1:1, mesmo id).
 * O role vive em `profiles.role` (fonte única, alinhada com a UI atual).
 */
export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  disabled: boolean("disabled").notNull().default(false),
  /** Incrementado para invalidar todas as sessões JWT (password/role/disable). */
  tokenVersion: integer("token_version").notNull().default(0),
  lastLoginAt: timestamp("last_login_at", { withTimezone: true }),
  /** Data em que o email atual foi confirmado; null = não verificado. */
  emailVerifiedAt: timestamp("email_verified_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const profiles = pgTable(
  "profiles",
  {
    id: uuid("id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    fullName: text("full_name").notNull(),
    email: text("email"),
    role: text("role").$type<UserRole>().notNull().default("worker"),
    company: text("company"),
    /** Mapa para ID externo (id opaco de outro sistema) - único quando presente. */
    externalRef: text("external_ref"),
    onboarded: boolean("onboarded").default(false),
    requiresApproval: boolean("requires_approval").notNull().default(false),
    ...timestamps,
  },
  (t) => [
    check("profiles_role_check", sql`${t.role} IN ('worker', 'admin', 'hr')`),
    uniqueIndex("profiles_external_ref_unique").on(t.externalRef),
    uniqueIndex("profiles_email_lower_unique").on(sql`lower(${t.email})`),
    index("idx_profiles_role").on(t.role),
  ]
);

/** Tokens de recuperação de password (hash SHA-256, uso único, expiração). */
export const passwordResetTokens = pgTable(
  "password_reset_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_password_reset_tokens_user").on(t.userId),
    index("idx_password_reset_tokens_expires").on(t.expiresAt),
  ]
);

// ── Sessões de login (JWT rastreado; revogação individual/total) ─────────────

/**
 * Cada login bem-sucedido cria uma linha. O JWT guarda o `id` da sessão
 * (`sid`) e o callback `jwt` revalida em cada acesso: sessão inexistente,
 * revogada ou expirada deixa de autenticar. `users.token_version` continua a
 * invalidar todas as sessões em bloco (password/email/role/disable).
 */
export const userSessions = pgTable(
  "user_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastSeen: timestamp("last_seen", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ip: text("ip"),
    userAgent: text("user_agent"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => [
    index("idx_user_sessions_user").on(t.userId),
    index("idx_user_sessions_expires").on(t.expiresAt),
    index("idx_user_sessions_user_active").on(t.userId, t.revokedAt),
  ]
);

/** Tokens de verificação de email (hash SHA-256, uso único, expiração). */
export const emailVerificationTokens = pgTable(
  "email_verification_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Email que o token confirma; se o email mudar, o token deixa de valer. */
    email: text("email").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_email_verification_tokens_user").on(t.userId),
    index("idx_email_verification_tokens_expires").on(t.expiresAt),
  ]
);

// ── Auditoria (leitura apenas no admin; retenção documentada) ───────────────

/**
 * Registo de auditoria imutável na aplicação. `actor_id` não tem FK para
 * preservar o histórico mesmo quando a conta é eliminada; `details` é JSON
 * limitado e sanitizado (nunca guarda passwords/tokens).
 */
export const auditLog = pgTable(
  "audit_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    actorType: text("actor_type").notNull().default("system"),
    actorId: uuid("actor_id"),
    actorEmail: text("actor_email"),
    actorRole: text("actor_role"),
    actorLabel: text("actor_label"),
    action: text("action").notNull(),
    entityType: text("entity_type"),
    entityId: text("entity_id"),
    details: jsonb("details").$type<Record<string, unknown> | null>(),
    ip: text("ip"),
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("idx_audit_log_created").on(t.createdAt),
    index("idx_audit_log_action").on(t.action),
    index("idx_audit_log_actor").on(t.actorId),
    index("idx_audit_log_entity").on(t.entityType, t.entityId),
  ]
);

// ── Registo de emails enviados/tentados ─────────────────────────────────────

/**
 * Registo operacional de emails (convites, resets, verificação, cron, etc.).
 * Nunca guarda tokens, links completos nem segredos: `error` é sanitizado.
 */
export const emailLog = pgTable(
  "email_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: text("type").notNull(),
    recipient: text("recipient").notNull(),
    subject: text("subject").notNull(),
    status: text("status").notNull(),
    error: text("error"),
    provider: text("provider").notNull(),
    messageId: text("message_id"),
    actorType: text("actor_type"),
    actorId: uuid("actor_id"),
    actorEmail: text("actor_email"),
    actorRole: text("actor_role"),
    context: jsonb("context").$type<Record<string, unknown> | null>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("email_log_status_check", sql`${t.status} IN ('pending', 'sent', 'failed', 'skipped')`),
    index("idx_email_log_created").on(t.createdAt),
    index("idx_email_log_status").on(t.status),
    index("idx_email_log_type").on(t.type),
    index("idx_email_log_recipient").on(t.recipient),
  ]
);

// ── Domínio: clientes / obras ───────────────────────────────────────────────

export const clients = pgTable("clients", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  logoUrl: text("logo_url"),
  ...timestamps,
});

export const projects = pgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    number: text("number"),
    clientId: uuid("client_id").references(() => clients.id, { onDelete: "set null" }),
    location: text("location"),
    ...timestamps,
  },
  (t) => [
    index("idx_projects_client").on(t.clientId),
    index("idx_projects_name").on(t.name),
  ]
);

// ── Folhas de serviço ───────────────────────────────────────────────────────

export const workSheets = pgTable(
  "work_sheets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workerId: uuid("worker_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    weekStart: date("week_start", { mode: "string" }).notNull(),
    weekEnd: date("week_end", { mode: "string" }).notNull(),
    client: text("client").notNull(),
    workNumber: text("work_number").notNull().default(""),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    status: text("status").$type<SheetStatus>().default("draft"),
    /** Data/hora da submissão (v10.8); null em rascunhos. */
    submittedAt: timestamp("submitted_at", { withTimezone: true }),
    notes: text("notes"),
    ...timestamps,
  },
  (t) => [
    check("work_sheets_status_check", sql`${t.status} IN ('draft', 'submitted', 'reviewed')`),
    // v10.0: uma folha por trabalhador/semana/obra (project_id NULL continua
    // distinto em Postgres, tal como no Supabase).
    unique("work_sheets_worker_week_project_unique").on(t.workerId, t.weekStart, t.projectId),
    index("idx_work_sheets_worker").on(t.workerId, t.weekStart),
    index("idx_work_sheets_status").on(t.status),
    index("idx_work_sheets_project").on(t.projectId),
    index("idx_work_sheets_week_start").on(t.weekStart),
  ]
);

export const workEntries = pgTable(
  "work_entries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    sheetId: uuid("sheet_id")
      .notNull()
      .references(() => workSheets.id, { onDelete: "cascade" }),
    day: text("day").notNull(),
    workDescription: text("work_description").default(""),
    workType: text("work_type").default(""),
    date: date("date", { mode: "string" }),
    evaluation: text("evaluation").default(""),
    signature: text("signature").default(""),
    signatureUrl: text("signature_url"),
    observations: text("observations").default(""),
    shift: text("shift").notNull().default("morning"),
    startTime: time("start_time"),
    endTime: time("end_time"),
    ...timestamps,
  },
  (t) => [
    check(
      "work_entries_day_check",
      sql`${t.day} IN ('monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday')`
    ),
    check(
      "work_entries_work_type_check",
      sql`${t.workType} IN ('', 'new_installation', 'installation_continuation', 'preventive_maintenance', 'corrective_maintenance')`
    ),
    check("work_entries_shift_check", sql`${t.shift} IN ('morning', 'afternoon')`),
    index("idx_work_entries_sheet").on(t.sheetId),
    index("idx_work_entries_day_shift").on(t.sheetId, t.day, t.shift),
  ]
);

// ── Atribuições trabalhador ↔ obra ──────────────────────────────────────────

export const workerProjects = pgTable(
  "worker_projects",
  {
    workerId: uuid("worker_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    status: text("status").$type<AssignmentStatus>().notNull().default("approved"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.workerId, t.projectId] }),
    check("worker_projects_status_check", sql`${t.status} IN ('pending', 'approved')`),
    index("idx_worker_projects_status").on(t.status),
    index("idx_worker_projects_project").on(t.projectId),
  ]
);

// ── Notificações (admin/RH) ─────────────────────────────────────────────────

export const notifications = pgTable(
  "notifications",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    type: text("type").notNull().default("sheet_submitted"),
    message: text("message").notNull(),
    workerId: uuid("worker_id").references(() => profiles.id, { onDelete: "set null" }),
    sheetId: uuid("sheet_id").references(() => workSheets.id, { onDelete: "set null" }),
    read: boolean("read").default(false),
    emailedAt: timestamp("emailed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  },
  (t) => [
    index("idx_notifications_read_created").on(t.read, t.createdAt),
    index("idx_notifications_emailed").on(t.emailedAt),
  ]
);

// ── Convites de acesso (código) ─────────────────────────────────────────────

export const invites = pgTable(
  "invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    code: text("code").notNull().unique(),
    label: text("label"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    createdBy: uuid("created_by").references(() => profiles.id, { onDelete: "set null" }),
    usedBy: uuid("used_by").references(() => profiles.id, { onDelete: "set null" }),
    usedAt: timestamp("used_at", { withTimezone: true }),
    role: text("role").notNull().default("worker"),
    requiresApproval: boolean("requires_approval").notNull().default(false),
    projectIds: uuid("project_ids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  },
  (t) => [
    check("invites_role_check", sql`${t.role} IN ('worker', 'admin')`),
    index("idx_invites_expires").on(t.expiresAt),
  ]
);

// ── Tokens de convite (onboarding / set-password) ───────────────────────────

export const inviteTokens = pgTable(
  "invite_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    email: text("email").notNull(),
    fullName: text("full_name").notNull(),
    /** SHA-256 hex do token entregue ao utilizador (nunca o token em claro). */
    token: text("token").notNull().unique(),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    usedAt: timestamp("used_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '7 days'`),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  },
  (t) => [index("idx_invite_tokens_email").on(t.email)]
);

// ── API keys (MCP / API pública) ────────────────────────────────────────────

export const apiKeys = pgTable(
  "api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientName: text("client_name").notNull(),
    /** SHA-256 hex da chave (nunca guardar a chave em claro). */
    keyHash: text("key_hash").notNull().unique(),
    role: text("role").$type<ApiKeyRole>().notNull().default("read"),
    revoked: boolean("revoked").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
    lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  },
  (t) => [check("api_keys_role_check", sql`${t.role} IN ('read', 'admin')`)]
);

// ── Dedup de emails semanais ────────────────────────────────────────────────

export const weeklyEmailLog = pgTable(
  "weekly_email_log",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workerId: uuid("worker_id").references(() => profiles.id, { onDelete: "cascade" }),
    weekStart: date("week_start", { mode: "string" }).notNull(),
    emailType: text("email_type").$type<EmailLogType>().notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).defaultNow(),
  },
  (t) => [
    check(
      "weekly_email_log_email_type_check",
      sql`${t.emailType} IN ('reminder', 'stats', 'reminder_friday')`
    ),
    unique("weekly_email_log_worker_week_type_unique").on(t.workerId, t.weekStart, t.emailType),
    index("idx_weekly_email_log_worker").on(t.workerId, t.weekStart),
  ]
);

// ── Emails automáticos (agenda configurável no admin) ───────────────────────

/**
 * Configuração singleton (id = 1) dos emails automáticos e estado da última
 * execução. Enquanto não existir linha, a aplicação usa `CRON_SCHEDULE` do
 * ambiente (fallback) com `enabled = true`.
 *
 * `last_scheduled_slot` guarda o minuto local (`YYYY-MM-DDTHH:mm` no fuso TZ)
 * da última tentativa agendada e serve de dedupe entre chamadas do sidecar
 * (que chama o endpoint a cada minuto).
 */
export const emailAutomationSettings = pgTable(
  "email_automation_settings",
  {
    id: integer("id").primaryKey().default(1),
    enabled: boolean("enabled").notNull().default(true),
    cronSchedule: text("cron_schedule").notNull().default("0 9 * * *"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedBy: uuid("updated_by").references(() => profiles.id, { onDelete: "set null" }),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    lastRunStatus: text("last_run_status").$type<EmailAutomationRunStatus>(),
    lastRunDetail: text("last_run_detail"),
    lastRunMode: text("last_run_mode").$type<EmailAutomationRunMode>(),
    lastScheduledSlot: text("last_scheduled_slot"),
  },
  (t) => [
    check("email_automation_settings_singleton_check", sql`${t.id} = 1`),
    check(
      "email_automation_settings_cron_schedule_length_check",
      sql`char_length(${t.cronSchedule}) BETWEEN 1 AND 100`
    ),
    check(
      "email_automation_settings_last_run_status_check",
      sql`${t.lastRunStatus} IS NULL OR ${t.lastRunStatus} IN ('running', 'success', 'partial', 'error', 'skipped')`
    ),
    check(
      "email_automation_settings_last_run_mode_check",
      sql`${t.lastRunMode} IS NULL OR ${t.lastRunMode} IN ('scheduled', 'manual')`
    ),
    check(
      "email_automation_settings_last_scheduled_slot_length_check",
      sql`${t.lastScheduledSlot} IS NULL OR char_length(${t.lastScheduledSlot}) <= 20`
    ),
  ]
);

// ── Metadados de ficheiros (rubricas / storage local) ───────────────────────

export const rubricas = pgTable(
  "rubricas",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    bucket: text("bucket").notNull().default("rubricas"),
    /** Caminho relativo ao bucket (ex.: `<ownerId>/<uuid>.png`). */
    path: text("path").notNull(),
    ownerId: uuid("owner_id").references(() => profiles.id, { onDelete: "set null" }),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    isPublic: boolean("is_public").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("rubricas_bucket_path_unique").on(t.bucket, t.path),
    index("idx_rubricas_owner").on(t.ownerId),
  ]
);

export type UserRow = typeof users.$inferSelect;
export type NewUserRow = typeof users.$inferInsert;
export type ProfileRow = typeof profiles.$inferSelect;
export type NewProfileRow = typeof profiles.$inferInsert;
export type PasswordResetTokenRow = typeof passwordResetTokens.$inferSelect;
export type UserSessionRow = typeof userSessions.$inferSelect;
export type EmailVerificationTokenRow = typeof emailVerificationTokens.$inferSelect;
export type AuditLogRow = typeof auditLog.$inferSelect;
export type EmailLogRow = typeof emailLog.$inferSelect;
export type ClientRow = typeof clients.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type WorkSheetRow = typeof workSheets.$inferSelect;
export type WorkEntryRow = typeof workEntries.$inferSelect;
export type WorkerProjectRow = typeof workerProjects.$inferSelect;
export type NotificationRow = typeof notifications.$inferSelect;
export type InviteRow = typeof invites.$inferSelect;
export type InviteTokenRow = typeof inviteTokens.$inferSelect;
export type ApiKeyRow = typeof apiKeys.$inferSelect;
export type WeeklyEmailLogRow = typeof weeklyEmailLog.$inferSelect;
export type EmailAutomationSettingsRow = typeof emailAutomationSettings.$inferSelect;
export type NewEmailAutomationSettingsRow = typeof emailAutomationSettings.$inferInsert;
export type RubricaRow = typeof rubricas.$inferSelect;
