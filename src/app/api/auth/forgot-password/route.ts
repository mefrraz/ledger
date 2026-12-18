/**
 * POST /api/auth/forgot-password
 * Pede um link de recuperação. Resposta é sempre genérica (não revela contas).
 * Corpo: { email }
 * Resposta: 200 { requested: true }
 */
import { NextResponse } from "next/server";
import { getAuthService } from "@/lib/auth/service";
import { getClientIp } from "@/lib/auth/config";
import { getEmailService } from "@/lib/email";
import { toHttpError } from "@/lib/backend/http";

export const runtime = "nodejs";

const GENERIC_RESPONSE = { requested: true as const };

export async function POST(request: Request) {
  try {
    let body: Record<string, unknown> = {};
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      // Corpo inválido: resposta genérica (não revelar detalhes).
      return NextResponse.json(GENERIC_RESPONSE, { status: 200 });
    }

    const email = typeof body.email === "string" ? body.email : "";
    const result = await getAuthService().requestPasswordReset({
      email,
      ip: getClientIp(request.headers),
    });

    if (result.token && result.user) {
      try {
        await getEmailService().sendPasswordReset({
          to: result.user.email,
          fullName: result.user.fullName,
          token: result.token,
        }, {
          actor: null,
          context: { source: "forgot-password", kind: "password_reset", user_id: result.user.id },
        });
      } catch (error) {
        // Falha de envio não muda a resposta genérica; nunca expor o token.
        console.error("[auth] erro ao enviar email de recuperação:", error instanceof Error ? error.message : error);
      }
    }

    return NextResponse.json(GENERIC_RESPONSE, { status: 200 });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}
