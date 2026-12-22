/**
 * Serviço de autenticação local (credenciais, sessões, convites, reset).
 *
 * - Passwords: Argon2id (src/lib/auth/password.ts).
 * - Tokens: opacos; na BD fica apenas o SHA-256 (src/lib/auth/tokens.ts).
 * - Sessões: JWT do Auth.js; `users.token_version` invalida sessões quando a
 *   password/role/estado muda (o callback jwt revalida em cada acesso).
 * - Registo público: só com convite da BD ou com INVITE_CODE definido.
 * - Rate limit: em memória (instância única); ver src/lib/auth/rate-limit.ts.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { getDb, type Database } from "@/lib/db";
import type { AppConfig } from "@/lib/config";
import { getConfig } from "@/lib/config";
import {
  inviteTokens,
  passwordResetTokens,
  profiles,
  projects,
  userSessions,
  users,
  type ProfileRow,
  type UserRow,
} from "@/lib/db/schema";
import { getPgErrorCode } from "@/lib/db/errors";
import { recordAudit } from "@/lib/audit";
import {
  createEmailVerificationToken,
  consumeEmailVerificationToken,
  invalidateEmailVerificationTokens,
  markEmailVerified,
} from "@/lib/email-verification";
import {
  adoptLegacyUserSession,
  createUserSession,
  deriveLegacySessionId,
  listUserSessions,
  revokeAllUserSessionRows,
  revokeUserSessionRow,
  toUserSessionDTO,
  validateUserSessionRow,
  SESSION_TTL_MS,
} from "./sessions";
import { getDummyPasswordHash, hashPassword, validatePasswordPolicy, verifyPassword } from "./password";
import {
  hashToken,
  INVITE_TOKEN_TTL_MS,
  PASSWORD_RESET_TTL_MS,
  generateTemporaryPassword,
  isExpired,
  generateOpaqueToken,
} from "./tokens";
import type { Actor } from "@/lib/backend/authz";
import { SYSTEM_ACTOR, requireAdmin } from "@/lib/backend/authz";
import {
  ConflictError,
  ForbiddenError,
  InviteInvalidError,
  NotFoundError,
  RegistrationDisabledError,
  TokenInvalidError,
  ValidationError,
} from "@/lib/backend/errors";
import { normalizeEmail, optionalString, requireString, requireUuid } from "@/lib/backend/validation";
import {
  findUserWithProfileByEmail,
  findUserWithProfileById,
  insertUserWithProfile,
  mapUserConflict,
  touchLastLogin,
  updateUserPassword,
} from "@/lib/backend/local/users";
import {
  createInviteToken,
  revokeActiveInviteTokensForEmail,
} from "@/lib/backend/local/invites";
import { assignWorkerProject as assignProjectToWorker } from "@/lib/backend/local/worker-projects";
import { toProfileDTO, toUserDTO } from "@/lib/backend/local/mappers";
import type { ProfileDTO, UserDTO } from "@/lib/backend/types";
import { enforceAuthRateLimit } from "./rate-limit";
import type { UserRole } from "@/lib/types";
import type { UserSessionDTO } from "@/lib/backend/types";

export interface AuthUser {
  id: string;
  email: string;
  fullName: string;
  role: UserRole;
  disabled: boolean;
  tokenVersion: number;
  onboarded: boolean | null;
  requiresApproval: boolean;
  externalRef: string | null;
  emailVerifiedAt: Date | null;
  /** Sessão atual (`user_sessions.id`), quando conhecida. */
  sessionId?: string | null;
}

export interface AuthServiceOptions {
  config?: AppConfig;
  now?: () => Date;
  /** Desativar rate limit em testes unitários. Default: true. */
  enforceRateLimit?: boolean;
}

export interface ProvisionInviteInput {
  email: string;
  full_name: string;
  role?: UserRole;
  requires_approval?: boolean;
  project_ids?: string[];
  /** ID externo unico (ex.: eqx_id) a associar ao perfil. */
  external_ref?: string | null;
  /**
   * Se false, um email ja existente devolve Conflict em vez de reutilizar
   * uma conta pendente. Default: true (comportamento legado).
   */
  reuse_existing?: boolean;
}

export interface ProvisionInviteResult {
  user: UserDTO;
  profile: ProfileDTO;
  token: string;
  expires_at: Date;
}

export interface RegisterWithInviteInput {
  code: string;
  full_name: string;
  email: string;
  password: string;
  ip?: string;
}

export interface PasswordResetRequestResult {
  requested: true;
  /** Só presente se o utilizador existir; nunca expor diretamente na resposta HTTP. */
  token?: string;
  user?: { id: string; email: string; fullName: string };
}

