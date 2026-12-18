import { notFound } from "next/navigation";
import UserProfileClient from "./UserProfileClient";
import { isLocalMode } from "@/lib/config";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getBackend } from "@/lib/backend";
import { NotFoundError } from "@/lib/backend/errors";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function UserProfilePage({ params }: { params: { id: string } }) {
  let profile: any = null;
  let sheets: any[] = [];
  let allProjects: any[] = [];
  let workerProjects: any[] = [];
  let email = "";

  if (isLocalMode()) {
    const user = await requireAdminPage();
    const actor = actorFromAuthUser(user);
    const backend = getBackend();
    try {
      profile = await backend.getProfile(actor, params.id);
    } catch (error) {
      if (error instanceof NotFoundError) notFound();
      throw error;
    }
    email = profile.email || "";
    const [sheetsData, projectsData, assignments] = await Promise.all([
      backend.listWorkSheets(actor, { worker_id: params.id, include_entries: true, order_by: "week_start", order_dir: "desc", limit: 52 }),
      backend.listProjects(actor, { include_client: true }),
      backend.listWorkerProjects(actor, { worker_id: params.id, include_project: true }),
    ]);
    sheets = sheetsData;
    allProjects = projectsData;
    workerProjects = assignments.map((a) => a.project).filter(Boolean);
  } else {
    // Modo cloud (legado): Supabase.
    const supabase = await createClient();
    const { data: profileData } = await supabase.from("profiles").select("*").eq("id", params.id).single();
    if (!profileData) notFound();
    profile = profileData;
    email = profile.email || "";
    const { data: sheetsData } = await supabase.from("work_sheets").select("*, work_entries(*)").eq("worker_id", params.id).order("week_start", { ascending: false }).limit(52);
    const { data: projectsData } = await supabase.from("projects").select("id,name,number,client:clients(name)").order("name");
    const { data: assignments } = await supabase.from("worker_projects").select("project:projects(id,name,number,client:clients(name))").eq("worker_id", params.id);
    sheets = sheetsData || [];
    allProjects = projectsData || [];
    workerProjects = (assignments || []).map((r: any) => r.project).filter(Boolean);
  }

  return (
    <UserProfileClient
      userId={params.id}
      profile={profile}
      sheets={sheets}
      userEmail={email}
      allProjects={allProjects}
      workerProjects={workerProjects}
      localMode={isLocalMode()}
    />
  );
}
