import Link from "next/link";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getBackend } from "@/lib/backend";
import { getConfig } from "@/lib/config";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 25;

const TYPE_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Todos os tipos" },
  { value: "invite", label: "Convite" },
  { value: "resend_invite", label: "Reenvio de convite" },
  { value: "password_reset", label: "Reset de password" },
  { value: "email_verification", label: "Verificação de email" },
  { value: "notification", label: "Notificação" },
  { value: "notification_digest", label: "Resumo de notificações" },
  { value: "weekly_reminder", label: "Lembrete semanal" },
  { value: "weekly_stats", label: "Resumo semanal" },
  { value: "friday_reminder", label: "Lembrete de sexta" },
  { value: "cron_alert", label: "Alerta de cron" },
  { value: "custom", label: "Email personalizado" },
  { value: "generic", label: "Genérico" },
];

const STATUS_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "Todos os estados" },
  { value: "pending", label: "Pendente" },
  { value: "sent", label: "Enviado" },
  { value: "failed", label: "Falhado" },
  { value: "skipped", label: "Ignorado" },
];

const STATUS_LABEL: Record<string, { label: string; className: string }> = {
  pending: { label: "Pendente", className: "bg-blue-100 text-blue-700" },
  sent: { label: "Enviado", className: "bg-green-100 text-green-700" },
  failed: { label: "Falhado", className: "bg-red-100 text-red-700" },
  skipped: { label: "Ignorado", className: "bg-amber-100 text-amber-800" },
};

function first(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? "";
}

function formatDateTime(value: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("pt-PT", {
    dateStyle: "short",
    timeStyle: "medium",
    timeZone,
  }).format(new Date(value));
}

function pageHref(base: URLSearchParams, page: number): string {
  const params = new URLSearchParams(base.toString());
  params.set("page", String(page));
  return `/hr/emails/log?${params.toString()}`;
}

