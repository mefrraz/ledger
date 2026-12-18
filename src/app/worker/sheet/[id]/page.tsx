import { notFound, redirect } from "next/navigation";
import SheetForm from "@/components/SheetForm";
import { isLocalMode } from "@/lib/config";
import { getSessionActor } from "@/lib/auth";
import { getBackend } from "@/lib/backend";
import { ForbiddenError, NotFoundError } from "@/lib/backend/errors";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function EditSheetPage({
  params,
}: {
  params: { id: string };
}) {
  let sheet: any = null;

  if (isLocalMode()) {
    const actor = await getSessionActor();
    if (!actor || actor.kind !== "user") redirect("/auth/login");
    try {
      sheet = await getBackend().getWorkSheet(actor, params.id, {
        include_entries: true,
        include_worker: false,
        include_project: true,
      });
    } catch (error) {
      if (error instanceof NotFoundError || error instanceof ForbiddenError) notFound();
      throw error;
    }
  } else {
    // Modo cloud (legado): Supabase.
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) redirect("/auth/login");
    const { data } = await supabase
      .from("work_sheets")
      .select("*, work_entries(*), project:projects(id, name, number, client:clients(name))")
      .eq("id", params.id)
      .eq("worker_id", user.id)
      .single();
    sheet = data;
    if (!sheet) notFound();
  }

  return <SheetForm project={(sheet.project || { id: sheet.project_id || "", name: "—" }) as any} existingSheet={sheet as any} />;
}
