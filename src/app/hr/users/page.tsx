import UsersPageClient from "./UsersPageClient";
import { isLocalMode } from "@/lib/config";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getBackend } from "@/lib/backend";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function UsersPage() {
  let workers: any[] = [];
  let sheets: any[] = [];
  let projects: any[] = [];

  if (isLocalMode()) {
    const user = await requireAdminPage();
    const actor = actorFromAuthUser(user);
    const backend = getBackend();
    [workers, sheets, projects] = await Promise.all([
      backend.listProfiles(actor, { role: "worker", orderBy: "full_name", orderDir: "asc" }),
      backend.listWorkSheets(actor, { include_entries: true, order_by: "week_start", order_dir: "desc", limit: 500 }),
      backend.listProjects(actor, { include_client: true }),
    ]);
  } else {
    // Modo cloud (legado): Supabase.
    const supabase = await createClient();
    const { data: workersData } = await supabase.from("profiles").select("id,full_name,email,created_at,onboarded").eq("role", "worker").order("full_name");
    const { data: sheetsData } = await supabase.from("work_sheets").select("worker_id,week_start,work_entries(*),project_id").order("week_start", { ascending: false }).limit(500);
    const { data: projectsData } = await supabase.from("projects").select("id,name,number,client:clients(name)").order("name");
    workers = workersData || [];
    sheets = sheetsData || [];
    projects = projectsData || [];
  }

  return <UsersPageClient workers={workers} sheets={sheets} projects={projects} localMode={isLocalMode()} />;
}
