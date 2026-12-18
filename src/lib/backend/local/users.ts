/**
 * Utilizadores e perfis (users + profiles).
 * `users` é a identidade local; `profiles` estende-a (mesmo id) e guarda o
 * role/nome visível. Nunca devolvemos `password_hash`.
 */
import { and, asc, count, desc, eq, ilike, ne, sql } from "drizzle-orm";
import type { UserRole } from "@/lib/types";
import {
  inviteTokens,
  passwordResetTokens,
  profiles,
  userSessions,
  users,
  workSheets,
  workerProjects,
  type ProfileRow,
  type UserRow,
} from "@/lib/db/schema";
import { isUniqueViolation } from "@/lib/db/errors";
import type { Database } from "@/lib/db";
import { hashPassword, validatePasswordPolicy } from "@/lib/auth/password";
import { generateTemporaryPassword } from "@/lib/auth/tokens";
import { revokeAllUserSessionRows } from "@/lib/auth/sessions";
import { invalidateEmailVerificationTokens } from "@/lib/email-verification";
import { recordAudit } from "@/lib/audit";
import { isAdminRole, isSystemActor, isUserActor, requireAdmin, requireAdminUser, requireRead } from "../authz";
import type { Actor } from "../authz";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../errors";
import type {
  CreateUserInput,
  CreateUserResult,
  ListProfilesFilter,
  ProfileDTO,
  UpdateProfilePatch,
  UserDTO,
} from "../types";
import { normalizeEmail, optionalString, requireString, requireUuid } from "../validation";
import type { DbExecutor } from "./executor";
import { toProfileDTO, toUserDTO } from "./mappers";

const ROLES: UserRole[] = ["worker", "admin", "hr"];

export function isRole(value: unknown): value is UserRole {
  return typeof value === "string" && (ROLES as string[]).includes(value);
}

export function mapUserConflict(error: unknown, context: "create" | "update" = "create"): never {
  if (isUniqueViolation(error, "users_email_unique") || isUniqueViolation(error, "profiles_email_lower_unique")) {
    throw new ConflictError("Já existe um utilizador com este email.");
  }
  if (isUniqueViolation(error, "profiles_external_ref_unique")) {
    throw new ConflictError("O external_ref indicado já está associado a outro perfil.");
  }
  if (isUniqueViolation(error)) throw new ConflictError("Já existe um registo com os mesmos dados únicos.");
  throw error;
}

export async function findUserWithProfileById(
  db: DbExecutor,
  id: string
): Promise<{ user: UserRow; profile: ProfileRow | null } | null> {
  const rows = await db
    .select({ user: users, profile: profiles })
    .from(users)
    .leftJoin(profiles, eq(profiles.id, users.id))
    .where(eq(users.id, id))
    .limit(1);
  if (rows.length === 0) return null;
  return { user: rows[0].user, profile: rows[0].profile };
}

export async function findUserWithProfileByEmail(
  db: DbExecutor,
  email: string
): Promise<{ user: UserRow; profile: ProfileRow | null } | null> {
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  const rows = await db
    .select({ user: users, profile: profiles })
    .from(users)
    .leftJoin(profiles, eq(profiles.id, users.id))
    .where(sql`lower(${users.email}) = ${normalized}`)
    .limit(1);
  if (rows.length === 0) return null;
  return { user: rows[0].user, profile: rows[0].profile };
}

export async function touchLastLogin(
  db: DbExecutor,
  userId: string,
  now: Date = new Date()
): Promise<void> {
  await db.update(users).set({ lastLoginAt: now }).where(eq(users.id, userId));
}

export async function bumpTokenVersion(db: DbExecutor, userId: string): Promise<number> {
  const rows = await db
    .update(users)
    .set({ tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: new Date() })
    .where(eq(users.id, userId))
    .returning({ tokenVersion: users.tokenVersion });
  if (rows.length === 0) throw new NotFoundError("Utilizador não encontrado.");
  return rows[0].tokenVersion;
}

