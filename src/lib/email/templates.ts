/**
 * Templates de email (HTML + texto simples), com marca white-label da config.
 * Identidade EQX Folha de Serviço por omissão. Nenhum segredo ou domínio fixo.
 * O logótipo é resolvido a partir de `branding.logoUrl` (por omissão, o asset
 * local `/brand/eqx-logo.svg` servido pela própria instalação).
 */
import type { AppConfig } from "@/lib/config";

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function absoluteUrl(config: AppConfig, url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith("/")) return `${config.appUrl}${url}`;
  return `${config.appUrl}/${url}`;
}

function logoUrl(config: AppConfig): string {
  return absoluteUrl(config, config.branding.logoUrl);
}

function linkUrl(config: AppConfig, path: string): string {
  return `${config.appUrl}${path.startsWith("/") ? path : `/${path}`}`;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export function renderLayout(
  config: AppConfig,
  options: { title: string; bodyHtml: string; footerHtml?: string; preheader?: string }
): string {
  const { appName, emailAccent: accent, emailButtonText, emailAccent } = config.branding;
  const logo = logoUrl(config);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:0;font-family:Arial,sans-serif;background:#F7F7F7">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#F7F7F7;padding:20px 0">
<tr><td align="center">
<table width="520" cellpadding="0" cellspacing="0" style="background:#fff;border-radius:14px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,0.06)">
  <tr><td style="background:#fff;padding:24px 30px 16px;text-align:center;border-bottom:3px solid ${escapeHtml(accent)}">
    <img src="${escapeHtml(logo)}" alt="${escapeHtml(appName)}" style="height:36px;max-width:180px" />
  </td></tr>
  <tr><td style="padding:30px">
    <h2 style="margin:0 0 12px;color:#1a1a1a;font-size:18px">${escapeHtml(options.title)}</h2>
    ${options.bodyHtml}
  </td></tr>
  <tr><td style="background:#F7F7F7;padding:15px 30px;border-top:1px solid #eee">
    <p style="margin:0;color:#aaa;font-size:11px;font-style:italic">${options.footerHtml || `Enviado automaticamente pela plataforma ${escapeHtml(appName)}.`}</p>
  </td></tr>
</table>
</td></tr></table></body></html>`;
}

export function buttonHtml(config: AppConfig, href: string, label: string): string {
  const { emailAccent, emailButtonText } = config.branding;
  return `<div style="text-align:center;margin:22px 0">
  <a href="${escapeHtml(href)}" style="display:inline-block;background:${escapeHtml(emailAccent)};color:${escapeHtml(emailButtonText)};padding:12px 32px;border-radius:8px;text-decoration:none;font-weight:bold;font-size:14px">${escapeHtml(label)}</a>
</div>`;
}

export function paragraph(html: string): string {
  return `<p style="margin:0 0 14px;color:#54595F;font-size:14px;line-height:1.6">${html}</p>`;
}

// ── Convites / onboarding ───────────────────────────────────────────────────

export function inviteEmail(
  config: AppConfig,
  input: { fullName: string; link: string; expiresInDays?: number }
): RenderedEmail {
  const appName = config.branding.appName;
  const days = input.expiresInDays ?? 7;
  const name = escapeHtml(input.fullName);
  const link = escapeHtml(input.link);
  const subject = `${appName} - Convite para a plataforma de folhas de serviço`;
  const html = renderLayout(config, {
    title: `Bem-vindo, ${input.fullName}`,
    bodyHtml: `${paragraph(
      `Foi criada uma conta para si na plataforma ${escapeHtml(appName)}.<br><br>Clique no botão abaixo para definir a sua palavra-passe e aceder à plataforma:`
    )}
    ${buttonHtml(config, input.link, "Definir palavra-passe")}
    ${paragraph(`Ou copie este link:<br><a href="${link}" style="color:${escapeHtml(config.branding.emailAccent)}">${link}</a>`)}`,
    footerHtml: `Este link expira em ${days} dias. Se não funcionar, contacte o administrador.`,
  });
  const text = `Bem-vindo, ${input.fullName}\n\nFoi criada uma conta para si na plataforma ${appName}.\nDefine a tua palavra-passe em: ${input.link}\n\nEste link expira em ${days} dias.`;
  return { subject, html, text };
}

export function resendInviteEmail(
  config: AppConfig,
  input: { fullName: string; link: string; expiresInDays?: number }
): RenderedEmail {
  const appName = config.branding.appName;
  const days = input.expiresInDays ?? 7;
  const link = escapeHtml(input.link);
  const subject = `${appName} - Convite reenviado`;
  const html = renderLayout(config, {
    title: `Bem-vindo, ${input.fullName}`,
    bodyHtml: `${paragraph(
      `O administrador reenviou o seu convite para a plataforma ${escapeHtml(appName)}.<br><br>Clique no botão abaixo para definir a sua palavra-passe:`
    )}
    ${buttonHtml(config, input.link, "Definir palavra-passe")}
    ${paragraph(`Ou copie este link:<br><a href="${link}" style="color:${escapeHtml(config.branding.emailAccent)}">${link}</a>`)}`,
    footerHtml: `Este link expira em ${days} dias.`,
  });
  const text = `Bem-vindo, ${input.fullName}\n\nO administrador reenviou o teu convite para ${appName}.\nDefine a tua palavra-passe em: ${input.link}\n\nEste link expira em ${days} dias.`;
  return { subject, html, text };
}

export function passwordResetEmail(
  config: AppConfig,
  input: { fullName: string; link: string; expiresInMinutes?: number }
): RenderedEmail {
  const appName = config.branding.appName;
  const minutes = input.expiresInMinutes ?? 60;
  const link = escapeHtml(input.link);
  const subject = `${appName} - Recuperação de palavra-passe`;
  const html = renderLayout(config, {
    title: "Recuperar palavra-passe",
    bodyHtml: `${paragraph(
      `Olá ${escapeHtml(input.fullName)},<br><br>Recebemos um pedido para redefinir a sua palavra-passe. Se não foi você, ignore este email.`
    )}
    ${buttonHtml(config, input.link, "Definir nova palavra-passe")}
    ${paragraph(`Ou copie este link:<br><a href="${link}" style="color:${escapeHtml(config.branding.emailAccent)}">${link}</a>`)}`,
    footerHtml: `Este link expira em ${minutes} minutos e só pode ser usado uma vez.`,
  });
  const text = `Olá ${input.fullName},\n\nRecebemos um pedido para redefinir a tua palavra-passe em ${appName}.\nLink: ${input.link}\n\nEste link expira em ${minutes} minutos e só pode ser usado uma vez.`;
  return { subject, html, text };
}

export function emailVerificationEmail(
  config: AppConfig,
  input: { fullName: string; link: string; expiresInHours?: number }
): RenderedEmail {
  const appName = config.branding.appName;
  const hours = input.expiresInHours ?? 24;
  const link = escapeHtml(input.link);
  const subject = `${appName} - Confirme o seu email`;
  const html = renderLayout(config, {
    title: "Confirme o seu email",
    bodyHtml: `${paragraph(
      `Olá ${escapeHtml(input.fullName)},<br><br>Recebemos um pedido para confirmar este endereço de email na plataforma ${escapeHtml(appName)}. Se não foi você, ignore este email.`
    )}
    ${buttonHtml(config, input.link, "Confirmar email")}
    ${paragraph(`Ou copie este link:<br><a href="${link}" style="color:${escapeHtml(config.branding.emailAccent)}">${link}</a>`)}`,
    footerHtml: `Este link expira em ${hours} horas e só pode ser usado uma vez.`,
  });
  const text = `Olá ${input.fullName},\n\nConfirme o seu email em ${appName}:\n${input.link}\n\nEste link expira em ${hours} horas e só pode ser usado uma vez.`;
  return { subject, html, text };
}

// ── Notificações (admin/RH) ─────────────────────────────────────────────────

export function notificationEmail(
  config: AppConfig,
  input: { message: string; link?: string }
): RenderedEmail {
  const appName = config.branding.appName;
  const link = input.link ?? linkUrl(config, "/hr/notifications");
  const subject = `${appName}: ${input.message}`;
  const html = renderLayout(config, {
    title: "Nova folha submetida",
    bodyHtml: `${paragraph(escapeHtml(input.message))}
    ${buttonHtml(config, link, "Ver notificações")}`,
    footerHtml: `Ver: ${escapeHtml(link)}`,
  });
  const text = `${input.message}\n\nVer: ${link}`;
  return { subject, html, text };
}

export function notificationDigestEmail(
  config: AppConfig,
  input: { notifications: { message: string; createdAt: Date | string | null }[]; link?: string }
): RenderedEmail {
  const appName = config.branding.appName;
  const link = input.link ?? linkUrl(config, "/hr/notifications");
  const count = input.notifications.length;
  const items = input.notifications
    .map((n) => {
      const when = n.createdAt ? new Date(n.createdAt).toLocaleString("pt-PT") : "";
      return `<li style="margin:0 0 6px">${escapeHtml(n.message)} <span style="color:#999;font-size:11px">(${escapeHtml(when)})</span></li>`;
    })
    .join("");
  const subject = `${appName} - ${count} notificação(ões) nova(s)`;
  const html = renderLayout(config, {
    title: "Resumo de atividade",
    bodyHtml: `${paragraph(`<strong>${count}</strong> nova(s) notificação(ões) desde o último resumo:<ul style="padding-left:18px;margin:10px 0">${items}</ul>`)}
    ${buttonHtml(config, link, "Ver notificações")}`,
    footerHtml: `Ver tudo: ${escapeHtml(link)}`,
  });
  const text = `${count} nova(s) notificação(ões) desde o último resumo:\n${input.notifications
    .map((n) => `- ${n.message}`)
    .join("\n")}\n\nVer: ${link}`;
  return { subject, html, text };
}

// ── Emails semanais a trabalhadores ─────────────────────────────────────────

export function weeklyReminderEmail(
  config: AppConfig,
  input: { fullName: string; weekStart?: string; link?: string }
): RenderedEmail {
  const appName = config.branding.appName;
  const link = input.link ?? linkUrl(config, "/worker/dashboard");
  const subject = `${appName} - Folha de serviço pendente`;
  const html = renderLayout(config, {
    title: `Olá ${input.fullName}`,
    bodyHtml: `${paragraph(
      `A folha de serviço da semana passada${input.weekStart ? ` (${escapeHtml(input.weekStart)})` : ""} ainda não foi submetida. Por favor, submeta a sua folha.`
    )}
    ${buttonHtml(config, link, "Abrir plataforma")}`,
    footerHtml: `Aceda: ${escapeHtml(link)}`,
  });
  const text = `Olá ${input.fullName},\n\nA folha de serviço da semana passada ainda não foi submetida. Por favor, submeta a sua folha.\n\nAceda: ${link}`;
  return { subject, html, text };
}

export function weeklyStatsEmail(
  config: AppConfig,
  input: { fullName: string; totalHours: string; sheetsCount: number; link?: string }
): RenderedEmail {
  const appName = config.branding.appName;
  const link = input.link ?? linkUrl(config, "/worker/dashboard");
  const subject = `${appName} - Resumo da semana`;
  const html = renderLayout(config, {
    title: `Olá ${input.fullName}`,
    bodyHtml: `${paragraph(
      `Resumo da semana passada:<br><br><strong>${escapeHtml(input.totalHours)}</strong> trabalhadas<br><strong>${input.sheetsCount}</strong> folha(s) submetida(s)<br><br>Veja o seu histórico: <a href="${escapeHtml(link)}" style="color:${escapeHtml(config.branding.emailAccent)}">${escapeHtml(link)}</a>`
    )}
    ${buttonHtml(config, link, "Ver histórico")}`,
    footerHtml: `Veja o seu histórico em: ${escapeHtml(link)}`,
  });
  const text = `Olá ${input.fullName},\n\nResumo da semana passada:\n${input.totalHours} trabalhadas\n${input.sheetsCount} folha(s) submetida(s)\n\nVeja o seu histórico: ${link}`;
  return { subject, html, text };
}

export function fridayReminderEmail(
  config: AppConfig,
  input: { fullName: string; link?: string }
): RenderedEmail {
  const appName = config.branding.appName;
  const link = input.link ?? linkUrl(config, "/worker/dashboard");
  const subject = `${appName} - Lembrete: folha de serviço desta semana`;
  const html = renderLayout(config, {
    title: `Olá ${input.fullName}`,
    bodyHtml: `${paragraph(
      "Ainda não submeteu a folha de serviço desta semana. Lembre-se de a preencher até ao fim de semana."
    )}
    ${buttonHtml(config, link, "Abrir plataforma")}`,
    footerHtml: `Aceda: ${escapeHtml(link)}`,
  });
  const text = `Olá ${input.fullName},\n\nAinda não submeteste a folha de serviço desta semana. Lembra-te de a preencher até ao fim de semana.\n\nAceda: ${link}`;
  return { subject, html, text };
}

// ── Email personalizado (composer) ──────────────────────────────────────────

export interface RecipientVars {
  name: string;
  email: string;
  week_start: string;
  week_end: string;
  total_hours: string;
  sheets_count: string;
  obra_atual: string;
}

export function replaceRecipientVars(text: string, vars: Partial<RecipientVars> = {}): string {
  return text
    .replace(/\{name\}/g, vars.name ?? "")
    .replace(/\{email\}/g, vars.email ?? "")
    .replace(/\{week_start\}/g, vars.week_start ?? "")
    .replace(/\{week_end\}/g, vars.week_end ?? "")
    .replace(/\{total_hours\}/g, vars.total_hours ?? "-")
    .replace(/\{sheets_count\}/g, vars.sheets_count ?? "-")
    .replace(/\{obra_atual\}/g, vars.obra_atual ?? "-");
}

export function customEmail(
  config: AppConfig,
  input: { subject: string; bodyText: string; vars?: Partial<RecipientVars> }
): RenderedEmail {
  const subject = replaceRecipientVars(input.subject, input.vars);
  const body = replaceRecipientVars(input.bodyText, input.vars);
  const bodyHtml = body
    .split("\n")
    .map((line) => `<p style="margin:0 0 8px;color:#54595F;font-size:14px;line-height:1.6">${escapeHtml(line) || "&nbsp;"}</p>`)
    .join("");
  const html = renderLayout(config, {
    title: subject,
    bodyHtml,
    footerHtml: `Enviado automaticamente pela plataforma ${escapeHtml(config.branding.appName)}.`,
  });
  return { subject, html, text: body };
}

// ── Alerta operacional de cron (admin) ──────────────────────────────────────

export function cronAlertEmail(
  config: AppConfig,
  input: {
    consecutiveFailures: number;
    lastStatus: string;
    lastDetail?: string | null;
    lastRunAt: Date;
    monitorUrl?: string;
  }
): RenderedEmail {
  const appName = config.branding.appName;
  const monitorLink = input.monitorUrl ?? linkUrl(config, "/hr/monitorizacao");
  let when: string;
  try {
    when = new Intl.DateTimeFormat("pt-PT", {
      dateStyle: "short",
      timeStyle: "medium",
      timeZone: config.timezone,
    }).format(input.lastRunAt);
  } catch {
    when = input.lastRunAt.toISOString();
  }
  const detail = (input.lastDetail ?? "").trim().slice(0, 300);
  const statusLabel = input.lastStatus === "partial" ? "parcial (alguns envios falharam)" : "erro";
  const subject = `${appName} - Alerta: ${input.consecutiveFailures} falhas consecutivas nos emails automáticos`;
  const html = renderLayout(config, {
    title: "Falhas repetidas nos emails automáticos",
    bodyHtml: `${paragraph(
      `As últimas <strong>${input.consecutiveFailures}</strong> execuções agendadas do cron de emails terminaram com ${escapeHtml(
        statusLabel
      )}.`
    )}
    ${paragraph(
      `Última execução: <strong>${escapeHtml(when)}</strong><br>Estado: <strong>${escapeHtml(
        input.lastStatus
      )}</strong>${detail ? `<br>Detalhe: ${escapeHtml(detail)}` : ""}`
    )}
    ${paragraph(
      "Consulte os últimos envios falhados, o estado do transporte e a última execução do cron na página de monitorização. Este alerta é enviado uma vez por sequência de falhas e não é repetido enquanto o cron não recuperar."
    )}
    ${buttonHtml(config, monitorLink, "Abrir monitorização")}`,
    footerHtml: `Monitorização: ${escapeHtml(monitorLink)}. Não responda a este email automático.`,
  });
  const text = `Falhas repetidas nos emails automáticos (${appName})\n\nAs últimas ${input.consecutiveFailures} execuções agendadas do cron terminaram com ${statusLabel}.\nÚltima execução: ${when}\nEstado: ${input.lastStatus}${
    detail ? `\nDetalhe: ${detail}` : ""
  }\n\nMonitorização: ${monitorLink}\n\nEste alerta é enviado uma vez por sequência de falhas e não é repetido enquanto o cron não recuperar.`;
  return { subject, html, text };
}

export { absoluteUrl, linkUrl };
