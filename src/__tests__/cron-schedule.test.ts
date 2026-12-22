import { describe, expect, it } from "vitest";
import {
  CRON_SCHEDULE_MAX_LENGTH,
  CronScheduleError,
  cronSlotKey,
  describeCronSchedule,
  getZonedParts,
  isValidCronSchedule,
  matchesCron,
  nextCronOccurrences,
  parseCronSchedule,
  validateCronSchedule,
} from "@/lib/cron/schedule";
import { formatZonedDateTime, transportWarning } from "@/lib/cron/display";

const LISBON = "Europe/Lisbon";

function expectCronError(input: unknown, pattern?: RegExp): void {
  try {
    validateCronSchedule(input, { timeZone: LISBON });
    throw new Error(`devia ter rejeitado: ${String(input)}`);
  } catch (error) {
    expect(error).toBeInstanceOf(CronScheduleError);
    if (pattern) expect((error as Error).message).toMatch(pattern);
  }
}

describe("cron schedule: validação", () => {
  it("aceita e normaliza agendas de 5 campos", () => {
    expect(validateCronSchedule("0 9 * * *", { timeZone: LISBON })).toBe("0 9 * * *");
    expect(validateCronSchedule("  0   9 * * 1-5  ", { timeZone: LISBON })).toBe("0 9 * * 1-5");
    expect(validateCronSchedule("*/5 * * * *", { timeZone: LISBON })).toBe("*/5 * * * *");
    expect(validateCronSchedule("1-10/2 8-18/2 1,15 * 1-5", { timeZone: LISBON })).toBe(
      "1-10/2 8-18/2 1,15 * 1-5"
    );
    expect(validateCronSchedule("0 9 1 * *", { timeZone: LISBON })).toBe("0 9 1 * *");
    expect(validateCronSchedule("0 0 29 2 *", { timeZone: LISBON })).toBe("0 0 29 2 *");
    expect(validateCronSchedule("0 9 * * 7", { timeZone: LISBON })).toBe("0 9 * * 7");
    expect(isValidCronSchedule("0 9 * * 1-5", { timeZone: LISBON })).toBe(true);
    expect(isValidCronSchedule("0 9 * * 1-5", { timeZone: "Nao/Existe" })).toBe(false);
  });

  it("rejeita número de campos, tipo e vazio", () => {
    expectCronError(null, /texto/);
    expectCronError(123, /texto/);
    expectCronError("", /vazia/);
    expectCronError("   ", /vazia/);
    expectCronError("0 9 * *", /5 campos/);
    expectCronError("0 0 9 * * *", /5 campos/);
  });

  it("rejeita metacaracteres, quebras de linha e caracteres inválidos", () => {
    expectCronError("0 9 * * *; rm -rf /", /caracteres inválidos/);
    expectCronError("0 9 * * * && id", /caracteres inválidos/);
    expectCronError("$(id) 9 * * *", /caracteres inválidos/);
    expectCronError("0 9 * * *\n0 9 * * *", /caracteres inválidos/);
    expectCronError("0 9 * * MON", /caracteres inválidos/);
    expectCronError("0 9 * * ?", /caracteres inválidos/);
  });

  it("rejeita campos fora dos intervalos, intervalos invertidos e passos inválidos", () => {
    expectCronError("60 9 * * *", /minuto/);
    expectCronError("0 24 * * *", /hora/);
    expectCronError("0 9 0 * *", /dia do mês/);
    expectCronError("0 9 32 * *", /dia do mês/);
    expectCronError("0 9 * 0 *", /mês/);
    expectCronError("0 9 * 13 *", /mês/);
    expectCronError("0 9 * * 8", /dia da semana/);
    expectCronError("0 9 * * 5-1", /invertido/);
    expectCronError("*/0 * * * *", /passo/);
    expectCronError("*/61 * * * *", /passo/);
    expectCronError("1,,2 * * * *", /lista/);
    expectCronError("1/2/3 * * * *", /passo repetido/);
  });

  it("rejeita agendas que nunca ocorrem", () => {
    expectCronError("0 9 31 2 *", /nenhuma data futura/);
    expectCronError("0 9 31 4 *", /nenhuma data futura/);
  });

  it("aplica o limite de tamanho", () => {
    const tooLong = `${"1,".repeat(60)}1 * * * *`;
    expect(tooLong.length).toBeGreaterThan(CRON_SCHEDULE_MAX_LENGTH);
    expectCronError(tooLong, /excede 100 caracteres/);
  });
});

