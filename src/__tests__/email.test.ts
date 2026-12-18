import { describe, expect, it } from "vitest";
import { parseConfig } from "@/lib/config";
import {
  createEmailService,
  createEmailTransportFromConfig,
  createJsonTransport,
  escapeHtml,
  replaceRecipientVars,
  resolveFrom,
} from "@/lib/email";

const config = parseConfig({
  DATA_BACKEND: "supabase",
  APP_URL: "https://app.example.com",
  NEXT_PUBLIC_APP_NAME: "Acme Folhas",
  NEXT_PUBLIC_LOGO_URL: "/logo.png",
  NEXT_PUBLIC_BRAND_PRIMARY: "#123456",
  EMAIL_FROM: "no-reply@example.com",
  ADMIN_EMAIL: "admin@example.com",
  ADMIN_DIGEST: "1",
});

function setup() {
  const transport = createJsonTransport({ log: false });
  const service = createEmailService(config, transport);
  return { transport, service };
}

describe("email: templates e serviço", () => {
  it("escapeHtml escapa caracteres perigosos", () => {
    expect(escapeHtml('<script>alert("x")</script>&')).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;"
    );
  });

  it("convite inclui link de set-password, marca e escapa o nome", async () => {
    const { transport, service } = setup();
    const result = await service.sendInvite({
      to: "worker@example.com",
      fullName: 'Ana <b>"Teste"</b>',
      token: "tok en/+",
    });
    expect(result.sent).toBe(true);
    expect(transport.messages).toHaveLength(1);
    const msg = transport.messages[0];
    expect(msg.to).toBe("worker@example.com");
    expect(msg.subject).toContain("Acme Folhas");
    expect(msg.subject).toContain("Convite");
    expect(msg.html).toContain("https://app.example.com/auth/set-password?token=tok%20en%2F%2B");
    expect(msg.html).toContain("https://app.example.com/logo.png");
    expect(msg.html).toContain("#123456");
    expect(msg.html).toContain("Ana &lt;b&gt;");
    expect(msg.html).not.toContain('<b>"Teste"</b>');
    expect(msg.text).toContain("Ana <b>");
    expect(msg.from).toBe("Acme Folhas <no-reply@example.com>");
  });

  it("reset de password usa link de reset", async () => {
    const { transport, service } = setup();
    await service.sendPasswordReset({ to: "u@example.com", fullName: "U", token: "abc" });
    const msg = transport.messages[0];
    expect(msg.subject).toContain("Recuperação");
    expect(msg.html).toContain("https://app.example.com/auth/reset-password?token=abc");
    expect(msg.html).toContain("60 minutos");
  });

  it("verificação de email usa link /auth/verify-email e validade de 24 horas", async () => {
    const { transport, service } = setup();
    const result = await service.sendEmailVerification({
      to: "verificar@example.com",
      fullName: "Ana <b>",
      token: "tok/verify+1",
    });
    expect(result.sent).toBe(true);
    const msg = transport.messages[0];
    expect(msg.subject).toContain("Confirme o seu email");
    expect(msg.html).toContain("https://app.example.com/auth/verify-email?token=tok%2Fverify%2B1");
    expect(msg.html).toContain("24 horas");
    expect(msg.html).toContain("Ana &lt;b&gt;");
    expect(msg.text).toContain("24 horas");
  });

  it("aplica EMAIL_REPLY_TO por omissão e permite sobreposição explícita", async () => {
    const replyConfig = parseConfig({
      DATA_BACKEND: "supabase",
      APP_URL: "https://app.example.com",
      EMAIL_FROM: "Ledger <no-reply@example.com>",
      EMAIL_TRANSPORT: "json",
      EMAIL_REPLY_TO: "rh@eqx.pt",
    });
    const transport = createJsonTransport({ log: false });
    const service = createEmailService(replyConfig, transport);
    await service.sendInvite({ to: "u@example.com", fullName: "U", token: "t" });
    await service.send({
      to: "u@example.com",
      subject: "Outro",
      html: "<p>x</p>",
      replyTo: "outro@example.com",
    });
    expect(transport.messages[0].replyTo).toBe("rh@eqx.pt");
    expect(transport.messages[1].replyTo).toBe("outro@example.com");
  });

  it("digest de notificações agrupa e escapa mensagens", async () => {
    const { transport, service } = setup();
    await service.sendNotificationDigest({
      to: "admin@example.com",
      notifications: [
        { message: "Ana submeteu a folha <b>", createdAt: new Date("2026-12-18T10:00:00Z") },
        { message: "Rui submeteu a folha", createdAt: new Date("2026-12-18T11:00:00Z") },
      ],
    });
    const msg = transport.messages[0];
    expect(msg.subject).toContain("2 notificação(ões)");
    expect(msg.html).toContain("Ana submeteu a folha &lt;b&gt;");
    expect(msg.html).toContain("Rui submeteu a folha");
    expect(msg.html).toContain("Ver notificações");
    expect(msg.to).toBe("admin@example.com");
  });

  it("notificação individual", async () => {
    const { transport, service } = setup();
    await service.sendNotification({ to: "admin@example.com", message: "Nova submissão" });
    expect(transport.messages[0].subject).toBe("Acme Folhas: Nova submissão");
    expect(transport.messages[0].html).toContain("Nova submissão");
  });

  it("lembretes e resumos semanais", async () => {
    const { transport, service } = setup();
    await service.sendWeeklyReminder({ to: "w@example.com", fullName: "W", weekStart: "2026-12-14" });
    await service.sendWeeklyStats({ to: "w@example.com", fullName: "W", totalHours: "12h 30m", sheetsCount: 2 });
    await service.sendFridayReminder({ to: "w@example.com", fullName: "W" });
    expect(transport.messages).toHaveLength(3);
    expect(transport.messages[0].subject).toContain("Folha de serviço pendente");
    expect(transport.messages[0].html).toContain("2026-12-14");
    expect(transport.messages[1].subject).toContain("Resumo da semana");
    expect(transport.messages[1].html).toContain("12h 30m");
    expect(transport.messages[2].subject).toContain("Lembrete");
  });

  it("custom substitui variáveis e escapa o corpo", async () => {
    const { transport, service } = setup();
    await service.sendCustom({
      to: "w@example.com",
      subject: "Olá {name}",
      bodyText: "Semana {week_start}: {total_hours}\n<linha>",
      vars: { name: "Ana", week_start: "2026-12-14", total_hours: "8h" },
    });
    const msg = transport.messages[0];
    expect(msg.subject).toBe("Olá Ana");
    expect(msg.html).toContain("Semana 2026-12-14: 8h");
    expect(msg.html).toContain("&lt;linha&gt;");
    expect(replaceRecipientVars("{name} {obra_atual}", { name: "X" })).toBe("X -");
  });

  it("sem transporte configurado, send devolve skipped e não lança", async () => {
    const service = createEmailService(config, null);
    expect(service.configured).toBe(false);
    expect(service.kind).toBe("none");
    const result = await service.sendInvite({ to: "x@example.com", fullName: "X", token: "t" });
    expect(result).toEqual({ sent: false, skipped: true, reason: expect.stringContaining("não configurado") });
  });

  it("destinatário inválido é ignorado", async () => {
    const { transport, service } = setup();
    const result = await service.send({ to: "invalido", subject: "s", html: "h" });
    expect(result.sent).toBe(false);
    expect(transport.messages).toHaveLength(0);
  });

  it("resolveFrom e seleção de transporte smtp/gmail", () => {
    expect(resolveFrom(config)).toBe("Acme Folhas <no-reply@example.com>");
    expect(resolveFrom(config, "Outro <x@example.com>")).toBe("Outro <x@example.com>");

    const smtpConfig = parseConfig({
      DATA_BACKEND: "supabase",
      EMAIL_TRANSPORT: "smtp",
      SMTP_HOST: "smtp.example.com",
      SMTP_PORT: "465",
      SMTP_SECURE: "true",
      SMTP_USER: "user",
      SMTP_PASS: "pass",
      EMAIL_FROM: "no-reply@example.com",
    });
    const smtp = createEmailTransportFromConfig(smtpConfig);
    expect(smtp?.kind).toBe("smtp");

    const gmailConfig = parseConfig({
      DATA_BACKEND: "supabase",
      EMAIL_TRANSPORT: "gmail",
      GMAIL_USER: "user@example.com",
      GMAIL_APP_PASSWORD: "app-password",
    });
    const gmail = createEmailTransportFromConfig(gmailConfig);
    expect(gmail?.kind).toBe("gmail");

    const none = createEmailTransportFromConfig(parseConfig({ DATA_BACKEND: "supabase" }));
    expect(none).toBeNull();
  });
});
