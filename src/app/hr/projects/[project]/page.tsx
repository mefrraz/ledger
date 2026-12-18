import Link from "next/link";
import ProjectDetailClient from "./ProjectDetailClient";
import { isLocalMode } from "@/lib/config";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getBackend } from "@/lib/backend";
import { NotFoundError } from "@/lib/backend/errors";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function ProjectDetail({ params }: { params: { project: string } }) {
  const pid = params.project;
  let project: any = null;
  let sheets: any[] = [];
  let assignedCount = 0;
  let clients: any[] = [];

  if (isLocalMode()) {
    const user = await requireAdminPage();
    const actor = actorFromAuthUser(user);
    const backend = getBackend();
    try {
      project = await backend.getProject(actor, pid);
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      project = null;
    }
    if (project) {
      const [sheetsData, assignments, clientsData] = await Promise.all([
        backend.listWorkSheets(actor, { project_id: pid, include_entries: true, include_worker: true, order_by: "week_start", order_dir: "desc", limit: 500 }),
        backend.listWorkerProjects(actor, { project_id: pid, include_project: false }),
        backend.listClients(actor, { include_project_count: false }),
      ]);
      sheets = sheetsData;
      assignedCount = assignments.length;
      clients = clientsData;
    }
  } else {
    // Modo cloud (legado): Supabase.
    const supabase = await createClient();
    const { data: projectData } = await supabase.from("projects").select("*, client:clients(name)").eq("id", pid).single();
    project = projectData;
    if (project) {
      const { data: sheetsData } = await supabase.from("work_sheets").select("*, work_entries(*), worker:profiles!work_sheets_worker_id_fkey(full_name)").eq("project_id", pid).order("week_start", { ascending: false }).limit(500);
      const { data: assignments } = await supabase.from("worker_projects").select("worker_id").eq("project_id", pid);
      const { data: clientsData } = await supabase.from("clients").select("id, name").order("name");
      sheets = sheetsData || [];
      assignedCount = assignments?.length || 0;
      clients = clientsData || [];
    }
  }

  if (!project) {
    return (<div className="card text-center py-16"><p className="text-brand-muted text-sm">Obra não encontrada.</p><Link href="/hr/projects" className="btn-ghost mt-3 inline-flex">← Obras</Link></div>);
  }

  return (<div className="space-y-6"><Link href="/hr/projects" className="text-xs text-brand-muted hover:text-brand-dark transition-colors">← Obras</Link><ProjectDetailClient project={project} sheets={sheets} assignedCount={assignedCount} clients={clients} /></div>);
}
