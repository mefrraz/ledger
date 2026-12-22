import Link from "next/link";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getConfig, isLocalMode } from "@/lib/config";
import { getDb } from "@/lib/db";
import {
  CRON_FAILURE_ALERT_THRESHOLD,
  getOperationsSnapshot,
  type CronState,
} from "@/lib/monitoring";
import {
  RUN_MODE_LABELS,
  RUN_STATUS_LABELS,
  SOURCE_LABELS,
  TRANSPORT_LABELS,
  formatZonedDateTime,
  transportWarning,
  type DisplayEmailTransport,
} from "@/lib/cron/display";

export const dynamic = "force-dynamic";

const STATE_BADGE: Record<CronState, string> = {
  ok: "bg-green-100 text-green-700",
  degraded: "bg-amber-100 text-amber-800",
  error: "bg-red-100 text-red-700",
  skipped: "bg-amber-100 text-amber-800",
  disabled: "bg-brand-light/30 text-brand-soft",
  running: "bg-blue-100 text-blue-700",
  stale: "bg-amber-100 text-amber-800",
  unknown: "bg-brand-light/30 text-brand-soft",
};

export default async function MonitoringPage() {
  if (!isLocalMode()) {
    return (
      <div className="space-y-4">
        <h2 className="text-lg font-bold text-brand-dark">Monitorização</h2>
        <div className="card text-sm text-brand-soft">
          A monitorização operacional está disponível apenas no modo local.
        </div>
      </div>
    );
  }
  const user = await requireAdminPage();
  const actor = actorFromAuthUser(user);
  const snapshot = await getOperationsSnapshot(getDb(), actor, { config: getConfig() });
  const { transport, cron, email_stats: emailStats } = snapshot;
  const timeZone = cron.timezone;
  const transportKind = transport.kind as DisplayEmailTransport;
  const transportNote = transportWarning(transportKind, transport.configured);
  const formatDate = (value: Date | string | null) =>
    value ? formatZonedDateTime(value, timeZone, { weekday: true }) : "-";

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between flex-wrap gap-2">
        <div>
          <h2 className="text-lg font-bold text-brand-dark">Monitorização</h2>
          <p className="text-sm text-brand-soft mt-0.5">
            Estado do transporte de email, última execução do cron, envios falhados e alertas. Leitura apenas;
            não expõe credenciais nem detalhes SMTP.
          </p>
          <p className="text-xs text-brand-muted mt-1">
            Gerado em {formatDate(snapshot.generated_at)} · atualiza ao recarregar.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Link href="/hr/settings" className="btn-secondary text-xs !py-1.5 !px-3">
            Definições de email
          </Link>
          <Link href="/hr/emails/log?status=failed" className="btn-secondary text-xs !py-1.5 !px-3">
            Registo de emails
          </Link>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="card space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-brand-muted">Transporte</p>
          <p className="text-lg font-bold text-brand-dark">{TRANSPORT_LABELS[transportKind]}</p>
          <p className="text-xs text-brand-soft">
            {transport.configured ? "Configurado" : "Não configurado (sem envio)"} · reply-to{" "}
            {transport.reply_to_configured ? "configurado" : "não definido"}
          </p>
          <p className="text-xs text-brand-soft">
            Alerta ao admin:{" "}
            {transport.alert_configured
              ? transport.admin_alert_email
              : "ADMIN_EMAIL não definido (só auditoria)"}
          </p>
          {transportNote && <p className="text-xs text-amber-800">{transportNote}</p>}
        </div>

        <div className="card space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-brand-muted">Cron de emails</p>
          <p className="flex items-center gap-2">
            <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATE_BADGE[cron.state]}`}>
              {cron.state_label}
            </span>
          </p>
          <p className="text-xs text-brand-soft">
            {cron.enabled ? "Ativo" : "Desativado"} · {cron.description} · <code>{cron.schedule}</code>
          </p>
          <p className="text-xs text-brand-soft">
            Última execução: {formatDate(cron.last_run_at)}
            {cron.last_run_status ? ` · ${RUN_STATUS_LABELS[cron.last_run_status]}` : ""}
            {cron.last_run_mode ? ` · ${RUN_MODE_LABELS[cron.last_run_mode]}` : ""}
          </p>
          {cron.next_occurrences.length > 0 && (
            <p className="text-xs text-brand-muted">
              Próximas: {cron.next_occurrences.slice(0, 3).map((date) => formatDate(date)).join(" · ")}
            </p>
          )}
          {cron.last_run_detail && (
            <p className="text-xs text-brand-muted">
              Detalhe: <code className="break-words">{cron.last_run_detail}</code>
            </p>
          )}
          <p className="text-xs text-brand-muted">
            Origem da agenda: {SOURCE_LABELS[cron.schedule_source]} · fuso {cron.timezone}.
          </p>
        </div>

        <div className="card space-y-2">
          <p className="text-xs font-semibold uppercase tracking-wide text-brand-muted">
            Emails (últimas 24 horas)
          </p>
          <p className="text-lg font-bold text-brand-dark">
            {emailStats.last_24h.sent} enviado(s) · {emailStats.last_24h.failed} falhado(s)
          </p>
          <p className="text-xs text-brand-soft">
            {emailStats.last_24h.skipped} ignorado(s) · {emailStats.failed_total} falha(s) no total
          </p>
          <p className="text-xs text-brand-muted">
            O alerta de falha persistente é emitido após {CRON_FAILURE_ALERT_THRESHOLD} execuções agendadas
            consecutivas com falha e apenas uma vez por sequência; com o SMTP em baixo não há repetição de
            envios.
          </p>
        </div>
      </div>

      {(cron.stale || cron.schedule_invalid || cron.alert_raised || cron.consecutive_failures > 0) && (
        <div className="card space-y-2 border-l-4 border-amber-400">
          <p className="text-sm font-semibold text-brand-dark">Avisos do cron</p>
          <ul className="list-disc pl-5 text-xs text-brand-soft space-y-1">
            {cron.schedule_invalid && (
              <li className="text-red-700">
                A agenda guardada é inválida. Corrija-a em Definições de email.
              </li>
            )}
            {cron.stale && cron.stale_reason && <li className="text-amber-800">{cron.stale_reason}</li>}
            {cron.consecutive_failures > 0 && (
              <li>
                {cron.consecutive_failures} execução(ões) agendada(s) consecutiva(s) com falha
                {cron.alert_raised
                  ? `; alerta registado${cron.last_alert_at ? ` em ${formatDate(cron.last_alert_at)}` : ""}.`
                  : "."}
              </li>
            )}
          </ul>
        </div>
      )}

      <div className="card !p-0 overflow-hidden">
        <div className="flex items-center justify-between flex-wrap gap-2 px-4 py-3 border-b border-brand-light/30">
          <div>
            <h3 className="text-sm font-bold text-brand-dark">Últimos envios falhados</h3>
            <p className="text-xs text-brand-soft">
              {snapshot.latest_failed_emails.length} mais recente(s); o erro é sanitizado e não inclui tokens.
            </p>
          </div>
          <Link href="/hr/emails/log?status=failed" className="text-xs text-brand-gold hover:underline">
            Ver todos os falhados
          </Link>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-brand-light/30 bg-brand-gold/5 text-brand-soft">
                <th className="text-left py-2.5 px-3 font-semibold whitespace-nowrap">Data</th>
                <th className="text-left py-2.5 px-3 font-semibold whitespace-nowrap">Tipo</th>
                <th className="text-left py-2.5 px-3 font-semibold">Destinatário</th>
                <th className="text-left py-2.5 px-3 font-semibold">Assunto</th>
                <th className="text-left py-2.5 px-3 font-semibold">Erro</th>
                <th className="text-left py-2.5 px-3 font-semibold">Provider / contexto</th>
              </tr>
            </thead>
            <tbody>
              {snapshot.latest_failed_emails.map((entry) => (
                <tr key={entry.id} className="border-b border-brand-light/15 align-top">
                  <td className="py-2 px-3 text-brand-soft font-mono whitespace-nowrap">
                    {formatDate(entry.created_at)}
                  </td>
                  <td className="py-2 px-3 text-brand-dark font-mono whitespace-nowrap">{entry.type}</td>
                  <td className="py-2 px-3 text-brand-dark break-all">{entry.recipient}</td>
                  <td className="py-2 px-3 text-brand-soft max-w-[220px] break-words">{entry.subject}</td>
                  <td className="py-2 px-3 text-red-700 max-w-[280px] break-words">
                    {entry.error || "-"}
                  </td>
                  <td className="py-2 px-3 text-brand-soft max-w-[220px]">
                    <span className="block font-mono">{entry.provider}</span>
                    {entry.context && (
                      <span className="block text-[10px] text-brand-muted font-mono break-all">
                        {JSON.stringify(entry.context)}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {snapshot.latest_failed_emails.length === 0 && (
          <div className="py-8 text-center text-sm text-brand-muted">
            Sem envios falhados registados.
          </div>
        )}
      </div>

      <div className="card space-y-3">
        <div>
          <h3 className="text-sm font-bold text-brand-dark">Alertas registados</h3>
          <p className="text-xs text-brand-soft">
            Eventos <code>cron.run.alert</code> em <code>audit_log</code>; visíveis também em{" "}
            <Link href="/hr/auditoria?action=cron.run.alert" className="text-brand-gold hover:underline">
              Auditoria
            </Link>
            .
          </p>
        </div>
        {snapshot.recent_alerts.length === 0 ? (
          <p className="text-sm text-brand-muted">Sem alertas registados.</p>
        ) : (
          <ul className="space-y-2 text-xs">
            {snapshot.recent_alerts.map((alert) => {
              const details = alert.details ?? {};
              const failures = details.consecutive_failures;
              const lastStatus = details.last_status;
              const emailSent = details.email_sent;
              const emailError = details.email_error;
              return (
                <li key={alert.id} className="rounded-lg border border-brand-light/30 px-3 py-2">
                  <span className="font-mono text-brand-muted">{formatDate(alert.created_at)}</span>{" "}
                  <span className="text-brand-dark">
                    {typeof failures === "number" ? `${failures} falha(s) consecutiva(s)` : "Alerta de cron"}
                    {typeof lastStatus === "string" ? ` · último estado: ${lastStatus}` : ""}
                    {emailSent === true
                      ? " · email enviado ao admin"
                      : emailSent === false
                        ? " · email não enviado"
                        : ""}
                  </span>
                  {typeof emailError === "string" && emailError && (
                    <span className="block text-[11px] text-brand-soft">
                      Motivo do email: {emailError}
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
