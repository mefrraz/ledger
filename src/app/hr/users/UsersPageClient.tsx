"use client";

import { useState } from "react";
import Link from "next/link";
import { format } from "date-fns";
import { pt } from "date-fns/locale";
import { calcMinutes, formatMinutes } from "@/lib/utils";
import toast from "react-hot-toast";
import AddUserButton from "./AddUserButton";
import BulkTransfer from "./BulkTransfer";
import BulkActions from "./BulkActions";

export interface UsersProjectOption {
  id: string;
  name: string;
  number?: string | null;
  client?: { name?: string | null } | null;
}

export default function UsersPageClient({
  workers,
  sheets,
  projects,
  localMode,
}: {
  workers: any[];
  sheets: any[];
  projects: UsersProjectOption[];
  localMode: boolean;
}) {
  const [search, setSearch] = useState("");
  const [filterProject, setFilterProject] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const handleResendInvite = async (userId: string, name: string) => {
    const res = await fetch("/api/resend-invite", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userId }),
    });
    const data = await res.json();
    if (data.error) { toast.error(data.error); return; }
    toast.success(`Convite reenviado para ${name}.`);
  };

  const latestByWorker = new Map<string, any>();
  for (const s of sheets) { if (!latestByWorker.has(s.worker_id)) latestByWorker.set(s.worker_id, s); }

  const workerProjects = new Map<string, string>();
  for (const s of sheets) {
    if (s.project_id && !workerProjects.has(s.worker_id)) workerProjects.set(s.worker_id, s.project_id);
  }

  let filtered = workers;
  if (search) filtered = filtered.filter((w) => w.full_name.toLowerCase().includes(search.toLowerCase()));
  if (filterProject) filtered = filtered.filter((w) => workerProjects.get(w.id) === filterProject);

  const toggleSelect = (id: string) => {
    setSelected((prev) => { const next = new Set(prev); if (next.has(id)) next.delete(id); else next.add(id); return next; });
  };
  const toggleAll = () => {
    if (selected.size === filtered.length) setSelected(new Set());
    else setSelected(new Set(filtered.map((w) => w.id)));
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div><h2 className="text-lg font-bold text-brand-dark">Utilizadores</h2><p className="text-sm text-brand-soft mt-0.5">{workers.length} trabalhadores</p></div>
        <div className="flex items-center gap-2">
          <BulkTransfer workers={workers.map((w) => ({ id: w.id, full_name: w.full_name }))} projects={projects} />
          <Link href="/hr/users/import" className="btn-secondary text-sm !py-2 !px-4">Importar CSV</Link>
          <AddUserButton />
        </div>
      </div>

      <BulkActions
        workers={workers.map((w) => ({ id: w.id, full_name: w.full_name, email: w.email }))}
        selected={selected}
        onClear={() => setSelected(new Set())}
        projects={projects}
        localMode={localMode}
      />

      <div className="flex flex-col sm:flex-row gap-2">
        <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} className="input-field flex-1" placeholder="Pesquisar por nome..." />
        <select value={filterProject} onChange={(e) => setFilterProject(e.target.value)} className="input-field sm:w-48">
          <option value="">Todas as obras</option>
          {projects.map((p) => (<option key={p.id} value={p.id}>{p.name}</option>))}
        </select>
      </div>

      <div className="card !p-0 overflow-hidden">
        <table className="w-full text-sm table-fixed">
          <thead><tr className="border-b border-brand-light/30 bg-brand-gold/5"><th className="py-3 px-4 w-10"><input type="checkbox" checked={filtered.length > 0 && selected.size === filtered.length} onChange={toggleAll} className="rounded" /></th><th className="text-left py-3 px-4 font-semibold text-brand-dark text-xs tracking-wide">Nome</th><th className="text-left py-3 px-4 font-semibold text-brand-dark text-xs tracking-wide hidden sm:table-cell">Email</th><th className="text-left py-3 px-4 font-semibold text-brand-dark text-xs tracking-wide hidden md:table-cell">Última folha</th><th className="text-left py-3 px-4 font-semibold text-brand-dark text-xs tracking-wide hidden md:table-cell">Horas</th><th className="text-left py-3 px-4 font-semibold text-brand-dark text-xs tracking-wide hidden lg:table-cell">Registo</th></tr></thead>
          <tbody>{filtered.map((w) => { const l = latestByWorker.get(w.id); const m = calcMinutes(l?.work_entries || []); const notOnboarded = w.onboarded === false; return (<tr key={w.id} className={`border-b border-brand-light/20 hover:bg-brand-gold/5 transition-colors ${notOnboarded ? "bg-red-50/30" : ""}`}><td className="py-3 px-4"><input type="checkbox" checked={selected.has(w.id)} onChange={() => toggleSelect(w.id)} className="rounded" /></td><td className="py-3 px-4"><Link href={`/hr/users/${w.id}`} prefetch={false} className="text-brand-dark hover:text-brand-gold font-medium">{w.full_name}</Link>{notOnboarded && <span className="ml-2 text-[10px] bg-red-100 text-red-700 px-1.5 py-0.5 rounded-full">Pendente</span>}</td><td className="py-3 px-4 text-brand-soft hidden sm:table-cell text-xs">{w.email || "—"}</td><td className="py-3 px-4 text-brand-soft hidden md:table-cell font-mono text-xs">{l ? format(new Date(l.week_start + "T00:00:00"), "dd/MM/yy", { locale: pt }) : "—"}</td><td className="py-3 px-4 text-brand-dark hidden md:table-cell font-mono text-xs">{l ? formatMinutes(m) : "—"}</td><td className="py-3 px-4 text-brand-muted hidden lg:table-cell text-xs font-mono">{format(new Date(w.created_at), "dd/MM/yy", { locale: pt })}</td><td className="py-3 px-2">{notOnboarded && <button onClick={() => handleResendInvite(w.id, w.full_name)} className="text-[10px] text-brand-gold hover:underline whitespace-nowrap">Reenviar convite</button>}</td></tr>); })}</tbody>
        </table>
        {filtered.length === 0 && <div className="text-center py-12 text-brand-muted text-sm">Nenhum resultado.</div>}
      </div>
    </div>
  );
}
