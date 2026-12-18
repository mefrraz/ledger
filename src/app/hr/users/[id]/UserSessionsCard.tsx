"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import toast from "react-hot-toast";
import { revokeUserSession, revokeAllUserSessions } from "@/app/hr/actions";

export interface SessionView {
  id: string;
  created_at: string;
  last_seen: string;
  expires_at: string;
  ip: string | null;
  user_agent: string | null;
  revoked_at: string | null;
  status: "active" | "revoked" | "expired";
}

function formatDateTime(value: string | null): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString("pt-PT", { dateStyle: "short", timeStyle: "short" });
}

const STATUS_LABEL: Record<SessionView["status"], { label: string; className: string }> = {
  active: { label: "Ativa", className: "bg-green-100 text-green-700" },
  revoked: { label: "Revogada", className: "bg-brand-light/30 text-brand-soft" },
  expired: { label: "Expirada", className: "bg-amber-100 text-amber-800" },
};

export default function UserSessionsCard({
  userId,
  sessions,
  isSelf,
}: {
  userId: string;
  sessions: SessionView[];
  isSelf: boolean;
}) {
  const router = useRouter();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);

  const activeCount = sessions.filter((session) => session.status === "active").length;

  const handleRevoke = async (sessionId: string) => {
    setBusyId(sessionId);
    const result = await revokeUserSession(userId, sessionId);
    setBusyId(null);
    setConfirmId(null);
    if (result.error) {
      toast.error(result.error);
      return;
    }
    toast.success("Sessão revogada.");
    router.refresh();
  };

  const handleRevokeAll = async () => {
    setBusyId("all");
    const result = await revokeAllUserSessions(userId);
    setBusyId(null);
    setConfirmAll(false);
    if (result.error) {
      toast.error(result.error);
      return;
    }
    toast.success(
      result.count && result.count > 0
        ? `${result.count} sessão(ões) revogada(s).`
        : "Sessões terminadas."
    );
    if (isSelf) {
      window.location.assign("/auth/login");
      return;
    }
    router.refresh();
  };

  return (
    <div className="card space-y-4">
      <div className="flex items-center justify-between flex-wrap gap-2">
        <div>
          <h4 className="text-xs font-semibold text-brand-soft tracking-wide uppercase">Sessões</h4>
          <p className="text-xs text-brand-muted mt-0.5">
            {activeCount} ativa(s) de {sessions.length} registada(s). Revogar invalida o acesso imediatamente.
          </p>
        </div>
        {sessions.length > 0 && (
          confirmAll ? (
            <div className="flex items-center gap-2">
              <span className="text-xs text-brand-soft">
                Terminar todas as sessões{isSelf ? " (inclui a sua sessão atual)" : ""}?
              </span>
              <button
                onClick={handleRevokeAll}
                disabled={busyId === "all"}
                className="bg-red-500 text-white text-xs font-semibold px-3 py-1.5 rounded-xl hover:bg-red-600 disabled:opacity-40"
              >
                {busyId === "all" ? "..." : "Confirmar"}
              </button>
              <button onClick={() => setConfirmAll(false)} className="btn-secondary text-xs !py-1.5 !px-3">Cancelar</button>
            </div>
          ) : (
            <button
              onClick={() => setConfirmAll(true)}
              disabled={busyId !== null || activeCount === 0}
              className="btn-secondary text-xs !py-1.5 !px-3"
            >
              Terminar todas as sessões
            </button>
          )
        )}
      </div>

      {sessions.length === 0 ? (
        <p className="text-sm text-brand-muted">
          Sem sessões registadas. Sessões antigas (anteriores à v10.7) são registadas automaticamente no
          próximo acesso.
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-brand-light/30 text-brand-soft">
                <th className="text-left py-2 pr-3 font-semibold">Criada</th>
                <th className="text-left py-2 pr-3 font-semibold">Último acesso</th>
                <th className="text-left py-2 pr-3 font-semibold">Expira</th>
                <th className="text-left py-2 pr-3 font-semibold">IP / dispositivo</th>
                <th className="text-left py-2 pr-3 font-semibold">Estado</th>
                <th className="text-right py-2 font-semibold">Ação</th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((session) => {
                const status = STATUS_LABEL[session.status];
                return (
                  <tr key={session.id} className="border-b border-brand-light/15 align-top">
                    <td className="py-2 pr-3 text-brand-dark whitespace-nowrap">{formatDateTime(session.created_at)}</td>
                    <td className="py-2 pr-3 text-brand-soft whitespace-nowrap">{formatDateTime(session.last_seen)}</td>
                    <td className="py-2 pr-3 text-brand-soft whitespace-nowrap">{formatDateTime(session.expires_at)}</td>
                    <td className="py-2 pr-3 text-brand-soft max-w-[240px]">
                      <span className="block font-mono">{session.ip || "—"}</span>
                      {session.user_agent && (
                        <span className="block truncate text-brand-muted" title={session.user_agent}>
                          {session.user_agent}
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3 whitespace-nowrap">
                      <span className={`px-1.5 py-0.5 rounded-full text-[10px] font-medium ${status.className}`}>
                        {status.label}
                      </span>
                    </td>
                    <td className="py-2 text-right whitespace-nowrap">
                      {session.status === "active" &&
                        (confirmId === session.id ? (
                          <span className="inline-flex items-center gap-1">
                            <button
                              onClick={() => handleRevoke(session.id)}
                              disabled={busyId === session.id}
                              className="text-red-600 font-semibold hover:underline disabled:opacity-40"
                            >
                              Confirmar
                            </button>
                            <button onClick={() => setConfirmId(null)} className="text-brand-muted hover:underline">Cancelar</button>
                          </span>
                        ) : (
                          <button
                            onClick={() => setConfirmId(session.id)}
                            disabled={busyId !== null}
                            className="text-red-600 font-medium hover:underline disabled:opacity-40"
                          >
                            Revogar
                          </button>
                        ))}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
