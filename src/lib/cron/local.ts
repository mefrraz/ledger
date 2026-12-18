/**
 * Cron local: notificações por email, lembretes e resumos semanais.
 * Equivalente ao cron atual, mas contra o backend local e o transporte de
 * email configurado (SMTP/Gmail/json). Sem Supabase e sem pg_net.
 *
 * Nota: o Supabase disparava /api/cron/notify-emails em tempo real via pg_net;
 * no modo local o agendamento é externo (cron do host/sidecar a chamar o
 * endpoint com Authorization: Bearer $CRON_SECRET). ADMIN_DIGEST=1 agrupa.
 */
import { format, startOfWeek } from "date-fns";
import { getConfig, type AppConfig } from "@/lib/config";
import { getDb, type Database } from "@/lib/db";
import { createLocalBackend } from "@/lib/backend/local";
import { SYSTEM_ACTOR } from "@/lib/backend/authz";
import { getEmailService, type EmailService } from "@/lib/email";

export interface LocalCronResult {
  skipped?: boolean;
  reason?: string;
  notifications?: { sent: number; failed: number; grouped?: number; skipped?: boolean; reason?: string };
  reminders?: { sent: number; failed: number };
  stats?: { sent: number; failed: number };
  fridayReminders?: { sent: number; failed: number };
}

export interface LocalCronOptions {
  method?: "GET" | "POST";
  now?: Date;
  config?: AppConfig;
  db?: Database;
  emailService?: EmailService;
}

function minutesBetween(start: string | null, end: string | null): number {
  if (!start || !end) return 0;
  const [sh, sm] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  if ([sh, sm, eh, em].some((n) => Number.isNaN(n))) return 0;
  return Math.max(0, eh * 60 + em - (sh * 60 + sm));
}

