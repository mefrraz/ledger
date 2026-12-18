/**
 * POST /api/auth/change-password
 * Utilizador autenticado altera a própria password (exige a atual).
 * Corpo: { currentPassword, newPassword }
 * Resposta: 200 { success: true }
 */
import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/session";
import { getAuthService } from "@/lib/auth/service";
import { toHttpError } from "@/lib/backend/http";
import { ValidationError } from "@/lib/backend/errors";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const user = await requireUser();
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      throw new ValidationError("JSON inválido.");
    }

    await getAuthService().changeOwnPassword({
      userId: user.id,
      currentPassword: typeof body.currentPassword === "string" ? body.currentPassword : "",
      newPassword: typeof body.newPassword === "string" ? body.newPassword : "",
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}
