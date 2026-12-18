import { NextResponse } from "next/server";
import nodemailer from "nodemailer";
import { createClient as createServerClient } from "@/lib/supabase/server";
import { addDays, format, startOfWeek } from "date-fns";
import { isLocalMode } from "@/lib/config";
import { requireUser } from "@/lib/auth/session";
import { getBackend } from "@/lib/backend";
import { getEmailService } from "@/lib/email";
import { toHttpError } from "@/lib/backend/http";
import { isAdminRole } from "@/lib/backend/authz";
import { ForbiddenError, ValidationError } from "@/lib/backend/errors";

function formatHours(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

function minutesBetween(start: string | null, end: string | null): number {
  if (!start || !end) return 0;
  const [sh, sm] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  if ([sh, sm, eh, em].some((n) => Number.isNaN(n))) return 0;
  return Math.max(0, eh * 60 + em - (sh * 60 + sm));
}

export async function POST(request: Request) {
  if (isLocalMode()) return localSend(request);

  // Modo cloud (legado): Supabase + Gmail.
  const serverClient = await createServerClient();
  const { data: { user } } = await serverClient.auth.getUser();
  if (!user) return NextResponse.json({ error: "Não autenticado." }, { status: 401 });
  const { data: profile } = await serverClient.from("profiles").select("role").eq("id", user.id).single();
  if (!profile || (profile.role !== "admin" && profile.role !== "hr")) {
    return NextResponse.json({ error: "Apenas administradores." }, { status: 403 });
  }

  const gmailUser = process.env.GMAIL_USER;
  const gmailPass = process.env.GMAIL_APP_PASSWORD;
  const emailFrom = process.env.EMAIL_FROM || gmailUser;
  const emailAccent = process.env.NEXT_PUBLIC_EMAIL_ACCENT || process.env.NEXT_PUBLIC_BRAND_PRIMARY || "#F1C411";
  const emailButtonText = process.env.NEXT_PUBLIC_EMAIL_BUTTON_TEXT || "#1a1a1a";
  if (!gmailUser || !gmailPass) {
    return NextResponse.json({ error: "GMAIL_USER ou GMAIL_APP_PASSWORD nao configurados." }, { status: 500 });
  }

  const { workerIds, subject, body } = await request.json();
  if (!workerIds?.length || !subject || !body) {
    return NextResponse.json({ error: "workerIds, subject e body obrigatorios." }, { status: 400 });
  }

  const { createClient } = await import("@supabase/supabase-js");
  const supabase = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
  const { data: profiles } = await supabase.from("profiles").select("id, full_name, email").in("id", workerIds);
  if (!profiles?.length) {
    return NextResponse.json({ error: "Nenhum trabalhador encontrado." }, { status: 404 });
  }

  const transporter = nodemailer.createTransport({ service: "gmail", auth: { user: gmailUser, pass: gmailPass } });
  const appUrl = process.env.APP_URL || process.env.NEXT_PUBLIC_APP_URL || "http://localhost:3000";
  const logoUrl = process.env.NEXT_PUBLIC_LOGO_URL || `${appUrl}/logo.png`;
  const now = new Date();
  const mon = new Date(now);
  mon.setDate(now.getDate() - ((now.getDay() + 6) % 7));
  const sat = new Date(mon);
  sat.setDate(mon.getDate() + 5);

  const replaceVars = (text: string, w: { full_name: string; email: string | null }) =>
    text
      .replace(/{name}/g, w.full_name)
      .replace(/{email}/g, w.email || "")
      .replace(/{week_start}/g, mon.toLocaleDateString("pt"))
      .replace(/{week_end}/g, sat.toLocaleDateString("pt"))
      .replace(/{total_hours}/g, "—")
      .replace(/{sheets_count}/g, "—")
      .replace(/{obra_atual}/g, "—");

  let sent = 0;
  let failed = 0;
  for (const w of profiles) {
    try {
      const htmlBody = body
        .split("\n")
        .map((line: string) => `<p style="margin:0 0 8px">${line || "&nbsp;"}</p>`)
        .join("");
      await transporter.sendMail({
        from: `${process.env.NEXT_PUBLIC_APP_NAME || "Ledger"} <${emailFrom}>`,
        to: w.email,
        subject: replaceVars(subject, w),
        html: `<!DOCTYPE html><html><head><meta charset="utf-8"></head><body style="margin:0;padding:0;font-family:Arial,sans-serif;background:#F7F7F7">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#F7F7F7;padding:20px 0">
<tr><td align="center">
<table width="500" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.06)">
  <tr><td style="background:#fff;padding:24px 30px 16px;text-align:center;border-bottom:3px solid ${emailAccent}">
    <img src="${logoUrl}" alt="logo" style="height:36px" />
  </td></tr>
  <tr><td style="padding:30px">
    <h2 style="margin:0 0 15px;color:#1a1a1a;font-size:18px">${replaceVars(subject, w)}</h2>
    ${replaceVars(htmlBody, w)}
  </td></tr>
  <tr><td style="background:#F7F7F7;padding:15px 30px;border-top:1px solid #eee">
    <p style="margin:0;color:#aaa;font-size:11px;font-style:italic">Enviado automaticamente pela plataforma ${process.env.NEXT_PUBLIC_APP_NAME || "Ledger"}.</p>
  </td></tr>
</table>
</td></tr></table></body></html>`,
      });
      sent++;
    } catch (err: unknown) {
      console.error("[send-emails] error:", err instanceof Error ? err.message : err);
      failed++;
    }
  }
  return NextResponse.json({ sent, failed });
}

async function localSend(request: Request): Promise<NextResponse> {
  try {
    const user = await requireUser();
    if (!isAdminRole(user.role)) throw new ForbiddenError("Apenas administradores.");
    const actor = { kind: "user" as const, userId: user.id, role: user.role, email: user.email, fullName: user.fullName };

    const parsed = (await request.json().catch(() => ({}))) as {
      workerIds?: unknown;
      subject?: unknown;
      body?: unknown;
    };
    const workerIds = Array.isArray(parsed.workerIds) ? parsed.workerIds.filter((v): v is string => typeof v === "string") : [];
    const subject = typeof parsed.subject === "string" ? parsed.subject.trim() : "";
    const bodyText = typeof parsed.body === "string" ? parsed.body : "";
    if (workerIds.length === 0 || !subject || !bodyText.trim()) {
      throw new ValidationError("workerIds, subject e body obrigatórios.");
    }

    const mail = getEmailService();
    if (!mail.configured) {
      return NextResponse.json({ error: "Transporte de email não configurado.", code: "EMAIL_NOT_CONFIGURED" }, { status: 503 });
    }

    const backend = getBackend();
    const ids = new Set(workerIds);
    const allWorkers = await backend.listProfiles(actor, { role: "worker", orderBy: "full_name", orderDir: "asc" });
    const workers = allWorkers.filter((w) => ids.has(w.id));
    if (workers.length === 0) {
      return NextResponse.json({ error: "Nenhum trabalhador encontrado." }, { status: 404 });
    }

    const mon = startOfWeek(new Date(), { weekStartsOn: 1 });
    const sat = addDays(mon, 5);
    const monday = format(mon, "yyyy-MM-dd");
    const [weekSheets, assignments] = await Promise.all([
      backend.listWorkSheets(actor, { week_start: monday, include_entries: true, include_project: true, limit: 2000 }),
      backend.listWorkerProjects(actor, { include_project: true }),
    ]);

    const obraByWorker = new Map<string, string>();
    for (const a of assignments) {
      if (a.project?.name && !obraByWorker.has(a.worker_id)) obraByWorker.set(a.worker_id, a.project.name);
    }

    let sent = 0;
    let failed = 0;
    for (const w of workers) {
      if (!w.email) {
        failed++;
        continue;
      }
      const workerSheets = weekSheets.filter((s) => s.worker_id === w.id);
      const totalMins = workerSheets.reduce(
        (sum, s) => sum + (s.work_entries ?? []).reduce((acc, e) => acc + minutesBetween(e.start_time, e.end_time), 0),
        0
      );
      const obraAtual = obraByWorker.get(w.id) || workerSheets[0]?.project?.name || "-";
      try {
        const result = await mail.sendCustom({
          to: w.email,
          subject,
          bodyText,
          vars: {
            name: w.full_name,
            email: w.email,
            week_start: format(mon, "dd/MM/yyyy"),
            week_end: format(sat, "dd/MM/yyyy"),
            total_hours: formatHours(totalMins),
            sheets_count: String(workerSheets.length),
            obra_atual: obraAtual,
          },
        }, {
          actor,
          context: { source: "composer", kind: "custom", worker_id: w.id },
        });
        if (result.sent) sent++;
        else failed++;
      } catch (error) {
        console.error("[send-emails] error:", error instanceof Error ? error.message : error);
        failed++;
      }
    }
    return NextResponse.json({ sent, failed });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}