export interface AuthService {
  verifyCredentials(input: {
    email: string;
    password: string;
    ip?: string;
    userAgent?: string;
  }): Promise<AuthUser | null>;
  validateSession(input: {
    userId: string;
    tokenVersion: number;
    /** `user_sessions.id` (JWT `sid`); ausente em JWTs legados (são adotados). */
    sessionId?: string | null;
    /** Expiração do JWT (para adoção de sessões legadas). */
    tokenExpiresAt?: Date;
    /** `jti` do JWT (adoção determinística de sessões legadas). */
    tokenJti?: string | null;
    tokenIssuedAt?: Date;
    ip?: string;
    userAgent?: string;
  }): Promise<AuthUser | null>;
  getAuthUserById(userId: string): Promise<AuthUser | null>;
  listSessions(actor: Actor, userId: string): Promise<UserSessionDTO[]>;
  revokeSession(actor: Actor, userId: string, sessionId: string): Promise<UserSessionDTO>;
  revokeAllUserSessions(actor: Actor, userId: string): Promise<{ revoked: number }>;
  /** Logout: revoga a sessão atual (se conhecida) e audita. */
  endSession(input: {
    userId: string;
    sessionId?: string | null;
    tokenJti?: string | null;
    tokenIssuedAt?: Date;
    tokenExpiresAt?: Date;
    ip?: string;
    userAgent?: string;
  }): Promise<void>;
  provisionInvite(actor: Actor, input: ProvisionInviteInput): Promise<ProvisionInviteResult>;
  resendInvite(
    actor: Actor,
    userId: string
  ): Promise<{ token: string; expires_at: Date; user: UserDTO; profile: ProfileDTO }>;
  createPasswordResetForUser(
    actor: Actor,
    userId: string
  ): Promise<{ token: string; expires_at: Date; user: UserDTO; profile: ProfileDTO }>;
  registerWithInvite(input: RegisterWithInviteInput): Promise<{ user: UserDTO; profile: ProfileDTO }>;
  consumeInviteToken(input: { token: string; password: string; ip?: string }): Promise<{
    userId: string;
    email: string;
    fullName: string;
  }>;
  requestPasswordReset(input: { email: string; ip?: string }): Promise<PasswordResetRequestResult>;
  resetPasswordWithToken(input: { token: string; password: string; ip?: string }): Promise<{
    userId: string;
    email: string;
  }>;
  changeOwnPassword(input: {
    userId: string;
    currentPassword: string;
    newPassword: string;
  }): Promise<void>;
  /**
   * Emite um token de verificação de email. Admin/RH pode emitir para
   * qualquer conta; o próprio utilizador pode emitir para a sua conta.
   */
  issueEmailVerification(
    actor: Actor,
    userId: string
  ): Promise<{ token: string; expires_at: Date; user: UserDTO; profile: ProfileDTO }>;
  verifyEmailWithToken(input: {
    token: string;
    ip?: string;
  }): Promise<{ userId: string; email: string; verifiedAt: Date }>;
  revokeAllSessions(userId: string): Promise<void>;
}

function toAuthUser(user: UserRow, profile: ProfileRow): AuthUser {
  return {
    id: user.id,
    email: user.email,
    fullName: profile.fullName,
    role: profile.role,
    disabled: user.disabled,
    tokenVersion: user.tokenVersion,
    onboarded: profile.onboarded,
    requiresApproval: profile.requiresApproval,
    externalRef: profile.externalRef,
    emailVerifiedAt: user.emailVerifiedAt,
  };
}

function ipKey(ip?: string): string {
  return (ip || "unknown").trim() || "unknown";
}

