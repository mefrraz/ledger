/**
 * Healthcheck (sem autenticação). Usado pelo Docker/compose e monitorização.
 * GET /api/health
 * 200 {status:"ok", backend:"local", db:"ok", email:"configured"|"disabled"}
 * 503 se a configuração/BD falhar. Nunca expõe segredos.
 *
 * v10.12 (modo local): acrescenta `checks` (db/email/cron) e `cron` com o
 * estado da última execução agendada (`last_run_at`, `last_run_status`,
 * `last_run_mode`, `consecutive_failures`, `stale`, `state`). Os campos
 * anteriores mantêm-se; uma falha do cron não torna o contentor unhealthy
 * (o estado fica visível em `checks.cron`/`cron.state`). Nunca expõe detalhes
 * de erro, destinatários, credenciais ou segredos.
 */
import { NextResponse } from "next/server";
import { getConfig, isEmailConfigured } from "@/lib/config";
import { getDb, pingDatabase } from "@/lib/db";
import { resolveEmailTransport } from "@/lib/config";
import { getHealthCronView, type HealthCronView } from "@/lib/monitoring";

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
    let cron: HealthCronView = {
      enabled: true,
      last_run_at: null,
      last_run_status: null,
      last_run_mode: null,
      consecutive_failures: 0,
      stale: false,
      state: "unknown",
    };
    try {
      cron = await getHealthCronView(getDb(), config);
    } catch (cronError) {
      // Não intrusivo: a BD respondeu; o estado do cron fica "unknown".
      console.error(
        "[health] estado do cron indisponível:",
        cronError instanceof Error ? cronError.message : "erro"
      );
    }
    return NextResponse.json(
      {
        status: "ok",
        backend,
        db: "ok",
        email,
        emailTransport,
        checks: {
          db: "ok",
          email,
          cron: cron.state,
        },
        cron,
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
