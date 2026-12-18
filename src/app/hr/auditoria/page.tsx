import Link from "next/link";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getBackend } from "@/lib/backend";
import { getConfig } from "@/lib/config";

export const dynamic = "force-dynamic";

const PAGE_SIZE = 25;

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

function actorText(entry: {
  actor_type: string;
  actor_label: string | null;
  actor_email: string | null;
  actor_role: string | null;
}): string {
  if (entry.actor_type === "system") return "Sistema";
  if (entry.actor_type === "anonymous") return entry.actor_email ? `Anónimo (${entry.actor_email})` : "Anónimo";
  if (entry.actor_type === "apiKey") return entry.actor_label || "API key";
  const label = entry.actor_label || entry.actor_email || "—";
  const email = entry.actor_email && entry.actor_email !== label ? ` (${entry.actor_email})` : "";
  const role = entry.actor_role ? ` · ${entry.actor_role}` : "";
  return `${label}${email}${role}`;
}

function pageHref(
  base: URLSearchParams,
  page: number
): string {
  const params = new URLSearchParams(base.toString());
  params.set("page", String(page));
  return `/hr/auditoria?${params.toString()}`;
}

export default async function AuditPage({
  searchParams,
}: {
  searchParams: Record<string, string | string[] | undefined>;
}) {
  const user = await requireAdminPage();
  const actor = actorFromAuthUser(user);
  const backend = getBackend();
  const timeZone = getConfig().timezone;

  const action = first(searchParams.action).trim();
  const actorQuery = first(searchParams.actor).trim();
  const from = first(searchParams.from).trim();
  const to = first(searchParams.to).trim();
  const parsedPage = Number.parseInt(first(searchParams.page), 10);
  const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1;

  const result = await backend.listAuditLog(actor, {
    action: action || undefined,
    actor: actorQuery || undefined,
    from: from || undefined,
    to: to || undefined,
    page,
    pageSize: PAGE_SIZE,
  });
  const totalPages = Math.max(1, Math.ceil(result.total / result.pageSize));
  const base = new URLSearchParams();
  if (action) base.set("action", action);
  if (actorQuery) base.set("actor", actorQuery);
  if (from) base.set("from", from);
  if (to) base.set("to", to);

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-bold text-brand-dark">Auditoria</h2>
        <p className="text-sm text-brand-soft mt-0.5">
          Registos de login, contas, sessões, convites, obras/clientes, definições e cron. Apenas leitura;
          a retenção recomendada é de 365 dias (ver docs/LOCAL.md).
        </p>
      </div>

      <form method="GET" action="/hr/auditoria" className="card grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2 items-end">
        <div>
          <label className="label-field" htmlFor="action">Ação</label>
          <input id="action" name="action" defaultValue={action} className="input-field text-sm" placeholder="ex.: user.create" />
        </div>
        <div>
          <label className="label-field" htmlFor="actor">Ator</label>
          <input id="actor" name="actor" defaultValue={actorQuery} className="input-field text-sm" placeholder="email, nome ou id" />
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
          <Link href="/hr/auditoria" className="btn-secondary text-sm !py-2 !px-3">Limpar</Link>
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
                <th className="text-left py-2.5 px-3 font-semibold">Ator</th>
                <th className="text-left py-2.5 px-3 font-semibold whitespace-nowrap">Ação</th>
                <th className="text-left py-2.5 px-3 font-semibold">Entidade</th>
                <th className="text-left py-2.5 px-3 font-semibold">Detalhe</th>
              </tr>
            </thead>
            <tbody>
              {result.entries.map((entry) => (
                <tr key={entry.id} className="border-b border-brand-light/15 align-top">
                  <td className="py-2 px-3 text-brand-soft whitespace-nowrap font-mono">
                    {formatDateTime(entry.created_at, timeZone)}
                  </td>
                  <td className="py-2 px-3 text-brand-dark">
                    <span className="block">{actorText(entry)}</span>
                    {entry.ip && <span className="block text-brand-muted font-mono">{entry.ip}</span>}
                  </td>
                  <td className="py-2 px-3 font-mono text-brand-dark whitespace-nowrap">{entry.action}</td>
                  <td className="py-2 px-3 text-brand-soft">
                    {entry.entity_type ? (
                      <>
                        <span className="block">{entry.entity_type}</span>
                        {entry.entity_id && (
                          <span className="block font-mono text-brand-muted break-all">{entry.entity_id}</span>
                        )}
                      </>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td className="py-2 px-3 text-brand-soft max-w-[420px]">
                    {entry.details ? (
                      <details>
                        <summary className="cursor-pointer text-brand-gold hover:underline">Ver detalhe</summary>
                        <pre className="mt-1 whitespace-pre-wrap break-all text-[10px] bg-brand-light/10 rounded-lg p-2 max-h-60 overflow-auto">
                          {JSON.stringify(entry.details, null, 2)}
                        </pre>
                      </details>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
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
