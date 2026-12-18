"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { formatMinutes } from "@/lib/utils";
import { updateProfile, changeOwnPassword } from "@/app/hr/actions";

export default function WorkerSettingsClient({ userId, profile, totalMins, sheetsCount, projects }: { userId: string; profile: any; totalMins: number; sheetsCount: number; projects: any[] }) {
  const [name, setName] = useState(profile?.full_name || "");
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const router = useRouter();

  const handle = async () => {
    setSaving(true);
    let err = false;
    let passwordChanged = false;

    if (name !== profile?.full_name) {
      const r = await updateProfile(userId, { full_name: name });
      if (r.error) { toast.error(r.error); err = true; }
    }

    if (password) {
      if (!currentPassword) {
        toast.error("Indique a password atual para a alterar.");
        err = true;
      } else {
        const r = await changeOwnPassword(currentPassword, password);
        if (r.error) {
          toast.error(r.error);
          err = true;
        } else {
          passwordChanged = true;
        }
      }
    }

    if (!err) {
      toast.success(passwordChanged ? "Password alterada." : "Guardado!");
      setPassword("");
      setCurrentPassword("");
      if (passwordChanged) router.refresh();
    }
    setSaving(false);
  };

  return (
    <div className="space-y-6">
      <h2 className="text-lg font-bold text-brand-dark">O meu perfil</h2>

      <div className="grid grid-cols-3 gap-3">
        <div className="stat-card text-center"><span className="stat-value">{formatMinutes(totalMins)}</span><span className="stat-label">Horas totais</span></div>
        <div className="stat-card text-center"><span className="stat-value">{sheetsCount}</span><span className="stat-label">Folhas</span></div>
        <div className="stat-card text-center"><span className="stat-value">{projects.length}</span><span className="stat-label">Obras</span></div>
      </div>

      <div className="card">
        <h4 className="text-xs font-semibold text-brand-soft tracking-wide uppercase mb-3">As minhas obras</h4>
        {projects.length > 0 ? (
          <div className="flex flex-wrap gap-2">
            {projects.map((p: any) => (
              <span key={p.id} className="text-sm bg-brand-gold/10 text-brand-dark font-medium px-3 py-2 rounded-xl">
                {p.name}
                {p.client?.name && <span className="block text-xs text-brand-muted font-normal mt-0.5">{p.client.name}</span>}
              </span>
            ))}
          </div>
        ) : (
          <p className="text-sm text-brand-muted">Ainda não tem obras atribuídas. Contacte o administrador.</p>
        )}
      </div>

      <div className="card space-y-4">
        <h4 className="text-xs font-semibold text-brand-soft tracking-wide uppercase">Editar dados</h4>
        <div><label className="label-field">Nome</label><input type="text" value={name} onChange={(e) => setName(e.target.value)} className="input-field" /></div>
        <div><label className="label-field">Password atual (só se for alterar a password)</label><input type="password" autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} className="input-field" placeholder="Password atual" /></div>
        <div><label className="label-field">Nova password (opcional)</label><input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} className="input-field" placeholder="Deixar vazio = manter" minLength={8} /></div>
        <button onClick={handle} disabled={saving} className="btn-primary text-sm">{saving ? "A guardar…" : "Guardar"}</button>
      </div>
    </div>
  );
}