export default async function EmailLogPage({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>;
}) {
  const user = await requireAdminPage();
  const actor = actorFromAuthUser(user);
  const backend = getBackend();
  const timeZone = getConfig().timezone;

  const type = first(searchParams.type).trim();
  const rawStatus = first(searchParams.status).trim();
  const status = ["pending", "sent", "failed", "skipped"].includes(rawStatus) ? rawStatus : "";
  const recipient = first(searchParams.recipient).trim();
  const from = first(searchParams.from).trim();
  const to = first(searchParams.to).trim();
  const parsedPage = Number.parseInt(first(searchParams.page), 10);
  const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;

  const result = await backend.listEmailLog(actor, {
    type: type || undefined,
    status: status || undefined,
    recipient: recipient || undefined,
    from: from || undefined,
    to: to || undefined,
    page,
    pageSize: PAGE_SIZE,
  });
  const totalPages = Math.max(1, Math.ceil(result.total / result.pageSize));
  const base = new URLSearchParams();
  if (type) base.set("type", type);
  if (status) base.set("status", status);
  if (recipient) base.set("recipient", recipient);
  if (from) base.set("from", from);
  if (to) base.set("to", to);

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between flex-wrap gap-2">
        <div>
          <h2 className="text-lg font-bold text-brand-dark">Registo de emails</h2>
          <p className="text-sm text-brand-soft mt-0.5">
            Tentativas de envio (convites, resets, verificação, notificações, cron e emails personalizados).
            Não guarda tokens, links completos nem segredos; o erro é sanitizado.
          </p>
        </div>
        <Link href="/hr/emails" className="btn-secondary text-xs !py-1.5 !px-3">← Emails</Link>
      </div>

      <form method="GET" action="/hr/emails/log" className="card grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-2 items-end">
        <div>
          <label className="label-field" htmlFor="type">Tipo</label>
          <select id="type" name="type" defaultValue={type} className="input-field text-sm">
            {TYPE_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="label-field" htmlFor="status">Estado</label>
          <select id="status" name="status" defaultValue={status} className="input-field text-sm">
            {STATUS_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="label-field" htmlFor="recipient">Destinatário</label>
          <input id="recipient" name="recipient" defaultValue={recipient} className="input-field text-sm" placeholder="email" />
        </div>
        <div>
          <label className="label-field" htmlFor="from">De</label>
          <input id="from" name="from" type="date" defaultValue={from} className="input-field text-sm" />
        </div>
        <div>
          <label className="label-field" htmlFor="to">Até</label>
          <input id="to" name="to" type="date" defaultValue={to} className="input-field text-sm" />
        </div>
        <div className="flex gap-2">
          <button type="submit" className="btn-primary text-sm !py-2 !px-4">Filtrar</button>
          <Link href="/hr/emails/log" className="btn-secondary text-sm !py-2 !px-3">Limpar</Link>
        </div>
      </form>

      <div className="text-xs text-brand-muted">
        {result.total} registo(s) · página {result.page} de {totalPages}
      </div>

      <div className="card !p-0 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-brand-light/30 bg-brand-gold/5 text-brand-soft">
                <th className="text-left py-2.5 px-3 font-semibold whitespace-nowrap">Data</th>
                <th className="text-left py-2.5 px-3 font-semibold whitespace-nowrap">Tipo</th>
                <th className="text-left py-2.5 px-3 font-semibold">Destinatário</th>
                <th className="text-left py-2.5 px-3 font-semibold">Assunto</th>
                <th className="text-left py-2.5 px-3 font-semibold whitespace-nowrap">Estado</th>
                <th className="text-left py-2.5 px-3 font-semibold">Provider / ID</th>
                <th className="text-left py-2.5 px-3 font-semibold">Ator / contexto</th>
              </tr>
            </thead>
            <tbody>
              {result.entries.map((entry) => {
                const statusInfo = STATUS_LABEL[entry.status] ?? { label: entry.status, className: "bg-brand-light/30 text-brand-soft" };
                return (
                  <tr key={entry.id} className="border-b border-brand-light/15 align-top">
                    <td className="py-2 px-3 text-brand-soft whitespace-nowrap font-mono">
                      {formatDateTime(entry.created_at, timeZone)}
                    </td>
                    <td className="py-2 px-3 text-brand-dark whitespace-nowrap font-mono">{entry.type}</td>
                    <td className="py-2 px-3 text-brand-dark break-all">{entry.recipient}</td>
                    <td className="py-2 px-3 text-brand-soft max-w-[260px] break-words">{entry.subject}</td>
                    <td className="py-2 px-3 whitespace-nowrap">
                      <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium ${statusInfo.className}`}>
                        {statusInfo.label}
                      </span>
                      {entry.error && (
                        <span className="block text-[10px] text-red-600 mt-1 max-w-[220px] break-words">{entry.error}</span>
                      )}
                    </td>
                    <td className="py-2 px-3 text-brand-soft">
                      <span className="block font-mono">{entry.provider}</span>
                      {entry.message_id && (
                        <span className="block text-brand-muted font-mono break-all max-w-[220px]">{entry.message_id}</span>
                      )}
                    </td>
                    <td className="py-2 px-3 text-brand-soft max-w-[240px]">
                      {entry.actor_type && entry.actor_type !== "system" && entry.actor_type !== "anonymous" ? (
                        <span className="block text-brand-dark">
                          {entry.actor_email || entry.actor_type}
                        </span>
                      ) : entry.actor_type === "anonymous" ? (
                        <span className="block">Anónimo</span>
                      ) : (
                        <span className="block">Sistema</span>
                      )}
                      {entry.context && (
                        <span className="block text-[10px] text-brand-muted break-all font-mono">
                          {JSON.stringify(entry.context)}
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {result.entries.length === 0 && (
          <div className="text-center py-10 text-brand-muted text-sm">Sem registos para os filtros indicados.</div>
        )}
      </div>

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-xs">
          {result.page > 1 ? (
            <Link href={pageHref(base, result.page - 1)} className="btn-secondary !py-1.5 !px-3 text-xs">← Anterior</Link>
          ) : (
            <span />
          )}
          <span className="text-brand-muted">Página {result.page} de {totalPages}</span>
          {result.page < totalPages ? (
            <Link href={pageHref(base, result.page + 1)} className="btn-secondary !py-1.5 !px-3 text-xs">Seguinte →</Link>
          ) : (
            <span />
          )}
        </div>
      )}
    </div>
  );
}
