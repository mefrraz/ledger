/**
 * Contrato da camada de backend (DTOs em snake_case, alinhados com as colunas
 * existentes do Supabase para facilitar a migração das páginas/rotas).
 * Timestamps são `Date` (ou `null`); datas/horas são strings ('YYYY-MM-DD',
 * 'HH:MM:SS'). Nenhum DTO expõe hashes de password, tokens ou API keys.
 */
import type {
  ApiKeyRole,
  AssignmentStatus,
  DayKey,
  EmailAutomationRunMode,
  EmailAutomationRunStatus,
  EmailAutomationScheduleSource,
  EmailDeliveryStatus,
  EmailDeliveryType,
  EmailLogType,
  InviteStatus,
  SheetStatus,
  ShiftKey,
  UserRole,
} from "@/lib/types";
import type { AppConfig } from "@/lib/config";
import type { Actor } from "./authz";

// ── DTOs ────────────────────────────────────────────────────────────────────

export interface ProfileDTO {
  id: string;
  full_name: string;
  email: string | null;
  role: UserRole;
  company: string | null;
  external_ref: string | null;
  onboarded: boolean | null;
  requires_approval: boolean;
  /** Email confirmado (`users.email_verified_at`); preenchido quando disponível. */
  email_verified_at?: Date | null;
  /** Último login bem-sucedido (`users.last_login_at`); preenchido quando disponível. */
  last_login_at?: Date | null;
  /** Estado da conta (`users.disabled`). Preenchido quando o backend o consegue obter. */
  disabled?: boolean;
  created_at: Date | null;
  updated_at: Date | null;
}

