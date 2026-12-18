import { describe, expect, it } from "vitest";
import {
  computeRunStatus,
  evaluateScheduledRun,
  formatRunDetail,
} from "@/lib/cron/automation";

const LISBON = "Europe/Lisbon";

describe("cron automation: decisão de execução agendada", () => {
  it("corre quando o minuto local corresponde à agenda", () => {
    const due = evaluateScheduledRun({
      schedule: "0 9 * * *",
      now: new Date("2026-12-16T09:00:00Z"),
      timeZone: LISBON,
      lastScheduledSlot: null,
      lastRunStatus: null,
      lastRunMode: null,
    });
    expect(due).toEqual({ due: true, slot: "2026-12-16T09:00" });
  });

  it("não corre fora da agenda", () => {
    const off = evaluateScheduledRun({
      schedule: "0 9 * * *",
      now: new Date("2026-12-16T09:01:00Z"),
      timeZone: LISBON,
      lastScheduledSlot: null,
      lastRunStatus: null,
      lastRunMode: null,
    });
    expect(off).toMatchObject({ due: false, reason: "fora da agenda" });
  });

  it("dedupe: não repete no mesmo minuto local", () => {
    const again = evaluateScheduledRun({
      schedule: "* * * * *",
      now: new Date("2026-12-16T09:00:30Z"),
      timeZone: LISBON,
      lastScheduledSlot: "2026-12-16T09:00",
      lastRunStatus: "success",
      lastRunMode: "scheduled",
    });
    expect(again).toMatchObject({ due: false, reason: "já executado neste minuto" });
  });

  it("após erro agendado tenta de novo no minuto seguinte, mesmo fora da agenda", () => {
    const retry = evaluateScheduledRun({
      schedule: "0 9 * * *",
      now: new Date("2026-12-16T09:01:00Z"),
      timeZone: LISBON,
      lastScheduledSlot: "2026-12-16T09:00",
      lastRunStatus: "error",
      lastRunMode: "scheduled",
    });
    expect(retry).toEqual({ due: true, slot: "2026-12-16T09:01", retry: true });

    // O mesmo minuto do erro não repete.
    const sameMinute = evaluateScheduledRun({
      schedule: "0 9 * * *",
      now: new Date("2026-12-16T09:00:45Z"),
      timeZone: LISBON,
      lastScheduledSlot: "2026-12-16T09:00",
      lastRunStatus: "error",
      lastRunMode: "scheduled",
    });
    expect(sameMinute.due).toBe(false);

    // Erro manual não provoca retry automático.
    const manualError = evaluateScheduledRun({
      schedule: "0 9 * * *",
      now: new Date("2026-12-16T09:01:00Z"),
      timeZone: LISBON,
      lastScheduledSlot: "2026-12-16T09:00",
      lastRunStatus: "error",
      lastRunMode: "manual",
    });
    expect(manualError).toMatchObject({ due: false, reason: "fora da agenda" });

    // Falhas parciais (alguns envios falharam) também tentam de novo.
    const partialRetry = evaluateScheduledRun({
      schedule: "0 9 * * *",
      now: new Date("2026-12-16T09:01:00Z"),
      timeZone: LISBON,
      lastScheduledSlot: "2026-12-16T09:00",
      lastRunStatus: "partial",
      lastRunMode: "scheduled",
    });
    expect(partialRetry).toEqual({ due: true, slot: "2026-12-16T09:01", retry: true });
  });

  it("corre no minuto seguinte se a última execução foi skipped (não é erro)", () => {
    const next = evaluateScheduledRun({
      schedule: "0 9 * * *",
      now: new Date("2026-12-16T09:01:00Z"),
      timeZone: LISBON,
      lastScheduledSlot: "2026-12-16T09:00",
      lastRunStatus: "skipped",
      lastRunMode: "scheduled",
    });
    expect(next.due).toBe(false);
  });

  it("não sobrepõe uma execução em curso; retoma se o estado running estiver antigo", () => {
    const busy = evaluateScheduledRun({
      schedule: "0 9 * * *",
      now: new Date("2026-12-16T09:00:00Z"),
      timeZone: LISBON,
      lastScheduledSlot: "2026-12-16T08:59",
      lastRunStatus: "running",
      lastRunMode: "scheduled",
      lastRunAt: new Date("2026-12-16T08:59:30Z"),
    });
    expect(busy).toMatchObject({ due: false, reason: "execução anterior ainda em curso" });

    const stale = evaluateScheduledRun({
      schedule: "0 9 * * *",
      now: new Date("2026-12-16T09:00:00Z"),
      timeZone: LISBON,
      lastScheduledSlot: "2026-12-16T08:45",
      lastRunStatus: "running",
      lastRunMode: "scheduled",
      lastRunAt: new Date("2026-12-16T08:45:00Z"),
    });
    expect(stale).toEqual({ due: true, slot: "2026-12-16T09:00" });

    // Estado running antigo fora da agenda: tenta de novo no minuto seguinte.
    const staleRetry = evaluateScheduledRun({
      schedule: "0 9 * * *",
      now: new Date("2026-12-16T09:01:00Z"),
      timeZone: LISBON,
      lastScheduledSlot: "2026-12-16T08:45",
      lastRunStatus: "running",
      lastRunMode: "scheduled",
      lastRunAt: new Date("2026-12-16T08:45:00Z"),
    });
    expect(staleRetry).toEqual({ due: true, slot: "2026-12-16T09:01", retry: true });
  });
});

describe("cron automation: estado e resumo", () => {
  it("calcula o estado a partir do resultado", () => {
    expect(computeRunStatus({ skipped: true, reason: "transporte" })).toBe("skipped");
    expect(computeRunStatus({})).toBe("success");
    expect(computeRunStatus({ notifications: { sent: 1, failed: 0 } })).toBe("success");
    expect(computeRunStatus({ notifications: { sent: 1, failed: 1 } })).toBe("partial");
    expect(
      computeRunStatus({ reminders: { sent: 0, failed: 2 }, stats: { sent: 3, failed: 0 } })
    ).toBe("partial");
  });

  it("formata o resumo legível sem segredos", () => {
    expect(formatRunDetail({ skipped: true, reason: "emails automáticos desativados" })).toBe(
      "emails automáticos desativados"
    );
    expect(formatRunDetail({})).toBe("Sem emails pendentes.");
    expect(
      formatRunDetail({
        notifications: { sent: 1, failed: 0, grouped: 2 },
        reminders: { sent: 2, failed: 1 },
        stats: { sent: 3, failed: 0 },
        fridayReminders: { sent: 0, failed: 0 },
      })
    ).toBe(
      "Notificações: 1 enviado(s), 2 agrupada(s); Lembretes: 2 enviado(s), 1 falha(s); Resumos: 3 enviado(s); Lembretes de sexta: 0 enviado(s)"
    );
  });
});
