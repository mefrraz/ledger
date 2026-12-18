import { format, startOfWeek } from "date-fns";
import Link from "next/link";
import EmailClient from "./EmailClient";
import { isLocalMode } from "@/lib/config";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getBackend } from "@/lib/backend";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function EmailsPage() {
  let workers: any[] = [];
  let obrasByWorker: Record<string, string[]> = {};
  let submittedWorkerIds: string[] = [];
  const monday = format(startOfWeek(new Date(), { weekStartsOn: 1 }), "yyyy-MM-dd");

  if (isLocalMode()) {
    const user = await requireAdminPage();
    const actor = actorFromAuthUser(user);
    const backend = getBackend();
    const [profiles, assignments, weekSheets] = await Promise.all([
      backend.listProfiles(actor, { role: "worker", orderBy: "full_name", orderDir: "asc" }),
      backend.listWorkerProjects(actor, { include_project: true }),
      backend.listWorkSheets(actor, { week_start: monday, limit: 2000, include_entries: false }),
    ]);
    workers = profiles.map((w) => ({ id: w.id, full_name: w.full_name, email: w.email || "" }));
    for (const a of assignments) {
      const nome = a.project?.name || "";
      if (!nome) continue;
      if (!obrasByWorker[a.worker_id]) obrasByWorker[a.worker_id] = [];
      if (!obrasByWorker[a.worker_id].includes(nome)) obrasByWorker[a.worker_id].push(nome);
    }
    submittedWorkerIds = Array.from(new Set(weekSheets.map((s) => s.worker_id)));
  } else {
    // Modo cloud (legado): Supabase.
    const supabase = await createClient();
    const { data: workersData } = await supabase
      .from("profiles")
      .select("id, full_name, email")
      .eq("role", "worker")
      .order("full_name");
    const { data: assignments } = await supabase
      .from("worker_projects")
      .select("worker_id, project_id, project:projects(name)");
    const { data: weekSheets } = await supabase.from("work_sheets").select("worker_id").eq("week_start", monday);
    workers = workersData || [];
    for (const a of assignments || []) {
      const p = a.project as any;
      const nome = p?.name || "";
      if (!nome) continue;
      if (!obrasByWorker[a.worker_id]) obrasByWorker[a.worker_id] = [];
      if (!obrasByWorker[a.worker_id].includes(nome)) obrasByWorker[a.worker_id].push(nome);
    }
    submittedWorkerIds = Array.from(new Set((weekSheets || []).map((s: any) => s.worker_id)));
  }

  return (
    <div className="space-y-3">
      <div className="flex justify-end">
        <Link href="/hr/emails/log" className="btn-secondary text-xs !py-1.5 !px-3">Registo de emails</Link>
      </div>
      <EmailClient workers={workers} obrasByWorker={obrasByWorker} submittedWorkerIds={submittedWorkerIds} />
    </div>
  );
}
