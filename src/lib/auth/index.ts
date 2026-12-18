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
  isPasswordHash,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
  PasswordPolicyError,
} from "./password";
export {
  generateOpaqueToken,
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
  enforceAuthRateLimit,
  checkAuthRateLimit,
  clearAuthRateLimits,
  AUTH_RATE_LIMITS,
} from "./rate-limit";
export { authConfig, getClientIp, RateLimitedSigninError } from "./config";
