import type {
  ApiKeyRow,
  ClientRow,
  InviteRow,
  NotificationRow,
  ProfileRow,
  ProjectRow,
  RubricaRow,
  UserRow,
  WeeklyEmailLogRow,
  WorkEntryRow,
  WorkSheetRow,
  WorkerProjectRow,
} from "@/lib/db/schema";
import type {
  ApiKeyDTO,
  ClientDTO,
  InviteDTO,
  InviteTokenDTO,
  NotificationDTO,
  ProfileDTO,
  ProjectDTO,
  ProjectSummaryDTO,
  RubricaDTO,
  UserDTO,
  WeeklyEmailLogDTO,
  WorkEntryDTO,
  WorkerProjectDTO,
  WorkSheetDTO,
} from "../types";
import type { InviteTokenRow } from "@/lib/db/schema";

export function toProfileDTO(
  row: ProfileRow,
  extras: { disabled?: boolean; emailVerifiedAt?: Date | null; lastLoginAt?: Date | null } = {}
): ProfileDTO {
  const dto: ProfileDTO = {
    id: row.id,
    full_name: row.fullName,
    email: row.email,
    role: row.role,
    company: row.company,
    external_ref: row.externalRef,
    onboarded: row.onboarded,
    requires_approval: row.requiresApproval,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
  if (extras.disabled !== undefined) dto.disabled = extras.disabled;
  if (extras.emailVerifiedAt !== undefined) dto.email_verified_at = extras.emailVerifiedAt;
  if (extras.lastLoginAt !== undefined) dto.last_login_at = extras.lastLoginAt;
  return dto;
}

export function toUserDTO(row: UserRow): UserDTO {
  return {
    id: row.id,
    email: row.email,
    disabled: row.disabled,
    token_version: row.tokenVersion,
    last_login_at: row.lastLoginAt,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export function toClientDTO(row: ClientRow, projectCount?: number): ClientDTO {
  const dto: ClientDTO = {
    id: row.id,
    name: row.name,
    logo_url: row.logoUrl,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
  if (projectCount !== undefined) dto.projects = [{ count: projectCount }];
  return dto;
}

export function toProjectDTO(row: ProjectRow, client?: { name: string } | null): ProjectDTO {
  return {
    id: row.id,
    name: row.name,
    number: row.number,
    client_id: row.clientId,
    location: row.location,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    ...(client !== undefined ? { client } : {}),
  };
}

export function toProjectSummary(row: ProjectRow, client?: { name: string } | null): ProjectSummaryDTO {
  return {
    id: row.id,
    name: row.name,
    number: row.number,
    client_id: row.clientId,
    client_name: client?.name ?? null,
    ...(client !== undefined ? { client } : {}),
  };
}

export function toWorkEntryDTO(row: WorkEntryRow): WorkEntryDTO {
  return {
    id: row.id,
    sheet_id: row.sheetId,
    day: row.day as WorkEntryDTO["day"],
    shift: row.shift as WorkEntryDTO["shift"],
    work_description: row.workDescription,
    work_type: row.workType,
    date: row.date,
    evaluation: row.evaluation,
    signature: row.signature,
    signature_url: row.signatureUrl,
    observations: row.observations,
    start_time: row.startTime,
    end_time: row.endTime,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export interface WorkSheetExtras {
  worker?: {
    id: string;
    full_name: string;
    email: string | null;
    external_ref: string | null;
  } | null;
  project?: ProjectSummaryDTO | null;
  entries?: WorkEntryRow[];
}

export function toWorkSheetDTO(row: WorkSheetRow, extras: WorkSheetExtras = {}): WorkSheetDTO {
  const dto: WorkSheetDTO = {
    id: row.id,
    worker_id: row.workerId,
    week_start: row.weekStart,
    week_end: row.weekEnd,
    client: row.client,
    work_number: row.workNumber,
    project_id: row.projectId,
    status: row.status,
    notes: row.notes,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
    submitted_at: row.submittedAt,
  };
  if (extras.worker !== undefined) dto.worker = extras.worker;
  if (extras.project !== undefined) dto.project = extras.project;
  if (extras.entries !== undefined) dto.work_entries = extras.entries.map(toWorkEntryDTO);
  return dto;
}

export function toWorkerProjectDTO(
  row: WorkerProjectRow,
  extras: {
    project?: ProjectSummaryDTO | null;
    worker?: { full_name: string; email: string | null } | null;
  } = {}
): WorkerProjectDTO {
  const dto: WorkerProjectDTO = {
    worker_id: row.workerId,
    project_id: row.projectId,
    status: row.status,
    created_at: row.createdAt,
  };
  if (extras.project !== undefined) dto.project = extras.project;
  if (extras.worker !== undefined) dto.worker = extras.worker;
  return dto;
}

export function toNotificationDTO(row: NotificationRow): NotificationDTO {
  return {
    id: row.id,
    type: row.type,
    message: row.message,
    worker_id: row.workerId,
    sheet_id: row.sheetId,
    read: row.read,
    emailed_at: row.emailedAt,
    created_at: row.createdAt,
  };
}

export function toInviteDTO(row: InviteRow): InviteDTO {
  return {
    id: row.id,
    code: row.code,
    label: row.label,
    expires_at: row.expiresAt,
    created_by: row.createdBy,
    used_by: row.usedBy,
    used_at: row.usedAt,
    role: row.role as InviteDTO["role"],
    requires_approval: row.requiresApproval,
    project_ids: row.projectIds ?? [],
    created_at: row.createdAt,
  };
}

export function toInviteTokenDTO(row: InviteTokenRow): InviteTokenDTO {
  return {
    id: row.id,
    email: row.email,
    full_name: row.fullName,
    created_by: row.createdBy,
    used_at: row.usedAt,
    expires_at: row.expiresAt,
    created_at: row.createdAt,
  };
}

export function toApiKeyDTO(row: ApiKeyRow): ApiKeyDTO {
  return {
    id: row.id,
    client_name: row.clientName,
    role: row.role,
    revoked: row.revoked,
    created_at: row.createdAt,
    last_used_at: row.lastUsedAt,
  };
}

export function toWeeklyEmailLogDTO(row: WeeklyEmailLogRow): WeeklyEmailLogDTO {
  return {
    id: row.id,
    worker_id: row.workerId,
    week_start: row.weekStart,
    email_type: row.emailType,
    sent_at: row.sentAt,
  };
}

export function toRubricaDTO(row: RubricaRow): RubricaDTO {
  return {
    id: row.id,
    bucket: row.bucket,
    path: row.path,
    owner_id: row.ownerId,
    mime_type: row.mimeType,
    size_bytes: row.sizeBytes,
    is_public: row.isPublic,
    created_at: row.createdAt,
  };
}
