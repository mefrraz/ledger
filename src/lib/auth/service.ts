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
  users,
  type ProfileRow,
  type UserRow,
} from "@/lib/db/schema";
import { getPgErrorCode } from "@/lib/db/errors";
import { getDummyPasswordHash, hashPassword, validatePasswordPolicy, verifyPassword } from "./password";
import {
  hashToken,
  INVITE_TOKEN_TTL_MS,
  PASSWORD_RESET_TTL_MS,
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
  verifyCredentials(input: { email: string; password: string; ip?: string }): Promise<AuthUser | null>;
  validateSession(input: { userId: string; tokenVersion: number }): Promise<AuthUser | null>;
  getAuthUserById(userId: string): Promise<AuthUser | null>;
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
    async verifyCredentials({ email, password, ip }) {
      const normalizedRaw = typeof email === "string" ? email.trim().toLowerCase() : "";
      const ipValue = ipKey(ip);
      // Limites: conta (IP+email) e IP global.
      rateLimit("loginAccount", `${ipValue}:${normalizedRaw || "(empty)"}`);
      rateLimit("loginIp", ipValue);

      if (!normalizedRaw || typeof password !== "string" || password.length === 0) return null;

      const found = await findUserWithProfileByEmail(db, normalizedRaw);
      if (!found || !found.profile) {
        // Igualar tempo de resposta para emails inexistentes.
        await verifyPassword(await getDummyPasswordHash(), password);
        return null;
      }
      if (found.user.disabled) {
        await verifyPassword(found.user.passwordHash, password);
        return null;
      }
      const ok = await verifyPassword(found.user.passwordHash, password);
      if (!ok) return null;
      await touchLastLogin(db, found.user.id);
      return toAuthUser(found.user, found.profile);
    },

    async validateSession({ userId, tokenVersion }) {
      if (!userId || typeof tokenVersion !== "number") return null;
      const found = await findUserWithProfileById(db, userId);
      if (!found || !found.profile) return null;
      if (found.user.disabled) return null;
      if (found.user.tokenVersion !== tokenVersion) return null;
      return toAuthUser(found.user, found.profile);
    },

    async getAuthUserById(userId) {
      const found = await findUserWithProfileById(db, userId);
      if (!found || !found.profile || found.user.disabled) return null;
      return toAuthUser(found.user, found.profile);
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
      const temporaryPassword = generateOpaqueToken(24);
      const passwordHash = await hashPassword(temporaryPassword);

      try {
        return await db.transaction(async (tx) => {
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
            await updateUserPassword(tx, userId, passwordHash, { bumpTokenVersion: true });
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
            });
            userId = created.user.id;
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

      return db.transaction(async (tx) => {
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
        return await db.transaction(async (tx) => {
          const created = await insertUserWithProfile(tx, {
            email: normalizedEmail,
            password_hash: passwordHash,
            full_name: fullName,
            role: check.role,
            requires_approval: check.requiresApproval,
            onboarded: true,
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

      return db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(inviteTokens)
          .where(eq(inviteTokens.token, tokenHash))
          .limit(1);
        if (rows.length === 0) throw new TokenInvalidError("Token inválido ou já utilizado.", "TOKEN_INVALID");
        const record = rows[0];
        if (record.usedAt) throw new TokenInvalidError("Token já utilizado.", "TOKEN_USED");
        if (isExpired(record.expiresAt, now())) {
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
          .set({ onboarded: true, updatedAt: now() })
          .where(eq(profiles.id, found.user.id));
        await tx.update(inviteTokens).set({ usedAt: now() }).where(eq(inviteTokens.id, record.id));
        await revokeActiveInviteTokensForEmail(tx, record.email);

        return { userId: found.user.id, email: found.user.email, fullName: found.profile.fullName };
      });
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

      return db.transaction(async (tx) => {
        const rows = await tx
          .select()
          .from(passwordResetTokens)
          .where(eq(passwordResetTokens.tokenHash, tokenHash))
          .limit(1);
        if (rows.length === 0) throw new TokenInvalidError("Token inválido ou já utilizado.", "TOKEN_INVALID");
        const record = rows[0];
        if (record.usedAt) throw new TokenInvalidError("Token já utilizado.", "TOKEN_USED");
        if (isExpired(record.expiresAt, now())) {
          throw new TokenInvalidError("Este link expirou. Peça um novo pedido de recuperação.", "TOKEN_EXPIRED");
        }
        const found = await findUserWithProfileById(tx, record.userId);
        if (!found || !found.profile) throw new TokenInvalidError("Utilizador não encontrado.", "TOKEN_INVALID");
        if (found.user.disabled) throw new ForbiddenError("Conta desativada. Contacte o administrador.");

        await updateUserPassword(tx, found.user.id, passwordHash, {
          bumpTokenVersion: true,
          markResetTokensUsed: true,
        });
        await tx
          .update(passwordResetTokens)
          .set({ usedAt: now() })
          .where(eq(passwordResetTokens.id, record.id));
        await tx
          .update(inviteTokens)
          .set({ usedAt: now() })
          .where(and(sql`lower(${inviteTokens.email}) = ${found.user.email.toLowerCase()}`, sql`${inviteTokens.usedAt} IS NULL`));

        return { userId: found.user.id, email: found.user.email };
      });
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
    },

    async revokeAllSessions(userId) {
      const id = requireUuid(userId, "user_id");
      const found = await findUserWithProfileById(db, id);
      if (!found) throw new ValidationError("Utilizador não encontrado.");
      await db
        .update(users)
        .set({ tokenVersion: sql`${users.tokenVersion} + 1`, updatedAt: now() })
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
