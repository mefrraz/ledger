import SettingsForm from "./SettingsForm";
import EmailAutomationCard, { type EmailAutomationCardData } from "./EmailAutomationCard";
import {
  getConfig,
  isEmailConfigured,
  isLocalMode,
  resolveEmailTransport,
} from "@/lib/config";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getBackend } from "@/lib/backend";
import { createClient } from "@/lib/supabase/server";
import { describeCronSchedule, nextCronOccurrences } from "@/lib/cron/schedule";
import { formatZonedDateTime, type DisplayEmailTransport } from "@/lib/cron/display";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  let userId = "";
  let profile: any = null;
  let email = "";
  let automation: {
    settings: EmailAutomationCardData;
    transport: { kind: DisplayEmailTransport; configured: boolean };
    preview: string[];
    description: string;
  } | null = null;

  if (isLocalMode()) {
    const user = await requireAdminPage();
    userId = user.id;
    email = user.email;
    const actor = actorFromAuthUser(user);
    const backend = getBackend();
    profile = await backend.getProfile(actor, user.id);
    if (profile?.email) email = profile.email;

    const config = getConfig();
    const settings = await backend.getEmailAutomationSettings(actor);
    let preview: string[] = [];
    let description = "";
    try {
      preview = nextCronOccurrences(settings.cron_schedule, new Date(), {
        timeZone: settings.timezone,
        count: 5,
      }).map((date) =>
        formatZonedDateTime(date, settings.timezone, { weekday: true })
      );
      description = describeCronSchedule(settings.cron_schedule);
    } catch {
      // Agenda inválida na BD: o cartão mostra o erro de validação e permite corrigir.
    }
    automation = {
      settings: {
        enabled: settings.enabled,
        cronSchedule: settings.cron_schedule,
        timezone: settings.timezone,
        source: settings.source,
        persisted: settings.persisted,
        updatedAt: settings.updated_at ? settings.updated_at.toISOString() : null,
        lastRunAt: settings.last_run_at ? settings.last_run_at.toISOString() : null,
        lastRunStatus: settings.last_run_status,
        lastRunDetail: settings.last_run_detail,
        lastRunMode: settings.last_run_mode,
      },
      transport: {
        kind: resolveEmailTransport(config) as DisplayEmailTransport,
        configured: isEmailConfigured(config),
      },
      preview,
      description,
    };
  } else {
    // Modo cloud (legado): Supabase.
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return null;
    userId = user.id;
    const { data: profileData } = await supabase.from("profiles").select("*").eq("id", user.id).single();
    profile = profileData;
    email = profile?.email || "";
  }

  return (
    <div className="max-w-2xl space-y-6">
      <h2 className="text-lg font-bold text-brand-dark">Definições</h2>
      <div className="card space-y-1">
        <p className="text-sm text-brand-soft">Conta</p>
        <p className="text-xs font-mono text-brand-muted">{email}</p>
        <p className="text-xs text-brand-muted">ID: {userId}</p>
      </div>
      <SettingsForm userId={userId} fullName={profile?.full_name || ""} userEmail={email} />
      {automation && (
        <EmailAutomationCard
          initialSettings={automation.settings}
          transport={automation.transport}
          initialPreview={automation.preview}
          initialDescription={automation.description}
        />
      )}
    </div>
  );
}