/** Utilizador local sem dados sensíveis (nunca inclui password_hash). */
export interface UserDTO {
  id: string;
  email: string;
  disabled: boolean;
  token_version: number;
  last_login_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** Estado derivado do convite de uma conta (sem expor hashes/tokens). */
export interface InviteStateDTO {
  email: string;
  last_invite_at: Date | null;
  status: InviteStatus;
}

/** Sessão de login registada em `user_sessions` (sem token JWT). */
export interface UserSessionDTO {
  id: string;
  user_id: string;
  created_at: Date;
  last_seen: Date;
  expires_at: Date;
  ip: string | null;
  user_agent: string | null;
  revoked_at: Date | null;
  status: "active" | "revoked" | "expired";
}

/** Registo de auditoria (leitura apenas). */
export interface AuditLogDTO {
  id: string;
  actor_type: string;
  actor_id: string | null;
  actor_email: string | null;
  actor_role: string | null;
  actor_label: string | null;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  details: Record<string, unknown> | null;
  ip: string | null;
  user_agent: string | null;
  created_at: Date;
}

export interface ListAuditLogFilter {
  action?: string;
  actor?: string;
  entityType?: string;
  entityId?: string;
  from?: Date | string | null;
  to?: Date | string | null;
  page?: number;
  pageSize?: number;
}

export interface AuditLogPage {
  entries: AuditLogDTO[];
  total: number;
  page: number;
  pageSize: number;
}

/** Registo operacional de email (sem tokens/links/segredos). */
export interface EmailLogDTO {
  id: string;
  type: EmailDeliveryType;
  recipient: string;
  subject: string;
  status: EmailDeliveryStatus;
  error: string | null;
  provider: string;
  message_id: string | null;
  actor_type: string | null;
  actor_id: string | null;
  actor_email: string | null;
  actor_role: string | null;
  context: Record<string, unknown> | null;
  created_at: Date;
}

export interface ListEmailLogFilter {
  type?: string;
  status?: string;
  recipient?: string;
  from?: Date | string | null;
  to?: Date | string | null;
  page?: number;
  pageSize?: number;
}

export interface EmailLogPage {
  entries: EmailLogDTO[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ClientDTO {
  id: string;
  name: string;
  logo_url: string | null;
  created_at: Date | null;
  updated_at: Date | null;
  /** Presente em listClients (formato compatível com `projects(count)`). */
  projects?: { count: number }[];
}

export interface ProjectDTO {
  id: string;
  name: string;
  number: string | null;
  client_id: string | null;
  location: string | null;
  created_at: Date | null;
  updated_at: Date | null;
  client?: { name: string } | null;
  /** Presente em listProjects/getProject quando `include_sheet_count` é pedido. */
  sheets_count?: number;
}

export interface ProjectSummaryDTO {
  id: string;
  name: string;
  number: string | null;
  /** Cliente da obra (v10.8; aditivo). */
  client_id?: string | null;
  client_name?: string | null;
  client?: { name: string } | null;
}

export interface WorkEntryDTO {
  id: string;
  sheet_id: string;
  day: DayKey;
  shift: ShiftKey;
  work_description: string | null;
  work_type: string | null;
  date: string | null;
  evaluation: string | null;
  signature: string | null;
  signature_url: string | null;
  observations: string | null;
  start_time: string | null;
  end_time: string | null;
  created_at: Date | null;
  updated_at: Date | null;
}

export interface WorkSheetDTO {
  id: string;
  worker_id: string;
  week_start: string;
  week_end: string;
  client: string;
  work_number: string;
  project_id: string | null;
  status: SheetStatus | null;
  notes: string | null;
  created_at: Date | null;
  updated_at: Date | null;
  /** Data/hora da submissão (v10.8); null em rascunhos. */
  submitted_at: Date | null;
  worker?: {
    id: string;
    full_name: string;
    email: string | null;
    external_ref: string | null;
  } | null;
  project?: ProjectSummaryDTO | null;
  work_entries?: WorkEntryDTO[];
}

export interface WorkerProjectDTO {
  worker_id: string;
  project_id: string;
  status: AssignmentStatus;
  created_at: Date | null;
  project?: ProjectSummaryDTO | null;
  worker?: { full_name: string; email: string | null } | null;
}

export interface NotificationDTO {
  id: string;
  type: string;
  message: string;
  worker_id: string | null;
  sheet_id: string | null;
  read: boolean | null;
  emailed_at: Date | null;
  created_at: Date | null;
}

export interface InviteDTO {
  id: string;
  code: string;
  label: string | null;
  expires_at: Date | null;
  created_by: string | null;
  used_by: string | null;
  used_at: Date | null;
  role: "worker" | "admin";
  requires_approval: boolean;
  project_ids: string[];
  created_at: Date | null;
}

/** Token de convite sem o hash (o token em claro só é devolvido na criação). */
export interface InviteTokenDTO {
  id: string;
  email: string;
  full_name: string;
  created_by: string | null;
  used_at: Date | null;
  expires_at: Date;
  created_at: Date | null;
}

export interface ApiKeyDTO {
  id: string;
  client_name: string;
  role: ApiKeyRole;
  revoked: boolean;
  created_at: Date | null;
  last_used_at: Date | null;
}

export interface WeeklyEmailLogDTO {
  id: string;
  worker_id: string | null;
  week_start: string;
  email_type: EmailLogType;
  sent_at: Date | null;
}

/** Definições dos emails automáticos (singleton; fallback para env se não persistido). */
export interface EmailAutomationSettingsDTO {
  enabled: boolean;
  cron_schedule: string;
  timezone: string;
  /** `db`: definições guardadas; `env`/`default`: fallback CRON_SCHEDULE. */
  source: EmailAutomationScheduleSource;
  persisted: boolean;
  updated_at: Date | null;
  updated_by: string | null;
  last_run_at: Date | null;
  last_run_status: EmailAutomationRunStatus | null;
  last_run_detail: string | null;
  last_run_mode: EmailAutomationRunMode | null;
}

export interface EmailAutomationSettingsInput {
  enabled: boolean;
  cron_schedule: string;
}

export interface RubricaDTO {
  id: string;
  bucket: string;
  path: string;
  owner_id: string | null;
  mime_type: string;
  size_bytes: number;
  is_public: boolean;
  created_at: Date;
}

export interface UserWithProfileDTO {
  user: UserDTO;
  profile: ProfileDTO;
}

// ── Inputs ──────────────────────────────────────────────────────────────────

export interface ListProfilesFilter {
  role?: UserRole;
  search?: string;
  limit?: number;
  orderBy?: "full_name" | "created_at";
  orderDir?: "asc" | "desc";
}

export interface CreateUserInput {
  email: string;
  full_name: string;
  role?: UserRole;
  password?: string;
  company?: string | null;
  requires_approval?: boolean;
  external_ref?: string | null;
  onboarded?: boolean;
}

export interface CreateUserResult {
  user: UserDTO;
  profile: ProfileDTO;
  /** Só presente quando a password foi gerada aleatoriamente (não usar em logs). */
  temporary_password?: string;
}

export interface UpdateProfilePatch {
  full_name?: string;
  company?: string | null;
  email?: string;
  role?: UserRole;
  requires_approval?: boolean;
  onboarded?: boolean;
  external_ref?: string | null;
  /** Admin/RH: desativar ou reativar a conta (mesmas guardas de setUserDisabled). */
  disabled?: boolean;
}

export interface ClientInput {
  name: string;
  logo_url?: string | null;
}

export interface ListClientsFilter {
  include_project_count?: boolean;
  /** Pesquisa por nome (sem acentos nem maiúsculas). */
  q?: string;
  sort?: "name" | "created_at" | "updated_at";
  order?: "asc" | "desc";
}

export interface ProjectInput {
  name: string;
  number?: string | null;
  client_id?: string | null;
  location?: string | null;
}

export interface UpdateProjectPatch {
  name?: string;
  number?: string | null;
  client_id?: string | null;
  location?: string | null;
}

export interface ListProjectsFilter {
  client_id?: string;
  worker_id?: string;
  status?: AssignmentStatus;
  include_client?: boolean;
  /** Inclui `sheets_count` no DTO (contagem de folhas por obra). */
  include_sheet_count?: boolean;
  /** Pesquisa por nome/número da obra ou nome do cliente (sem acentos nem maiúsculas). */
  q?: string;
  sort?: "name" | "number" | "created_at" | "updated_at";
  order?: "asc" | "desc";
}

export interface ListWorkerProjectsFilter {
  worker_id?: string;
  project_id?: string;
  status?: AssignmentStatus;
  include_project?: boolean;
}

export interface AssignWorkerProjectInput {
  worker_id?: string;
  project_id: string;
  status?: AssignmentStatus;
}

export interface WorkEntryInput {
  id?: string;
  day?: string;
  shift?: string;
  work_description?: string | null;
  work_type?: string | null;
  date?: string | null;
  evaluation?: string | null;
  signature?: string | null;
  signature_url?: string | null;
  observations?: string | null;
  start_time?: string | null;
  end_time?: string | null;
}

export interface WorkSheetInput {
  worker_id?: string;
  week_start: string;
  week_end: string;
  client?: string;
  work_number?: string;
  project_id?: string | null;
  status?: SheetStatus;
  notes?: string | null;
  entries?: WorkEntryInput[];
}

export interface UpdateWorkSheetPatch {
  week_start?: string;
  week_end?: string;
  client?: string;
  work_number?: string;
  project_id?: string | null;
  status?: SheetStatus;
  notes?: string | null;
}

export interface ListWorkSheetsFilter {
  worker_id?: string;
  project_id?: string;
  week_start?: string;
  week_start_from?: string;
  week_start_to?: string;
  status?: SheetStatus;
  /** Filtra por COALESCE(submitted_at, updated_at, created_at) >= since (ISO 8601). */
  since?: string;
  include_entries?: boolean;
  include_worker?: boolean;
  include_project?: boolean;
  order_by?: "week_start" | "created_at" | "submitted_at";
  order_dir?: "asc" | "desc";
  offset?: number;
  limit?: number;
}

export interface SaveWorkSheetWithEntriesInput {
  sheet_id?: string;
  sheet: WorkSheetInput;
  entries: WorkEntryInput[];
}

export interface SaveWorkSheetWithEntriesResult {
  sheet: WorkSheetDTO;
  entries: WorkEntryDTO[];
}

export interface ListNotificationsFilter {
  unread_only?: boolean;
  unsent_only?: boolean;
  order?: "asc" | "desc";
  limit?: number;
}

export interface NotificationInput {
  type?: string;
  message: string;
  worker_id?: string | null;
  sheet_id?: string | null;
}

export interface InviteInput {
  code?: string;
  label?: string | null;
  expires_at?: string | Date | null;
  role?: "worker" | "admin";
  requires_approval?: boolean;
  project_ids?: string[];
}

export type InviteCheckResult =
  | {
      valid: true;
      inviteId?: string;
      role: "worker" | "admin";
      requiresApproval: boolean;
      projectIds: string[];
      source: "db" | "env";
    }
  | { valid: false; reason?: "not_found" | "used" | "expired"; disabled?: boolean };

export interface ApiKeyInput {
  client_name: string;
  role?: ApiKeyRole;
}

export interface WeeklyEmailLogFilter {
  worker_id?: string;
  week_start?: string;
  email_type?: EmailLogType;
}

export interface RubricaInput {
  bucket?: string;
  path: string;
  owner_id?: string | null;
  mime_type: string;
  size_bytes: number;
  is_public?: boolean;
}

export interface ListRubricasFilter {
  bucket?: string;
  owner_id?: string;
}

/** Contexto opcional para operações que precisam de saber o ator/DB. */
export interface BackendOptions {
  now?: () => Date;
}

// ── Interface do backend ────────────────────────────────────────────────────

export interface Backend {
  // Utilizadores / perfis
  listProfiles(actor: Actor, filter?: ListProfilesFilter): Promise<ProfileDTO[]>;
  getProfile(actor: Actor, id: string): Promise<ProfileDTO>;
  getProfileByEmail(actor: Actor, email: string): Promise<ProfileDTO | null>;
  createUser(actor: Actor, input: CreateUserInput): Promise<CreateUserResult>;
  updateProfile(actor: Actor, id: string, patch: UpdateProfilePatch): Promise<ProfileDTO>;
  deleteUser(actor: Actor, id: string): Promise<void>;
  setUserDisabled(actor: Actor, id: string, disabled: boolean): Promise<UserDTO>;
  adminSetPassword(actor: Actor, id: string, newPassword: string): Promise<void>;
  /** Estados de convite derivados (último token por email); sem hashes. */
  listInviteStates(actor: Actor, emails?: string[]): Promise<InviteStateDTO[]>;

  // Clientes
  listClients(actor: Actor, options?: ListClientsFilter): Promise<ClientDTO[]>;
  getClient(
    actor: Actor,
    id: string,
    options?: { include_project_count?: boolean }
  ): Promise<ClientDTO>;
  createClient(actor: Actor, input: ClientInput): Promise<ClientDTO>;
  updateClient(actor: Actor, id: string, patch: Partial<ClientInput>): Promise<ClientDTO>;
  deleteClient(actor: Actor, id: string): Promise<void>;

  // Obras
  listProjects(actor: Actor, filter?: ListProjectsFilter): Promise<ProjectDTO[]>;
  getProject(
    actor: Actor,
    id: string,
    options?: { include_sheet_count?: boolean }
  ): Promise<ProjectDTO>;
  createProject(actor: Actor, input: ProjectInput): Promise<ProjectDTO>;
  updateProject(actor: Actor, id: string, patch: UpdateProjectPatch): Promise<ProjectDTO>;
  deleteProject(actor: Actor, id: string): Promise<void>;

  // Atribuições trabalhador ↔ obra
  listWorkerProjects(actor: Actor, filter?: ListWorkerProjectsFilter): Promise<WorkerProjectDTO[]>;
  assignWorkerProject(actor: Actor, input: AssignWorkerProjectInput): Promise<WorkerProjectDTO>;
  setWorkerProjectStatus(
    actor: Actor,
    worker_id: string,
    project_id: string,
    status: AssignmentStatus
  ): Promise<WorkerProjectDTO>;
  removeWorkerProject(actor: Actor, worker_id: string, project_id: string): Promise<void>;
  /** Define a lista de obras de um trabalhador: adiciona as novas (approved) e remove as retiradas. */
  setWorkerProjects(actor: Actor, worker_id: string, project_ids: string[]): Promise<WorkerProjectDTO[]>;
  listPendingProjectRequests(actor: Actor): Promise<WorkerProjectDTO[]>;

  // Folhas e entradas
  listWorkSheets(actor: Actor, filter?: ListWorkSheetsFilter): Promise<WorkSheetDTO[]>;
  getWorkSheet(
    actor: Actor,
    id: string,
    options?: { include_entries?: boolean; include_worker?: boolean; include_project?: boolean }
  ): Promise<WorkSheetDTO>;
  getWorkSheetByKey(
    actor: Actor,
    key: { worker_id: string; week_start: string; project_id: string | null },
    options?: { include_entries?: boolean }
  ): Promise<WorkSheetDTO | null>;
  createWorkSheet(actor: Actor, input: WorkSheetInput): Promise<WorkSheetDTO>;
  updateWorkSheet(actor: Actor, id: string, patch: UpdateWorkSheetPatch): Promise<WorkSheetDTO>;
  saveWorkSheetWithEntries(
    actor: Actor,
    input: SaveWorkSheetWithEntriesInput
  ): Promise<SaveWorkSheetWithEntriesResult>;
  deleteWorkSheet(actor: Actor, id: string): Promise<void>;
  validateWorkSheet(actor: Actor, id: string): Promise<WorkSheetDTO>;
  validateWorkSheets(actor: Actor, ids: string[]): Promise<{ count: number }>;
  listWorkEntries(actor: Actor, sheet_id: string): Promise<WorkEntryDTO[]>;
  upsertWorkEntries(actor: Actor, sheet_id: string, entries: WorkEntryInput[]): Promise<WorkEntryDTO[]>;
  deleteWorkEntry(actor: Actor, id: string): Promise<void>;

  // Notificações
  listNotifications(actor: Actor, filter?: ListNotificationsFilter): Promise<NotificationDTO[]>;
  countUnreadNotifications(actor: Actor): Promise<number>;
  markNotificationRead(actor: Actor, id: string): Promise<NotificationDTO>;
  markAllNotificationsRead(actor: Actor): Promise<{ count: number }>;
  clearNotifications(actor: Actor): Promise<{ count: number }>;
  markNotificationsEmailed(actor: Actor, ids: string[]): Promise<{ count: number }>;
  createNotification(actor: Actor, input: NotificationInput): Promise<NotificationDTO>;

  // Convites
  listInvites(actor: Actor): Promise<InviteDTO[]>;
  createInvite(actor: Actor, input: InviteInput): Promise<InviteDTO>;
  deleteInvite(actor: Actor, id: string): Promise<void>;
  checkInvite(code: string, config?: AppConfig): Promise<InviteCheckResult>;
  consumeInvite(actor: Actor, invite_id: string, user_id: string): Promise<InviteDTO | null>;

  // Tokens de convite (o consumo/set-password é feito em src/lib/auth/service.ts)
  createInviteToken(
    actor: Actor,
    input: { email: string; full_name: string; ttl_ms?: number }
  ): Promise<{ token: string; record: InviteTokenDTO }>;
  listInviteTokens(
    actor: Actor,
    filter?: { email?: string; unused_only?: boolean }
  ): Promise<InviteTokenDTO[]>;
  revokeInviteToken(actor: Actor, id: string): Promise<void>;

  // API keys
  authenticateApiKey(raw_key: string): Promise<Actor | null>;
  listApiKeys(actor: Actor): Promise<ApiKeyDTO[]>;
  createApiKey(actor: Actor, input: ApiKeyInput): Promise<{ key: string; record: ApiKeyDTO }>;
  revokeApiKey(actor: Actor, id: string): Promise<ApiKeyDTO>;

  // Dedup de emails semanais
  listWeeklyEmailLog(actor: Actor, filter?: WeeklyEmailLogFilter): Promise<WeeklyEmailLogDTO[]>;
  recordWeeklyEmail(
    actor: Actor,
    input: { worker_id: string; week_start: string; email_type: EmailLogType }
  ): Promise<{ recorded: boolean }>;

  // Emails automáticos (agenda configurável; admin/RH)
  getEmailAutomationSettings(actor: Actor): Promise<EmailAutomationSettingsDTO>;
  updateEmailAutomationSettings(
    actor: Actor,
    input: EmailAutomationSettingsInput
  ): Promise<EmailAutomationSettingsDTO>;

  // Auditoria e registo de emails (leitura apenas; admin/RH)
  listAuditLog(actor: Actor, filter?: ListAuditLogFilter): Promise<AuditLogPage>;
  listEmailLog(actor: Actor, filter?: ListEmailLogFilter): Promise<EmailLogPage>;

  // Metadados de rubricas (storage local)
  listRubricas(actor: Actor, filter?: ListRubricasFilter): Promise<RubricaDTO[]>;
  getRubrica(actor: Actor | null, bucket: string, path: string): Promise<RubricaDTO>;
  createRubrica(actor: Actor | null, input: RubricaInput): Promise<RubricaDTO>;
  deleteRubricaMetadata(actor: Actor | null, bucket: string, path: string): Promise<RubricaDTO>;
}
