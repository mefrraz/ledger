import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { createClient as createServerClient } from "@/lib/supabase/server";
import crypto from "crypto";
import nodemailer from "nodemailer";
import { isLocalMode } from "@/lib/config";
import { requireUser } from "@/lib/auth/session";
import { getAuthService } from "@/lib/auth/service";
import { getEmailService } from "@/lib/email";
import { toHttpError } from "@/lib/backend/http";
import { isAdminRole } from "@/lib/backend/authz";
import { ForbiddenError, ValidationError } from "@/lib/backend/errors";

const APP_NAME = process.env.NEXT_PUBLIC_APP_NAME || "EQX Folha de Serviço";
const APP_URL = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
const emailAccent = process.env.NEXT_PUBLIC_EMAIL_ACCENT || process.env.NEXT_PUBLIC_BRAND_PRIMARY || "#F1C411";
const emailButtonText = process.env.NEXT_PUBLIC_EMAIL_BUTTON_TEXT || "#1a1a1a";

function emailLogoUrl(appUrl: string): string {
  const configured = process.env.NEXT_PUBLIC_LOGO_URL || "/brand/eqx-logo.svg";
  if (/^https?:\/\//i.test(configured)) return configured;
  return `${appUrl.replace(/\/$/, "")}${configured.startsWith("/") ? "" : "/"}${configured}`;
}

const LOGO_URL = emailLogoUrl(APP_URL);

export async function POST(request: Request) {
  if (isLocalMode()) return localResendInvite(request);

  // Modo cloud (legado): Supabase.
  try {
    const serverClient = await createServerClient();
    const { data: { user } } = await serverClient.auth.getUser();
    if (!user) return NextResponse.json({ error: "Não autenticado." }, { status: 401 });

    const { data: profile } = await serverClient.from("profiles").select("role").eq("id", user.id).single();
    if (!profile || (profile.role !== "admin" && profile.role !== "hr")) {
      return NextResponse.json({ error: "Apenas administradores." }, { status: 403 });
    }

    const { userId } = await request.json();
    if (!userId) return NextResponse.json({ error: "userId obrigatório." }, { status: 400 });

    const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const { data: targetProfile } = await supabase.from("profiles").select("full_name, email").eq("id", userId).single();
    if (!targetProfile || !targetProfile.email) {
      return NextResponse.json({ error: "Utilizador não encontrado." }, { status: 404 });
    }

    const { data: onboarded } = await supabase.from("profiles").select("onboarded").eq("id", userId).single();
    if (onboarded?.onboarded) {
      return NextResponse.json({ error: "Utilizador já ativou a conta." }, { status: 400 });
    }

    const inviteToken = crypto.randomBytes(32).toString("hex");
    const { error: tokenError } = await supabase.from("invite_tokens").insert({
      email: targetProfile.email, full_name: targetProfile.full_name, token: inviteToken, created_by: user.id,
    });
    if (tokenError) return NextResponse.json({ error: tokenError.message }, { status: 500 });

    const gmailUser = process.env.GMAIL_USER;
    const gmailPass = process.env.GMAIL_APP_PASSWORD;
    if (gmailUser && gmailPass) {
      const transporter = nodemailer.createTransport({ service: "gmail", auth: { user: gmailUser, pass: gmailPass } });
      const setPasswordUrl = `${APP_URL}/auth/set-password?token=${inviteToken}`;
      await transporter.sendMail({
        from: gmailUser,
        to: targetProfile.email,
        subject: `${APP_NAME} — Convite para a plataforma (reenvio)`,
        html: inviteEmailTemplate(targetProfile.full_name, setPasswordUrl),
      });
    }

    return NextResponse.json({ success: true, message: "Convite reenviado." });
  } catch (err: unknown) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erro interno." }, { status: 500 });
  }
}

async function localResendInvite(request: Request): Promise<NextResponse> {
  try {
    const user = await requireUser();
    if (!isAdminRole(user.role)) throw new ForbiddenError("Apenas administradores.");
    const actor = { kind: "user" as const, userId: user.id, role: user.role, email: user.email, fullName: user.fullName };

    const body = (await request.json().catch(() => ({}))) as { userId?: unknown };
    if (typeof body.userId !== "string" || !body.userId) throw new ValidationError("userId obrigatório.");

    const result = await getAuthService().resendInvite(actor, body.userId);
    let emailSent = false;
    try {
      const mail = await getEmailService().sendResendInvite({
        to: result.user.email,
        fullName: result.profile.full_name,
        token: result.token,
      }, { actor, context: { source: "resend-invite", kind: "resend_invite", user_id: result.user.id } });
      emailSent = mail.sent;
    } catch (mailError) {
      console.error("[resend-invite] email error:", mailError instanceof Error ? mailError.message : mailError);
    }

    return NextResponse.json({
      success: true,
      message: emailSent ? "Convite reenviado." : "Convite reemitido. O envio de email não está configurado.",
    });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}

function inviteEmailTemplate(fullName: string, link: string) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:0;font-family:Arial,sans-serif;background:#F7F7F7">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#F7F7F7;padding:20px 0">
<tr><td align="center">
<table width="500" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.06)">
  <tr><td style="background:#fff;padding:24px 30px 16px;text-align:center;border-bottom:3px solid ${emailAccent}">
    <img src="${LOGO_URL}" alt="${APP_NAME}" style="height:36px;max-width:180px" />
  </td></tr>
  <tr><td style="padding:30px">
    <h2 style="margin:0 0 10px;color:#1a1a1a;font-size:18px">Bem-vindo, ${fullName}</h2>
    <p style="margin:0 0 15px;color:#54595F;font-size:14px;line-height:1.6">
      O administrador reenviou o seu convite para a plataforma ${APP_NAME}.<br><br>
      Clique no botão abaixo para definir a sua palavra-passe:
    </p>
    <div style="text-align:center;margin:20px 0">
      <a href="${link}" style="display:inline-block;background:${emailAccent};color:${emailButtonText};padding:12px 32px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:14px">Definir palavra-passe</a>
    </div>
    <p style="margin:0;color:#888;font-size:12px">
      Ou copie este link:<br><a href="${link}" style="color:${emailAccent}">${link}</a>
    </p>
  </td></tr>
  <tr><td style="background:#F7F7F7;padding:15px 30px;border-top:1px solid #eee">
    <p style="margin:0;color:#aaa;font-size:11px;font-style:italic">Este link expira em 7 dias.</p>
  </td></tr>
</table>
</td></tr></table></body></html>`;
}
