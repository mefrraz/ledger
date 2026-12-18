"use client";

import { useState, useCallback } from "react";
import { format, addDays, startOfWeek } from "date-fns";
import { useRouter } from "next/navigation";
import { pt } from "date-fns/locale";
import MonthCalendar from "@/components/MonthCalendar";
import toast from "react-hot-toast";
import { markAsReviewed, adminUpdateUser, updateProfile, assignWorkerProject, removeWorkerProject } from "@/app/hr/actions";
import { calcMinutes, formatMinutes } from "@/lib/utils";
import { DAY_LABELS, WORK_TYPE_LABELS } from "@/lib/types";
import { MIN_PASSWORD_LENGTH, PASSWORD_POLICY_HINT } from "@/lib/password-policy";

const DL = DAY_LABELS;
const WT = WORK_TYPE_LABELS;

const DAY_KEYS = ["monday","tuesday","wednesday","thursday","friday","saturday"];

export default function UserProfileClient({
  userId,
  profile,
  sheets: initialSheets,
  userEmail,
  allProjects: initialAllProjects,
  workerProjects: initialWorkerProjects,
  localMode,
}: {
  userId: string;
  profile: any;
  sheets: any[];
  userEmail: string;
  allProjects: any[];
  workerProjects: any[];
  localMode: boolean;
}) {
  const [sheets] = useState(initialSheets);
  const [selectedWeek, setSelectedWeek] = useState<Date | null>(null);
  const [selectedSheet, setSelectedSheet] = useState<any>(null);
  const [showEdit, setShowEdit] = useState(false);
  const [showFullSheet, setShowFullSheet] = useState(false);
  const router = useRouter();

  const [editName, setEditName] = useState(profile.full_name);
  const [editEmail, setEditEmail] = useState(userEmail);
  const [editPassword, setEditPassword] = useState("");
  const [allProjects] = useState<any[]>(initialAllProjects);
  const [workerProjects, setWorkerProjects] = useState<any[]>(initialWorkerProjects);
  const [editSaving, setEditSaving] = useState(false);
  const [originalProjectIds, setOriginalProjectIds] = useState<string[]>([]);
  const [verificationUrl, setVerificationUrl] = useState("");

  // Find sheet by calendar-selected Sunday → compare to sheet week_start (Monday)
  const findSheet = useCallback((sunday: Date) => {
    const monday = format(addDays(sunday, 1), "yyyy-MM-dd");
    return sheets.find((s: any) => s.week_start === monday) || null;
  }, [sheets]);

  const handleWeekSelect = (sunday: Date) => {
    setSelectedWeek(sunday);
    setSelectedSheet(findSheet(sunday));
  };

  const totalMins = sheets.reduce((s: number, sh: any) => s + calcMinutes(sh.work_entries || []), 0);
  const latestSheet = sheets[0];

  // Calendar sheets map: use Sunday-based weekStart for highlighting
  const sheetSundays = new Map<string, any>();
  for (const s of sheets) {
    const sun = format(addDays(new Date(s.week_start+"T00:00:00"), -1), "yyyy-MM-dd");
    sheetSundays.set(sun, s);
  }

  const sheetWeeks = sheets.map((s: any) => {
    const sun = addDays(new Date(s.week_start+"T00:00:00"), -1);
    return { weekStart: sun, weekEnd: addDays(sun, 6), hasSheet: true, sheetId: s.id, status: s.status };
  });

  const handleValidate = async (sheetId: string) => {
    const result = await markAsReviewed(sheetId);
    if (result.success) { setSelectedSheet((prev: any) => prev?.id===sheetId ? {...prev,status:"reviewed"} : prev); toast.success("Validada!"); }
    else toast.error(result.error || "Erro ao validar");
  };

  const handleSaveEdit = async () => {
    setEditSaving(true);
    let err = false;
    if (editName !== profile.full_name) {
      const r = await updateProfile(userId, { full_name: editName });
      if (r.error) { toast.error(r.error || "Erro no nome."); err = true; }
    }
    if (editEmail !== userEmail || editPassword) {
      const payload: { email?: string; password?: string } = {};
      if (editEmail !== userEmail && editEmail.includes("@")) payload.email = editEmail;
      if (editPassword) payload.password = editPassword;
      if (Object.keys(payload).length > 0) {
        const r = await adminUpdateUser(userId, payload);
        if (r.error) { toast.error(r.error); setEditSaving(false); return; }
        if (r.verification?.url && !r.verification.sent) {
          setVerificationUrl(r.verification.url);
        } else if (r.verification?.sent) {
          toast.success("Email alterado. Link de verificação enviado para o novo endereço.");
        }
      }
    }
    if (!err) { toast.success("Guardado!"); router.refresh(); }
    setEditSaving(false); setShowEdit(false); setEditPassword("");

    // Sync worker_projects assignments (server actions: backend local / Supabase no cloud).
    const newIds = new Set(workerProjects.map((p) => p.id));
    const oldIds = new Set(originalProjectIds);
    for (const pid of Array.from(oldIds)) {
      if (!newIds.has(pid)) {
        const r = await removeWorkerProject(userId, pid);
        if (r.error) toast.error(r.error);
      }
    }
    for (const pid of Array.from(newIds)) {
      if (!oldIds.has(pid)) {
        const r = await assignWorkerProject(userId, pid);
        if (r.error) toast.error(r.error);
      }
    }
  };

  return (
    <div className="space-y-6">
      {/* Top card: name + stats + obras below name */}
      <div className="card">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-6">
          <div>
            <h2 className="text-2xl font-bold text-brand-dark">{profile.full_name}</h2>
            <p className="text-sm text-brand-dark font-medium mt-0.5">{userEmail || "Sem email"}</p>
            {/* Obras below name */}
            <div className="flex flex-wrap gap-2 mt-3">
              {workerProjects.map((p: any) => (
                <span key={p.id} className="text-xs bg-brand-gold/10 text-brand-dark font-medium px-2.5 py-1 rounded-full">{p.name}</span>
              ))}
              {workerProjects.length===0 && <span className="text-xs text-brand-muted">Nenhuma obra</span>}
            </div>
          </div>
          <div className="flex gap-8 text-right shrink-0">
            <div><span className="block text-3xl font-bold font-mono text-brand-dark tracking-tight">{formatMinutes(totalMins)}</span><span className="text-xs text-brand-muted tracking-wide uppercase">Horas totais</span></div>
            <div><span className="block text-3xl font-bold font-mono text-brand-dark tracking-tight">{sheets.length}</span><span className="text-xs text-brand-muted tracking-wide uppercase">Folhas</span></div>
            <div><span className="block text-3xl font-bold font-mono text-brand-dark tracking-tight">{latestSheet?format(new Date(latestSheet.week_start+"T00:00:00"),"dd/MM",{locale:pt}):"—"}</span><span className="text-xs text-brand-muted tracking-wide uppercase">Última folha</span></div>
          </div>
        </div>
        <button onClick={() => { setEditName(profile.full_name); setEditEmail(userEmail); setVerificationUrl(""); setOriginalProjectIds(workerProjects.map(p => p.id)); setShowEdit(true); }} className="btn-secondary text-xs !py-1.5 !px-3 mt-4">Editar</button>
      </div>

      {/* Calendar + Sheet detail side by side — compact */}
      <div className="flex flex-col lg:flex-row gap-4 items-start">
        {/* Calendar — natural height, no forced sizing */}
        <div className="card !p-4 w-full lg:w-[260px] shrink-0">
          <MonthCalendar sheets={sheetWeeks} selectedWeek={selectedWeek} onSelectWeek={handleWeekSelect} />
        </div>

        {/* Sheet preview — compact, same height as calendar */}
        <div className="card !p-4 flex-1 self-stretch flex flex-col">
          {!selectedWeek ? (
            <div className="flex-1 flex items-center justify-center text-brand-muted text-sm">Selecione uma semana no calendário</div>
          ) : !selectedSheet ? (
            <div className="flex-1 flex items-center justify-center">
              <div className="text-center"><p className="text-brand-muted text-sm mb-1">Nenhuma folha esta semana</p><p className="text-xs text-brand-soft">{format(selectedWeek,"dd/MM",{locale:pt})} – {format(addDays(selectedWeek,6),"dd/MM/yyyy",{locale:pt})}</p></div>
            </div>
          ) : (
            <div className="flex flex-col h-full">
              <div className="flex items-center justify-between mb-2">
                <h4 className="text-sm font-bold text-brand-dark">Semana {format(new Date(selectedSheet.week_start+"T00:00:00"),"dd/MM",{locale:pt})}</h4>
                <span className={selectedSheet.status==="draft"?"badge-draft text-[10px]":selectedSheet.status==="submitted"?"badge-submitted text-[10px]":"badge-reviewed text-[10px]"}>{selectedSheet.status==="draft"?"Rascunho":selectedSheet.status==="submitted"?"Submetida":"Validada"}</span>
              </div>
              <div className="text-xs text-brand-soft mb-2">{selectedSheet.client||"—"} · Obra {selectedSheet.work_number||"—"}</div>
              {/* Days — compact list with shifts */}
              <div className="space-y-0.5 flex-1">
                {DAY_KEYS.map(day => {
                  const dayEntries = (selectedSheet.work_entries||[]).filter((x:any) => x.day === day);
                  if (dayEntries.length === 0) return null;
                  return dayEntries.map((e: any) => {
                    if (!e || (!e.work_description && !e.start_time)) return null;
                    const shiftLabel = e.shift === "afternoon" ? "T" : "M";
                    return (
                      <div key={`${day}-${e.shift}`} className="flex items-center gap-2 text-xs py-0.5">
                        <span className="font-semibold text-brand-dark w-6 shrink-0">{DL[day].replace(" Feira","").replace("á","")}</span>
                        <span className={`text-[9px] px-1 rounded ${e.shift === "afternoon" ? "bg-blue-100 text-blue-700" : "bg-amber-100 text-amber-800"}`}>{shiftLabel}</span>
                        <span className="text-brand-soft truncate">{e.work_description||"—"}</span>
                        {e.start_time && e.end_time && (
                          <span className="font-mono text-brand-dark ml-auto shrink-0">{e.start_time.substring(0,5)}–{e.end_time.substring(0,5)}</span>
                        )}
                      </div>
                    );
                  });
                })}
              </div>
              <div className="flex items-center justify-between gap-2 pt-2 mt-auto border-t border-brand-light/20">
                <span className="text-xs font-mono text-brand-dark">{formatMinutes(calcMinutes(selectedSheet.work_entries||[]))}</span>
                <div className="flex gap-2">
                  <button onClick={() => setShowFullSheet(true)} className="text-xs text-brand-gold font-medium hover:underline">Ver folha</button>
                  {selectedSheet.status==="submitted" && (
                    <button onClick={() => handleValidate(selectedSheet.id)} className="text-xs text-success font-medium hover:underline">Validar</button>
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Full sheet modal */}
      {showFullSheet && selectedSheet && (
        <div className="fixed inset-0 z-[100] flex items-start justify-center bg-black/50 overflow-y-auto py-8" onClick={() => setShowFullSheet(false)}>
          <div className="bg-white rounded-2xl shadow-2xl p-6 w-full max-w-3xl mx-4 space-y-5 my-auto" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <div>
                <h3 className="text-lg font-bold text-brand-dark">Folha de Serviço</h3>
                <p className="text-sm text-brand-soft">Semana {format(new Date(selectedSheet.week_start+"T00:00:00"),"dd/MM",{locale:pt})} – {format(new Date(selectedSheet.week_end+"T00:00:00"),"dd/MM/yyyy",{locale:pt})}</p>
              </div>
              <span className={selectedSheet.status==="draft"?"badge-draft":selectedSheet.status==="submitted"?"badge-submitted":"badge-reviewed"}>{selectedSheet.status==="draft"?"Rascunho":selectedSheet.status==="submitted"?"Submetida":"Validada"}</span>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 text-sm">
              <div><span className="text-xs text-brand-muted">Cliente</span><p className="text-brand-dark font-medium">{selectedSheet.client||"—"}</p></div>
              <div><span className="text-xs text-brand-muted">Nº Obra</span><p className="text-brand-dark font-medium">{selectedSheet.work_number||"—"}</p></div>
              <div><span className="text-xs text-brand-muted">Total</span><p className="text-brand-dark font-mono font-bold">{formatMinutes(calcMinutes(selectedSheet.work_entries||[]))}</p></div>
            </div>

            {/* Full table with all data */}
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-brand-light/30">
                    <th className="text-left py-2 px-1 font-semibold text-brand-soft">Dia</th>
                    <th className="text-left py-2 px-1 font-semibold text-brand-soft">Trabalho</th>
                    <th className="text-left py-2 px-1 font-semibold text-brand-soft">Tipo</th>
                    <th className="text-left py-2 px-1 font-semibold text-brand-soft">Data</th>
                    <th className="text-left py-2 px-1 font-semibold text-brand-soft">Horário</th>
                    <th className="text-left py-2 px-1 font-semibold text-brand-soft">Aval.</th>
                    <th className="text-left py-2 px-1 font-semibold text-brand-soft">Rubrica</th>
                    <th className="text-left py-2 px-1 font-semibold text-brand-soft">Obs.</th>
                  </tr>
                </thead>
                <tbody>
                  {DAY_KEYS.map(day => {
                    const dayEntries = (selectedSheet.work_entries||[]).filter((x:any) => x.day === day);
                    if (dayEntries.length === 0) return null;
                    return dayEntries.map((e: any) => (
                      <tr key={`${day}-${e.shift}`} className={`border-b border-brand-light/10 ${e.shift === "afternoon" ? "bg-blue-50/30" : ""}`}>
                        <td className="py-1.5 px-1 font-semibold text-brand-dark">
                          {DL[day]}
                          <span className={`ml-1 text-[9px] ${e.shift === "afternoon" ? "text-blue-600" : "text-amber-600"}`}>
                            {e.shift === "afternoon" ? "T" : "M"}
                          </span>
                        </td>
                        <td className="py-1.5 px-1 text-brand-soft">{e.work_description||"—"}</td>
                        <td className="py-1.5 px-1 text-brand-soft">{WT[e.work_type]||"—"}</td>
                        <td className="py-1.5 px-1 text-brand-soft font-mono">{e.date||"—"}</td>
                        <td className="py-1.5 px-1 text-brand-dark font-mono">{e.start_time&&e.end_time?`${e.start_time.substring(0,5)}–${e.end_time.substring(0,5)}`:"—"}</td>
                        <td className="py-1.5 px-1 text-brand-soft">{e.evaluation||"—"}</td>
                        <td className="py-1.5 px-1 text-brand-soft">{e.signature||"—"}</td>
                        <td className="py-1.5 px-1 text-brand-soft">{e.observations||"—"}</td>
                      </tr>
                    ));
                  })}
                </tbody>
              </table>
            </div>

            <div className="flex gap-3 justify-between pt-2">
              <div className="flex gap-2">
                <a href={`/api/export-sheet/${selectedSheet.id}`} className="btn-secondary text-xs !py-1.5 !px-3">Exportar Word</a>
                {selectedSheet.status==="submitted" && (
                  <button onClick={() => handleValidate(selectedSheet.id)} className="btn-primary text-xs !py-1.5 !px-3">Validar</button>
                )}
              </div>
              <button onClick={() => setShowFullSheet(false)} className="btn-ghost text-xs !py-1.5 !px-3">← Voltar</button>
            </div>
          </div>
        </div>
      )}

      {showEdit && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 overflow-y-auto py-8" onClick={() => setShowEdit(false)}>
          <div className="bg-white rounded-2xl shadow-2xl p-6 w-full max-w-lg mx-4 space-y-4 max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
            <h3 className="text-lg font-bold text-brand-dark">Editar {profile.full_name}</h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div><label className="label-field">Nome</label><input type="text" value={editName} onChange={e => setEditName(e.target.value)} className="input-field" /></div>
              <div><label className="label-field">Email</label><input type="email" value={editEmail} onChange={e => setEditEmail(e.target.value)} className="input-field" /></div>
              <div className="sm:col-span-2"><label className="label-field">Nova password (opcional)</label><input type="password" value={editPassword} onChange={e => setEditPassword(e.target.value)} className="input-field" placeholder="Deixar vazio = manter atual" minLength={MIN_PASSWORD_LENGTH} /><p className="text-xs text-brand-muted mt-1">{PASSWORD_POLICY_HINT}</p></div>
            </div>
            {verificationUrl && (
              <div className="rounded-xl bg-amber-50 border border-amber-200 p-3 space-y-1">
                <p className="text-xs text-amber-800">
                  O email foi alterado, mas o envio do link de verificação falhou. Copie o link (válido 24 horas):
                </p>
                <input readOnly value={verificationUrl} className="input-field text-xs font-mono" onFocus={(e) => e.currentTarget.select()} />
              </div>
            )}
            <div>
              <label className="label-field">Obras</label>
              <div className="flex flex-wrap gap-2 mb-2">{workerProjects.map((p:any)=>(<span key={p.id} className="text-xs bg-brand-gold/10 text-brand-dark font-medium px-2.5 py-1 rounded-full flex items-center gap-1">{p.name}<button onClick={() => setWorkerProjects(prev => prev.filter(x => x.id !== p.id))} className="text-brand-muted hover:text-red-500 ml-1 font-bold">&times;</button></span>))}</div>
              <select onChange={e => { if(e.target.value && !workerProjects.find(p=>p.id===e.target.value)) { const p = allProjects.find(x=>x.id===e.target.value); if(p) setWorkerProjects(prev => [...prev, p]); e.target.value=""; } }} defaultValue="" className="input-field text-sm"><option value="">Adicionar obra…</option>{allProjects.filter(p => !workerProjects.some(wp => wp.id === p.id)).map((p:any) => (<option key={p.id} value={p.id}>{p.name}</option>))}</select>
            </div>
            <div className="flex gap-3 justify-end pt-2"><button onClick={() => setShowEdit(false)} className="btn-secondary !py-2 !px-4 text-sm">Cancelar</button><button onClick={handleSaveEdit} disabled={editSaving} className="btn-primary !py-2 !px-4 text-sm">{editSaving?"A guardar…":"Guardar"}</button></div>
          </div>
        </div>
      )}
    </div>
  );
}
