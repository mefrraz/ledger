import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { checkRateLimit } from "@/lib/rate-limit";
import { isLocalMode } from "@/lib/config";
import { getAuthService } from "@/lib/auth/service";
import { getClientIp } from "@/lib/auth/config";
import { toHttpError } from "@/lib/backend/http";
import { ValidationError } from "@/lib/backend/errors";
import { passwordPolicyError } from "@/lib/password-policy";

export async function POST(request: Request) {
  if (isLocalMode()) return localSetPassword(request);

  // Modo cloud (legado): Supabase.
  const ip = request.headers.get("x-forwarded-for") || "unknown";
  const rl = checkRateLimit(`set-password:${ip}`, 5, 60_000);
  if (!rl.allowed) {
    return NextResponse.json({ error: "Demasiadas tentativas. Tente novamente mais tarde." }, { status: 429 });
  }

  try {
    const body = await request.json();
    const { token, password } = body;
    if (!token || !password) return NextResponse.json({ error: "Token e password são obrigatórios." }, { status: 400 });
    const policyError = passwordPolicyError(password);
    if (policyError) return NextResponse.json({ error: policyError }, { status: 400 });

    const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const { data: invite, error: inviteError } = await supabase
      .from("invite_tokens")
      .select("*")
      .eq("token", token)
      .is("used_at", null)
      .single();
    if (inviteError || !invite) return NextResponse.json({ error: "Token inválido ou já utilizado." }, { status: 400 });
    if (new Date(invite.expires_at) < new Date()) {
      return NextResponse.json({ error: "Este convite expirou. Contacte o administrador." }, { status: 400 });
    }

    const { data: userData, error: userError } = await supabase.auth.admin.listUsers();
    if (userError) return NextResponse.json({ error: "Erro ao procurar utilizador." }, { status: 500 });
    const targetUser = userData.users.find((u: { email?: string }) => u.email === invite.email);
    if (!targetUser) return NextResponse.json({ error: "Utilizador não encontrado." }, { status: 400 });

    const { error: updateError } = await supabase.auth.admin.updateUserById(targetUser.id, { password });
    if (updateError) return NextResponse.json({ error: updateError.message }, { status: 400 });

    await supabase.from("invite_tokens").update({ used_at: new Date().toISOString() }).eq("id", invite.id);
    await supabase.from("profiles").update({ onboarded: true }).eq("id", targetUser.id);
    return NextResponse.json({ success: true, email: invite.email });
  } catch (err: unknown) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erro interno." }, { status: 500 });
  }
}

async function localSetPassword(request: Request): Promise<NextResponse> {
  try {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    if (typeof body.token !== "string" || typeof body.password !== "string") {
      throw new ValidationError("Token e password são obrigatórios.");
    }
    const result = await getAuthService().consumeInviteToken({
      token: body.token,
      password: body.password,
      ip: getClientIp(request.headers),
    });
    return NextResponse.json({ success: true, email: result.email, userId: result.userId });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}
