import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { isLocalMode } from "@/lib/config";
import { getBackend } from "@/lib/backend";
import { toHttpError } from "@/lib/backend/http";

export async function POST(request: Request) {
  if (isLocalMode()) return localCheckInvite(request);

  // Modo cloud (legado): Supabase.
  const { code } = await request.json();
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !anonKey) {
    const expected = process.env.INVITE_CODE;
    if (!expected) return NextResponse.json({ valid: false, disabled: true });
    return NextResponse.json({ valid: typeof code === "string" && code.trim() === expected });
  }

  const supabase = createClient(supabaseUrl, anonKey);
  const normalized = (code || "").trim().toUpperCase();

  const { data, error } = await supabase
    .from("invites")
    .select("id, code, expires_at, used_at, role, requires_approval, project_ids")
    .eq("code", normalized)
    .maybeSingle();

  if (error || !data) {
    return NextResponse.json({ valid: false });
  }
  if (data.used_at) {
    return NextResponse.json({ valid: false, reason: "used" });
  }
  if (data.expires_at && new Date(data.expires_at).getTime() < Date.now()) {
    return NextResponse.json({ valid: false, reason: "expired" });
  }
  return NextResponse.json({ valid: true, inviteId: data.id, role: data.role, requiresApproval: data.requires_approval, projectIds: data.project_ids || [] });
}

async function localCheckInvite(request: Request): Promise<NextResponse> {
  try {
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
