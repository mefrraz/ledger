/**
 * Agenda cron de 5 campos (minuto hora dia mês dia-semana) para os emails
 * automáticos.
 *
 * Implementação interna, sem dependências novas. Suporta `*`, listas (`1,3`),
 * intervalos (`1-5`), passos (por exemplo `*` seguido de `/5`, ou `1-30/2`) e domingo
 * como `0` ou `7`. A avaliação e a pré-visualização são feitas no fuso
 * indicado (por omissão Europe/Lisbon, a partir de `TZ`).
 *
 * Regras de dia do mês / dia da semana (cron clássico):
 * - se ambos forem restritos, basta um corresponder (OR);
 * - se um for `*`, aplica-se o outro;
 * - `*` em ambos corresponde a todos os dias.
 *
 * Notas de DST (mudança de hora):
 * - `matchesCron` avalia sempre a hora local de parede no fuso, por isso os
 *   minutos inexistentes (salto para a frente) nunca correspondem e os minutos
 *   repetidos (recuo) correspondem duas vezes. O dedupe por minuto local
 *   (`cronSlotKey`) garante uma única execução nesse minuto repetido.
 * - `nextCronOccurrences` calcula os instantes UTC a partir da hora local e
 *   ignora horas locais inexistentes.
 */

export const CRON_SCHEDULE_MAX_LENGTH = 100;
export const DEFAULT_CRON_SCHEDULE = "0 9 * * *";
export const DEFAULT_TIMEZONE = "Europe/Lisbon";
export const DEFAULT_HORIZON_DAYS = 366 * 9;

export class CronScheduleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CronScheduleError";
  }
}

export interface ParsedCronSchedule {
  /** Agenda normalizada (campos separados por um espaço). */
  schedule: string;
  minute: number[];
  hour: number[];
  dayOfMonth: number[];
  month: number[];
  /** 0 = domingo, ..., 6 = sábado. */
  dayOfWeek: number[];
  domRestricted: boolean;
  dowRestricted: boolean;
  raw: {
    minute: string;
    hour: string;
    dayOfMonth: string;
    month: string;
    dayOfWeek: string;
  };
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0 = domingo, ..., 6 = sábado. */
  dayOfWeek: number;
}

interface FieldSpec {
  name: string;
  min: number;
  max: number;
  wrapSunday?: boolean;
}

const FIELD_SPECS: FieldSpec[] = [
  { name: "minuto", min: 0, max: 59 },
  { name: "hora", min: 0, max: 23 },
  { name: "dia do mês", min: 1, max: 31 },
  { name: "mês", min: 1, max: 12 },
  { name: "dia da semana", min: 0, max: 7, wrapSunday: true },
];

const WEEKDAY_NAMES = ["domingos", "segundas", "terças", "quartas", "quintas", "sextas", "sábados"];
const MONTH_NAMES = [
  "janeiro",
  "fevereiro",
  "março",
  "abril",
  "maio",
  "junho",
  "julho",
  "agosto",
  "setembro",
  "outubro",
  "novembro",
  "dezembro",
];

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const validatedTimeZones = new Set<string>();
const formatterCache = new Map<string, Intl.DateTimeFormat>();

export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== "string" || timeZone.trim().length === 0) return false;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

export function assertValidTimeZone(timeZone: string): void {
  if (validatedTimeZones.has(timeZone)) return;
  if (!isValidTimeZone(timeZone)) {
    throw new CronScheduleError(`Fuso horário inválido: ${timeZone}.`);
  }
  validatedTimeZones.add(timeZone);
}

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatterCache.get(timeZone);
  if (cached) return cached;
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    weekday: "short",
  });
  formatterCache.set(timeZone, formatter);
  return formatter;
}

/** Componentes da data/hora local (hora de parede) no fuso indicado. */
export function getZonedParts(date: Date, timeZone: string = DEFAULT_TIMEZONE): ZonedParts {
  assertValidTimeZone(timeZone);
  const parts = getFormatter(timeZone).formatToParts(date);
  const values: Record<string, string> = {};
  for (const part of parts) {
    if (part.type !== "literal") values[part.type] = part.value;
  }
  const year = Number(values.year);
  const month = Number(values.month);
  const day = Number(values.day);
  const hour = Number(values.hour);
  const minute = Number(values.minute);
  const second = Number(values.second);
  if ([year, month, day, hour, minute, second].some((n) => !Number.isFinite(n))) {
    throw new CronScheduleError("Não foi possível obter a data local no fuso indicado.");
  }
  // Fallback seguro para o dia da semana: 0 = domingo.
  const weekday =
    values.weekday !== undefined
      ? WEEKDAY_INDEX[values.weekday]
      : new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    dayOfWeek: weekday ?? new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
  };
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Chave de dedupe do minuto local: `YYYY-MM-DDTHH:mm` no fuso indicado.
 * Dois instantes no mesmo minuto de parede (ex.: hora repetida no recuo de
 * DST) partilham a mesma chave.
 */
