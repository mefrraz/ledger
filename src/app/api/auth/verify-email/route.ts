/**
 * POST /api/auth/verify-email
 * Consome um token de verificação de email (uso único) e marca o email atual
 * da conta como verificado. Corpo: { token }.
 */
import { NextResponse } from "next/server";
import { getAuthService } from "@/lib/auth/service";
import { getClientIp } from "@/lib/auth/config";
import { toHttpError } from "@/lib/backend/http";
import { ValidationError } from "@/lib/backend/errors";
import { checkRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const ip = getClientIp(request.headers);
    const rl = checkRateLimit(`verify-email:${ip}`, 20, 60_000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Demasiadas tentativas. Tente novamente mais tarde.", code: "RATE_LIMITED" },
        { status: 429 }
      );
    }
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      throw new ValidationError("JSON inválido.");
    }
    const result = await getAuthService().verifyEmailWithToken({
      token: typeof body.token === "string" ? body.token : "",
      ip,
    });
    return NextResponse.json({
      success: true,
      email: result.email,
      userId: result.userId,
      verified_at: result.verifiedAt,
    });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}
