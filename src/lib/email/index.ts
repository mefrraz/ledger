/**
 * Serviço de email (SMTP/Gmail/json/none) + templates + registo em `email_log`.
 *
 * Uso típico:
 *   const mail = getEmailService();
 *   await mail.sendInvite({ to, fullName, token }, { actor, context: { user_id } });
 *   await sendEmail({ to, subject, html });
 *
 * - Se o transporte não estiver configurado, `send` devolve
 *   `{sent:false, skipped:true}` (não lança), para não falhar criação de
 *   utilizadores/convites.
 * - Cada tentativa (sent/failed/skipped) é registada em `email_log` através do
 *   sink configurado (em produção, `getEmailService()` usa a BD local). Nunca
 *   são registados tokens, links completos nem segredos.
 * - `EMAIL_REPLY_TO` é aplicado por omissão a todos os emails (pode ser
 *   sobreposto por `message.replyTo`).
 */
import { getConfig, isEmailConfigured, resolveEmailTransport, type AppConfig } from "@/lib/config";
import type { Actor } from "@/lib/backend/authz";
import type { EmailDeliveryType } from "@/lib/types";
import { createDbEmailLogSink, type EmailLogSink } from "@/lib/email-log";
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
  cronAlertEmail,
  customEmail,
  emailVerificationEmail,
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

export interface EmailSendMeta {
  /** Ator que originou o envio (para `email_log`; nunca segredos). */
  actor?: Actor | null;
  /** Contexto operacional limitado (ex.: `{ user_id, source: "cron" }`). */
  context?: Record<string, unknown> | null;
  /**
   * Id de um registo `pending` em `email_log` a atualizar em vez de inserir
   * (v10.13, entrega assincrona de convites).
   */
  emailLogId?: string | null;
}

export interface EmailServiceOptions {
  /** Sink de registo; em produção é a BD (`createDbEmailLogSink`). */
  log?: EmailLogSink;
}

export interface EmailService {
  readonly kind: "smtp" | "gmail" | "json" | "none";
  readonly configured: boolean;
  readonly config: AppConfig;
  send(message: EmailMessage, meta?: EmailSendMeta): Promise<SendResult>;
  sendInvite(input: { to: string; fullName: string; token: string }, meta?: EmailSendMeta): Promise<SendResult>;
  sendResendInvite(
    input: { to: string; fullName: string; token: string },
    meta?: EmailSendMeta
  ): Promise<SendResult>;
  sendPasswordReset(
    input: { to: string; fullName: string; token: string },
    meta?: EmailSendMeta
  ): Promise<SendResult>;
  sendEmailVerification(
    input: { to: string; fullName: string; token: string },
    meta?: EmailSendMeta
  ): Promise<SendResult>;
  sendNotification(input: { to: string; message: string }, meta?: EmailSendMeta): Promise<SendResult>;
  sendNotificationDigest(
    input: {
      to: string;
      notifications: { message: string; createdAt: Date | string | null }[];
    },
    meta?: EmailSendMeta
  ): Promise<SendResult>;
  sendWeeklyReminder(
    input: { to: string; fullName: string; weekStart?: string },
    meta?: EmailSendMeta
  ): Promise<SendResult>;
  sendWeeklyStats(
    input: {
      to: string;
      fullName: string;
      totalHours: string;
      sheetsCount: number;
    },
    meta?: EmailSendMeta
  ): Promise<SendResult>;
  sendFridayReminder(input: { to: string; fullName: string }, meta?: EmailSendMeta): Promise<SendResult>;
  /** Alerta operacional ao admin quando o cron falha de forma persistente. */
  sendCronAlert(
    input: {
      to: string;
      consecutiveFailures: number;
      lastStatus: string;
      lastDetail?: string | null;
      lastRunAt: Date;
    },
    meta?: EmailSendMeta
  ): Promise<SendResult>;
  sendCustom(
    input: {
      to: string;
      subject: string;
      bodyText: string;
      vars?: Partial<RecipientVars>;
    },
    meta?: EmailSendMeta
  ): Promise<SendResult>;
  sendRendered(to: string, rendered: RenderedEmail, meta?: EmailSendMeta): Promise<SendResult>;
}

