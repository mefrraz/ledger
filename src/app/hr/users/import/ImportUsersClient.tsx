"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import toast from "react-hot-toast";
import {
  FIELD_LABELS,
  IMPORT_FIELDS,
  MAX_CSV_BYTES,
  MAX_IMPORT_ROWS,
  PREVIEW_ROWS,
  REQUIRED_IMPORT_FIELDS,
  type ImportColumnInfo,
  type ImportCommitResult,
  type ImportField,
  type ImportMapping,
  type ImportPreview,
  type ImportRowResult,
  type ResolvedMapping,
} from "@/lib/csv-import";

type MappingForm = Record<ImportField, string>;

function emptyMapping(): MappingForm {
  return { full_name: "", email: "", external_ref: "", projects: "" };
}

function mappingFromResolved(mapping: ResolvedMapping): MappingForm {
  return {
    full_name: mapping.full_name === null ? "" : String(mapping.full_name),
    email: mapping.email === null ? "" : String(mapping.email),
    external_ref: mapping.external_ref === null ? "" : String(mapping.external_ref),
    projects: mapping.projects === null ? "" : String(mapping.projects),
  };
}

function mappingPayload(form: MappingForm): ImportMapping {
  const payload: ImportMapping = {};
  for (const field of IMPORT_FIELDS) {
    const raw = form[field];
    if (raw === "") payload[field] = null;
    else payload[field] = Number.parseInt(raw, 10);
  }
  return payload;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatDateTime(iso: string): string {
  try {
    return new Intl.DateTimeFormat("pt-PT", { dateStyle: "short", timeStyle: "medium" }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export default function ImportUsersClient() {
  const [file, setFile] = useState<File | null>(null);
  const [inputKey, setInputKey] = useState(0);
  const [mapping, setMapping] = useState<MappingForm>(() => emptyMapping());
  const [columns, setColumns] = useState<ImportColumnInfo[]>([]);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [previewStale, setPreviewStale] = useState(false);
  const [result, setResult] = useState<ImportCommitResult | null>(null);
  const [busy, setBusy] = useState<"preview" | "commit" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const mappingOptions = useMemo(
    () =>
      columns.map((column) => ({
        index: column.index,
        label: `${column.index + 1}. ${column.header || "(sem nome)"}`,
        ignored: column.field === null,
      })),
    [columns]
  );

  async function requestPreview(fileToSend: File, mappingToSend?: MappingForm) {
    setBusy("preview");
    setError(null);
    setConfirming(false);
    try {
      const form = new FormData();
      form.append("file", fileToSend);
      form.append("mode", "preview");
      if (mappingToSend) form.append("mapping", JSON.stringify(mappingPayload(mappingToSend)));
      const res = await fetch("/api/hr/import/trabalhadores", { method: "POST", body: form });
      const data = (await res.json().catch(() => null)) as (ImportPreview & { ok?: boolean; error?: string }) | null;
      if (!res.ok || !data || data.error) {
        setPreview(null);
        setError(data?.error || "Não foi possível validar o ficheiro CSV.");
        return;
      }
      setPreview(data);
      setColumns(data.columns ?? []);
      setMapping(mappingFromResolved(data.mapping));
      setPreviewStale(false);
    } catch {
      setPreview(null);
      setError("Não foi possível contactar o servidor. Tente novamente.");
    } finally {
      setBusy(null);
    }
  }

  async function handleFileChange(selected: File | null) {
    setPreview(null);
    setResult(null);
    setColumns([]);
    setPreviewStale(false);
    setConfirming(false);
    setError(null);
    setMapping(emptyMapping());
    if (!selected) {
      setFile(null);
      return;
    }
    if (selected.size > MAX_CSV_BYTES) {
      setFile(null);
      setInputKey((value) => value + 1);
      setError(`O ficheiro tem ${formatBytes(selected.size)} e excede o limite de 2 MB.`);
      return;
    }
    if (selected.size === 0) {
      setFile(null);
      setInputKey((value) => value + 1);
      setError("O ficheiro selecionado está vazio.");
      return;
    }
    setFile(selected);
    await requestPreview(selected);
  }

  async function handleRefreshPreview() {
    if (!file) return;
    await requestPreview(file, mapping);
  }

  function handleMappingChange(field: ImportField, value: string) {
    setMapping((previous) => ({ ...previous, [field]: value }));
    setPreviewStale(true);
    setConfirming(false);
  }

  async function handleCommit() {
    if (!file || !preview) return;
    setBusy("commit");
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      form.append("mode", "commit");
      form.append("mapping", JSON.stringify(mappingPayload(mapping)));
      const res = await fetch("/api/hr/import/trabalhadores", { method: "POST", body: form });
      const data = (await res.json().catch(() => null)) as (ImportCommitResult & { ok?: boolean; error?: string }) | null;
      if (!res.ok || !data || data.error) {
        setError(data?.error || "Não foi possível concluir a importação.");
        setConfirming(false);
        return;
      }
      setResult(data);
      setConfirming(false);
      setPreview(null);
      toast.success(
        `${data.summary.created} conta(s) criada(s); ${data.summary.failed} linha(s) com erro.`
      );
    } catch {
      setConfirming(false);
      setError("Não foi possível contactar o servidor. A importação pode ter ficado parcialmente concluída; consulte os utilizadores antes de repetir.");
    } finally {
      setBusy(null);
    }
  }

  function resetAll() {
    setFile(null);
    setInputKey((value) => value + 1);
    setMapping(emptyMapping());
    setColumns([]);
    setPreview(null);
    setPreviewStale(false);
    setResult(null);
    setError(null);
    setConfirming(false);
  }

  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url);
      toast.success("Link copiado.");
    } catch {
      toast.error("Não foi possível copiar. Selecione o link manualmente.");
    }
  }

  const canConfirm =
    Boolean(file) &&
    Boolean(preview) &&
    !previewStale &&
    (preview?.summary.valid_rows ?? 0) > 0 &&
    busy === null;

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between flex-wrap gap-2">
        <div>
          <h2 className="text-lg font-bold text-brand-dark">Importar trabalhadores (CSV)</h2>
          <p className="text-sm text-brand-soft mt-0.5">
            Criação em lote de contas worker com <code>external_ref</code> e obras, com convite por email e
            link de fallback. As contas existentes nunca são alteradas nem associadas por email.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <a
            href="/api/hr/import/trabalhadores/modelo"
            download
            className="btn-secondary text-xs !py-1.5 !px-3"
          >
            Descarregar modelo CSV
          </a>
          <Link href="/hr/users" className="btn-secondary text-xs !py-1.5 !px-3">
            Voltar a utilizadores
          </Link>
        </div>
      </div>

      <div className="card space-y-3 text-xs text-brand-soft">
        <p className="text-sm font-semibold text-brand-dark">Formato e regras</p>
        <ul className="list-disc pl-5 space-y-1">
          <li>
            Ficheiro CSV em <strong>UTF-8</strong> (BOM opcional); separador <code>,</code> ou <code>;</code>{" "}
            detetado automaticamente; aspas duplas para campos com separadores, aspas ou quebras de linha.
          </li>
          <li>
            Colunas: <code>full_name</code>, <code>email</code>, <code>external_ref</code> (obrigatórias) e{" "}
            <code>projects</code> (opcional). Colunas desconhecidas são ignoradas; <code>role</code> não é
            importável (todas as contas são worker).
          </li>
          <li>
            Em <code>projects</code>, indique nomes de obras ou IDs UUID separados por <code>|</code> (por
            exemplo <code>Obra A|Obra B</code> ou <code>UUID-1|UUID-2</code>). Nomes ambíguos exigem o ID.
          </li>
          <li>
            Limites: máximo <strong>{MAX_IMPORT_ROWS} linhas</strong> de dados e <strong>2 MB</strong>.{" "}
            <code>external_ref</code> e email têm de ser únicos no ficheiro e na base de dados; duplicados,
            contas existentes, emails inválidos e obras inexistentes ficam em erro individual.
          </li>
          <li>
            A importação é parcial e idempotente: linhas válidas são criadas; um reenvio não duplica contas e
            devolve erro nas linhas cujo email ou <code>external_ref</code> já exista.
          </li>
        </ul>
        <p className="text-brand-muted">
          Exemplo de cabeçalho e linha: <code>full_name,email,external_ref,projects</code> ·{" "}
          <code>João Silva,joao@exemplo.pt,EQX-0001,Obra A|Obra B</code>
        </p>
      </div>

      <div className="card space-y-4">
        <div>
          <label htmlFor="csv-file" className="label-field">
            1. Escolher ficheiro CSV
          </label>
          <input
            key={inputKey}
            id="csv-file"
            type="file"
            accept=".csv,text/csv,text/plain"
            onChange={(event) => handleFileChange(event.target.files?.[0] ?? null)}
            disabled={busy !== null}
            className="block w-full text-sm text-brand-soft file:mr-3 file:rounded-lg file:border-0 file:bg-brand-gold/20 file:px-3 file:py-2 file:text-sm file:font-medium file:text-brand-dark hover:file:bg-brand-gold/30"
          />
          <p className="text-xs text-brand-muted mt-1">
            {file
              ? `Selecionado: ${file.name} (${formatBytes(file.size)})`
              : `Sem ficheiro selecionado. Máximo ${MAX_IMPORT_ROWS} linhas / 2 MB.`}
          </p>
        </div>

        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {error}
          </div>
        )}

        {file && columns.length > 0 && !result && (
          <div className="space-y-3">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <p className="text-sm font-semibold text-brand-dark">2. Mapeamento de colunas</p>
              <button
                type="button"
                onClick={handleRefreshPreview}
                disabled={busy !== null || !file}
                className="btn-secondary text-xs !py-1.5 !px-3"
              >
                {busy === "preview" ? "A validar..." : "Atualizar pré-visualização"}
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
              {IMPORT_FIELDS.map((field) => (
                <div key={field}>
                  <label htmlFor={`map-${field}`} className="label-field">
                    {FIELD_LABELS[field]} ({field})
                    {REQUIRED_IMPORT_FIELDS.includes(field) ? " *" : " (opcional)"}
                  </label>
                  <select
                    id={`map-${field}`}
                    value={mapping[field]}
                    onChange={(event) => handleMappingChange(field, event.target.value)}
                    className="input-field text-sm"
                    disabled={busy !== null}
                  >
                    <option value="">Ignorar</option>
                    {mappingOptions.map((option) => (
                      <option key={option.index} value={String(option.index)}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
            {previewStale && (
              <p className="text-xs text-amber-700">
                O mapeamento foi alterado. Atualize a pré-visualização antes de confirmar.
              </p>
            )}
            {columns.some((column) => column.field === null) && (
              <div className="text-xs text-brand-muted">
                Colunas ignoradas:{" "}
                {columns
                  .filter((column) => column.field === null)
                  .map((column) => `${column.index + 1}. ${column.header || "(sem nome)"}`)
                  .join(", ")}
                . Passa o cursor para ver o motivo.
              </div>
            )}
          </div>
        )}
      </div>

      {preview && !result && (
        <div className="space-y-3">
          <div className="card space-y-3">
            <div className="flex items-start justify-between flex-wrap gap-2">
              <div>
                <h3 className="text-sm font-bold text-brand-dark">3. Pré-visualização</h3>
                <p className="text-xs text-brand-soft mt-0.5">
                  {preview.summary.total_rows} linha(s) no ficheiro · separador{" "}
                  <code>{preview.delimiter === ";" ? ";" : ","}</code> · mostradas as primeiras{" "}
                  {Math.min(PREVIEW_ROWS, preview.rows.length)} linha(s). Nada foi criado ainda.
                </p>
              </div>
              <div className="flex flex-wrap gap-2 text-xs">
                <span className="rounded-full bg-green-100 px-2 py-0.5 font-medium text-green-700">
                  {preview.summary.valid_rows} válida(s)
                </span>
                <span className="rounded-full bg-red-100 px-2 py-0.5 font-medium text-red-700">
                  {preview.summary.error_rows} com erro
                </span>
                {preview.summary.duplicate_rows > 0 && (
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-800">
                    {preview.summary.duplicate_rows} duplicada(s)
                  </span>
                )}
                {preview.summary.warning_rows > 0 && (
                  <span className="rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-800">
                    {preview.summary.warning_rows} com aviso
                  </span>
                )}
              </div>
            </div>

            {preview.warnings.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-amber-800 space-y-0.5">
                {preview.warnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-brand-light/30 bg-brand-gold/5 text-brand-soft">
                    <th className="text-left py-2 px-2 font-semibold whitespace-nowrap">Linha</th>
                    <th className="text-left py-2 px-2 font-semibold">Nome</th>
                    <th className="text-left py-2 px-2 font-semibold">Email</th>
                    <th className="text-left py-2 px-2 font-semibold">external_ref</th>
                    <th className="text-left py-2 px-2 font-semibold">Obras</th>
                    <th className="text-left py-2 px-2 font-semibold">Estado</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((row) => (
                    <tr key={`${row.line}-${row.row_index}`} className="border-b border-brand-light/15 align-top">
                      <td className="py-2 px-2 font-mono text-brand-muted whitespace-nowrap">{row.line}</td>
                      <td className="py-2 px-2 text-brand-dark">{row.full_name || "-"}</td>
                      <td className="py-2 px-2 text-brand-soft break-all">{row.email || "-"}</td>
                      <td className="py-2 px-2 font-mono text-brand-soft break-all">
                        {row.external_ref || "-"}
                      </td>
                      <td className="py-2 px-2 text-brand-soft">
                        {row.projects.length > 0
                          ? row.projects.map((project) => project.name).join(", ")
                          : row.projects_raw.length > 0
                            ? row.projects_raw.join(" | ")
                            : "-"}
                        {row.warnings.length > 0 && (
                          <span className="block text-[10px] text-amber-700 mt-0.5">
                            {row.warnings.join(" ")}
                          </span>
                        )}
                      </td>
                      <td className="py-2 px-2">
                        {row.status === "valid" ? (
                          <span className="rounded-full bg-green-100 px-1.5 py-0.5 text-[10px] font-medium text-green-700">
                            Válida
                          </span>
                        ) : (
                          <span className="rounded-full bg-red-100 px-1.5 py-0.5 text-[10px] font-medium text-red-700">
                            Erro
                          </span>
                        )}
                        {row.errors.length > 0 && (
                          <ul className="mt-1 list-disc pl-4 text-[10px] text-red-600 space-y-0.5">
                            {row.errors.map((message, index) => (
                              <li key={index}>{message}</li>
                            ))}
                          </ul>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {preview.rows.length === 0 && (
              <div className="py-6 text-center text-sm text-brand-muted">Sem linhas para mostrar.</div>
            )}
          </div>

          {preview.error_rows.length > 0 && (
            <details className="card text-xs">
              <summary className="cursor-pointer text-sm font-semibold text-brand-dark">
                Erros e avisos de todas as linhas ({preview.error_rows.length})
              </summary>
              <ul className="mt-2 space-y-1 text-red-700">
                {preview.error_rows.map((entry) => (
                  <li key={`${entry.line}-${entry.row_index}`}>
                    <span className="font-mono text-brand-muted">Linha {entry.line}:</span>{" "}
                    {entry.errors.join(" ")}
                  </li>
                ))}
              </ul>
            </details>
          )}

          <div className="card space-y-3">
            {preview.summary.valid_rows === 0 ? (
              <p className="text-sm text-brand-soft">
                Nenhuma linha válida para importar. Corrija o ficheiro e volte a pré-visualizar.
              </p>
            ) : !confirming ? (
              <div className="flex items-center justify-between flex-wrap gap-2">
                <p className="text-xs text-brand-soft">
                  {preview.summary.valid_rows} linha(s) vão criar contas worker e convite por email. As linhas
                  com erro não são importadas.
                </p>
                <button
                  type="button"
                  onClick={() => setConfirming(true)}
                  disabled={!canConfirm}
                  className="btn-primary text-sm !py-2 !px-4"
                >
                  Confirmar importação
                </button>
              </div>
            ) : (
              <div className="space-y-3">
                <p className="text-sm font-semibold text-brand-dark">Confirmar importação</p>
                <p className="text-xs text-brand-soft">
                  Serão criadas <strong>{preview.summary.valid_rows}</strong> conta(s) worker e emitidos os
                  respetivos convites (email ou link de fallback). Contas existentes e linhas com erro não são
                  alteradas. Se o transporte de email falhar, a conta é criada na mesma e o link de fallback
                  fica disponível no resultado.
                </p>
                {preview.summary.error_rows > 0 && (
                  <p className="text-xs text-amber-800">
                    Atenção: {preview.summary.error_rows} linha(s) com erro serão ignoradas nesta importação.
                  </p>
                )}
                <div className="flex gap-2 justify-end">
                  <button
                    type="button"
                    onClick={() => setConfirming(false)}
                    disabled={busy !== null}
                    className="btn-secondary text-sm !py-2 !px-4"
                  >
                    Cancelar
                  </button>
                  <button
                    type="button"
                    onClick={handleCommit}
                    disabled={busy !== null || !canConfirm}
                    className="btn-primary text-sm !py-2 !px-4"
                  >
                    {busy === "commit" ? "A importar..." : `Importar ${preview.summary.valid_rows} conta(s)`}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {result && (
        <div className="space-y-3">
          <div className="card space-y-3">
            <div className="flex items-start justify-between flex-wrap gap-2">
              <div>
                <h3 className="text-sm font-bold text-brand-dark">Resultado da importação</h3>
                <p className="text-xs text-brand-soft mt-0.5">
                  Lote <code>{result.batch_id}</code> · {formatDateTime(result.imported_at)} ·{" "}
                  {result.summary.total_rows} linha(s) processada(s)
                </p>
              </div>
              <button
                type="button"
                onClick={resetAll}
                className="btn-secondary text-xs !py-1.5 !px-3"
              >
                Nova importação
              </button>
            </div>
            <div className="flex flex-wrap gap-2 text-xs">
              <span className="rounded-full bg-green-100 px-2 py-0.5 font-medium text-green-700">
                {result.summary.created} conta(s) criada(s)
              </span>
              <span className="rounded-full bg-red-100 px-2 py-0.5 font-medium text-red-700">
                {result.summary.failed} com erro
              </span>
              <span className="rounded-full bg-brand-light/30 px-2 py-0.5 font-medium text-brand-dark">
                {result.summary.invite_sent} convite(s) enviado(s)
              </span>
              {result.summary.invite_fallback > 0 && (
                <span className="rounded-full bg-amber-100 px-2 py-0.5 font-medium text-amber-800">
                  {result.summary.invite_fallback} link(s) de fallback
                </span>
              )}
            </div>
            {result.warnings.length > 0 && (
              <ul className="list-disc pl-5 text-xs text-amber-800 space-y-0.5">
                {result.warnings.map((warning, index) => (
                  <li key={index}>{warning}</li>
                ))}
              </ul>
            )}
            <p className="text-xs text-brand-muted">
              O lote ficou registado em <code>audit_log</code> (<code>import.workers</code>) e cada conta criada
              tem o respetivo registo de utilizador/convite. Nenhum token é guardado em auditoria ou logs.
            </p>
          </div>

          <div className="card !p-0 overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-brand-light/30 bg-brand-gold/5 text-brand-soft">
                    <th className="text-left py-2.5 px-3 font-semibold whitespace-nowrap">Linha</th>
                    <th className="text-left py-2.5 px-3 font-semibold">Nome / email</th>
                    <th className="text-left py-2.5 px-3 font-semibold">external_ref</th>
                    <th className="text-left py-2.5 px-3 font-semibold">Estado</th>
                    <th className="text-left py-2.5 px-3 font-semibold">Convite / erro</th>
                  </tr>
                </thead>
                <tbody>
                  {result.rows.map((row) => (
                    <ResultRow key={`${row.line}-${row.row_index}`} row={row} onCopy={copyLink} />
                  ))}
                </tbody>
              </table>
            </div>
            {result.rows.length === 0 && (
              <div className="py-8 text-center text-sm text-brand-muted">Sem linhas processadas.</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function ResultRow({
  row,
  onCopy,
}: {
  row: ImportRowResult;
  onCopy: (url: string) => void;
}) {
  return (
    <tr className="border-b border-brand-light/15 align-top">
      <td className="py-2.5 px-3 font-mono text-brand-muted whitespace-nowrap">{row.line}</td>
      <td className="py-2.5 px-3">
        <span className="block text-brand-dark font-medium">{row.full_name || "-"}</span>
        <span className="block text-brand-soft break-all">{row.email || "-"}</span>
        {row.projects.length > 0 && (
          <span className="block text-[10px] text-brand-muted">
            Obras: {row.projects.map((project) => project.name).join(", ")}
          </span>
        )}
      </td>
      <td className="py-2.5 px-3 font-mono text-brand-soft break-all">{row.external_ref || "-"}</td>
      <td className="py-2.5 px-3 whitespace-nowrap">
        {row.status === "success" ? (
          <span className="rounded-full bg-green-100 px-1.5 py-0.5 text-[10px] font-medium text-green-700">
            Criada
          </span>
        ) : (
          <span className="rounded-full bg-red-100 px-1.5 py-0.5 text-[10px] font-medium text-red-700">
            Erro
          </span>
        )}
      </td>
      <td className="py-2.5 px-3 max-w-[420px]">
        {row.status === "error" && (
          <ul className="list-disc pl-4 text-[11px] text-red-700 space-y-0.5">
            {row.errors.map((message, index) => (
              <li key={index}>{message}</li>
            ))}
          </ul>
        )}
        {row.status === "success" && row.invite && (
          <div className="space-y-1 text-[11px]">
            {row.invite.sent ? (
              <span className="text-green-700">Convite enviado por email.</span>
            ) : (
              <>
                <span className="block text-amber-800">
                  Convite não enviado{row.invite.error ? `: ${row.invite.error}` : "."}
                </span>
                {row.invite.url && (
                  <div className="space-y-1">
                    <code className="block break-all text-brand-dark">{row.invite.url}</code>
                    <button
                      type="button"
                      onClick={() => onCopy(row.invite!.url!)}
                      className="btn-secondary text-[10px] !py-1 !px-2"
                    >
                      Copiar link
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </td>
    </tr>
  );
}
