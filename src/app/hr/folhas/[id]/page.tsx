/**
 * Detalhe de uma folha de serviço (admin/RH) - deep link do DSH:
 * `/hr/folhas/<sheet_id>`.
 *
 * Página de leitura: mostra trabalhador, semana, horas, estado, empresa/obra,
 * entradas e link para a ficha do trabalhador. Não tem ações de edição ou
 * validação (essas continuam no dashboard/folha do trabalhador).
 */
import Link from "next/link";
import { notFound } from "next/navigation";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getBackend } from "@/lib/backend";
import { NotFoundError, ValidationError } from "@/lib/backend/errors";
import type { WorkSheetDTO } from "@/lib/backend/types";
import { getConfig, isLocalMode } from "@/lib/config";
import { DAY_LABELS, STATUS_LABELS, WORK_TYPE_LABELS } from "@/lib/types";
import { calcHours, calcMinutes, formatMinutes } from "@/lib/utils";

export const dynamic = "force-dynamic";

function formatDate(value: string | null | undefined): string {
  if (!value) return "-";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (match) return `${match[3]}/${match[2]}/${match[1]}`;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "-";
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${pad(parsed.getUTCDate())}/${pad(parsed.getUTCMonth() + 1)}/${parsed.getUTCFullYear()}`;
}

function formatDateTime(value: Date | string | null | undefined, timeZone: string): string {
  if (!value) return "-";
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return "-";
  return new Intl.DateTimeFormat("pt-PT", {
    dateStyle: "short",
    timeStyle: "short",
    timeZone,
  }).format(parsed);
}

function formatTime(value: string | null | undefined): string {
  if (!value) return "-";
  return value.slice(0, 5);
}

function statusBadgeClass(status: WorkSheetDTO["status"]): string {
  if (status === "reviewed") return "badge-reviewed";
  if (status === "submitted") return "badge-submitted";
  return "badge-draft";
}

export default async function HRSheetDetailPage({ params }: { params: { id: string } }) {
  // Deep link local (v10.8). No modo cloud legado a página não existe.
  if (!isLocalMode()) notFound();

  const user = await requireAdminPage();
  const actor = actorFromAuthUser(user);
  let sheet: WorkSheetDTO;
  try {
    sheet = await getBackend().getWorkSheet(actor, params.id, {
      include_entries: true,
      include_worker: true,
      include_project: true,
    });
  } catch (error) {
    // ID inexistente ou inválido -> 404 (não revela detalhes).
    if (error instanceof NotFoundError || error instanceof ValidationError) notFound();
    throw error;
  }

  const entries = sheet.work_entries ?? [];
  const totalMinutes = calcMinutes(entries);
  const totalHours = calcHours(entries);
  const timeZone = getConfig().timezone;
  const workerName = sheet.worker?.full_name || "Trabalhador não encontrado";
  const company = sheet.client || sheet.project?.client_name || "-";
  const projectName = sheet.project?.name || "-";
  const statusLabel = sheet.status ? STATUS_LABELS[sheet.status] || sheet.status : "-";
  const entriesCountLabel = `${entries.length} ${entries.length === 1 ? "entrada" : "entradas"}`;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link href="/hr" className="text-xs text-brand-muted hover:text-brand-dark transition-colors">
            ← Painel
          </Link>
          <h1 className="text-xl font-bold text-brand-dark mt-1">Folha de serviço</h1>
          <p className="text-sm text-brand-soft mt-0.5">
            Semana de {formatDate(sheet.week_start)} a {formatDate(sheet.week_end)}
          </p>
        </div>
        <span className={statusBadgeClass(sheet.status)}>{statusLabel}</span>
      </div>

      <section className="card space-y-5">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <p className="text-xs font-semibold text-brand-soft tracking-wide uppercase">Trabalhador</p>
            <p className="text-sm font-medium text-brand-dark mt-1">{workerName}</p>
            {sheet.worker?.external_ref && (
              <p className="text-xs text-brand-soft font-mono mt-0.5">{sheet.worker.external_ref}</p>
            )}
            {sheet.worker?.email && (
              <p className="text-xs text-brand-soft mt-0.5 break-all">{sheet.worker.email}</p>
            )}
          </div>
          <div>
            <p className="text-xs font-semibold text-brand-soft tracking-wide uppercase">Horas</p>
            <p className="text-sm font-medium text-brand-dark mt-1">{formatMinutes(totalMinutes)}</p>
            <p className="text-xs text-brand-soft mt-0.5">{totalHours.toLocaleString("pt-PT")} h</p>
          </div>
          <div>
            <p className="text-xs font-semibold text-brand-soft tracking-wide uppercase">Empresa</p>
            <p className="text-sm font-medium text-brand-dark mt-1">{company}</p>
            {sheet.work_number && (
              <p className="text-xs text-brand-soft mt-0.5">Nº obra: {sheet.work_number}</p>
            )}
          </div>
          <div>
            <p className="text-xs font-semibold text-brand-soft tracking-wide uppercase">Obra</p>
            <p className="text-sm font-medium text-brand-dark mt-1">{projectName}</p>
            {sheet.project?.client_name && sheet.project.client_name !== company && (
              <p className="text-xs text-brand-soft mt-0.5">{sheet.project.client_name}</p>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 border-t border-brand-light/30 pt-4">
          <div>
            <p className="text-xs font-semibold text-brand-soft tracking-wide uppercase">Submetida em</p>
            <p className="text-sm text-brand-dark mt-1">{formatDateTime(sheet.submitted_at, timeZone)}</p>
          </div>
          <div>
            <p className="text-xs font-semibold text-brand-soft tracking-wide uppercase">Última atualização</p>
            <p className="text-sm text-brand-dark mt-1">{formatDateTime(sheet.updated_at, timeZone)}</p>
          </div>
        </div>

        <div className="border-t border-brand-light/30 pt-4">
          <Link
            href={`/hr/users/${sheet.worker_id}`}
            className="inline-flex items-center gap-1.5 text-sm font-medium text-brand-dark hover:text-brand-gold transition-colors"
          >
            Ver ficha do trabalhador
            <span aria-hidden="true">→</span>
          </Link>
        </div>
      </section>

      <section className="card">
        <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
          <h2 className="text-sm font-semibold text-brand-dark">Entradas</h2>
          <span className="text-xs text-brand-soft font-mono">
            {entriesCountLabel} · {formatMinutes(totalMinutes)}
          </span>
        </div>

        {entries.length === 0 ? (
          <p className="text-sm text-brand-muted py-6 text-center">Sem entradas registadas nesta folha.</p>
        ) : (
          <div className="overflow-x-auto -mx-2">
            <table className="w-full text-sm min-w-[640px]">
              <thead>
                <tr className="text-left text-xs uppercase tracking-wide text-brand-soft border-b border-brand-light/40">
                  <th className="px-2 py-2 font-semibold">Dia</th>
                  <th className="px-2 py-2 font-semibold">Turno</th>
                  <th className="px-2 py-2 font-semibold">Horário</th>
                  <th className="px-2 py-2 font-semibold">Descrição</th>
                  <th className="px-2 py-2 font-semibold">Obra</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => {
                  const workTypeLabel = entry.work_type ? WORK_TYPE_LABELS[entry.work_type] : "";
                  const entryDate = entry.date ? formatDate(entry.date) : "";
                  return (
                    <tr key={entry.id} className="border-b border-brand-light/20 last:border-b-0 align-top">
                      <td className="px-2 py-3 whitespace-nowrap">
                        <span className="font-medium text-brand-dark">{DAY_LABELS[entry.day] || entry.day}</span>
                        {entryDate && <span className="block text-xs text-brand-soft mt-0.5">{entryDate}</span>}
                      </td>
                      <td className="px-2 py-3 whitespace-nowrap text-brand-soft">
                        {entry.shift === "afternoon" ? "Tarde" : "Manhã"}
                      </td>
                      <td className="px-2 py-3 whitespace-nowrap font-mono text-xs text-brand-dark">
                        {formatTime(entry.start_time)} - {formatTime(entry.end_time)}
                      </td>
                      <td className="px-2 py-3 text-brand-dark">
                        <span className="whitespace-pre-line">{entry.work_description || "-"}</span>
                        {workTypeLabel && (
                          <span className="block text-xs text-brand-soft mt-0.5">{workTypeLabel}</span>
                        )}
                      </td>
                      <td className="px-2 py-3 text-brand-soft">
                        {projectName}
                        {sheet.project?.client_name && (
                          <span className="block text-xs text-brand-muted mt-0.5">{sheet.project.client_name}</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
