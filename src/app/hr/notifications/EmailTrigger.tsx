"use client";

import { useEffect } from "react";
import { runCronNow } from "@/app/hr/actions";

/**
 * Dispara o envio de emails ao visitar a página de notificações (fire & forget).
 * Modo local: Server Action autenticada (backend/email locais; sem CRON_SECRET no browser).
 * Modo cloud: mantém o fetch legado ao endpoint de cron.
 */
export default function EmailTrigger({ localMode = false }: { localMode?: boolean }) {
  useEffect(() => {
    if (localMode) {
      runCronNow().catch(() => {});
      return;
    }
    fetch("/api/cron/notify-emails").catch(() => {});
  }, [localMode]);
  return null;
}