export async function updateUserPassword(
  db: DbExecutor,
  userId: string,
  passwordHash: string,
  options: { bumpTokenVersion?: boolean; markResetTokensUsed?: boolean } = {}
): Promise<void> {
  const updates: Partial<typeof users.$inferInsert> = {
    passwordHash,
    updatedAt: new Date(),
  };
  if (options.bumpTokenVersion !== false) {
    updates.tokenVersion = sql`${users.tokenVersion} + 1` as unknown as number;
  }
  const rows = await db.update(users).set(updates).where(eq(users.id, userId)).returning({ id: users.id });
  if (rows.length === 0) throw new NotFoundError("Utilizador não encontrado.");
  if (options.bumpTokenVersion !== false) {
    await revokeAllUserSessionRows(db, { userId });
  }
  if (options.markResetTokensUsed) {
    await db
      .update(passwordResetTokens)
      .set({ usedAt: new Date() })
      .where(and(eq(passwordResetTokens.userId, userId), sql`${passwordResetTokens.usedAt} IS NULL`));
  }
}

export interface InsertUserWithProfileInput {
  email: string;
  password_hash: string;
  full_name: string;
  role?: UserRole;
  company?: string | null;
  external_ref?: string | null;
  requires_approval?: boolean;
  onboarded?: boolean;
  email_verified_at?: Date | null;
}

/** Insere users + profiles (usar dentro de uma transação quando necessário). */
export async function insertUserWithProfile(
  db: DbExecutor,
  input: InsertUserWithProfileInput
): Promise<{ user: UserRow; profile: ProfileRow }> {
  try {
    const [user] = await db
      .insert(users)
      .values({
        email: input.email,
        passwordHash: input.password_hash,
        emailVerifiedAt: input.email_verified_at ?? null,
      })
      .returning();
    const [profile] = await db
      .insert(profiles)
      .values({
        id: user.id,
        fullName: input.full_name,
        email: input.email,
        role: input.role ?? "worker",
        company: input.company ?? null,
        externalRef: input.external_ref ?? null,
        requiresApproval: input.requires_approval ?? false,
        onboarded: input.onboarded ?? true,
      })
      .returning();
    return { user, profile };
  } catch (error) {
    if (getPgCodeQuick(error) === "23505") mapUserConflict(error, "create");
    throw error;
  }
}

function getPgCodeQuick(error: unknown): string | undefined {
  let current: unknown = error;
  for (let i = 0; i < 5 && current; i++) {
    const c = current as { code?: unknown; cause?: unknown };
    if (typeof c.code === "string") return c.code;
    current = c.cause;
  }
  return undefined;
}

/** Chave do advisory lock transacional que serializa alterações de admin/RH. */
const ADMIN_GUARD_LOCK_KEY = 918273645;

/**
 * Serializa operações que podem remover/desativar admin/RH (role, disable,
 * delete) dentro da transação. Deve ser chamado no início da transação, antes
 * de ler o estado e escrever.
 */
