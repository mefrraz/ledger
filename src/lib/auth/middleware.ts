/**
 * Middleware local (edge-safe): lê o JWT do Auth.js e protege /hr e /worker.
 * A validação de token_version/disabled/role é feita no Node (helpers de
 * sessão e callback jwt); aqui só se verifica a presença/role do token para
 * redirecionar. Rotas /api/* fazem a sua própria autorização.
 */
import { NextResponse, type NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";
import type { UserRole } from "@/lib/types";
import { secureCookiesFromEnv } from "./cookies";

function isAdminRole(role: string | undefined): boolean {
  return role === "admin" || role === "hr";
}

function loginRedirect(request: NextRequest): NextResponse {
  const url = request.nextUrl.clone();
  const callbackUrl = `${url.pathname}${url.search}`;
  url.pathname = "/auth/login";
  url.search = "";
  url.searchParams.set("callbackUrl", callbackUrl);
  return NextResponse.redirect(url);
}

function isPublicPath(pathname: string): boolean {
  if (
    pathname.startsWith("/api/") ||
    pathname.startsWith("/_next/") ||
    pathname.startsWith("/auth/") ||
    pathname === "/favicon.ico" ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/sw.js" ||
    pathname.startsWith("/icons/") ||
    pathname.startsWith("/ledger-") ||
    /\.(?:svg|png|jpg|jpeg|gif|webp|ico|txt|xml|json)$/.test(pathname)
  ) {
    return true;
  }
  return false;
}

export async function localMiddleware(request: NextRequest): Promise<NextResponse> {
  const { pathname } = request.nextUrl;
  if (isPublicPath(pathname)) return NextResponse.next();

  const secret = process.env.AUTH_SECRET;
  if (!secret) {
    // Sem segredo não há sessão válida; protege as áreas privadas.
    if (pathname === "/") {
      const url = request.nextUrl.clone();
      url.pathname = "/auth/login";
      url.search = "";
      return NextResponse.redirect(url);
    }
    return loginRedirect(request);
  }

  const configuredSecure = secureCookiesFromEnv();
  const secureCookie = configuredSecure ?? request.nextUrl.protocol === "https:";
  let token: Awaited<ReturnType<typeof getToken>> = null;
  try {
    token = await getToken({ req: request, secret, secureCookie });
  } catch (error) {
    console.error("[middleware] token inválido:", error instanceof Error ? error.message : error);
    token = null;
  }
  const role = (token as { role?: UserRole } | null)?.role;
  const isLoggedIn = Boolean(token?.sub && role);

  if (pathname === "/") {
    const url = request.nextUrl.clone();
    if (!isLoggedIn) {
      url.pathname = "/auth/login";
    } else {
      url.pathname = isAdminRole(role) ? "/hr" : "/worker/dashboard";
    }
    url.search = "";
    return NextResponse.redirect(url);
  }

  if (pathname.startsWith("/worker")) {
    if (!isLoggedIn) return loginRedirect(request);
    return NextResponse.next();
  }

  if (pathname.startsWith("/hr")) {
    if (!isLoggedIn) return loginRedirect(request);
    if (!isAdminRole(role)) {
      const url = request.nextUrl.clone();
      url.pathname = "/worker/dashboard";
      url.search = "";
      return NextResponse.redirect(url);
    }
    return NextResponse.next();
  }

  return NextResponse.next();
}
