import InviteManager from "./InviteManager";
import { isLocalMode } from "@/lib/config";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getBackend } from "@/lib/backend";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function InvitesPage() {
  let invites: any[] = [];
  let projects: any[] = [];

  if (isLocalMode()) {
    const user = await requireAdminPage();
    const actor = actorFromAuthUser(user);
    const backend = getBackend();
    const [invitesData, projectsData, profiles] = await Promise.all([
      backend.listInvites(actor),
      backend.listProjects(actor, { include_client: false }),
      backend.listProfiles(actor),
    ]);
    const byId = new Map(profiles.map((p) => [p.id, p]));
    invites = invitesData.map((inv) => {
      const used = inv.used_by ? byId.get(inv.used_by) : null;
      return {
        ...inv,
        used: used ? { full_name: used.full_name, email: used.email } : null,
      };
    });
    projects = projectsData;
  } else {
    // Modo cloud (legado): Supabase.
    const supabase = await createClient();
    const { data: invitesData } = await supabase
      .from("invites")
      .select("*, used:profiles!invites_used_by_fkey(full_name, email)")
      .order("created_at", { ascending: false });
    const { data: projectsData } = await supabase.from("projects").select("id, name, number").order("name");
    invites = invitesData || [];
    projects = projectsData || [];
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold text-brand-dark">Convites de acesso</h1>
        <p className="text-sm text-brand-soft mt-1">
          Crie códigos de convite para os trabalhadores se registarem. Pode indicar as obras do convite — o trabalhador nunca vê todas as obras, só as dele.
        </p>
      </div>
      <InviteManager invites={invites as any[]} projects={projects as any[]} />
    </div>
  );
}
