"use client";

import { useEffect } from "react";
import { runCronIfDue } from "@/app/hr/actions";

/**
 * Dispara o envio de emails ao visitar a página de notificações (fire & forget).
 * Modo local: Server Action autenticada que só executa se o minuto atual
 * corresponder à agenda guardada e se os emails automáticos estiverem ativos
 * (respeita o ativar/desativar e o cron do admin; sem CRON_SECRET no browser).
 * Modo cloud: mantém o fetch legado ao endpoint de cron.
 */
export default function EmailTrigger({ localMode = false }: { localMode?: boolean }) {
  useEffect(() => {
    if (localMode) {
      runCronIfDue().catch(() => {});
      return;
    }
    fetch("/api/cron/notify-emails").catch(() => {});
  }, [localMode]);
  return null;
}