describe("cron schedule: correspondência e fuso", () => {
  it("Europe/Lisbon: inverno (UTC+0) e verão (UTC+1)", () => {
    // 18/12/2026 09:00 em Lisboa = 09:00 UTC (WET).
    expect(matchesCron("0 9 * * *", new Date("2026-12-18T09:00:00Z"), LISBON)).toBe(true);
    expect(matchesCron("0 9 * * *", new Date("2026-12-18T08:00:00Z"), LISBON)).toBe(false);
    expect(matchesCron("0 9 * * *", new Date("2026-12-18T09:01:00Z"), LISBON)).toBe(false);

    // 15/07/2026 09:00 em Lisboa = 08:00 UTC (WEST).
    expect(matchesCron("0 9 * * *", new Date("2026-07-15T08:00:00Z"), LISBON)).toBe(true);
    expect(matchesCron("0 9 * * *", new Date("2026-07-15T09:00:00Z"), LISBON)).toBe(false);
  });

  it("dias úteis, dia do mês, domingo 7 e lógica OR entre dia do mês e dia da semana", () => {
    // 18/12/2026 é sexta-feira; 19/12 sábado; 21/12 segunda.
    expect(matchesCron("0 9 * * 1-5", new Date("2026-12-18T09:00:00Z"), LISBON)).toBe(true);
    expect(matchesCron("0 9 * * 1-5", new Date("2026-12-19T09:00:00Z"), LISBON)).toBe(false);
    expect(matchesCron("0 9 * * 1-5", new Date("2026-12-21T09:00:00Z"), LISBON)).toBe(true);

    expect(matchesCron("0 9 1 * *", new Date("2026-12-01T09:00:00Z"), LISBON)).toBe(true);
    expect(matchesCron("0 9 1 * *", new Date("2026-12-02T09:00:00Z"), LISBON)).toBe(false);

    // 20/12/2026 é domingo.
    expect(matchesCron("0 9 * * 7", new Date("2026-12-20T09:00:00Z"), LISBON)).toBe(true);
    expect(matchesCron("0 9 * * 0", new Date("2026-12-20T09:00:00Z"), LISBON)).toBe(true);
    expect(matchesCron("0 9 * * 7", new Date("2026-12-19T09:00:00Z"), LISBON)).toBe(false);

    // Dia 15 (terça) OU sexta-feira.
    expect(matchesCron("0 9 15 * 5", new Date("2026-12-15T09:00:00Z"), LISBON)).toBe(true);
    expect(matchesCron("0 9 15 * 5", new Date("2026-12-18T09:00:00Z"), LISBON)).toBe(true);
    expect(matchesCron("0 9 15 * 5", new Date("2026-12-16T09:00:00Z"), LISBON)).toBe(false);
  });

  it("lida com DST: hora inexistente no salto e hora repetida no recuo", () => {
    // 29/03/2026: 01:00 WET -> 02:00 WEST (01:30 local não existe).
    expect(matchesCron("30 1 * * *", new Date("2026-03-29T00:30:00Z"), LISBON)).toBe(false);
    expect(matchesCron("30 1 * * *", new Date("2026-03-29T01:30:00Z"), LISBON)).toBe(false);
    expect(matchesCron("30 2 * * *", new Date("2026-03-29T01:30:00Z"), LISBON)).toBe(true);

    // 25/10/2026: 02:00 WEST -> 01:00 WET; 01:30 local ocorre duas vezes.
    const first = new Date("2026-10-25T00:30:00Z");
    const second = new Date("2026-10-25T01:30:00Z");
    expect(matchesCron("30 1 * * *", first, LISBON)).toBe(true);
    expect(matchesCron("30 1 * * *", second, LISBON)).toBe(true);
    expect(cronSlotKey(first, LISBON)).toBe(cronSlotKey(second, LISBON));
  });

  it("getZonedParts e cronSlotKey no fuso", () => {
    expect(getZonedParts(new Date("2026-07-15T08:30:00Z"), LISBON)).toMatchObject({
      year: 2026,
      month: 7,
      day: 15,
      hour: 9,
      minute: 30,
      dayOfWeek: 3,
    });
    expect(cronSlotKey(new Date("2026-07-15T08:30:45Z"), LISBON)).toBe("2026-07-15T09:30");
    expect(cronSlotKey(new Date("2026-12-18T09:00:00Z"), LISBON)).toBe("2026-12-18T09:00");
  });
});

