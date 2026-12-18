/**
 * Exportação de folha de serviço em Word (.doc = HTML Word-compatible).
 * Local: assinaturas (rubricas) embebidas como data URL via storage local
 * (`getRubricaDataUrl`), para o ficheiro descarregado funcionar sem sessão.
 * Cloud: os ramos cloud usam o código legado com URLs públicos.
 */
import { DAY_LABELS, WORK_TYPE_LABELS } from "@/lib/types";
import type { WorkEntryDTO, WorkSheetDTO } from "@/lib/backend/types";
import { extractRubricaPathFromUrl } from "@/lib/storage/client";
import { getStorageService } from "@/lib/storage";

export interface WorkSheetDoc {
  html: string;
  filename: string;
}

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeFilename(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "servico";
}

async function signatureCell(value: string | null): Promise<string> {
  if (!value) return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  let dataUrl: string | null = null;
  if (/^data:image\/[a-z0-9.+-]+;base64,/i.test(trimmed)) {
    dataUrl = trimmed;
  } else {
    const path = extractRubricaPathFromUrl(trimmed);
    if (path) {
      try {
        dataUrl = await getStorageService().getRubricaDataUrl(path);
      } catch {
        dataUrl = null;
      }
    }
  }
  if (dataUrl) {
    return `<img src="${escapeHtml(dataUrl)}" alt="Rubrica" style="max-height:46px;max-width:130px" />`;
  }
  return escapeHtml(trimmed);
}

export async function buildWorkSheetDoc(sheet: WorkSheetDTO): Promise<WorkSheetDoc> {
  const entries = sheet.work_entries ?? [];
  const workerName = sheet.worker?.full_name || "";

  const td = "border:1px solid #999;padding:4px 6px;font-size:10px;font-family:Arial;vertical-align:top";
  const th = "border:1px solid #999;padding:4px 6px;font-size:9px;font-family:Arial;font-weight:bold;background:#e8e8e8;text-align:left;white-space:nowrap";

  const days = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

  const dayRows = await Promise.all(
    days.map(async (day) => {
      const dayEntries = entries.filter((x) => x.day === day);
      const morning = dayEntries.find((x) => x.shift === "morning");
      const afternoon = dayEntries.find((x) => x.shift === "afternoon");
      const morningSig = morning ? await signatureCell(morning.signature) : "";
      const afternoonSig = afternoon ? await signatureCell(afternoon.signature) : "";
      const renderRow = (entry: WorkEntryDTO | undefined, label: string, sig: string, morningRow: boolean) => {
        if (!entry) {
          return morningRow
            ? `<tr><td style="${td};font-weight:bold">${escapeHtml(DAY_LABELS[day])}</td><td style="${td}" colspan="8"><em>Manhã — sem registo</em></td></tr>`
            : `<tr><td style="${td}"></td><td style="${td}" colspan="8"><em>Tarde — sem registo</em></td></tr>`;
        }
        const bg = morningRow ? "#FFF9E6" : "#E6F0FF";
        return `<tr>
        <td style="${td};font-weight:bold">${escapeHtml(label)}</td>
        <td style="${td}">${escapeHtml(entry.work_description || "")}</td>
        <td style="${td}">${escapeHtml(WORK_TYPE_LABELS[entry.work_type || ""] || "")}</td>
        <td style="${td};text-align:center">${escapeHtml(entry.date || "")}</td>
        <td style="${td};text-align:center">${escapeHtml(entry.evaluation || "")}</td>
        <td style="${td};text-align:center">${sig}</td>
        <td style="${td}">${escapeHtml(entry.observations || "")}</td>
        <td style="${td};text-align:center;white-space:nowrap;background:${bg}">${escapeHtml(entry.start_time || "")}</td>
        <td style="${td};text-align:center;white-space:nowrap;background:${bg}">${escapeHtml(entry.end_time || "")}</td>
      </tr>`;
      };
      return [
        renderRow(morning, DAY_LABELS[day], morningSig, true),
        renderRow(afternoon, "", afternoonSig, false),
      ].join("");
    })
  );
  const rows = dayRows.join("");

  const html = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head><meta charset="UTF-8"><title>Folha de Serviço</title>
<style>@page{size:A4 landscape;margin:1.5cm}body{font-family:Arial,sans-serif}
h2{text-align:center;font-size:13pt;margin:0 0 2pt 0}
.sub{text-align:center;font-size:9pt;margin:0 0 8pt 0;color:#555}
.info{margin:0 0 4pt 0;font-size:9pt}.info b{display:inline-block;width:65px}
.foot{margin-top:10pt;font-size:8pt;color:#888;text-align:right;border-top:1px solid #ccc;padding-top:3pt}
</style></head><body>
<h2>Folha de Serviço</h2>
<p class="sub">Plano de Trabalhos Semana ${escapeHtml(sheet.week_start)} a ${escapeHtml(sheet.week_end)}</p>
<p class="info"><b>Cliente:</b> ${escapeHtml(sheet.client || "_______________________________")}</p>
<p class="info"><b>Nº Obra:</b> ${escapeHtml(sheet.work_number || "_______________________________")}</p>
<p class="info"><b>Trabalhador:</b> ${escapeHtml(workerName || "_______________________________")}</p>
<table style="border-collapse:collapse;width:100%">
<thead><tr>
<th style="${th}">Dia</th><th style="${th}">Trabalho a executar (Detalhar)</th><th style="${th}">Tipo de Trabalho</th><th style="${th}">Data</th><th style="${th}">Avaliação<br>(após terminar)</th><th style="${th}">Rubrica</th><th style="${th}">Observações</th><th style="${th}">Início<br>Trabalho</th><th style="${th}">Fim<br>Trabalho</th>
</tr></thead><tbody>${rows}</tbody></table>
<p class="foot">Folha de Serviço</p>
</body></html>`;

  const filename = `Folha_${sheet.week_start}_${sanitizeFilename(workerName || "servico")}.doc`;
  return { html, filename };
}
