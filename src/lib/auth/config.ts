/**
 * Configuração completa do Auth.js v5 (Credentials + JWT).
 * Cookie de sessão: httpOnly, SameSite=Lax, Secure quando APP_URL é https ou
 * em produção sem URL definido (defaults do Auth.js; ver cookies.ts).
 */
import type { NextAuthConfig } from "next-auth";
import { CredentialsSignin } from "next-auth";
import Credentials from "next-auth/providers/credentials";
import type { UserRole } from "@/lib/types";
import { RateLimitError } from "@/lib/backend/errors";
import { recordAudit } from "@/lib/audit";
import { getClientIpFromHeaders } from "@/lib/client-ip";
import { getAuthService } from "./service";
import { secureCookiesFromEnv } from "./cookies";

/** Erro de rate limit no login (Auth.js expõe code=rate_limited no URL). */
export class RateLimitedSigninError extends CredentialsSignin {
  code = "rate_limited";
}

const SIGN_IN_PAGE = "/auth/login";

type AuthJwtFields = {
  role?: UserRole;
  tv?: number;
  /** `user_sessions.id` (sessão rastreada). Ausente em JWTs anteriores à v10.7. */
  sid?: string;
};

/**
 * IP do cliente a partir dos headers: `X-Real-IP` (definido pelo NPM) ou o
 * último salto válido de `X-Forwarded-For`; nunca o primeiro valor do XFF.
 */
export function getClientIp(headers: Headers): string {
  return getClientIpFromHeaders(headers);
}

export const authConfig: NextAuthConfig = {
  secret: process.env.AUTH_SECRET,
  trustHost: true,
  useSecureCookies: secureCookiesFromEnv(),
  session: {
    strategy: "jwt",
    // 7 dias; token_version invalida antes se a conta mudar.
    maxAge: 7 * 24 * 60 * 60,
  },
  pages: {
    signIn: SIGN_IN_PAGE,
  },
  providers: [
    Credentials({
      id: "credentials",
      name: "Credenciais",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials, request) {
        const email = typeof credentials?.email === "string" ? credentials.email : "";
        const password = typeof credentials?.password === "string" ? credentials.password : "";
        if (!email || !password) return null;

        const headers = request instanceof Request ? request.headers : undefined;
        const ip = headers ? getClientIp(headers) : "unknown";
        const userAgent = headers?.get("user-agent") ?? "unknown";

        try {
          const user = await getAuthService().verifyCredentials({ email, password, ip, userAgent });
          if (!user) return null;
          // Variável evita excess-property check no tipo User.
          const authUser = {
            id: user.id,
            email: user.email,
            name: user.fullName,
            role: user.role,
            tokenVersion: user.tokenVersion,
            sessionId: user.sessionId ?? undefined,
          };
          return authUser;
        } catch (error) {
          if (error instanceof RateLimitError) {
            await recordAudit(undefined, {
              actor: null,
              anonymousEmail: email,
              action: "auth.login.failed",
              entityType: "user",
              details: { reason: "rate_limited" },
              ip,
              userAgent,
            });
            throw new RateLimitedSigninError();
          }
          console.error("[auth] erro ao autenticar:", error instanceof Error ? error.message : error);
          throw error;
        }
      },
    }),
  ],
  callbacks: {
    async jwt({ token, user }) {
      const jwt = token as typeof token & AuthJwtFields;
      if (user) {
        const u = user as typeof user & { role?: UserRole; tokenVersion?: number; sessionId?: string };
        if (!u.id) return null;
        jwt.sub = u.id;
        jwt.role = u.role ?? "worker";
        jwt.tv = u.tokenVersion ?? 0;
        if (u.sessionId) jwt.sid = u.sessionId;
        jwt.name = u.name ?? null;
        jwt.email = u.email ?? null;
        return jwt;
      }

      // Acesso subsequente: revalida na BD (disabled, role atual, token_version
      // e sessão em `user_sessions`). JWTs legados sem `sid` são adotados.
      if (!jwt.sub || typeof jwt.tv !== "number") return null;
      try {
        const raw = jwt as typeof jwt & { jti?: string; iat?: number };
        const tokenExpiresAt = typeof jwt.exp === "number" ? new Date(jwt.exp * 1000) : undefined;
        const tokenIssuedAt = typeof raw.iat === "number" ? new Date(raw.iat * 1000) : undefined;
        const current = await getAuthService().validateSession({
          userId: jwt.sub,
          tokenVersion: jwt.tv,
          sessionId: typeof jwt.sid === "string" ? jwt.sid : null,
          tokenExpiresAt,
          tokenJti: typeof raw.jti === "string" ? raw.jti : null,
          tokenIssuedAt,
        });
        if (!current) return null;
        jwt.role = current.role;
        jwt.tv = current.tokenVersion;
        jwt.name = current.fullName;
        jwt.email = current.email;
        if (current.sessionId) jwt.sid = current.sessionId;
        return jwt;
      } catch (error) {
        console.error("[auth] Falha ao validar sessão:", error instanceof Error ? error.message : error);
        return null;
      }
    },
    async session({ session, token }) {
      const jwt = token as typeof token & AuthJwtFields;
      if (session.user) {
        const u = session.user as typeof session.user & { id?: string; role?: UserRole };
        u.id = jwt.sub ?? "";
        u.role = jwt.role ?? "worker";
        if (jwt.name) session.user.name = jwt.name;
        if (jwt.email) session.user.email = jwt.email;
      }
      return session;
    },
  },
  events: {
    async signOut(message) {
      // Logout: revoga a sessão atual (se o JWT a tiver) e audita.
      try {
        if ("token" in message && message.token) {
          const token = message.token as { sub?: string; sid?: string; jti?: string; iat?: number; exp?: number };
          if (token.sub) {
            await getAuthService().endSession({
              userId: token.sub,
              sessionId: typeof token.sid === "string" ? token.sid : null,
              tokenJti: typeof token.jti === "string" ? token.jti : null,
              tokenIssuedAt: typeof token.iat === "number" ? new Date(token.iat * 1000) : undefined,
              tokenExpiresAt: typeof token.exp === "number" ? new Date(token.exp * 1000) : undefined,
            });
          }
        }
      } catch (error) {
        console.error("[auth] falha no logout:", error instanceof Error ? error.message : error);
      }
    },
  },
};
