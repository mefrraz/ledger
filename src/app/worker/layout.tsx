import { redirect } from "next/navigation";
import { getSessionActor } from "@/lib/auth";
import { isAdminRole } from "@/lib/backend/authz";
import { isLocalMode } from "@/lib/config";
import WorkerShell from "./WorkerShell";
import WorkerCloudLayout from "./WorkerCloudLayout";

export const dynamic = "force-dynamic";

export default async function WorkerLayout({ children }: { children: React.ReactNode }) {
  if (!isLocalMode()) {
    return <WorkerCloudLayout>{children}</WorkerCloudLayout>;
  }

  const actor = await getSessionActor();
  if (!actor || actor.kind !== "user") redirect("/auth/login");
  if (isAdminRole(actor.role)) redirect("/hr");

  return <WorkerShell userName={actor.fullName || actor.email || ""}>{children}</WorkerShell>;
}