export function cronSlotKey(date: Date, timeZone: string = DEFAULT_TIMEZONE): string {
  const p = getZonedParts(date, timeZone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}`;
}

function parseField(raw: string, spec: FieldSpec): { values: number[]; wildcard: boolean } {
  if (!raw) {
    throw new CronScheduleError(`Campo ${spec.name} vazio.`);
  }
  const values = new Set<number>();
  const maxStep = spec.max - spec.min + 1;

  for (const part of raw.split(",")) {
    if (!part) {
      throw new CronScheduleError(`Campo ${spec.name} inválido: lista com elemento vazio.`);
    }
    const pieces = part.split("/");
    if (pieces.length > 2) {
      throw new CronScheduleError(`Campo ${spec.name} inválido: passo repetido em "${part}".`);
    }
    const base = pieces[0];
    const stepRaw = pieces[1];
    let step = 1;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) {
        throw new CronScheduleError(`Campo ${spec.name} inválido: passo "${stepRaw}" não é numérico.`);
      }
      step = Number(stepRaw);
      if (!Number.isInteger(step) || step < 1 || step > maxStep) {
        throw new CronScheduleError(
          `Campo ${spec.name} inválido: passo deve estar entre 1 e ${maxStep}.`
        );
      }
    }

    let start: number;
    let end: number;
    if (base === "*") {
      start = spec.min;
      end = spec.max;
    } else if (base.includes("-")) {
      const range = base.split("-");
      if (range.length !== 2 || !/^\d+$/.test(range[0]) || !/^\d+$/.test(range[1])) {
        throw new CronScheduleError(`Campo ${spec.name} inválido: intervalo "${base}".`);
      }
      start = Number(range[0]);
      end = Number(range[1]);
      if (start > end) {
        throw new CronScheduleError(`Campo ${spec.name} inválido: intervalo "${base}" invertido.`);
      }
    } else {
      if (!/^\d+$/.test(base)) {
        throw new CronScheduleError(`Campo ${spec.name} inválido: valor "${base}".`);
      }
      start = Number(base);
      // Um valor único com passo (ex.: 5/10) avança até ao máximo do campo.
      end = stepRaw !== undefined ? spec.max : start;
    }

    if (start < spec.min || end > spec.max) {
      throw new CronScheduleError(
        `Campo ${spec.name} inválido: intervalo permitido ${spec.min} a ${spec.max}.`
      );
    }

    for (let value = start; value <= end; value += step) {
      values.add(spec.wrapSunday && value === 7 ? 0 : value);
    }
  }

  if (values.size === 0) {
    throw new CronScheduleError(`Campo ${spec.name} inválido.`);
  }
  return { values: Array.from(values).sort((a, b) => a - b), wildcard: raw === "*" };
}

/** Interpreta uma agenda cron de 5 campos, sem validação de fuso/ocorrência. */
export function parseCronSchedule(input: string): ParsedCronSchedule {
  if (typeof input !== "string") {
    throw new CronScheduleError("A agenda cron tem de ser texto com 5 campos.");
  }
  const trimmed = input.trim();
  if (!trimmed) {
    throw new CronScheduleError("A agenda cron está vazia (esperados 5 campos).");
  }
  if (trimmed.length > CRON_SCHEDULE_MAX_LENGTH) {
    throw new CronScheduleError(`A agenda cron excede ${CRON_SCHEDULE_MAX_LENGTH} caracteres.`);
  }
  if (!/^[0-9*,\-/ ]+$/.test(trimmed)) {
    throw new CronScheduleError(
      "A agenda cron contém caracteres inválidos (use apenas números, *, vírgulas, hífen, / e espaços)."
    );
  }
  const fields = trimmed.split(/ +/);
  if (fields.length !== 5) {
    throw new CronScheduleError(
      "A agenda cron tem de ter exatamente 5 campos: minuto hora dia mês dia-semana."
    );
  }

  const parsedFields = fields.map((field, index) => parseField(field, FIELD_SPECS[index]));
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parsedFields;
  return {
    schedule: fields.join(" "),
    minute: minute.values,
    hour: hour.values,
    dayOfMonth: dayOfMonth.values,
    month: month.values,
    dayOfWeek: dayOfWeek.values,
    domRestricted: !dayOfMonth.wildcard,
    dowRestricted: !dayOfWeek.wildcard,
    raw: {
      minute: fields[0],
      hour: fields[1],
      dayOfMonth: fields[2],
      month: fields[3],
      dayOfWeek: fields[4],
    },
  };
}

function dayMatches(parsed: ParsedCronSchedule, day: number, weekday: number): boolean {
  const domOk = parsed.dayOfMonth.includes(day);
  const dowOk = parsed.dayOfWeek.includes(weekday);
  return parsed.domRestricted && parsed.dowRestricted ? domOk || dowOk : domOk && dowOk;
}

/** Verifica se um instante corresponde à agenda, na hora local do fuso. */
export function matchesCron(
  schedule: string | ParsedCronSchedule,
  date: Date,
  timeZone: string = DEFAULT_TIMEZONE
): boolean {
  const parsed = typeof schedule === "string" ? parseCronSchedule(schedule) : schedule;
  const p = getZonedParts(date, timeZone);
  if (!parsed.month.includes(p.month)) return false;
  if (!parsed.hour.includes(p.hour)) return false;
  if (!parsed.minute.includes(p.minute)) return false;
  return dayMatches(parsed, p.day, p.dayOfWeek);
}

function offsetMsAt(utcMs: number, timeZone: string): number {
  const p = getZonedParts(new Date(utcMs), timeZone);
  const localAsUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return localAsUtc - Math.floor(utcMs / 1000) * 1000;
}

/**
 * Converte uma hora local de parede em instante UTC. Devolve `null` quando a
 * hora não existe (salto de DST para a frente). Em horas ambíguas (recuo de
 * DST) devolve a primeira ocorrência.
 */
export function zonedDateTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string = DEFAULT_TIMEZONE
): Date | null {
  assertValidTimeZone(timeZone);
  const target = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const candidates = new Set<number>();
  for (const probe of [target - 36 * 3600 * 1000, target, target + 36 * 3600 * 1000]) {
    const offset = offsetMsAt(probe, timeZone);
    const candidateMs = target - offset;
    const p = getZonedParts(new Date(candidateMs), timeZone);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute
    ) {
      candidates.add(candidateMs);
    }
  }
  if (candidates.size === 0) return null;
  let earliest = Number.POSITIVE_INFINITY;
  for (const candidate of Array.from(candidates)) {
    if (candidate < earliest) earliest = candidate;
  }
  return new Date(earliest);
}

export interface NextOccurrencesOptions {
  timeZone?: string;
  count?: number;
  horizonDays?: number;
}

/**
 * Próximas ocorrências estritamente posteriores a `from`, por ordem
 * cronológica. Devolve uma lista vazia se a agenda não ocorrer no horizonte.
 */
export function nextCronOccurrences(
  schedule: string | ParsedCronSchedule,
  from: Date = new Date(),
  options: NextOccurrencesOptions = {}
): Date[] {
  const parsed = typeof schedule === "string" ? parseCronSchedule(schedule) : schedule;
  const timeZone = options.timeZone ?? DEFAULT_TIMEZONE;
  assertValidTimeZone(timeZone);
  const count = Math.min(Math.max(1, options.count ?? 5), 25);
  const horizonDays = Math.max(1, options.horizonDays ?? DEFAULT_HORIZON_DAYS);
  const fromMs = from.getTime();
  const start = getZonedParts(from, timeZone);
  const startUtcMidnight = Date.UTC(start.year, start.month - 1, start.day);
  const result: Date[] = [];

  for (let dayOffset = 0; dayOffset <= horizonDays && result.length < count; dayOffset += 1) {
    const calendar = new Date(startUtcMidnight + dayOffset * 86400 * 1000);
    const year = calendar.getUTCFullYear();
    const month = calendar.getUTCMonth() + 1;
    const day = calendar.getUTCDate();
    if (!parsed.month.includes(month)) continue;
    if (!dayMatches(parsed, day, calendar.getUTCDay())) continue;

    for (const hour of parsed.hour) {
      for (const minute of parsed.minute) {
        const candidate = zonedDateTimeToUtc(year, month, day, hour, minute, timeZone);
        if (!candidate) continue;
        if (candidate.getTime() > fromMs) {
          result.push(candidate);
          if (result.length >= count) return result;
        }
      }
    }
  }
  return result;
}

/**
 * Valida e normaliza uma agenda cron (5 campos, sem metacaracteres, limite de
 * tamanho, campos dentro dos intervalos e pelo menos uma ocorrência futura).
 * Lança `CronScheduleError` com mensagem em português.
 */
export function validateCronSchedule(
  input: unknown,
  options: { timeZone?: string; from?: Date } = {}
): string {
  if (typeof input !== "string") {
    throw new CronScheduleError("A agenda cron tem de ser texto com 5 campos.");
  }
  const parsed = parseCronSchedule(input);
  const timeZone = options.timeZone ?? DEFAULT_TIMEZONE;
  assertValidTimeZone(timeZone);
  const occurrences = nextCronOccurrences(parsed, options.from ?? new Date(), {
    timeZone,
    count: 1,
    horizonDays: DEFAULT_HORIZON_DAYS,
  });
  if (occurrences.length === 0) {
    throw new CronScheduleError(
      "A agenda cron não corresponde a nenhuma data futura válida (verifique dia/mês)."
    );
  }
  return parsed.schedule;
}

export function isValidCronSchedule(input: unknown, options: { timeZone?: string } = {}): boolean {
  try {
    validateCronSchedule(input, options);
    return true;
  } catch {
    return false;
  }
}

function describeDay(parsed: ParsedCronSchedule): string | null {
  const { dayOfMonth, dayOfWeek, month, domRestricted, dowRestricted, raw } = parsed;
  if (!domRestricted && !dowRestricted && raw.month === "*") return "Todos os dias";
  if (!domRestricted && dowRestricted) {
    if (raw.dayOfWeek === "1-5" || raw.dayOfWeek === "1,2,3,4,5") return "Dias úteis";
    if (dayOfWeek.length === 1) return `Aos ${WEEKDAY_NAMES[dayOfWeek[0]]}`;
    if (dayOfWeek.length === 7) return "Todos os dias";
    return `Aos ${dayOfWeek.map((d) => WEEKDAY_NAMES[d]).join(", ")}`;
  }
  if (domRestricted && !dowRestricted) {
    if (dayOfMonth.length === 1) {
      const day = dayOfMonth[0];
      if (raw.month === "*") return `Dia ${day} de cada mês`;
      if (month.length === 1) return `Dia ${day} de ${MONTH_NAMES[month[0] - 1]}`;
      return `Dia ${day} de ${month.map((m) => MONTH_NAMES[m - 1]).join(", ")}`;
    }
  }
  return null;
}

/** Descrição curta em português da agenda, para a pré-visualização na UI. */
export function describeCronSchedule(schedule: string | ParsedCronSchedule): string {
  const parsed = typeof schedule === "string" ? parseCronSchedule(schedule) : schedule;
  const { raw, minute, hour } = parsed;
  if (raw.minute === "*" && raw.hour === "*" && raw.dayOfMonth === "*" && raw.month === "*" && raw.dayOfWeek === "*") {
    return "Todos os minutos";
  }
  const minuteStep = /^\*\/(\d+)$/.exec(raw.minute);
  if (minuteStep && raw.hour === "*" && raw.dayOfMonth === "*" && raw.month === "*" && raw.dayOfWeek === "*") {
    return `A cada ${Number(minuteStep[1])} minutos`;
  }
  if (minute.length === 1 && hour.length === 1) {
    const time = `${pad2(hour[0])}:${pad2(minute[0])}`;
    const day = describeDay(parsed);
    if (day) return `${day} às ${time}`;
    return `Agenda personalizada (${parsed.schedule}) às ${time}`;
  }
  if (raw.hour === "*" && minute.length === 1 && raw.dayOfMonth === "*" && raw.month === "*" && raw.dayOfWeek === "*") {
    return `A cada hora, ao minuto ${pad2(minute[0])}`;
  }
  return `Agenda personalizada (${parsed.schedule})`;
}