async function lockAdminGuard(tx: DbExecutor): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(${ADMIN_GUARD_LOCK_KEY})`);
}

/**
 * Conta admin/RH **ativos** (users.disabled = false), excluindo o alvo.
 * Um admin/RH desativado não conta como salvaguarda; se não restar nenhum
 * admin/RH ativo, a operação é recusada.
 */
async function assertNotLastActiveAdmin(db: DbExecutor, targetId: string): Promise<void> {
  const rows = await db
    .select({ n: count() })
    .from(profiles)
    .innerJoin(users, eq(users.id, profiles.id))
    .where(
      and(
        sql`${profiles.role} IN ('admin', 'hr')`,
        eq(users.disabled, false),
        ne(profiles.id, targetId)
      )
    );
  if (Number(rows[0]?.n ?? 0) === 0) {
    throw new ConflictError("Não é possível remover o último administrador/RH ativo.");
  }
}

/**
 * Guardas comuns de ativacao/desativacao de conta:
 * - nao permite desativar a propria conta (ator de utilizador);
 * - a guarda de ultimo admin/RH ativo e feita na transacao (com lock);
 * - desativar invalida sessoes (bump de token_version); reativar nao.
 */
function resolveDisableTransition(
  actor: Actor,
  targetId: string,
  existing: { user: UserRow; profile: ProfileRow | null },
  disabled: boolean
): { changed: boolean; bumpTokenVersion: boolean } {
  if (disabled) {
    if (isUserActor(actor) && actor.userId === targetId) {
      throw new ForbiddenError("Não pode desativar a própria conta.");
    }
    if (existing.user.disabled) return { changed: false, bumpTokenVersion: false };
    return { changed: true, bumpTokenVersion: true };
  }
  if (!existing.user.disabled) return { changed: false, bumpTokenVersion: false };
  return { changed: true, bumpTokenVersion: false };
}

export async function listProfiles(
  db: DbExecutor,
  actor: Actor,
  filter: ListProfilesFilter = {}
): Promise<ProfileDTO[]> {
  requireRead(actor);
  const conditions = [];
  if (filter.role) {
    if (!isRole(filter.role)) throw new ValidationError("Role inválido.");
    conditions.push(eq(profiles.role, filter.role));
  }
  if (filter.search?.trim()) {
    conditions.push(ilike(profiles.fullName, `%${filter.search.trim()}%`));
  }
  // Worker só vê o próprio perfil.
  if (actor.kind === "user" && !isAdminRole(actor.role)) {
    conditions.push(eq(profiles.id, actor.userId));
  }
  const orderColumn = filter.orderBy === "created_at" ? profiles.createdAt : profiles.fullName;
  const orderDir = filter.orderDir === "desc" ? desc : asc;
  const limit = filter.limit ? Math.min(Math.max(1, filter.limit), 1000) : undefined;

  const query = db
    .select({
      profile: profiles,
      disabled: users.disabled,
      emailVerifiedAt: users.emailVerifiedAt,
      lastLoginAt: users.lastLoginAt,
    })
    .from(profiles)
    .leftJoin(users, eq(users.id, profiles.id))
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(orderDir(orderColumn));
  const rows = limit ? await query.limit(limit) : await query;
  return rows.map((row) =>
    toProfileDTO(row.profile, {
      disabled: row.disabled ?? false,
      emailVerifiedAt: row.emailVerifiedAt ?? null,
      lastLoginAt: row.lastLoginAt ?? null,
    })
  );
}

export async function getProfile(db: DbExecutor, actor: Actor, id: string): Promise<ProfileDTO> {
  requireRead(actor);
  const targetId = requireUuid(id, "id");
  if (actor.kind === "user" && !isAdminRole(actor.role) && actor.userId !== targetId) {
    throw new ForbiddenError("Sem acesso a este perfil.");
  }
  const rows = await db
    .select({
      profile: profiles,
      disabled: users.disabled,
      emailVerifiedAt: users.emailVerifiedAt,
      lastLoginAt: users.lastLoginAt,
    })
    .from(profiles)
    .leftJoin(users, eq(users.id, profiles.id))
    .where(eq(profiles.id, targetId))
    .limit(1);
  if (rows.length === 0) throw new NotFoundError("Perfil não encontrado.");
  return toProfileDTO(rows[0].profile, {
    disabled: rows[0].disabled ?? false,
    emailVerifiedAt: rows[0].emailVerifiedAt ?? null,
    lastLoginAt: rows[0].lastLoginAt ?? null,
  });
}

export async function getProfileByEmail(
  db: DbExecutor,
  actor: Actor,
  email: string
): Promise<ProfileDTO | null> {
  requireAdminUser(actor, { allowApiKeyAdmin: true, allowSystem: true });
  const normalized = email.trim().toLowerCase();
  if (!normalized) return null;
  const rows = await db
    .select({
      profile: profiles,
      disabled: users.disabled,
      emailVerifiedAt: users.emailVerifiedAt,
      lastLoginAt: users.lastLoginAt,
    })
    .from(profiles)
    .leftJoin(users, eq(users.id, profiles.id))
    .where(sql`lower(${profiles.email}) = ${normalized}`)
    .limit(1);
  return rows.length
    ? toProfileDTO(rows[0].profile, {
        disabled: rows[0].disabled ?? false,
        emailVerifiedAt: rows[0].emailVerifiedAt ?? null,
        lastLoginAt: rows[0].lastLoginAt ?? null,
      })
    : null;
}

export async function createUser(
  db: Database,
  actor: Actor,
  input: CreateUserInput
): Promise<CreateUserResult> {
  requireAdminUser(actor, { allowApiKeyAdmin: true, allowSystem: true });

  const email = normalizeEmail(input.email);
  const fullName = requireString(input.full_name, "full_name", { max: 200 });
  const role: UserRole = input.role ?? "worker";
  if (!isRole(role)) throw new ValidationError("Role inválido (worker, admin ou hr).");
  const company = optionalString(input.company, "company", { max: 200 });
  const externalRef = optionalString(input.external_ref, "external_ref", { max: 200 });
  const requiresApproval = input.requires_approval ?? false;
  const onboarded = input.onboarded ?? true;

  let plainPassword = input.password;
  let temporaryPassword: string | undefined;
  if (!plainPassword) {
    temporaryPassword = generateTemporaryPassword();
    plainPassword = temporaryPassword;
  } else {
    validatePasswordPolicy(plainPassword);
  }
  const passwordHash = await hashPassword(plainPassword);

  try {
    const result = await db.transaction(async (tx) => {
      return insertUserWithProfile(tx, {
        email,
        password_hash: passwordHash,
        full_name: fullName,
        role,
        company,
        external_ref: externalRef,
        requires_approval: requiresApproval,
        onboarded,
      });
    });
    await recordAudit(db, {
      actor,
      action: "user.create",
      entityType: "user",
      entityId: result.user.id,
      details: {
        email: result.user.email,
        full_name: result.profile.fullName,
        role: result.profile.role,
        onboarded: result.profile.onboarded,
        external_ref: result.profile.externalRef,
        temporary_password: Boolean(temporaryPassword),
      },
    });
    return {
      user: toUserDTO(result.user),
      profile: toProfileDTO(result.profile, {
        disabled: result.user.disabled,
        emailVerifiedAt: result.user.emailVerifiedAt,
        lastLoginAt: result.user.lastLoginAt,
      }),
      ...(temporaryPassword ? { temporary_password: temporaryPassword } : {}),
    };
  } catch (error) {
    if (getPgCodeQuick(error) === "23505") mapUserConflict(error, "create");
    throw error;
  }
}

export async function updateProfile(
  db: Database,
  actor: Actor,
  id: string,
  patch: UpdateProfilePatch
): Promise<ProfileDTO> {
  if (!actor) throw new ForbiddenError();
  const targetId = requireUuid(id, "id");
  const existing = await findUserWithProfileById(db, targetId);
  if (!existing) throw new NotFoundError("Utilizador não encontrado.");

  const actorIsAdmin = actor.kind === "system" || (actor.kind === "user" && isAdminRole(actor.role)) || (actor.kind === "apiKey" && actor.role === "admin");
  const self = actor.kind === "user" && actor.userId === targetId;
  if (!actorIsAdmin && !self) throw new ForbiddenError("Sem permissão para editar este perfil.");

  const adminOnlyKeys: (keyof UpdateProfilePatch)[] = [
    "role",
    "email",
    "requires_approval",
    "onboarded",
    "external_ref",
    "disabled",
  ];
  if (!actorIsAdmin) {
    for (const key of adminOnlyKeys) {
      if (patch[key] !== undefined) throw new ForbiddenError("Só administradores podem alterar estes campos.");
    }
  }

  const profileUpdates: Partial<typeof profiles.$inferInsert> = {};
  const userUpdates: Partial<typeof users.$inferInsert> = {};
  let bumpTokenVersion = false;
  let nextDisabled = existing.user.disabled;
  let emailChanged = false;
  let roleChanged = false;
  let disabledChanged = false;
  const before = {
    full_name: existing.profile?.fullName ?? null,
    email: existing.user.email,
    role: existing.profile?.role ?? null,
    company: existing.profile?.company ?? null,
    external_ref: existing.profile?.externalRef ?? null,
    requires_approval: existing.profile?.requiresApproval ?? null,
    onboarded: existing.profile?.onboarded ?? null,
    disabled: existing.user.disabled,
  };

  if (patch.full_name !== undefined) {
    profileUpdates.fullName = requireString(patch.full_name, "full_name", { max: 200 });
  }
  if (patch.company !== undefined) {
    profileUpdates.company = optionalString(patch.company, "company", { max: 200 });
  }
  if (patch.role !== undefined) {
    if (!isRole(patch.role)) throw new ValidationError("Role inválido (worker, admin ou hr).");
    if (patch.role !== existing.profile?.role) {
      profileUpdates.role = patch.role;
      bumpTokenVersion = true;
      roleChanged = true;
    }
  }
  if (patch.requires_approval !== undefined) {
    profileUpdates.requiresApproval = Boolean(patch.requires_approval);
  }
  if (patch.onboarded !== undefined) {
    profileUpdates.onboarded = Boolean(patch.onboarded);
  }
  if (patch.external_ref !== undefined) {
    profileUpdates.externalRef = optionalString(patch.external_ref, "external_ref", { max: 200 });
  }
  if (patch.email !== undefined) {
    const email = normalizeEmail(patch.email);
    if (email !== existing.user.email.toLowerCase() || (existing.profile?.email ?? "").toLowerCase() !== email) {
      userUpdates.email = email;
      profileUpdates.email = email;
      userUpdates.emailVerifiedAt = null;
      bumpTokenVersion = true;
      emailChanged = true;
    }
  }
  if (patch.disabled !== undefined) {
    if (typeof patch.disabled !== "boolean") {
      throw new ValidationError("Campo disabled inválido (booleano esperado).");
    }
    const transition = resolveDisableTransition(actor, targetId, existing, patch.disabled);
    if (transition.changed) {
      nextDisabled = patch.disabled;
      userUpdates.disabled = patch.disabled;
      disabledChanged = true;
    }
    if (transition.bumpTokenVersion) bumpTokenVersion = true;
  }

  if (Object.keys(profileUpdates).length === 0 && Object.keys(userUpdates).length === 0) {
    return existing.profile
      ? toProfileDTO(existing.profile, {
          disabled: nextDisabled,
          emailVerifiedAt: existing.user.emailVerifiedAt,
          lastLoginAt: existing.user.lastLoginAt,
        })
      : toProfileDTO(
          (await db.select().from(profiles).where(eq(profiles.id, targetId)))[0],
          { disabled: nextDisabled }
        );
  }

  const now = new Date();
  try {
    await db.transaction(async (tx) => {
      // Guarda atómica do último admin/RH ativo: ler o estado atual e escrever
      // dentro do mesmo lock transacional (evita corridas entre dois pedidos).
      await lockAdminGuard(tx);
      const fresh = await findUserWithProfileById(tx, targetId);
      if (!fresh || !fresh.profile) throw new NotFoundError("Utilizador não encontrado.");
      const currentRole = fresh.profile.role;
      const currentDisabled = fresh.user.disabled;
      const nextRole = (profileUpdates.role ?? currentRole) as UserRole;
      const nextDisabled =
        userUpdates.disabled !== undefined ? Boolean(userUpdates.disabled) : currentDisabled;
      if (
        isAdminRole(currentRole) &&
        !currentDisabled &&
        (!isAdminRole(nextRole) || nextDisabled)
      ) {
        await assertNotLastActiveAdmin(tx, targetId);
      }
      if (Object.keys(userUpdates).length > 0) {
        userUpdates.updatedAt = now;
        if (bumpTokenVersion) {
          userUpdates.tokenVersion = sql`${users.tokenVersion} + 1` as unknown as number;
        }
        await tx.update(users).set(userUpdates).where(eq(users.id, targetId));
      } else if (bumpTokenVersion) {
        await tx
          .update(users)
          .set({ tokenVersion: sql`${users.tokenVersion} + 1` as unknown as number, updatedAt: now })
          .where(eq(users.id, targetId));
      }
      if (Object.keys(profileUpdates).length > 0) {
        await tx.update(profiles).set(profileUpdates).where(eq(profiles.id, targetId));
      }
      if (emailChanged) {
        const nextEmail = typeof userUpdates.email === "string" ? userUpdates.email : existing.user.email;
        await invalidateEmailVerificationTokens(tx, targetId, now);
        // Tokens de reset/convite emitidos para o email antigo deixam de valer.
        await tx
          .update(passwordResetTokens)
          .set({ usedAt: now })
          .where(and(eq(passwordResetTokens.userId, targetId), sql`${passwordResetTokens.usedAt} IS NULL`));
        await tx
          .update(inviteTokens)
          .set({ usedAt: now })
          .where(
            and(
              sql`lower(${inviteTokens.email}) IN (${sql.join(
                [sql`${before.email.toLowerCase()}`, sql`${nextEmail.toLowerCase()}`],
                sql`, `
              )})`,
              sql`${inviteTokens.usedAt} IS NULL`
            )
          );
      }
      if (bumpTokenVersion) {
        await revokeAllUserSessionRows(tx, { userId: targetId, now });
      }
    });
  } catch (error) {
    if (getPgCodeQuick(error) === "23505") mapUserConflict(error, "update");
    throw error;
  }

  const updated = await findUserWithProfileById(db, targetId);
  if (!updated || !updated.profile) throw new NotFoundError("Perfil não encontrado.");
  const after = {
    full_name: updated.profile.fullName,
    email: updated.user.email,
    role: updated.profile.role,
    company: updated.profile.company,
    external_ref: updated.profile.externalRef,
    requires_approval: updated.profile.requiresApproval,
    onboarded: updated.profile.onboarded,
    disabled: updated.user.disabled,
  };
  const changed = (Object.keys(after) as (keyof typeof after)[]).filter(
    (key) => before[key] !== after[key]
  );
  await recordAudit(db, {
    actor,
    action: "user.update",
    entityType: "user",
    entityId: targetId,
    details: { before, after, changed },
  });
  if (emailChanged) {
    await recordAudit(db, {
      actor,
      action: "user.email.change",
      entityType: "user",
      entityId: targetId,
      details: { before_email: before.email, after_email: after.email, email_verified: false },
    });
  }
  if (roleChanged) {
    await recordAudit(db, {
      actor,
      action: "user.role.change",
      entityType: "user",
      entityId: targetId,
      details: { before_role: before.role, after_role: after.role },
    });
  }
  if (disabledChanged) {
    await recordAudit(db, {
      actor,
      action: after.disabled ? "user.disable" : "user.enable",
      entityType: "user",
      entityId: targetId,
      details: { email: after.email, full_name: after.full_name },
    });
  }
  return toProfileDTO(updated.profile, {
    disabled: updated.user.disabled,
    emailVerifiedAt: updated.user.emailVerifiedAt,
    lastLoginAt: updated.user.lastLoginAt,
  });
}

export async function deleteUser(db: Database, actor: Actor, id: string): Promise<void> {
  requireAdminUser(actor, { allowApiKeyAdmin: true, allowSystem: true });
  const targetId = requireUuid(id, "id");
  if (isUserActor(actor) && actor.userId === targetId) {
    throw new ForbiddenError("Não pode eliminar a própria conta.");
  }
  // Guarda + leitura de histórico + eliminação na mesma transação/lock:
  // dois pedidos concorrentes não podem eliminar os dois últimos admins/RH ativos.
  const existing = await db.transaction(async (tx) => {
    await lockAdminGuard(tx);
    const current = await findUserWithProfileById(tx, targetId);
    if (!current) throw new NotFoundError("Utilizador não encontrado.");
    if (isAdminRole(current.profile?.role ?? "worker") && !current.user.disabled) {
      await assertNotLastActiveAdmin(tx, targetId);
    }
    const [sheetsCount, projectsCount] = await Promise.all([
      tx.select({ n: count() }).from(workSheets).where(eq(workSheets.workerId, targetId)),
      tx.select({ n: count() }).from(workerProjects).where(eq(workerProjects.workerId, targetId)),
    ]);
    const sheets = Number(sheetsCount[0]?.n ?? 0);
    const projects = Number(projectsCount[0]?.n ?? 0);
    if (sheets > 0 || projects > 0) {
      throw new ConflictError(
        `A conta tem ${sheets} folha(s) de serviço e ${projects} obra(s) associadas. Desative a conta em vez de eliminar, para preservar o histórico.`
      );
    }
    // ON DELETE CASCADE em profiles/work_sheets/entradas/worker_projects/weekly_email_log;
    // SET NULL em invites/notifications/rubricas/invite_tokens.
    await tx.delete(users).where(eq(users.id, targetId));
    return current;
  });
  await recordAudit(db, {
    actor,
    action: "user.delete",
    entityType: "user",
    entityId: targetId,
    details: {
      email: existing.user.email,
      full_name: existing.profile?.fullName ?? null,
      role: existing.profile?.role ?? null,
    },
  });
}

export async function setUserDisabled(
  db: Database,
  actor: Actor,
  id: string,
  disabled: boolean
): Promise<UserDTO> {
  requireAdminUser(actor, { allowApiKeyAdmin: true, allowSystem: true });
  const targetId = requireUuid(id, "id");
  const result = await db.transaction(async (tx) => {
    await lockAdminGuard(tx);
    const existing = await findUserWithProfileById(tx, targetId);
    if (!existing) throw new NotFoundError("Utilizador não encontrado.");
    if (existing.user.disabled === disabled) {
      return { changed: false, before: existing, updated: existing.user };
    }
    if (disabled) {
      if (isUserActor(actor) && actor.userId === targetId) {
        throw new ForbiddenError("Não pode desativar a própria conta.");
      }
      if (isAdminRole(existing.profile?.role ?? "worker") && !existing.user.disabled) {
        await assertNotLastActiveAdmin(tx, targetId);
      }
    }
    const [updated] = await tx
      .update(users)
      .set({
        disabled,
        tokenVersion: disabled
          ? (sql`${users.tokenVersion} + 1` as unknown as number)
          : existing.user.tokenVersion,
        updatedAt: new Date(),
      })
      .where(eq(users.id, targetId))
      .returning();
    if (disabled) {
      await revokeAllUserSessionRows(tx, { userId: targetId });
    }
    return { changed: true, before: existing, updated };
  });
  if (!result.changed) return toUserDTO(result.updated);
  await recordAudit(db, {
    actor,
    action: disabled ? "user.disable" : "user.enable",
    entityType: "user",
    entityId: targetId,
    details: {
      email: result.before.user.email,
      full_name: result.before.profile?.fullName ?? null,
    },
  });
  return toUserDTO(result.updated);
}

export async function adminSetPassword(
  db: Database,
  actor: Actor,
  id: string,
  newPassword: string
): Promise<void> {
  requireAdminUser(actor, { allowApiKeyAdmin: true, allowSystem: true });
  const targetId = requireUuid(id, "id");
  validatePasswordPolicy(newPassword);
  const existing = await findUserWithProfileById(db, targetId);
  if (!existing) throw new NotFoundError("Utilizador não encontrado.");
  const passwordHash = await hashPassword(newPassword);
  await db.transaction(async (tx) => {
    await updateUserPassword(tx, targetId, passwordHash, {
      bumpTokenVersion: true,
      markResetTokensUsed: true,
    });
  });
  await recordAudit(db, {
    actor,
    action: "user.password.admin_set",
    entityType: "user",
    entityId: targetId,
    details: { email: existing.user.email, sessions_revoked: true },
  });
}

/** helper interno: bumps token_version sem passar por updateProfile. */
export async function ensureTokenVersionBumped(db: DbExecutor, userId: string): Promise<void> {
  if (isSystemActor({ kind: "user", userId, role: "worker" } as Actor)) return;
  await bumpTokenVersion(db, userId);
}

/** Conta de administrador/RH ativa (para guardas de último admin). */
export async function countAdminUsers(db: DbExecutor): Promise<number> {
  const rows = await db
    .select({ n: count() })
    .from(profiles)
    .innerJoin(users, eq(users.id, profiles.id))
    .where(and(sql`${profiles.role} IN ('admin', 'hr')`, eq(users.disabled, false)));
  return Number(rows[0]?.n ?? 0);
}

/** Perfil por id sem autorização (uso interno de auth/email). */
export async function getProfileRowById(db: DbExecutor, id: string): Promise<ProfileRow | null> {
  const rows = await db.select().from(profiles).where(eq(profiles.id, id)).limit(1);
  return rows[0] ?? null;
}

export { requireAdmin };
