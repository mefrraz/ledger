import { redirect } from "next/navigation";
import { getCurrentUser } from "@/lib/auth";
import { isAdminRole } from "@/lib/backend/authz";
import { isLocalMode } from "@/lib/config";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function Home() {
  if (isLocalMode()) {
    const user = await getCurrentUser();
    if (!user) redirect("/auth/login");
    if (isAdminRole(user.role)) redirect("/hr");
    redirect("/worker/dashboard");
  }

  // Modo cloud (legado): Supabase Auth.
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/auth/login");
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("role")
    .eq("id", user.id)
    .single();

  if (profile?.role === "admin" || profile?.role === "hr") {
    redirect("/hr");
  }

  redirect("/worker/dashboard");
}
