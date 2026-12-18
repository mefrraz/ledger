import WorkerSettingsClient from "./WorkerSettingsClient";
import { calcMinutes } from "@/lib/utils";
import { isLocalMode } from "@/lib/config";
import { getSessionActor } from "@/lib/auth";
import { getBackend } from "@/lib/backend";
import { createClient } from "@/lib/supabase/server";
import { redirect } from "next/navigation";

export const dynamic = "force-dynamic";

export default async function WorkerSettingsPage() {
  let userId = "";
  let profile: any = null;
  let totalMins = 0;
  let sheetsCount = 0;
  let uniqueProjects: any[] = [];

  if (isLocalMode()) {
    const actor = await getSessionActor();
    if (!actor || actor.kind !== "user") redirect("/auth/login");
    const backend = getBackend();
    userId = actor.userId;
    profile = await backend.getProfile(actor, actor.userId);
    const sheets = await backend.listWorkSheets(actor, {
      worker_id: actor.userId,
      include_entries: true,
      limit: 2000,
    });
    sheetsCount = sheets.length;
    totalMins = sheets.reduce((sum, sh) => sum + calcMinutes((sh.work_entries || []) as any), 0);
    const assignments = await backend.listWorkerProjects(actor, {
      worker_id: actor.userId,
      status: "approved",
      include_project: true,
    });
    uniqueProjects = assignments.map((a) => a.project).filter(Boolean);
  } else {
    // Modo cloud (legado): Supabase.
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return null;
    userId = user.id;
    const { data: profileData } = await supabase.from("profiles").select("*").eq("id", user.id).single();
    profile = profileData;
    const { data: sheets } = await supabase.from("work_sheets").select("work_entries(*)").eq("worker_id", user.id);
    sheetsCount = sheets?.length || 0;
    totalMins = (sheets || []).reduce((s, sh) => s + calcMinutes(sh.work_entries || []), 0);
    const { data: assignments } = await supabase
      .from("worker_projects")
      .select("project:projects(name, client:clients(name))")
      .eq("worker_id", user.id)
      .eq("status", "approved");
    uniqueProjects = (assignments || []).map((a: any) => a.project).filter(Boolean);
  }

  return (
    <WorkerSettingsClient
      userId={userId}
      profile={profile}
      email={profile?.email || ""}
      localMode={isLocalMode()}
      totalMins={totalMins}
      sheetsCount={sheetsCount}
      projects={uniqueProjects as any[]}
    />
  );
}
