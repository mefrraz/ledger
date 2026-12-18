/**
 * Transportes de email (Nodemailer).
 * - smtp: SMTP_HOST/SMTP_PORT/SMTP_SECURE/SMTP_USER/SMTP_PASS
 * - gmail: compatibilidade com GMAIL_USER/GMAIL_APP_PASSWORD
 * - json: captura em memória (dev/testes; não envia nada)
 * - none: desativado (send devolve skipped)
 */
import nodemailer from "nodemailer";
import type { AppConfig, EffectiveEmailTransport } from "@/lib/config";
import { resolveEmailTransport } from "@/lib/config";

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text?: string;
  from?: string;
  replyTo?: string;
}

export interface EmailTransport {
  kind: "smtp" | "gmail" | "json";
  send(message: EmailMessage): Promise<{ messageId?: string }>;
}

export interface JsonEmailTransport extends EmailTransport {
  kind: "json";
  messages: Array<EmailMessage & { sentAt: Date }>;
  clear(): void;
}

export class EmailSendError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = "EmailSendError";
  }
}

/** Remetente no formato `Nome <email>` (ou o valor tal como está se já tiver `<`). */
export function resolveFrom(config: AppConfig, explicit?: string): string | undefined {
  const from = explicit || config.email.from;
  if (!from) return undefined;
  if (from.includes("<")) return from;
  return `${config.branding.appName} <${from}>`;
}

export function createJsonTransport(options: { log?: boolean } = {}): JsonEmailTransport {
  const messages: JsonEmailTransport["messages"] = [];
  return {
    kind: "json",
    messages,
    clear() {
      messages.length = 0;
    },
    async send(message) {
      messages.push({ ...message, sentAt: new Date() });
      if (options.log !== false) {
        console.info(`[email:json] to=${message.to} subject=${message.subject}`);
      }
      return { messageId: `json-${messages.length}` };
    },
  };
}

/**
 * Cria o transporte segundo a config. Devolve `null` quando o transporte é
 * "none" (desativado). Em `auto`, resolveEmailTransport decide.
 */
export function createEmailTransportFromConfig(config: AppConfig): EmailTransport | null {
  const kind: EffectiveEmailTransport = resolveEmailTransport(config);
  if (kind === "none") return null;
  if (kind === "json") return createJsonTransport();

  if (kind === "smtp") {
    const { host, port, secure, user, pass } = config.email.smtp;
    if (!host) throw new EmailSendError("SMTP_HOST não configurado.");
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      ...(user ? { auth: { user, pass: pass ?? "" } } : {}),
      tls: { rejectUnauthorized: process.env.SMTP_TLS_REJECT_UNAUTHORIZED !== "false" },
    });
    return {
      kind: "smtp",
      async send(message) {
        const from = resolveFrom(config, message.from);
        if (!from) throw new EmailSendError("EMAIL_FROM não configurado.");
        try {
          const info = await transporter.sendMail({
            from,
            to: message.to,
            subject: message.subject,
            html: message.html,
            text: message.text,
            replyTo: message.replyTo,
          });
          return { messageId: info.messageId };
        } catch (error) {
          throw new EmailSendError(
            `Falha ao enviar email por SMTP: ${error instanceof Error ? error.message : String(error)}`,
            error
          );
        }
      },
    };
  }

  // gmail
  const { user, pass } = config.email.gmail;
  if (!user || !pass) throw new EmailSendError("GMAIL_USER/GMAIL_APP_PASSWORD não configurados.");
  const transporter = nodemailer.createTransport({ service: "gmail", auth: { user, pass } });
  return {
    kind: "gmail",
    async send(message) {
      const from = resolveFrom(config, message.from);
      try {
        const info = await transporter.sendMail({
          from,
          to: message.to,
          subject: message.subject,
          html: message.html,
          text: message.text,
          replyTo: message.replyTo,
        });
        return { messageId: info.messageId };
      } catch (error) {
        throw new EmailSendError(
          `Falha ao enviar email por Gmail: ${error instanceof Error ? error.message : String(error)}`,
          error
        );
      }
    },
  };
}
