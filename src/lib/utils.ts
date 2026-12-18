const TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2}))?$/;

/**
 * Converte HH:MM ou HH:MM:SS em minutos desde a meia-noite. Segundos são
 * aceites mas ignorados (a granularidade de cálculo é o minuto, tal como na
 * UI). Devolve null para valores vazios ou inválidos.
 */
export function parseTimeToMinutes(value: string | null | undefined): number | null {
  if (typeof value !== "string") return null;
  const match = TIME_RE.exec(value.trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}

/**
 * Calcula o total de minutos a partir de uma lista de entradas de trabalho.
 * Ignora entradas sem horas completas, com
 * formato inválido ou com fim <= início (nunca devolve valores negativos);
 * alinhado com a validação do servidor (`validateSheet` / work-sheets).
 */
export function calcMinutes(entries: { start_time?: string | null; end_time?: string | null }[]): number {
  return entries.reduce((sum, entry) => {
    const start = parseTimeToMinutes(entry.start_time);
    const end = parseTimeToMinutes(entry.end_time);
    if (start === null || end === null || end <= start) return sum;
    return sum + (end - start);
  }, 0);
}

/**
 * Total de horas de uma folha: soma das entradas em horas (minutos / 60),
 * arredondado a 2 casas decimais; 0 se não houver entradas (ou horas válidas).
 */
export function calcHours(entries: { start_time?: string | null; end_time?: string | null }[]): number {
  return Math.round((Math.max(0, calcMinutes(entries)) / 60) * 100) / 100;
}

/**
 * Formata minutos totais para string legível (ex: "8h 30m").
 */
export function formatMinutes(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const mins = minutes % 60;
  return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
}

/**
 * Formata um nome: primeira letra de cada palavra maiúscula, resto minúsculo,
 * preservando acentos. Ex: "joão silva" → "João Silva".
 */
export function formatName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

const DAY_LABELS: Record<string, string> = {
  monday: "2ª Feira",
  tuesday: "3ª Feira",
  wednesday: "4ª Feira",
  thursday: "5ª Feira",
  friday: "6ª Feira",
  saturday: "Sábado",
};

export interface SheetEntryLike {
  day?: string | null;
  shift?: string | null;
  start_time?: string | null;
  end_time?: string | null;
}

const SHIFT_LABELS: Record<string, string> = { morning: "manhã", afternoon: "tarde" };

/**
 * Valida os turnos/entradas de uma folha (regra única usada no cliente e no
 * servidor). Devolve a primeira mensagem de erro encontrada ou null:
 * - `(day, shift)` duplicado;
 * - hora em falta (só início ou só fim), formato inválido ou início >= fim;
 * - sobreposição manhã/tarde no mesmo dia (fim da manhã > início da tarde).
 * @param entries entradas da folha
 * @param skippedKeys conjunto de chaves "day-shift" marcadas como "não trabalhei"
 */
export function validateSheet(
  entries: SheetEntryLike[],
  skippedKeys: Set<string> = new Set()
): string | null {
  const days = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const key = `${entry.day ?? ""}-${entry.shift ?? ""}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  for (const entry of entries) {
    const day = entry.day ?? "";
    const shift = entry.shift ?? "";
    const label = DAY_LABELS[day] || day;
    const shiftLabel = SHIFT_LABELS[shift] || shift;
    const key = `${day}-${shift}`;
    if ((counts.get(key) ?? 0) > 1) {
      return `${label} (${shiftLabel}): entrada duplicada para este dia e turno.`;
    }
    if (skippedKeys.has(key)) continue;
    const startRaw = entry.start_time ?? "";
    const endRaw = entry.end_time ?? "";
    if (startRaw && !endRaw) {
      return `${label} (${shiftLabel}): hora de fim obrigatória.`;
    }
    if (endRaw && !startRaw) {
      return `${label} (${shiftLabel}): hora de início obrigatória.`;
    }
    if (startRaw && endRaw) {
      const start = parseTimeToMinutes(startRaw);
      const end = parseTimeToMinutes(endRaw);
      if (start === null || end === null) {
        return `${label} (${shiftLabel}): hora inválida (use HH:MM).`;
      }
      if (start >= end) {
        return `${label} (${shiftLabel}): hora de início deve ser anterior à de fim.`;
      }
    }
  }

  for (const day of days) {
    const morning = entries.find((e) => e.day === day && e.shift === "morning");
    const afternoon = entries.find((e) => e.day === day && e.shift === "afternoon");
    if (!morning || !afternoon) continue;
    const label = DAY_LABELS[day] || day;

    const morningSkipped = skippedKeys.has(`${day}-morning`);
    const afternoonSkipped = skippedKeys.has(`${day}-afternoon`);
    if (!morningSkipped && !afternoonSkipped && morning.end_time && afternoon.start_time) {
      const morningEnd = parseTimeToMinutes(morning.end_time);
      const afternoonStart = parseTimeToMinutes(afternoon.start_time);
      if (morningEnd !== null && afternoonStart !== null && morningEnd > afternoonStart) {
        return `${label}: turnos sobrepostos. Fim da manhã (${morning.end_time}) deve ser ≤ início da tarde (${afternoon.start_time}).`;
      }
    }
  }
  return null;
}
