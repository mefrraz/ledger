"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import DeleteUserButton from "./DeleteUserButton";
import { sendUserVerificationEmail, setUserDisabled } from "@/app/hr/actions";

function formatDateTime(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("pt-PT", { dateStyle: "short", timeStyle: "short" });
}

export default function UserAccountCard({
  userId,
  userName,
  email,
  disabled: initialDisabled,
  emailVerifiedAt,
  lastLoginAt,
  sheetsCount,
  projectsCount,
  localMode,
}: {
  userId: string;
  userName: string;
  email: string;
  disabled: boolean;
  emailVerifiedAt: string | null;
  lastLoginAt: string | null;
  sheetsCount: number;
  projectsCount: number;
  localMode: boolean;
}) {
  const router = useRouter();
  const [disabled, setDisabled] = useState(initialDisabled);
  const verified = Boolean(emailVerifiedAt);
  const [busy, setBusy] = useState(false);
  const [confirmDisable, setConfirmDisable] = useState(false);
  const [verificationUrl, setVerificationUrl] = useState("");

  const hasHistory = sheetsCount > 0 || projectsCount > 0;
  const blockedReason = hasHistory
    ? `A conta tem ${sheetsCount} folha(s) de serviço e ${projectsCount} obra(s) associadas. A eliminação está bloqueada para preservar o histórico; use "Desativar conta".`
    : null;

  const handleVerification = async () => {
    setBusy(true);
    setVerificationUrl("");
    const result = await sendUserVerificationEmail(userId);
    setBusy(false);
    if (result.error) {
      toast.error(result.error);
      return;
    }
    if (result.sent) {
      toast.success(`Email de verificação enviado para ${email}.`);
      return;
    }
    if (result.url) setVerificationUrl(result.url);
    toast.error(result.reason || "Não foi possível enviar o email. Use o link de fallback.");
  };

  const handleToggleDisabled = async () => {
    setBusy(true);
    const next = !disabled;
    const result = await setUserDisabled(userId, next);
    setBusy(false);
    setConfirmDisable(false);
    if (result.error) {
      toast.error(result.error);
      return;
    }
    setDisabled(next);
    toast.success(next ? "Conta desativada. As sessões foram terminadas." : "Conta reativada.");
    router.refresh();
  };

  const copyVerificationUrl = async () => {
    try {
      await navigator.clipboard.writeText(verificationUrl);
      toast.success("Link copiado.");
    } catch {
      toast.error("Não foi possível copiar. Selecione o link manualmente.");
    }
  };

  return (
    <div className="card space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <h4 className="text-xs font-semibold text-brand-soft tracking-wide uppercase">Estado da conta</h4>
        <span
          className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${
            disabled ? "bg-red-100 text-red-700" : "bg-green-100 text-green-700"
          }`}
        >
          {disabled ? "Desativada" : "Ativa"}
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-sm">
        <div>
          <span className="block text-xs text-brand-muted">Email</span>
          <span className="text-brand-dark break-all">{email || "—"}</span>
          <span className="block text-xs mt-0.5">
            {verified ? (
              <span className="text-green-700">Verificado</span>
            ) : (
              <span className="text-amber-700">Não verificado</span>
            )}
          </span>
        </div>
        <div>
          <span className="block text-xs text-brand-muted">Último login</span>
          <span className="text-brand-dark">{formatDateTime(lastLoginAt)}</span>
        </div>
        <div>
          <span className="block text-xs text-brand-muted">Histórico</span>
          <span className="text-brand-dark">{sheetsCount} folha(s) · {projectsCount} obra(s)</span>
        </div>
      </div>

      {!verified && localMode && (
        <div className="rounded-xl bg-amber-50 border border-amber-200 p-3 space-y-2">
          <p className="text-xs text-amber-800">
            O email desta conta ainda não foi confirmado. O login não é bloqueado; o estado fica visível
            aqui e na área do trabalhador.
          </p>
          <button onClick={handleVerification} disabled={busy} className="btn-secondary text-xs !py-1.5 !px-3">
            {busy ? "A enviar..." : "Enviar email de verificação"}
          </button>
          {verificationUrl && (
            <div className="space-y-1">
              <p className="text-xs text-amber-800">
                O envio falhou. Copie o link de verificação (válido 24 horas, uso único):
              </p>
              <div className="flex gap-2">
                <input readOnly value={verificationUrl} className="input-field text-xs flex-1 font-mono" />
                <button onClick={copyVerificationUrl} className="btn-secondary text-xs !py-1.5 !px-3">Copiar</button>
              </div>
            </div>
          )}
        </div>
      )}

      {localMode && (
        <div className="flex items-center gap-2 flex-wrap">
          {!disabled ? (
            confirmDisable ? (
              <>
                <span className="text-xs text-brand-soft">Desativar a conta e terminar todas as sessões?</span>
                <button onClick={handleToggleDisabled} disabled={busy} className="bg-amber-500 text-white text-xs font-semibold px-3 py-1.5 rounded-xl hover:bg-amber-600 disabled:opacity-40">
                  {busy ? "..." : "Confirmar desativação"}
                </button>
                <button onClick={() => setConfirmDisable(false)} className="btn-secondary text-xs !py-1.5 !px-3">Cancelar</button>
              </>
            ) : (
              <button onClick={() => setConfirmDisable(true)} disabled={busy} className="btn-secondary text-xs !py-1.5 !px-3">
                Desativar conta
              </button>
            )
          ) : (
            <button onClick={handleToggleDisabled} disabled={busy} className="btn-secondary text-xs !py-1.5 !px-3">
              {busy ? "..." : "Reativar conta"}
            </button>
          )}
        </div>
      )}

      {localMode && blockedReason && (
        <div className="rounded-xl bg-brand-gold/5 border border-brand-light/40 p-3">
          <p className="text-xs text-brand-soft">{blockedReason}</p>
        </div>
      )}
      <DeleteUserButton
        userId={userId}
        userName={userName}
        localMode={localMode}
        blockedReason={localMode ? blockedReason : null}
      />
    </div>
  );
}
