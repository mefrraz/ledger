import RequestsClient from "./RequestsClient";
import { isLocalMode } from "@/lib/config";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getBackend } from "@/lib/backend";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function ProjectRequestsPage() {
  let requests: any[] = [];

  if (isLocalMode()) {
    const user = await requireAdminPage();
    requests = await getBackend().listPendingProjectRequests(actorFromAuthUser(user));
  } else {
    // Modo cloud (legado): Supabase.
    const supabase = await createClient();
    const { data } = await supabase
      .from("worker_projects")
      .select("worker_id, project_id, created_at, worker:profiles!worker_projects_worker_id_fkey(full_name, email), project:projects!worker_projects_project_id_fkey(name, number)")
      .eq("status", "pending")
      .order("created_at", { ascending: true });
    requests = data || [];
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold text-brand-dark">Pedidos de obras</h1>
        <p className="text-sm text-brand-soft mt-1">Aprove ou rejeite os pedidos de obras dos trabalhadores.</p>
      </div>
      <RequestsClient requests={requests as any[]} />
    </div>
  );
}
