/**
 * Serviço de email (SMTP/Gmail/json/none) + templates.
 * Uso típico:
 *   const mail = getEmailService();
 *   await mail.sendInvite({ to, fullName, token });
 *   await sendEmail({ to, subject, html });
 * Se o transporte não estiver configurado, `send` devolve `{sent:false, skipped:true}`
 * (não lança), para não falhar criação de utilizadores/convites.
 */
import { getConfig, isEmailConfigured, resolveEmailTransport, type AppConfig } from "@/lib/config";
import {
  createEmailTransportFromConfig,
  createJsonTransport,
  EmailSendError,
  resolveFrom,
  type EmailMessage,
  type EmailTransport,
  type JsonEmailTransport,
} from "./transport";
import {
  customEmail,
  fridayReminderEmail,
  inviteEmail,
  notificationDigestEmail,
  notificationEmail,
  passwordResetEmail,
  resendInviteEmail,
  weeklyReminderEmail,
  weeklyStatsEmail,
  type RenderedEmail,
  type RecipientVars,
} from "./templates";

export * from "./transport";
export * from "./templates";

export interface SendResult {
  sent: boolean;
  skipped?: boolean;
  reason?: string;
  messageId?: string;
}

export interface EmailService {
  readonly kind: "smtp" | "gmail" | "json" | "none";
  readonly configured: boolean;
  readonly config: AppConfig;
  send(message: EmailMessage): Promise<SendResult>;
  sendInvite(input: { to: string; fullName: string; token: string }): Promise<SendResult>;
  sendResendInvite(input: { to: string; fullName: string; token: string }): Promise<SendResult>;
  sendPasswordReset(input: { to: string; fullName: string; token: string }): Promise<SendResult>;
  sendNotification(input: { to: string; message: string }): Promise<SendResult>;
  sendNotificationDigest(input: {
    to: string;
    notifications: { message: string; createdAt: Date | string | null }[];
  }): Promise<SendResult>;
  sendWeeklyReminder(input: { to: string; fullName: string; weekStart?: string }): Promise<SendResult>;
  sendWeeklyStats(input: {
    to: string;
    fullName: string;
    totalHours: string;
    sheetsCount: number;
  }): Promise<SendResult>;
  sendFridayReminder(input: { to: string; fullName: string }): Promise<SendResult>;
  sendCustom(input: {
    to: string;
    subject: string;
    bodyText: string;
    vars?: Partial<RecipientVars>;
  }): Promise<SendResult>;
  sendRendered(to: string, rendered: RenderedEmail): Promise<SendResult>;
}

const NOT_CONFIGURED_REASON = "Transporte de email não configurado (EMAIL_TRANSPORT/GMAIL/SMTP).";

export function createEmailService(
  config: AppConfig = getConfig(),
  transportOverride?: EmailTransport | null
): EmailService {
  const transport: EmailTransport | null =
    transportOverride !== undefined ? transportOverride : createEmailTransportFromConfig(config);
  const kind = transport ? transport.kind : "none";

  async function send(message: EmailMessage): Promise<SendResult> {
    if (!transport) return { sent: false, skipped: true, reason: NOT_CONFIGURED_REASON };
    if (!message.to || !message.to.includes("@")) {
      return { sent: false, skipped: true, reason: "Destinatário inválido." };
    }
    const from = resolveFrom(config, message.from);
    if (!from) {
      throw new EmailSendError("EMAIL_FROM não configurado.");
    }
    const result = await transport.send({ ...message, from });
    return { sent: true, messageId: result.messageId };
  }

  async function sendRendered(to: string, rendered: RenderedEmail): Promise<SendResult> {
    return send({ to, subject: rendered.subject, html: rendered.html, text: rendered.text });
  }

  return {
    kind,
    configured: Boolean(transport),
    config,
    send,
    sendRendered,
    sendInvite({ to, fullName, token }) {
      const link = `${config.appUrl}/auth/set-password?token=${encodeURIComponent(token)}`;
      return sendRendered(to, inviteEmail(config, { fullName, link }));
    },
    sendResendInvite({ to, fullName, token }) {
      const link = `${config.appUrl}/auth/set-password?token=${encodeURIComponent(token)}`;
      return sendRendered(to, resendInviteEmail(config, { fullName, link }));
    },
    sendPasswordReset({ to, fullName, token }) {
      const link = `${config.appUrl}/auth/reset-password?token=${encodeURIComponent(token)}`;
      return sendRendered(to, passwordResetEmail(config, { fullName, link }));
    },
    sendNotification({ to, message }) {
      return sendRendered(to, notificationEmail(config, { message }));
    },
    sendNotificationDigest({ to, notifications }) {
      return sendRendered(to, notificationDigestEmail(config, { notifications }));
    },
    sendWeeklyReminder({ to, fullName, weekStart }) {
      return sendRendered(to, weeklyReminderEmail(config, { fullName, weekStart }));
    },
    sendWeeklyStats({ to, fullName, totalHours, sheetsCount }) {
      return sendRendered(to, weeklyStatsEmail(config, { fullName, totalHours, sheetsCount }));
    },
    sendFridayReminder({ to, fullName }) {
      return sendRendered(to, fridayReminderEmail(config, { fullName }));
    },
    sendCustom({ to, subject, bodyText, vars }) {
      return sendRendered(to, customEmail(config, { subject, bodyText, vars }));
    },
  };
}

let cachedService: { key: string; service: EmailService } | null = null;

/** Serviço configurado a partir do ambiente atual (lazy). */
export function getEmailService(): EmailService {
  const config = getConfig();
  const key = JSON.stringify({
    transport: config.email.transport,
    host: config.email.smtp.host,
    port: config.email.smtp.port,
    secure: config.email.smtp.secure,
    user: config.email.smtp.user,
    from: config.email.from,
    gmail: config.email.gmail.user,
    appUrl: config.appUrl,
    branding: config.branding,
  });
  if (cachedService && cachedService.key === key) return cachedService.service;
  const service = createEmailService(config);
  cachedService = { key, service };
  return service;
}

/** Envia um email genérico com a config atual. */
export async function sendEmail(message: EmailMessage): Promise<SendResult> {
  return getEmailService().send(message);
}

export { isEmailConfigured, resolveEmailTransport, createJsonTransport };
export type { EmailMessage, EmailTransport, JsonEmailTransport };