function formatHours(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

export async function runLocalCron(options: LocalCronOptions = {}): Promise<LocalCronResult> {
  const config = options.config ?? getConfig();
  const now = options.now ?? new Date();
  const method = options.method ?? "GET";
  const db = options.db ?? getDb();
  const backend = createLocalBackend(db);
  const actor = SYSTEM_ACTOR;
  const mail = options.emailService ?? getEmailService();
  const result: LocalCronResult = {};

  if (config.adminDigest && method === "POST") {
    return { skipped: true, reason: "digest mode - o cron envia o resumo" };
  }

  if (!mail.configured) {
    return { skipped: true, reason: "transporte de email não configurado" };
  }

  const adminEmail = config.email.adminEmail || config.adminEmail;

  // 1. Notificações por enviar -> admin
  if (!adminEmail) {
    result.notifications = { sent: 0, failed: 0, skipped: true, reason: "ADMIN_EMAIL não definido" };
  } else {
    const limit = config.adminDigest ? 100 : 10;
    const notifications = await backend.listNotifications(actor, {
      unsent_only: true,
      order: "asc",
      limit,
    });

    if (notifications.length > 0) {
      if (config.adminDigest) {
        try {
          await mail.sendNotificationDigest(
            {
              to: adminEmail,
              notifications: notifications.map((n) => ({ message: n.message, createdAt: n.created_at })),
            },
            {
              actor: SYSTEM_ACTOR,
              context: {
                source: "cron",
                kind: "notification_digest",
                count: notifications.length,
                notification_ids: notifications.map((n) => n.id),
              },
            }
          );
          await backend.markNotificationsEmailed(actor, notifications.map((n) => n.id));
          result.notifications = { sent: 1, failed: 0, grouped: notifications.length };
        } catch (error) {
          console.error("[cron] digest error:", error instanceof Error ? error.message : error);
          result.notifications = { sent: 0, failed: notifications.length };
        }
      } else {
        let sent = 0;
        let failed = 0;
        for (const n of notifications) {
          try {
            await mail.sendNotification(
              { to: adminEmail, message: n.message },
              {
                actor: SYSTEM_ACTOR,
                context: { source: "cron", kind: "notification", notification_id: n.id },
              }
            );
            await backend.markNotificationsEmailed(actor, [n.id]);
            sent++;
          } catch (error) {
            console.error("[cron] notify error:", error instanceof Error ? error.message : error);
            failed++;
          }
        }
        result.notifications = { sent, failed };
      }
    }
  }

  // 2 + 3. Domingo: lembrete a quem não submeteu + resumo semanal a todos.
  // No domingo, a "semana passada" é a que terminou no sábado anterior, ou seja,
  // a semana corrente (segunda-feira de startOfWeek(now)). Nota: o código cloud
  // legado usava subDays(now, 7) e ficava uma semana atrás; corrigido no local.
  if (now.getDay() === 0) {
    const lastMonday = format(startOfWeek(now, { weekStartsOn: 1 }), "yyyy-MM-dd");
    const workers = await backend.listProfiles(actor, {
      role: "worker",
      orderBy: "full_name",
      orderDir: "asc",
    });
    const weekSheets = await backend.listWorkSheets(actor, {
      week_start: lastMonday,
      include_entries: true,
      limit: 2000,
    });
    const submittedIds = new Set(weekSheets.map((s) => s.worker_id));

    const [sentReminders, sentStats] = await Promise.all([
      backend.listWeeklyEmailLog(actor, { week_start: lastMonday, email_type: "reminder" }),
      backend.listWeeklyEmailLog(actor, { week_start: lastMonday, email_type: "stats" }),
    ]);
    const reminded = new Set(sentReminders.map((r) => r.worker_id));
    const gotStats = new Set(sentStats.map((r) => r.worker_id));

    const missing = workers.filter(
      (w) => w.email && !submittedIds.has(w.id) && !reminded.has(w.id)
    );
    let remindSent = 0;
    let remindFailed = 0;
    for (const w of missing) {
      try {
        const sendResult = await mail.sendWeeklyReminder(
          {
            to: w.email!,
            fullName: w.full_name,
            weekStart: lastMonday,
          },
          {
            actor: SYSTEM_ACTOR,
            context: { source: "cron", kind: "weekly_reminder", worker_id: w.id, week_start: lastMonday },
          }
        );
        if (sendResult.sent) {
          await backend.recordWeeklyEmail(actor, {
            worker_id: w.id,
            week_start: lastMonday,
            email_type: "reminder",
          });
          remindSent++;
        } else {
          remindFailed++;
        }
      } catch (error) {
        console.error("[cron] reminder error:", error instanceof Error ? error.message : error);
        remindFailed++;
      }
    }
    result.reminders = { sent: remindSent, failed: remindFailed };

    let statsSent = 0;
    let statsFailed = 0;
    for (const w of workers) {
      if (!w.email || gotStats.has(w.id)) continue;
      const workerSheets = weekSheets.filter((s) => s.worker_id === w.id);
      const totalMinutes = workerSheets.reduce(
        (sum, s) =>
          sum +
          (s.work_entries ?? []).reduce((acc, e) => acc + minutesBetween(e.start_time, e.end_time), 0),
        0
      );
      try {
        const sendResult = await mail.sendWeeklyStats(
          {
            to: w.email,
            fullName: w.full_name,
            totalHours: formatHours(totalMinutes),
            sheetsCount: workerSheets.length,
          },
          {
            actor: SYSTEM_ACTOR,
            context: { source: "cron", kind: "weekly_stats", worker_id: w.id, week_start: lastMonday },
          }
        );
        if (sendResult.sent) {
          await backend.recordWeeklyEmail(actor, {
            worker_id: w.id,
            week_start: lastMonday,
            email_type: "stats",
          });
          statsSent++;
        } else {
          statsFailed++;
        }
      } catch (error) {
        console.error("[cron] stats error:", error instanceof Error ? error.message : error);
        statsFailed++;
      }
    }
    result.stats = { sent: statsSent, failed: statsFailed };
  }

  // 4. Sexta-feira: lembrete da semana atual
  if (now.getDay() === 5) {
    const thisMonday = format(startOfWeek(now, { weekStartsOn: 1 }), "yyyy-MM-dd");
    const workers = await backend.listProfiles(actor, {
      role: "worker",
      orderBy: "full_name",
      orderDir: "asc",
    });
    const weekSheets = await backend.listWorkSheets(actor, {
      week_start: thisMonday,
      limit: 2000,
    });
    const submittedIds = new Set(weekSheets.map((s) => s.worker_id));
    const sentFri = await backend.listWeeklyEmailLog(actor, {
      week_start: thisMonday,
      email_type: "reminder_friday",
    });
    const already = new Set(sentFri.map((r) => r.worker_id));
    const missing = workers.filter(
      (w) => w.email && !submittedIds.has(w.id) && !already.has(w.id)
    );
    let sent = 0;
    let failed = 0;
    for (const w of missing) {
      try {
        const sendResult = await mail.sendFridayReminder(
          { to: w.email!, fullName: w.full_name },
          {
            actor: SYSTEM_ACTOR,
            context: {
              source: "cron",
              kind: "friday_reminder",
              worker_id: w.id,
              week_start: thisMonday,
            },
          }
        );
        if (sendResult.sent) {
          await backend.recordWeeklyEmail(actor, {
            worker_id: w.id,
            week_start: thisMonday,
            email_type: "reminder_friday",
          });
          sent++;
        } else {
          failed++;
        }
      } catch (error) {
        console.error("[cron] friday reminder error:", error instanceof Error ? error.message : error);
        failed++;
      }
    }
    result.fridayReminders = { sent, failed };
  }

  return result;
}