describe("cron schedule: próximas ocorrências", () => {
  it("diária às 09:00, dias úteis e mensal", () => {
    const daily = nextCronOccurrences("0 9 * * *", new Date("2026-12-18T08:00:00Z"), {
      timeZone: LISBON,
      count: 3,
    });
    expect(daily.map((d) => d.toISOString())).toEqual([
      "2026-12-18T09:00:00.000Z",
      "2026-12-19T09:00:00.000Z",
      "2026-12-20T09:00:00.000Z",
    ]);

    // Depois das 09:00 de sexta, o próximo dia útil é segunda-feira.
    const weekdays = nextCronOccurrences("0 9 * * 1-5", new Date("2026-12-18T09:00:00Z"), {
      timeZone: LISBON,
      count: 2,
    });
    expect(weekdays.map((d) => d.toISOString())).toEqual([
      "2026-12-21T09:00:00.000Z",
      "2026-12-22T09:00:00.000Z",
    ]);

    const monthly = nextCronOccurrences("0 9 1 * *", new Date("2026-12-18T09:00:00Z"), {
      timeZone: LISBON,
      count: 2,
    });
    expect(monthly.map((d) => d.toISOString())).toEqual([
      "2027-01-01T09:00:00.000Z",
      "2027-02-01T09:00:00.000Z",
    ]);
  });

  it("verão e mudanças de hora", () => {
    const summer = nextCronOccurrences("0 9 * * *", new Date("2026-07-15T07:00:00Z"), {
      timeZone: LISBON,
      count: 1,
    });
    expect(summer[0].toISOString()).toBe("2026-07-15T08:00:00.000Z");

    // 29/03/2026 01:30 não existe: salta para 30/03 01:30 WEST = 00:30 UTC.
    const spring = nextCronOccurrences("30 1 * * *", new Date("2026-03-28T12:00:00Z"), {
      timeZone: LISBON,
      count: 1,
    });
    expect(spring[0].toISOString()).toBe("2026-03-30T00:30:00.000Z");

    // 25/10/2026 01:30 é ambíguo: a primeira ocorrência é 00:30 UTC (WEST).
    const fall = nextCronOccurrences("30 1 * * *", new Date("2026-10-24T12:00:00Z"), {
      timeZone: LISBON,
      count: 1,
    });
    expect(fall[0].toISOString()).toBe("2026-10-25T00:30:00.000Z");
  });

  it("respeita o limite de contagem e devolve vazio se não houver ocorrências", () => {
    const many = nextCronOccurrences("* * * * *", new Date("2026-12-18T09:00:30Z"), {
      timeZone: LISBON,
      count: 3,
    });
    expect(many.map((d) => d.toISOString())).toEqual([
      "2026-12-18T09:01:00.000Z",
      "2026-12-18T09:02:00.000Z",
      "2026-12-18T09:03:00.000Z",
    ]);

    const never = nextCronOccurrences("0 9 31 2 *", new Date("2026-12-18T09:00:00Z"), {
      timeZone: LISBON,
      count: 1,
    });
    expect(never).toEqual([]);
  });
});

describe("cron schedule: descrição e formatação para a UI", () => {
  it("descreve os exemplos e formatos comuns em PT-PT", () => {
    expect(describeCronSchedule("0 9 * * *")).toBe("Todos os dias às 09:00");
    expect(describeCronSchedule("0 9 * * 1-5")).toBe("Dias úteis às 09:00");
    expect(describeCronSchedule("0 9 1 * *")).toBe("Dia 1 de cada mês às 09:00");
    expect(describeCronSchedule("*/5 * * * *")).toBe("A cada 5 minutos");
    expect(describeCronSchedule("0 9 * * 0")).toBe("Aos domingos às 09:00");
    expect(describeCronSchedule("* * * * *")).toBe("Todos os minutos");
    expect(describeCronSchedule("15 8,14 * * *")).toContain("Agenda personalizada");
  });

  it("formata datas no fuso e mostra avisos de transporte", () => {
    expect(
      formatZonedDateTime(new Date("2026-12-18T09:00:00Z"), LISBON, { weekday: true })
    ).toBe("sexta-feira, 18/12/2026 às 09:00");
    expect(formatZonedDateTime(new Date("2026-07-15T08:00:00Z"), LISBON)).toBe(
      "15/07/2026 às 09:00"
    );
    expect(transportWarning("none", false)).toBe(
      "Emails automáticos não serão enviados; configurar SMTP/Gmail."
    );
    expect(transportWarning("json", true)).toContain("não envia emails reais");
    expect(transportWarning("smtp", true)).toBeNull();
    expect(transportWarning("smtp", false)).toContain("não serão enviados");
  });

  it("parseCronSchedule expõe os campos e o wildcard de dia do mês/semana", () => {
    const parsed = parseCronSchedule("0 9 15 * 1-5");
    expect(parsed.minute).toEqual([0]);
    expect(parsed.hour).toEqual([9]);
    expect(parsed.dayOfMonth).toEqual([15]);
    expect(parsed.dayOfWeek).toEqual([1, 2, 3, 4, 5]);
    expect(parsed.domRestricted).toBe(true);
    expect(parsed.dowRestricted).toBe(true);
  });
});
