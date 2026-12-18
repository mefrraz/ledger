"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { updateProfile, adminUpdateUser, changeOwnPassword } from "@/app/hr/actions";

export default function SettingsForm({ userId, fullName, userEmail }: { userId: string; fullName: string; userEmail: string }) {
  const [name, setName] = useState(fullName);
  const [email, setEmail] = useState(userEmail);
  const [currentPassword, setCurrentPassword] = useState("");
  const [password, setPassword] = useState("");
  const [saving, setSaving] = useState(false);
  const router = useRouter();

  const handle = async () => {
    setSaving(true);
    let err = false;
    let passwordChanged = false;

    if (name !== fullName) {
      const r = await updateProfile(userId, { full_name: name });
      if (r.error) { toast.error(r.error || "Erro ao guardar nome."); err = true; }
    }

    if (email !== userEmail && email.includes("@")) {
      const r = await adminUpdateUser(userId, { email });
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
      toast.success(passwordChanged ? "Guardado. Password alterada." : "Guardado!");
      setPassword("");
      setCurrentPassword("");
      router.refresh();
    }
    setSaving(false);
  };

  return (
    <div className="card space-y-4">
      <h4 className="text-xs font-semibold text-brand-soft tracking-wide uppercase">Editar</h4>
      <div><label className="label-field">Nome</label><input type="text" value={name} onChange={(e) => setName(e.target.value)} className="input-field" /></div>
      <div><label className="label-field">Email</label><input type="email" value={email} onChange={(e) => setEmail(e.target.value)} className="input-field" /></div>
      <div><label className="label-field">Password atual (só se for alterar a password)</label><input type="password" autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} className="input-field" placeholder="Password atual" /></div>
      <div><label className="label-field">Nova password (opcional)</label><input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} className="input-field" placeholder="Deixar vazio = manter" minLength={8} /></div>
      <button onClick={handle} disabled={saving} className="btn-primary text-sm">{saving ? "A guardar…" : "Guardar"}</button>
    </div>
  );
}
