/**
 * Healthcheck (sem autenticação). Usado pelo Docker/compose e monitorização.
 * GET /api/health
 * 200 {status:"ok", backend:"local", db:"ok", email:"configured"|"disabled"}
 * 503 se a configuração/BD falhar. Nunca expõe segredos.
 */
import { NextResponse } from "next/server";
import { getConfig, isEmailConfigured } from "@/lib/config";
import { pingDatabase } from "@/lib/db";
import { resolveEmailTransport } from "@/lib/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

export async function GET() {
  let backend: "local" | "supabase" | "unknown" = "unknown";
  try {
    const config = getConfig();
    backend = config.dataBackend;
    const emailTransport = resolveEmailTransport(config);
    const email = isEmailConfigured(config) ? "configured" : "disabled";

    if (config.dataBackend === "supabase") {
      // Modo cloud: a app existente usa Supabase diretamente; aqui só se
      // confirma que a configuração mínima está presente (sem chamadas externas).
      const supabaseConfigured = Boolean(
        process.env.NEXT_PUBLIC_SUPABASE_URL && process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
      );
      return NextResponse.json(
        {
          status: supabaseConfigured ? "ok" : "degraded",
          backend,
          db: "skipped",
          supabase: supabaseConfigured ? "configured" : "missing",
          email,
          emailTransport,
          timestamp: new Date().toISOString(),
        },
        { status: supabaseConfigured ? 200 : 503, headers: NO_STORE }
      );
    }

    await pingDatabase();
    return NextResponse.json(
      {
        status: "ok",
        backend,
        db: "ok",
        email,
        emailTransport,
        timestamp: new Date().toISOString(),
      },
      { status: 200, headers: NO_STORE }
    );
  } catch (error) {
    console.error("[health] erro:", error instanceof Error ? error.message : error);
    const message =
      error && typeof error === "object" && "issues" in error
        ? "Configuração inválida."
        : "Base de dados indisponível.";
    return NextResponse.json(
      {
        status: "error",
        backend,
        db: "error",
        error: message,
        timestamp: new Date().toISOString(),
      },
      { status: 503, headers: NO_STORE }
    );
  }
}
