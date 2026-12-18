import { redirect } from "next/navigation";
import { getSessionActor } from "@/lib/auth";
import { getBackend } from "@/lib/backend";
import { isAdminRole } from "@/lib/backend/authz";
import { isLocalMode } from "@/lib/config";
import HRShell from "./HRShell";
import HRCloudLayout from "./HRCloudLayout";

export const dynamic = "force-dynamic";

export default async function HRLayout({ children }: { children: React.ReactNode }) {
  if (!isLocalMode()) {
    return <HRCloudLayout>{children}</HRCloudLayout>;
  }

  const actor = await getSessionActor();
  if (!actor || actor.kind !== "user") redirect("/auth/login");
  if (!isAdminRole(actor.role)) redirect("/worker/dashboard");

  let notifCount = 0;
  try {
    notifCount = await getBackend().countUnreadNotifications(actor);
  } catch (error) {
    console.error("[hr/layout] erro ao contar notificações:", error instanceof Error ? error.message : error);
  }

  return (
    <HRShell userName={actor.fullName || actor.email || ""} notifCount={notifCount}>
      {children}
    </HRShell>
  );
}
