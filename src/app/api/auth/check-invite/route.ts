/**
 * POST /api/auth/check-invite
 * Valida um código de convite sem o consumir (BD ou INVITE_CODE).
 * Corpo: { code }
 * Resposta: { valid, inviteId?, role?, requiresApproval?, projectIds?, reason?, disabled? }
 */
import { NextResponse } from "next/server";
import { getBackend } from "@/lib/backend";
import { toHttpError } from "@/lib/backend/http";
import { checkRateLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "unknown";
    const rl = checkRateLimit(`check-invite:${ip}`, 30, 60_000);
    if (!rl.allowed) {
      return NextResponse.json(
        { error: "Demasiadas tentativas. Tente novamente mais tarde.", code: "RATE_LIMITED" },
        { status: 429, headers: { "Retry-After": String(Math.max(1, Math.ceil((rl.resetAt - Date.now()) / 1000))) } }
      );
    }

    const body = (await request.json().catch(() => ({}))) as { code?: unknown };
    const result = await getBackend().checkInvite(typeof body.code === "string" ? body.code : "");

    if (!result.valid) {
      return NextResponse.json({
        valid: false,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.disabled ? { disabled: true } : {}),
      });
    }

    return NextResponse.json({
      valid: true,
      ...(result.inviteId ? { inviteId: result.inviteId } : {}),
      role: result.role,
      requiresApproval: result.requiresApproval,
      projectIds: result.projectIds,
    });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}
