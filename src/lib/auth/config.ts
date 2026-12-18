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
};

/** IP do cliente a partir dos headers (atrás de proxy: x-forwarded-for). */
export function getClientIp(headers: Headers): string {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]?.trim() || "unknown";
  return headers.get("x-real-ip")?.trim() || "unknown";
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

        try {
          const user = await getAuthService().verifyCredentials({ email, password, ip });
          if (!user) return null;
          // Variável evita excess-property check no tipo User.
          const authUser = {
            id: user.id,
            email: user.email,
            name: user.fullName,
            role: user.role,
            tokenVersion: user.tokenVersion,
          };
          return authUser;
        } catch (error) {
          if (error instanceof RateLimitError) throw new RateLimitedSigninError();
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
        const u = user as typeof user & { role?: UserRole; tokenVersion?: number };
        if (!u.id) return null;
        jwt.sub = u.id;
        jwt.role = u.role ?? "worker";
        jwt.tv = u.tokenVersion ?? 0;
        jwt.name = u.name ?? null;
        jwt.email = u.email ?? null;
        return jwt;
      }

      // Acesso subsequente: revalida na BD (disabled, role atual e token_version).
      if (!jwt.sub || typeof jwt.tv !== "number") return null;
      try {
        const current = await getAuthService().validateSession({
          userId: jwt.sub,
          tokenVersion: jwt.tv,
        });
        if (!current) return null;
        jwt.role = current.role;
        jwt.tv = current.tokenVersion;
        jwt.name = current.fullName;
        jwt.email = current.email;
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
};
