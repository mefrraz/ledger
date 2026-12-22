import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { DAY_LABELS, WORK_TYPE_LABELS } from "@/lib/types";
import { isLocalMode } from "@/lib/config";
import { requireUser } from "@/lib/auth/session";
import { getBackend } from "@/lib/backend";
import { toHttpError } from "@/lib/backend/http";
import { buildWorkSheetDoc } from "@/lib/export/work-sheet-doc";

export async function GET(_req: Request, { params }: { params: { id: string } }) {
  if (isLocalMode()) return localExport(params.id);

  // Modo cloud (legado): Supabase.
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Não autenticado." }, { status: 401 });

  const { data: sheet } = await supabase
    .from("work_sheets")
    .select("*, work_entries(*), worker:profiles!work_sheets_worker_id_fkey(full_name)")
    .eq("id", params.id)
    .single();
  if (!sheet) return NextResponse.json({ error: "Not found" }, { status: 404 });

  const isOwner = sheet.worker_id === user.id;
  let isAdmin = false;
  if (!isOwner) {
    const { data: profile } = await supabase.from("profiles").select("role").eq("id", user.id).single();
    isAdmin = profile?.role === "admin" || profile?.role === "hr";
  }
  if (!isOwner && !isAdmin) {
    return NextResponse.json({ error: "Não autorizado." }, { status: 403 });
  }

  const DL = DAY_LABELS;
  const WT = WORK_TYPE_LABELS;
  const td = "border:1px solid #999;padding:4px 6px;font-size:10px;font-family:Arial;vertical-align:top";
  const th = "border:1px solid #999;padding:4px 6px;font-size:9px;font-family:Arial;font-weight:bold;background:#e8e8e8;text-align:left;white-space:nowrap";

  const rows = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday"].flatMap((day) => {
    const dayEntries = (sheet.work_entries || []).filter((x: any) => x.day === day);
    const morning = dayEntries.find((x: any) => x.shift === "morning");
    const afternoon = dayEntries.find((x: any) => x.shift === "afternoon");
    return [
      morning ? `<tr>
        <td style="${td};font-weight:bold">${DL[day]}</td>
        <td style="${td}">${morning.work_description || ""}</td>
        <td style="${td}">${WT[morning.work_type] || ""}</td>
        <td style="${td};text-align:center">${morning.date || ""}</td>
        <td style="${td};text-align:center">${morning.evaluation || ""}</td>
        <td style="${td};text-align:center">${morning.signature || ""}</td>
        <td style="${td}">${morning.observations || ""}</td>
        <td style="${td};text-align:center;white-space:nowrap;background:#FFF9E6">${morning.start_time || ""}</td>
        <td style="${td};text-align:center;white-space:nowrap;background:#FFF9E6">${morning.end_time || ""}</td>
      </tr>` : `<tr><td style="${td};font-weight:bold">${DL[day]}</td><td style="${td}" colspan="8"><em>Manhã — sem registo</em></td></tr>`,
      afternoon ? `<tr>
        <td style="${td}"></td>
        <td style="${td}">${afternoon.work_description || ""}</td>
        <td style="${td}">${WT[afternoon.work_type] || ""}</td>
        <td style="${td};text-align:center">${afternoon.date || ""}</td>
        <td style="${td};text-align:center">${afternoon.evaluation || ""}</td>
        <td style="${td};text-align:center">${afternoon.signature || ""}</td>
        <td style="${td}">${afternoon.observations || ""}</td>
        <td style="${td};text-align:center;white-space:nowrap;background:#E6F0FF">${afternoon.start_time || ""}</td>
        <td style="${td};text-align:center;white-space:nowrap;background:#E6F0FF">${afternoon.end_time || ""}</td>
      </tr>` : `<tr><td style="${td}"></td><td style="${td}" colspan="8"><em>Tarde — sem registo</em></td></tr>`,
    ];
  }).join("");

  const html = `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
<head><meta charset="UTF-8"><title>Folha de Serviço</title>
<style>@page{size:A4 landscape;margin:1.5cm}body{font-family:Arial,sans-serif}
h2{text-align:center;font-size:13pt;margin:0 0 2pt 0}
.sub{text-align:center;font-size:9pt;margin:0 0 8pt 0;color:#555}
.info{margin:0 0 4pt 0;font-size:9pt}.info b{display:inline-block;width:65px}
.foot{margin-top:10pt;font-size:8pt;color:#888;text-align:right;border-top:1px solid #ccc;padding-top:3pt}
</style></head><body>
<h2>Folha de Serviço</h2>
<p class="sub">Plano de Trabalhos Semana ${sheet.week_start} a ${sheet.week_end}</p>
<p class="info"><b>Cliente:</b> ${sheet.client || "_______________________________"}</p>
<p class="info"><b>Nº Obra:</b> ${sheet.work_number || "_______________________________"}</p>
<p class="info"><b>Trabalhador:</b> ${sheet.worker?.full_name || "_______________________________"}</p>
<table style="border-collapse:collapse;width:100%">
<thead><tr>
<th style="${th}">Dia</th><th style="${th}">Trabalho a executar (Detalhar)</th><th style="${th}">Tipo de Trabalho</th><th style="${th}">Data</th><th style="${th}">Avaliação<br>(após terminar)</th><th style="${th}">Rubrica</th><th style="${th}">Observações</th><th style="${th}">Início<br>Trabalho</th><th style="${th}">Fim<br>Trabalho</th>
</tr></thead><tbody>${rows}</tbody></table>
<p class="foot">M24.V1_Folha de Serviço</p>
</body></html>`;

  return new NextResponse(html, {
    headers: {
      "Content-Type": "application/msword",
      "Content-Disposition": `attachment; filename="Folha_${sheet.week_start}_${sheet.worker?.full_name?.replace(/\s/g, "_") || "servico"}.doc"`,
    },
  });
}

async function localExport(id: string): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const actor = { kind: "user" as const, userId: user.id, role: user.role, email: user.email, fullName: user.fullName };
    const sheet = await getBackend().getWorkSheet(actor, id, {
      include_entries: true,
      include_worker: true,
      include_project: true,
    });
    const doc = await buildWorkSheetDoc(sheet);
    return new NextResponse(doc.html, {
      headers: {
        "Content-Type": "application/msword",
        "Content-Disposition": `attachment; filename="${doc.filename}"`,
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}