export function createAuthService(db: Database, options: AuthServiceOptions = {}): AuthService {
  const config = (): AppConfig => options.config ?? getConfig();
  const now = options.now ?? (() => new Date());
  const rateLimitEnabled = options.enforceRateLimit !== false;

  const rateLimit = (kind: Parameters<typeof enforceAuthRateLimit>[0], key: string) => {
    if (rateLimitEnabled) enforceAuthRateLimit(kind, key);
  };

  async function loadAuthUserByEmail(email: string): Promise<AuthUser | null> {
    const found = await findUserWithProfileByEmail(db, email);
    if (!found || !found.profile) return null;
    return toAuthUser(found.user, found.profile);
  }

  return {
    async verifyCredentials({ email, password, ip, userAgent }) {
      const normalizedRaw = typeof email === "string" ? email.trim().toLowerCase() : "";
      const ipValue = ipKey(ip);
      // Limites: conta (IP+email) e IP global.
      rateLimit("loginAccount", `${ipValue}:${normalizedRaw || "(empty)"}`);
      rateLimit("loginIp", ipValue);

      if (!normalizedRaw || typeof password !== "string" || password.length === 0) {
        await recordAudit(db, {
          actor: null,
          anonymousEmail: normalizedRaw || null,
          action: "auth.login.failed",
          entityType: "user",
          details: { reason: "invalid_credentials" },
          ip,
          userAgent,
        });
        return null;
      }

      const found = await findUserWithProfileByEmail(db, normalizedRaw);
      if (!found || !found.profile) {
        // Igualar tempo de resposta para emails inexistentes.
        await verifyPassword(await getDummyPasswordHash(), password);
        await recordAudit(db, {
          actor: null,
          anonymousEmail: normalizedRaw,
          action: "auth.login.failed",
          entityType: "user",
          details: { reason: "invalid_credentials" },
          ip,
          userAgent,
        });
        return null;
      }
      if (found.user.disabled) {
        await verifyPassword(found.user.passwordHash, password);
        await recordAudit(db, {
          actor: null,
          anonymousEmail: normalizedRaw,
          action: "auth.login.failed",
          entityType: "user",
          entityId: found.user.id,
          details: { reason: "account_disabled" },
          ip,
          userAgent,
        });
        return null;
      }
      const ok = await verifyPassword(found.user.passwordHash, password);
      if (!ok) {
        await recordAudit(db, {
          actor: null,
          anonymousEmail: normalizedRaw,
          action: "auth.login.failed",
          entityType: "user",
          entityId: found.user.id,
          details: { reason: "invalid_credentials" },
          ip,
          userAgent,
        });
        return null;
      }
      const loginAt = now();
      await touchLastLogin(db, found.user.id, loginAt);
      const session = await createUserSession(db, {
        userId: found.user.id,
        ip,
        userAgent,
        now: loginAt,
      });
      await recordAudit(db, {
        actor: {
          kind: "user",
          userId: found.user.id,
          role: found.profile.role,
          email: found.user.email,
          fullName: found.profile.fullName,
        },
        action: "auth.login.success",
        entityType: "user",
        entityId: found.user.id,
        details: { session_id: session.id },
        ip,
        userAgent,
      });
      return {
        ...toAuthUser({ ...found.user, lastLoginAt: loginAt }, found.profile),
        sessionId: session.id,
      };
    },

    async validateSession({
      userId,
      tokenVersion,
      sessionId,
      tokenExpiresAt,
      tokenJti,
      tokenIssuedAt,
      ip,
      userAgent,
    }) {
      if (!userId || typeof tokenVersion !== "number") return null;
      const found = await findUserWithProfileById(db, userId);
      if (!found || !found.profile) return null;
      if (found.user.disabled) return null;
      if (found.user.tokenVersion !== tokenVersion) return null;
      const at = now();
      const currentSessionId = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null;
      if (currentSessionId) {
        const row = await validateUserSessionRow(db, {
          sessionId: currentSessionId,
          userId: found.user.id,
          now: at,
        });
        if (!row) return null;
        return { ...toAuthUser(found.user, found.profile), sessionId: row.id };
      }
      // JWT legado sem `sid`: adota-o com ID determinístico (derivado do `jti`),
      // para que o mesmo cookie reutilize sempre a mesma sessão, apareça na
      // lista e possa ser revogado sem forçar logout de todos os utilizadores.
      const expiresAt =
        tokenExpiresAt && tokenExpiresAt.getTime() > at.getTime()
          ? tokenExpiresAt
          : new Date(at.getTime() + SESSION_TTL_MS);
      const legacyId = deriveLegacySessionId(found.user.id, tokenJti ?? null, tokenIssuedAt ?? null, expiresAt);
      const adopted = await adoptLegacyUserSession(db, {
        sessionId: legacyId,
        userId: found.user.id,
        ip,
        userAgent,
        now: at,
        expiresAt,
      });
      if (!adopted) return null;
      return { ...toAuthUser(found.user, found.profile), sessionId: adopted.id };
    },

    async getAuthUserById(userId) {
      const found = await findUserWithProfileById(db, userId);
      if (!found || !found.profile || found.user.disabled) return null;
      return toAuthUser(found.user, found.profile);
    },

    async listSessions(actor, userId) {
      requireAdmin(actor, { allowApiKeyAdmin: false, allowSystem: true });
      const id = requireUuid(userId, "user_id");
      const found = await findUserWithProfileById(db, id);
      if (!found || !found.profile) throw new NotFoundError("Utilizador não encontrado.");
      return listUserSessions(db, id, now());
    },

    async revokeSession(actor, userId, sessionId) {
      requireAdmin(actor, { allowApiKeyAdmin: false, allowSystem: true });
      const id = requireUuid(userId, "user_id");
      const sid = requireUuid(sessionId, "session_id");
      const found = await findUserWithProfileById(db, id);
      if (!found || !found.profile) throw new NotFoundError("Utilizador não encontrado.");
      const at = now();
      const existing = await db
        .select({ id: userSessions.id, userId: userSessions.userId, revokedAt: userSessions.revokedAt })
        .from(userSessions)
        .where(eq(userSessions.id, sid))
        .limit(1);
      if (!existing[0] || existing[0].userId !== id) throw new NotFoundError("Sessão não encontrada.");
      const alreadyRevoked = Boolean(existing[0].revokedAt);
      const result = await revokeUserSessionRow(db, { sessionId: sid, userId: id, now: at });
      if (!result || result.userId !== id) throw new NotFoundError("Sessão não encontrada.");
      await recordAudit(db, {
        actor,
        action: "session.revoke",
        entityType: "user_session",
        entityId: sid,
        details: { user_id: id, email: found.user.email, already_revoked: alreadyRevoked },
      });
      return toUserSessionDTO(result, at);
    },

    async revokeAllUserSessions(actor, userId) {
      requireAdmin(actor, { allowApiKeyAdmin: false, allowSystem: true });
      const id = requireUuid(userId, "user_id");
      const found = await findUserWithProfileById(db, id);
      if (!found || !found.profile) throw new NotFoundError("Utilizador não encontrado.");
      const at = now();
      const revoked = await revokeAllUserSessionRows(db, { userId: id, now: at });
      await db
        .update(users)
        .set({ tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: at })
        .where(eq(users.id, id));
      await recordAudit(db, {
        actor,
        action: "session.revoke_all",
        entityType: "user",
        entityId: id,
        details: { email: found.user.email, revoked_sessions: revoked, token_version_bumped: true },
      });
      return { revoked };
    },

    async endSession({ userId, sessionId, tokenJti, tokenIssuedAt, tokenExpiresAt, ip, userAgent }) {
      if (!userId) return;
      try {
        const found = await findUserWithProfileById(db, userId);
        const at = now();
        let sid = typeof sessionId === "string" && sessionId.trim() ? sessionId.trim() : null;
        if (!sid) {
          // JWT legado: revoga a sessão adotada com o mesmo ID determinístico.
          const expiresAt =
            tokenExpiresAt && tokenExpiresAt.getTime() > at.getTime()
              ? tokenExpiresAt
              : new Date(at.getTime() + SESSION_TTL_MS);
          sid = deriveLegacySessionId(userId, tokenJti ?? null, tokenIssuedAt ?? null, expiresAt);
        }
        if (sid) {
          await revokeUserSessionRow(db, { sessionId: sid, userId, now: at });
        }
        await recordAudit(db, {
          actor: found && found.profile
            ? {
                kind: "user",
                userId: found.user.id,
                role: found.profile.role,
                email: found.user.email,
                fullName: found.profile.fullName,
              }
            : { kind: "user", userId, role: "worker" },
          action: "auth.logout",
          entityType: "user",
          entityId: userId,
          details: { session_id: sid, session_revoked: Boolean(sid) },
          ip,
          userAgent,
        });
      } catch (error) {
        console.error("[auth] falha ao terminar sessão:", error instanceof Error ? error.message : "erro");
      }
    },

    async provisionInvite(actor, input) {
      requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
      const email = normalizeEmail(input.email);
      const fullName = requireString(input.full_name, "full_name", { max: 200 });
      const role: UserRole = input.role ?? "worker";
      if (!["worker", "admin", "hr"].includes(role)) throw new ValidationError("Role inválido.");
      const requiresApproval = Boolean(input.requires_approval);
      const projectIds = Array.from(new Set(input.project_ids ?? []));
      for (const pid of projectIds) requireUuid(pid, "project_ids[]");
      const externalRef = optionalString(input.external_ref, "external_ref", { max: 200 });
      const reuseExisting = input.reuse_existing !== false;

      if (!reuseExisting) {
        const existingEarly = await findUserWithProfileByEmail(db, email);
        if (existingEarly) throw new ConflictError("Já existe um utilizador com este email.");
      }

      // Password temporária aleatória: o utilizador define a sua via token.
      const temporaryPassword = generateTemporaryPassword();
      const passwordHash = await hashPassword(temporaryPassword);
      let auditInfo: { isNew: boolean; emailChanged: boolean; previousEmail: string | null } = {
        isNew: false,
        emailChanged: false,
        previousEmail: null,
      };

      try {
        const result = await db.transaction(async (tx) => {
          if (projectIds.length > 0) {
            const foundProjects = await tx
              .select({ id: projects.id })
              .from(projects)
              .where(inArray(projects.id, projectIds));
            const foundIds = new Set(foundProjects.map((p) => p.id));
            const missing = projectIds.filter((id) => !foundIds.has(id));
            if (missing.length > 0) {
              throw new ValidationError(`Obra(s) indicadas não existem: ${missing.join(", ")}.`);
            }
          }

          const existing = await findUserWithProfileByEmail(tx, email);
          let userId: string;

          if (existing) {
            if (!reuseExisting) {
              throw new ConflictError("Já existe um utilizador com este email.");
            }
            if (existing.user.disabled) {
              throw new ConflictError("Conta desativada. Reative o utilizador antes de enviar convite.");
            }
            if (existing.profile?.onboarded) {
              throw new ConflictError("Já existe um utilizador com este email.");
            }
            userId = existing.user.id;
            const previousEmail = existing.user.email;
            const emailChanged = previousEmail.toLowerCase() !== email;
            auditInfo = { isNew: false, emailChanged, previousEmail };
            await updateUserPassword(tx, userId, passwordHash, { bumpTokenVersion: true });
            if (emailChanged) {
              await tx
                .update(users)
                .set({ email, emailVerifiedAt: null, updatedAt: now() })
                .where(eq(users.id, userId));
              await invalidateEmailVerificationTokens(tx, userId, now());
              await revokeActiveInviteTokensForEmail(tx, previousEmail);
            }
            await tx
              .insert(profiles)
              .values({
                id: userId,
                fullName,
                email,
                role,
                externalRef: externalRef ?? existing.profile?.externalRef ?? null,
                requiresApproval,
                onboarded: false,
              })
              .onConflictDoUpdate({
                target: profiles.id,
                set: {
                  fullName,
                  email,
                  role,
                  externalRef: externalRef ?? existing.profile?.externalRef ?? null,
                  requiresApproval,
                  onboarded: false,
                  updatedAt: now(),
                },
              });
            await revokeActiveInviteTokensForEmail(tx, email);
          } else {
            const created = await insertUserWithProfile(tx, {
              email,
              password_hash: passwordHash,
              full_name: fullName,
              role,
              requires_approval: requiresApproval,
              onboarded: false,
              external_ref: externalRef,
              email_verified_at: null,
            });
            userId = created.user.id;
            auditInfo = { isNew: true, emailChanged: false, previousEmail: null };
            await revokeActiveInviteTokensForEmail(tx, email);
          }

          const { token, record } = await createInviteToken(tx, actor, {
            email,
            full_name: fullName,
            ttl_ms: INVITE_TOKEN_TTL_MS,
          });

          for (const projectId of projectIds) {
            await assignProjectToWorker(tx, actor, {
              worker_id: userId,
              project_id: projectId,
              status: "approved",
            });
          }

          const finalUser = await findUserWithProfileById(tx, userId);
          if (!finalUser || !finalUser.profile) throw new Error("Falha ao criar utilizador.");
          return {
            user: toUserDTO(finalUser.user),
            profile: toProfileDTO(finalUser.profile, { disabled: finalUser.user.disabled }),
            token,
            expires_at: record.expires_at,
          };
        });
        if (auditInfo.isNew) {
          await recordAudit(db, {
            actor,
            action: "user.create",
            entityType: "user",
            entityId: result.user.id,
            details: {
              email,
              full_name: fullName,
              role,
              onboarded: false,
              external_ref: result.profile.external_ref,
              source: "invite",
            },
          });
        } else if (auditInfo.emailChanged) {
          await recordAudit(db, {
            actor,
            action: "user.email.change",
            entityType: "user",
            entityId: result.user.id,
            details: { before_email: auditInfo.previousEmail, after_email: email, email_verified: false },
          });
        }
        await recordAudit(db, {
          actor,
          action: "invite.create",
          entityType: "user",
          entityId: result.user.id,
          details: {
            email,
            role,
            project_ids: projectIds,
            expires_at: result.expires_at,
            reused_existing: !auditInfo.isNew,
          },
        });
        return result;
      } catch (error) {
        if (getPgErrorCode(error) === "23505") mapUserConflict(error, "create");
        throw error;
      }
    },

    async resendInvite(actor, userId) {
      requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
      const id = requireUuid(userId, "user_id");
      const found = await findUserWithProfileById(db, id);
      if (!found || !found.profile) throw new ValidationError("Utilizador não encontrado.");
      if (found.user.disabled) throw new ConflictError("Conta desativada. Reative o utilizador antes de reenviar.");
      if (found.profile.onboarded) throw new ValidationError("Utilizador já ativou a conta.");

      const result = await db.transaction(async (tx) => {
        await revokeActiveInviteTokensForEmail(tx, found.user.email);
        const { token, record } = await createInviteToken(tx, actor, {
          email: found.user.email,
          full_name: found.profile!.fullName,
          ttl_ms: INVITE_TOKEN_TTL_MS,
        });
        return {
          token,
          expires_at: record.expires_at,
          user: toUserDTO(found.user),
          profile: toProfileDTO(found.profile!, { disabled: found.user.disabled }),
        };
      });
      await recordAudit(db, {
        actor,
        action: "invite.resend",
        entityType: "user",
        entityId: found.user.id,
        details: { email: found.user.email, expires_at: result.expires_at },
      });
      return result;
    },

    async createPasswordResetForUser(actor, userId) {
      requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
      const id = requireUuid(userId, "user_id");
      const found = await findUserWithProfileById(db, id);
      if (!found || !found.profile) throw new NotFoundError("Utilizador não encontrado.");
      if (found.user.disabled) {
        throw new ConflictError("Conta desativada. Reative o utilizador antes de redefinir a password.");
      }
      if (!found.profile.onboarded) {
        throw new ConflictError("Conta ainda não ativada. Use o reenvio de convite.");
      }

      const rawToken = generateOpaqueToken(32);
      const tokenHash = hashToken(rawToken);
      const expiresAt = new Date(now().getTime() + PASSWORD_RESET_TTL_MS);

      await db.transaction(async (tx) => {
        await tx
          .update(passwordResetTokens)
          .set({ usedAt: now() })
          .where(and(eq(passwordResetTokens.userId, id), sql`${passwordResetTokens.usedAt} IS NULL`));
        await tx.insert(passwordResetTokens).values({
          userId: id,
          tokenHash,
          expiresAt,
        });
      });

      await recordAudit(db, {
        actor,
        action: "user.password_reset.request",
        entityType: "user",
        entityId: id,
        details: { email: found.user.email, expires_at: expiresAt },
      });

      return {
        token: rawToken,
        expires_at: expiresAt,
        user: toUserDTO(found.user),
        profile: toProfileDTO(found.profile, { disabled: found.user.disabled }),
      };
    },

    async registerWithInvite({ code, full_name, email, password, ip }) {
      rateLimit("register", ipKey(ip));
      const fullName = requireString(full_name, "full_name", { max: 200 });
      const normalizedEmail = normalizeEmail(email);
      validatePasswordPolicy(password);

      // Import local para evitar dependência circular no topo.
      const { checkInvite, consumeInvite } = await import("@/lib/backend/local/invites");
      const check = await checkInvite(db, code, config());
      if (!check.valid) {
        if (check.disabled) throw new RegistrationDisabledError();
        if (check.reason === "used") throw new InviteInvalidError("Este convite já foi utilizado.", "INVITE_USED");
        if (check.reason === "expired") throw new InviteInvalidError("Este convite expirou.", "INVITE_EXPIRED");
        throw new InviteInvalidError("Código de convite inválido.");
      }

      const passwordHash = await hashPassword(password);
      const existing = await findUserWithProfileByEmail(db, normalizedEmail);
      if (existing) throw new ConflictError("Já existe uma conta com este email.");

      try {
        const result = await db.transaction(async (tx) => {
          const created = await insertUserWithProfile(tx, {
            email: normalizedEmail,
            password_hash: passwordHash,
            full_name: fullName,
            role: check.role,
            requires_approval: check.requiresApproval,
            onboarded: true,
            email_verified_at: null,
          });

          if (check.source === "db" && check.inviteId) {
            const consumed = await consumeInvite(tx, SYSTEM_ACTOR, check.inviteId, created.user.id);
            if (!consumed) throw new InviteInvalidError("Este convite já foi utilizado.", "INVITE_USED");
            for (const projectId of check.projectIds) {
              await assignProjectToWorker(tx, SYSTEM_ACTOR, {
                worker_id: created.user.id,
                project_id: projectId,
                status: "approved",
              });
            }
          }

          return {
            user: toUserDTO(created.user),
            profile: toProfileDTO(created.profile),
          };
        });
        await recordAudit(db, {
          actor: null,
          anonymousEmail: normalizedEmail,
          action: "user.create",
          entityType: "user",
          entityId: result.user.id,
          details: {
            email: normalizedEmail,
            full_name: fullName,
            role: check.role,
            onboarded: true,
            email_verified: false,
            source: check.source === "db" ? "invite_code" : "env_invite_code",
            invite_id: check.source === "db" ? check.inviteId ?? null : null,
          },
          ip,
        });
        if (check.source === "db" && check.inviteId) {
          await recordAudit(db, {
            actor: null,
            anonymousEmail: normalizedEmail,
            action: "invite.code.consume",
            entityType: "invite",
            entityId: check.inviteId,
            details: { user_id: result.user.id, email: normalizedEmail },
            ip,
          });
        }
        return result;
      } catch (error) {
        if (getPgErrorCode(error) === "23505") mapUserConflict(error, "create");
        throw error;
      }
    },

    async consumeInviteToken({ token, password, ip }) {
      rateLimit("setPassword", ipKey(ip));
      if (typeof token !== "string" || !token.trim()) throw new TokenInvalidError("Token em falta.", "TOKEN_INVALID");
      validatePasswordPolicy(password);
      const tokenHash = hashToken(token.trim());
      const passwordHash = await hashPassword(password);

      const result = await db.transaction(async (tx) => {
        const at = now();
        const rows = await tx
          .select()
          .from(inviteTokens)
          .where(eq(inviteTokens.token, tokenHash))
          .limit(1);
        if (rows.length === 0) throw new TokenInvalidError("Token inválido ou já utilizado.", "TOKEN_INVALID");
        const record = rows[0];
        if (record.usedAt) throw new TokenInvalidError("Token já utilizado.", "TOKEN_USED");
        if (isExpired(record.expiresAt, at)) {
          throw new TokenInvalidError("Este convite expirou. Contacte o administrador.", "TOKEN_EXPIRED");
        }
        const found = await findUserWithProfileByEmail(tx, record.email);
        if (!found || !found.profile) throw new TokenInvalidError("Utilizador não encontrado.", "TOKEN_INVALID");
        if (found.user.disabled) throw new ForbiddenError("Conta desativada. Contacte o administrador.");

        await updateUserPassword(tx, found.user.id, passwordHash, {
          bumpTokenVersion: true,
          markResetTokensUsed: true,
        });
        await tx
          .update(profiles)
          .set({ onboarded: true, updatedAt: at })
          .where(eq(profiles.id, found.user.id));
        await markEmailVerified(tx, found.user.id, at);
        await tx.update(inviteTokens).set({ usedAt: at }).where(eq(inviteTokens.id, record.id));
        await revokeActiveInviteTokensForEmail(tx, record.email);

        return {
          userId: found.user.id,
          email: found.user.email,
          fullName: found.profile.fullName,
          role: found.profile.role,
        };
      });
      await recordAudit(db, {
        actor: {
          kind: "user",
          userId: result.userId,
          role: result.role,
          email: result.email,
          fullName: result.fullName,
        },
        action: "user.activate",
        entityType: "user",
        entityId: result.userId,
        details: { email: result.email, email_verified: true, password_set: true },
        ip,
      });
      return { userId: result.userId, email: result.email, fullName: result.fullName };
    },

    async requestPasswordReset({ email, ip }) {
      const ipValue = ipKey(ip);
      const normalizedRaw = typeof email === "string" ? email.trim().toLowerCase() : "";
      rateLimit("passwordResetIp", ipValue);
      rateLimit("passwordResetAccount", normalizedRaw || "(empty)");

      let normalized: string;
      try {
        normalized = normalizeEmail(email);
      } catch {
        return { requested: true };
      }

      const found = await findUserWithProfileByEmail(db, normalized);
      if (!found || !found.profile || found.user.disabled) {
        // Resposta genérica para não revelar existência de contas.
        return { requested: true };
      }

      const rawToken = generateOpaqueToken(32);
      const tokenHash = hashToken(rawToken);
      const expiresAt = new Date(now().getTime() + PASSWORD_RESET_TTL_MS);

      await db.transaction(async (tx) => {
        await tx
          .update(passwordResetTokens)
          .set({ usedAt: now() })
          .where(and(eq(passwordResetTokens.userId, found.user.id), sql`${passwordResetTokens.usedAt} IS NULL`));
        await tx.insert(passwordResetTokens).values({
          userId: found.user.id,
          tokenHash,
          expiresAt,
        });
      });

      await recordAudit(db, {
        actor: null,
        anonymousEmail: normalized,
        action: "user.password_reset.request",
        entityType: "user",
        entityId: found.user.id,
        details: { user_id: found.user.id, email: normalized },
        ip,
      });

      return {
        requested: true,
        token: rawToken,
        user: { id: found.user.id, email: found.user.email, fullName: found.profile.fullName },
      };
    },

    async resetPasswordWithToken({ token, password, ip }) {
      rateLimit("setPassword", ipKey(ip));
      if (typeof token !== "string" || !token.trim()) throw new TokenInvalidError("Token em falta.", "TOKEN_INVALID");
      validatePasswordPolicy(password);
      const tokenHash = hashToken(token.trim());
      const passwordHash = await hashPassword(password);

      const result = await db.transaction(async (tx) => {
        const at = now();
        const rows = await tx
          .select()
          .from(passwordResetTokens)
          .where(eq(passwordResetTokens.tokenHash, tokenHash))
          .limit(1);
        if (rows.length === 0) throw new TokenInvalidError("Token inválido ou já utilizado.", "TOKEN_INVALID");
        const record = rows[0];
        if (record.usedAt) throw new TokenInvalidError("Token já utilizado.", "TOKEN_USED");
        if (isExpired(record.expiresAt, at)) {
          throw new TokenInvalidError("Este link expirou. Peça um novo pedido de recuperação.", "TOKEN_EXPIRED");
        }
        const found = await findUserWithProfileById(tx, record.userId);
        if (!found || !found.profile) throw new TokenInvalidError("Utilizador não encontrado.", "TOKEN_INVALID");
        if (found.user.disabled) throw new ForbiddenError("Conta desativada. Contacte o administrador.");

        await updateUserPassword(tx, found.user.id, passwordHash, {
          bumpTokenVersion: true,
          markResetTokensUsed: true,
        });
        await markEmailVerified(tx, found.user.id, at);
        await tx
          .update(passwordResetTokens)
          .set({ usedAt: at })
          .where(eq(passwordResetTokens.id, record.id));
        await tx
          .update(inviteTokens)
          .set({ usedAt: at })
          .where(and(sql`lower(${inviteTokens.email}) = ${found.user.email.toLowerCase()}`, sql`${inviteTokens.usedAt} IS NULL`));

        return {
          userId: found.user.id,
          email: found.user.email,
          fullName: found.profile.fullName,
          role: found.profile.role,
        };
      });
      await recordAudit(db, {
        actor: {
          kind: "user",
          userId: result.userId,
          role: result.role,
          email: result.email,
          fullName: result.fullName,
        },
        action: "user.password.reset",
        entityType: "user",
        entityId: result.userId,
        details: { email: result.email, email_verified: true, sessions_revoked: true },
        ip,
      });
      return { userId: result.userId, email: result.email };
    },

    async changeOwnPassword({ userId, currentPassword, newPassword }) {
      const id = requireUuid(userId, "user_id");
      const found = await findUserWithProfileById(db, id);
      if (!found || !found.profile) throw new ValidationError("Utilizador não encontrado.");
      if (found.user.disabled) throw new ForbiddenError("Conta desativada.");
      const ok = await verifyPassword(found.user.passwordHash, currentPassword);
      if (!ok) throw new ValidationError("Password atual incorreta.");
      validatePasswordPolicy(newPassword);
      const passwordHash = await hashPassword(newPassword);
      await db.transaction(async (tx) => {
        await updateUserPassword(tx, id, passwordHash, {
          bumpTokenVersion: true,
          markResetTokensUsed: true,
        });
      });
      await recordAudit(db, {
        actor: {
          kind: "user",
          userId: id,
          role: found.profile.role,
          email: found.user.email,
          fullName: found.profile.fullName,
        },
        action: "user.password.change",
        entityType: "user",
        entityId: id,
        details: { email: found.user.email, sessions_revoked: true },
      });
    },

    async issueEmailVerification(actor, userId) {
      const id = requireUuid(userId, "user_id");
      const isSelf = actor.kind === "user" && actor.userId === id;
      if (!isSelf) {
        requireAdmin(actor, { allowApiKeyAdmin: true, allowSystem: true });
      }
      const found = await findUserWithProfileById(db, id);
      if (!found || !found.profile) throw new NotFoundError("Utilizador não encontrado.");
      if (found.user.disabled) {
        throw new ConflictError("Conta desativada. Reative o utilizador antes de enviar verificação.");
      }
      if (found.user.emailVerifiedAt) {
        throw new ConflictError("O email desta conta já está verificado.");
      }
      const created = await createEmailVerificationToken(db, {
        userId: id,
        email: found.user.email,
        now: now(),
      });
      await recordAudit(db, {
        actor,
        action: "email_verification.request",
        entityType: "user",
        entityId: id,
        details: { email: found.user.email, expires_at: created.expiresAt },
      });
      return {
        token: created.token,
        expires_at: created.expiresAt,
        user: toUserDTO(found.user),
        profile: toProfileDTO(found.profile, { disabled: found.user.disabled }),
      };
    },

    async verifyEmailWithToken({ token, ip }) {
      const at = now();
      const result = await consumeEmailVerificationToken(db, token, at);
      await recordAudit(db, {
        actor: {
          kind: "user",
          userId: result.userId,
          role: result.role as UserRole,
          email: result.email,
          fullName: result.fullName,
        },
        action: "email_verification.confirm",
        entityType: "user",
        entityId: result.userId,
        details: { email: result.email, verified_at: result.verifiedAt },
        ip,
      });
      return { userId: result.userId, email: result.email, verifiedAt: result.verifiedAt };
    },

    async revokeAllSessions(userId) {
      const id = requireUuid(userId, "user_id");
      const found = await findUserWithProfileById(db, id);
      if (!found) throw new ValidationError("Utilizador não encontrado.");
      const at = now();
      await revokeAllUserSessionRows(db, { userId: id, now: at });
      await db
        .update(users)
        .set({ tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: at })
        .where(eq(users.id, id));
    },
  };
}

let serviceCache: { db: Database; service: AuthService } | null = null;

/** Serviço ligado à BD/config da aplicação (DATA_BACKEND=local). */
export function getAuthService(): AuthService {
  const db = getDb();
  if (serviceCache && serviceCache.db === db) return serviceCache.service;
  const service = createAuthService(db, { config: getConfig() });
  serviceCache = { db, service };
  return service;
}
