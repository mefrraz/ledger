import SettingsForm from "./SettingsForm";
import { isLocalMode } from "@/lib/config";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getBackend } from "@/lib/backend";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  let userId = "";
  let profile: any = null;
  let email = "";

  if (isLocalMode()) {
    const user = await requireAdminPage();
    userId = user.id;
    email = user.email;
    profile = await getBackend().getProfile(actorFromAuthUser(user), user.id);
    if (profile?.email) email = profile.email;
  } else {
    // Modo cloud (legado): Supabase.
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return null;
    userId = user.id;
    const { data: profileData } = await supabase.from("profiles").select("*").eq("id", user.id).single();
    profile = profileData;
    email = profile?.email || "";
  }

  return (
    <div className="max-w-md space-y-6">
      <h2 className="text-lg font-bold text-brand-dark">Definições</h2>
      <div className="card space-y-1">
        <p className="text-sm text-brand-soft">Conta</p>
        <p className="text-xs font-mono text-brand-muted">{email}</p>
        <p className="text-xs text-brand-muted">ID: {userId}</p>
      </div>
      <SettingsForm userId={userId} fullName={profile?.full_name || ""} userEmail={email} />
    </div>
  );
}
