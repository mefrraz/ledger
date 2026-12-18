/**
 * Utilitários partilhados pelas listagens pequenas de clientes e obras:
 * pesquisa sem acentos/maiúsculas, ordenação estável e contagens legíveis.
 */

/** Normaliza texto para pesquisa: sem acentos, minúsculas e sem espaços nas pontas. */
export function normalizeSearchText(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .trim();
}

/** Verdadeiro se algum dos campos contiver o termo (sem acentos nem maiúsculas). */
export function matchesSearch(
  query: string,
  ...values: (string | null | undefined)[]
): boolean {
  const needle = normalizeSearchText(query);
  if (!needle) return true;
  return values.some(
    (value) => typeof value === "string" && normalizeSearchText(value).includes(needle)
  );
}

/** Comparação de texto em português (equivalente à ordenação anterior por nome). */
export function compareText(a: string, b: string): number {
  return a.localeCompare(b, "pt");
}

export function direction(order: "asc" | "desc" | undefined): 1 | -1 {
  return order === "desc" ? -1 : 1;
}

/**
 * Compara datas com `null` sempre no fim, independentemente da direção.
 * Devolve 0 quando ambas são nulas.
 */
export function compareNullableDate(
  a: Date | null,
  b: Date | null,
  order: "asc" | "desc" | undefined
): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return (a.getTime() - b.getTime()) * direction(order);
}

/** Ex.: `1 obra associada`, `2 obras associadas`. */
export function formatCount(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}
