import { notFound } from "next/navigation";
import UserProfileClient from "./UserProfileClient";
import { isLocalMode } from "@/lib/config";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getBackend } from "@/lib/backend";
import { NotFoundError } from "@/lib/backend/errors";
import { createClient } from "@/lib/supabase/server";
import { getAuthService } from "@/lib/auth/service";
import type { UserSessionDTO } from "@/lib/backend/types";
import UserAccountCard from "./UserAccountCard";
import UserSessionsCard from "./UserSessionsCard";

export const dynamic = "force-dynamic";

export default async function UserProfilePage({ params }: { params: { id: string } }) {
  let profile: any = null;
  let sheets: any[] = [];
  let allProjects: any[] = [];
  let workerProjects: any[] = [];
  let email = "";
  let sessions: UserSessionDTO[] = [];
  let isSelf = false;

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
    isSelf = user.id === params.id;
    const [sheetsData, projectsData, assignments, sessionsData] = await Promise.all([
      backend.listWorkSheets(actor, { worker_id: params.id, include_entries: true, order_by: "week_start", order_dir: "desc", limit: 52 }),
      backend.listProjects(actor, { include_client: true }),
      backend.listWorkerProjects(actor, { worker_id: params.id, include_project: true }),
      getAuthService().listSessions(actor, params.id),
    ]);
    sheets = sheetsData;
    allProjects = projectsData;
    workerProjects = assignments.map((a) => a.project).filter(Boolean);
    sessions = sessionsData;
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
    <div className="space-y-6">
      <UserProfileClient
        userId={params.id}
        profile={profile}
        sheets={sheets}
        userEmail={email}
        allProjects={allProjects}
        workerProjects={workerProjects}
        localMode={isLocalMode()}
      />
      <UserAccountCard
        userId={params.id}
        userName={profile.full_name}
        email={email}
        disabled={Boolean(profile.disabled)}
        emailVerifiedAt={
          profile.email_verified_at ? new Date(profile.email_verified_at).toISOString() : null
        }
        lastLoginAt={profile.last_login_at ? new Date(profile.last_login_at).toISOString() : null}
        sheetsCount={sheets.length}
        projectsCount={workerProjects.length}
        localMode={isLocalMode()}
      />
      {isLocalMode() && (
        <UserSessionsCard
          userId={params.id}
          sessions={sessions.map((session) => ({
            ...session,
            created_at: new Date(session.created_at).toISOString(),
            last_seen: new Date(session.last_seen).toISOString(),
            expires_at: new Date(session.expires_at).toISOString(),
            revoked_at: session.revoked_at ? new Date(session.revoked_at).toISOString() : null,
          }))}
          isSelf={isSelf}
        />
      )}
    </div>
  );
}
