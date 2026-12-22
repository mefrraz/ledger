/**
 * POST /api/auth/reset-password
 * Define nova password a partir de um token de recuperação.
 * Corpo: { token, password }
 * Resposta: 200 { success: true, email, userId }
 */
import { NextResponse } from "next/server";
import { getAuthService } from "@/lib/auth/service";
import { getClientIp } from "@/lib/auth/config";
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

    const result = await getAuthService().resetPasswordWithToken({
      token: typeof body.token === "string" ? body.token : "",
      password: typeof body.password === "string" ? body.password : "",
      ip: getClientIp(request.headers),
    });

    return NextResponse.json({ success: true, email: result.email, userId: result.userId });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}
