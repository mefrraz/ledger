import { NextResponse } from "next/server";
import { isLocalMode } from "@/lib/config";
import { requireUser } from "@/lib/auth/session";
import { getBackend } from "@/lib/backend";
import { toHttpError } from "@/lib/backend/http";
import { ValidationError } from "@/lib/backend/errors";
import { createClient } from "@/lib/supabase/server";

export async function POST(request: Request) {
  if (isLocalMode()) return localUpdateProfile(request);

  // Modo cloud (legado): Supabase.
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Não autenticado." }, { status: 401 });
  const { userId, full_name } = await request.json();
  if (user.id !== userId) {
    const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single();
    if (!profile || (profile.role !== "admin" && profile.role !== "hr")) {
      return NextResponse.json({ error: "Não autorizado." }, { status: 403 });
    }
  }
  const { error } = await supabase.from("profiles").update({ full_name }).eq("id", userId);
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ success: true });
}

async function localUpdateProfile(request: Request): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const body = (await request.json().catch(() => ({}))) as { userId?: unknown; full_name?: unknown };
    const userId = typeof body.userId === "string" ? body.userId : user.id;
    if (typeof body.full_name !== "string") throw new ValidationError("Campo full_name obrigatório.");
    await getBackend().updateProfile(
      { kind: "user", userId: user.id, role: user.role, email: user.email, fullName: user.fullName },
      userId,
      { full_name: body.full_name }
    );
    return NextResponse.json({ success: true });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}
