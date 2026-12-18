/**
 * POST /api/auth/register
 * Registo com convite da BD ou INVITE_CODE (rota fina; regra no AuthService).
 * Corpo: { code, full_name, email, password }
 * Resposta: 201 { user, profile }
 */
import { NextResponse } from "next/server";
import { getAuthService } from "@/lib/auth/service";
import { getClientIp } from "@/lib/auth/config";
import { getDb } from "@/lib/db";
import { createEmailVerificationToken } from "@/lib/email-verification";
import { getEmailService } from "@/lib/email";
import { toHttpError } from "@/lib/backend/http";
import { ValidationError } from "@/lib/backend/errors";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      throw new ValidationError("JSON inválido.");
    }

    const result = await getAuthService().registerWithInvite({
      code: typeof body.code === "string" ? body.code : "",
      full_name: typeof body.full_name === "string" ? body.full_name : "",
      email: typeof body.email === "string" ? body.email : "",
      password: typeof body.password === "string" ? body.password : "",
      ip: getClientIp(request.headers),
    });

    // Conta criada com código de convite: o email ainda não foi confirmado.
    // Enviamos o link de verificação sem bloquear o registo se o envio falhar.
    try {
      const verification = await createEmailVerificationToken(getDb(), {
        userId: result.user.id,
        email: result.user.email,
      });
      await getEmailService().sendEmailVerification(
        {
          to: result.user.email,
          fullName: result.profile.full_name,
          token: verification.token,
        },
        {
          actor: null,
          context: { source: "register", kind: "email_verification", user_id: result.user.id },
        }
      );
    } catch (error) {
      console.error(
        "[auth] falha ao enviar verificação de email no registo:",
        error instanceof Error ? error.message : "erro"
      );
    }

    return NextResponse.json(result, { status: 201 });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}
