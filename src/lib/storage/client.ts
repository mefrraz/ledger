/**
 * Helpers de storage para componentes client (SignatureField, etc.).
 * Não importar módulos de servidor (fs/pg) daqui: este ficheiro vai para o
 * bundle do browser. O upload usa o endpoint autenticado /api/storage/rubricas.
 */

export interface UploadedRubrica {
  path: string;
  url: string;
}

/** Extrai o caminho relativo de um URL de rubrica local (para apagar/exportar). */
export function extractRubricaPathFromUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  let pathname = value.trim();
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      return null;
    }
  }
  const prefix = "/api/storage/rubricas/";
  if (!pathname.startsWith(prefix)) return null;
  const parts = pathname.slice(prefix.length).split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  try {
    return parts.map((p) => decodeURIComponent(p)).join("/");
  } catch {
    return null;
  }
}

export function rubricaUrl(path: string): string {
  return `/api/storage/rubricas/${path.split("/").map(encodeURIComponent).join("/")}`;
}

export function brandingUrl(name: string): string {
  return `/api/storage/branding/${encodeURIComponent(name)}`;
}

/** Upload de uma imagem de rubrica (o servidor valida tipo/tamanho e define o dono). */
export async function uploadRubricaFile(file: File): Promise<UploadedRubrica> {
  const form = new FormData();
  form.append("file", file);
  const response = await fetch("/api/storage/rubricas", {
    method: "POST",
    body: form,
    credentials: "same-origin",
  });
  const data = (await response.json().catch(() => ({}))) as {
    error?: string;
    path?: string;
    url?: string;
  };
  if (!response.ok || !data.path || !data.url) {
    throw new Error(data.error || "Erro ao carregar a rubrica.");
  }
  return { path: data.path, url: data.url };
}

/** Apaga uma rubrica (dono ou admin). */
export async function deleteRubricaFile(path: string): Promise<void> {
  const response = await fetch(rubricaUrl(path), {
    method: "DELETE",
    credentials: "same-origin",
  });
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error || "Erro ao apagar a rubrica.");
  }
}
