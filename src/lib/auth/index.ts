/**
 * API pública da autenticação local.
 * Importa daqui: `auth`, `handlers` (rota), `getCurrentUser`, `requireUser`,
 * `requireRole`, `getSessionActor`, `requireActor`, `getApiKeyActor`.
 */
export { handlers, auth, signIn, signOut } from "./next-auth";
export {
  getCurrentUser,
  requireUser,
  requireRole,
  getSessionActor,
  requireActor,
  getApiKeyActor,
  getRequestActor,
} from "./session";
export {
  getAuthService,
  createAuthService,
  type AuthService,
  type AuthUser,
  type AuthServiceOptions,
  type ProvisionInviteInput,
  type ProvisionInviteResult,
  type RegisterWithInviteInput,
  type PasswordResetRequestResult,
} from "./service";
export {
  hashPassword,
  verifyPassword,
  validatePasswordPolicy,
  passwordPolicyError,
  isPasswordHash,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
  PASSWORD_POLICY_HINT,
  PASSWORD_POLICY_RULES,
  PasswordPolicyError,
} from "./password";
export {
  generateOpaqueToken,
  generateTemporaryPassword,
  generateInviteCode,
  hashToken,
  hashApiKey,
  normalizeInviteCode,
  isExpired,
  expiresAtFromNow,
  INVITE_TOKEN_TTL_MS,
  PASSWORD_RESET_TTL_MS,
} from "./tokens";
export {
  SESSION_TTL_MS,
  deriveLegacySessionId,
  type CreateUserSessionInput,
} from "./sessions";
export {
  EMAIL_VERIFICATION_TTL_MS,
  createEmailVerificationToken,
  consumeEmailVerificationToken,
  markEmailVerified,
  markEmailUnverified,
  invalidateEmailVerificationTokens,
} from "@/lib/email-verification";
export { recordAudit, listAuditLog, sanitizeAuditDetails } from "@/lib/audit";
export {
  recordEmailLog,
  listEmailLogs,
  createDbEmailLogSink,
  sanitizeEmailError,
  type EmailLogRecord,
  type EmailLogSink,
} from "@/lib/email-log";
export {
  enforceAuthRateLimit,
  checkAuthRateLimit,
  clearAuthRateLimits,
  AUTH_RATE_LIMITS,
} from "./rate-limit";
export { authConfig, getClientIp, RateLimitedSigninError } from "./config";