const NOT_CONFIGURED_REASON = "Transporte de email não configurado (EMAIL_TRANSPORT/GMAIL/SMTP).";
export const EMAIL_VERIFICATION_TTL_HOURS = 24;

export function createEmailService(
  config: AppConfig = getConfig(),
  transportOverride?: EmailTransport | null,
  options: EmailServiceOptions = {}
): EmailService {
  const transport: EmailTransport | null =
    transportOverride !== undefined ? transportOverride : createEmailTransportFromConfig(config);
  const kind = transport ? transport.kind : "none";
  const logSink = options.log;

  async function safeLog(record: Parameters<NonNullable<EmailLogSink>>[0]): Promise<void> {
    if (!logSink) return;
    try {
      await logSink(record);
    } catch (error) {
      console.error(
        "[email] falha ao registar email:",
        error instanceof Error ? error.message : "erro"
      );
    }
  }

  async function send(
    message: EmailMessage,
    type: EmailDeliveryType,
    meta?: EmailSendMeta
  ): Promise<SendResult> {
    const recipient = typeof message.to === "string" ? message.to.trim() : "";
    const subject = typeof message.subject === "string" ? message.subject : "";
    const existingId = meta?.emailLogId ?? null;
    if (!transport) {
      await safeLog({
        type,
        recipient,
        subject,
        status: "skipped",
        error: NOT_CONFIGURED_REASON,
        provider: kind,
        actor: meta?.actor ?? null,
        context: meta?.context ?? null,
        existingId,
      });
      return { sent: false, skipped: true, reason: NOT_CONFIGURED_REASON };
    }
    if (!recipient || !recipient.includes("@")) {
      await safeLog({
        type,
        recipient,
        subject,
        status: "skipped",
        error: "Destinatário inválido.",
        provider: kind,
        actor: meta?.actor ?? null,
        context: meta?.context ?? null,
        existingId,
      });
      return { sent: false, skipped: true, reason: "Destinatário inválido." };
    }
    const from = resolveFrom(config, message.from);
    if (!from) {
      const error = new EmailSendError("EMAIL_FROM não configurado.");
      await safeLog({
        type,
        recipient,
        subject,
        status: "failed",
        error: error.message,
        provider: kind,
        actor: meta?.actor ?? null,
        context: meta?.context ?? null,
        existingId,
      });
      throw error;
    }
    const replyTo = message.replyTo ?? config.email.replyTo;
    try {
      const result = await transport.send({ ...message, from, replyTo });
      await safeLog({
        type,
        recipient,
        subject,
        status: "sent",
        provider: kind,
        messageId: result.messageId ?? null,
        actor: meta?.actor ?? null,
        context: meta?.context ?? null,
        existingId,
      });
      return { sent: true, messageId: result.messageId };
    } catch (error) {
      await safeLog({
        type,
        recipient,
        subject,
        status: "failed",
        error: error instanceof Error ? error.message : String(error),
        provider: kind,
        actor: meta?.actor ?? null,
        context: meta?.context ?? null,
        existingId,
      });
      throw error;
    }
  }

  async function sendRenderedAs(
    to: string,
    rendered: RenderedEmail,
    type: EmailDeliveryType,
    meta?: EmailSendMeta
  ): Promise<SendResult> {
    return send(
      { to, subject: rendered.subject, html: rendered.html, text: rendered.text },
      type,
      meta
    );
  }

  return {
    kind,
    configured: Boolean(transport),
    config,
    send(message, meta) {
      return send(message, "generic", meta);
    },
    sendRendered(to, rendered, meta) {
      return sendRenderedAs(to, rendered, "generic", meta);
    },
    sendInvite({ to, fullName, token }, meta) {
      const link = `${config.appUrl}/auth/set-password?token=${encodeURIComponent(token)}`;
      return sendRenderedAs(to, inviteEmail(config, { fullName, link }), "invite", meta);
    },
    sendResendInvite({ to, fullName, token }, meta) {
      const link = `${config.appUrl}/auth/set-password?token=${encodeURIComponent(token)}`;
      return sendRenderedAs(to, resendInviteEmail(config, { fullName, link }), "resend_invite", meta);
    },
    sendPasswordReset({ to, fullName, token }, meta) {
      const link = `${config.appUrl}/auth/reset-password?token=${encodeURIComponent(token)}`;
      return sendRenderedAs(to, passwordResetEmail(config, { fullName, link }), "password_reset", meta);
    },
    sendEmailVerification({ to, fullName, token }, meta) {
      const link = `${config.appUrl}/auth/verify-email?token=${encodeURIComponent(token)}`;
      return sendRenderedAs(
        to,
        emailVerificationEmail(config, {
          fullName,
          link,
          expiresInHours: EMAIL_VERIFICATION_TTL_HOURS,
        }),
        "email_verification",
        meta
      );
    },
    sendNotification({ to, message }, meta) {
      return sendRenderedAs(to, notificationEmail(config, { message }), "notification", meta);
    },
    sendNotificationDigest({ to, notifications }, meta) {
      return sendRenderedAs(
        to,
        notificationDigestEmail(config, { notifications }),
        "notification_digest",
        meta
      );
    },
    sendWeeklyReminder({ to, fullName, weekStart }, meta) {
      return sendRenderedAs(
        to,
        weeklyReminderEmail(config, { fullName, weekStart }),
        "weekly_reminder",
        meta
      );
    },
    sendWeeklyStats({ to, fullName, totalHours, sheetsCount }, meta) {
      return sendRenderedAs(
        to,
        weeklyStatsEmail(config, { fullName, totalHours, sheetsCount }),
        "weekly_stats",
        meta
      );
    },
    sendFridayReminder({ to, fullName }, meta) {
      return sendRenderedAs(to, fridayReminderEmail(config, { fullName }), "friday_reminder", meta);
    },
    sendCronAlert({ to, consecutiveFailures, lastStatus, lastDetail, lastRunAt }, meta) {
      return sendRenderedAs(
        to,
        cronAlertEmail(config, { consecutiveFailures, lastStatus, lastDetail, lastRunAt }),
        "cron_alert",
        meta
      );
    },
    sendCustom({ to, subject, bodyText, vars }, meta) {
      return sendRenderedAs(to, customEmail(config, { subject, bodyText, vars }), "custom", meta);
    },
  };
}

let cachedService: { key: string; service: EmailService } | null = null;

/** Serviço configurado a partir do ambiente atual (lazy), com log na BD local. */
export function getEmailService(): EmailService {
  const config = getConfig();
  const key = JSON.stringify({
    transport: config.email.transport,
    host: config.email.smtp.host,
    port: config.email.smtp.port,
    secure: config.email.smtp.secure,
    user: config.email.smtp.user,
    from: config.email.from,
    replyTo: config.email.replyTo,
    gmail: config.email.gmail.user,
    appUrl: config.appUrl,
    branding: config.branding,
  });
  if (cachedService && cachedService.key === key) return cachedService.service;
  const service = createEmailService(config, undefined, { log: createDbEmailLogSink() });
  cachedService = { key, service };
  return service;
}

/** Envia um email genérico com a config atual. */
export async function sendEmail(message: EmailMessage, meta?: EmailSendMeta): Promise<SendResult> {
  return getEmailService().send(message, meta);
}

export { isEmailConfigured, resolveEmailTransport, createJsonTransport };
export type { EmailMessage, EmailTransport, JsonEmailTransport };
