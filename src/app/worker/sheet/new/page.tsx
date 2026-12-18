import { redirect } from "next/navigation";
import { startOfWeek, format } from "date-fns";
import SheetForm from "@/components/SheetForm";
import ObraChooser from "./ObraChooser";
import { isLocalMode } from "@/lib/config";
import { getSessionActor } from "@/lib/auth";
import { getBackend } from "@/lib/backend";
import { NotFoundError } from "@/lib/backend/errors";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function NewSheetPage({ searchParams }: { searchParams: { obra?: string } }) {
  let obras: any[] = [];
  let project: any = null;
  let existing: any = null;

  if (isLocalMode()) {
    const actor = await getSessionActor();
    if (!actor || actor.kind !== "user") redirect("/auth/login");
    const backend = getBackend();
    obras = await backend.listProjects(actor);

    if (!searchParams?.obra) return <ObraChooser obras={obras as any[]} />;
    project = obras.find((o) => o.id === searchParams.obra);
    if (!project) return <ObraChooser obras={obras as any[]} />;

    const weekStart = format(startOfWeek(new Date(), { weekStartsOn: 1 }), "yyyy-MM-dd");
    try {
      existing = await backend.getWorkSheetByKey(
        actor,
        { worker_id: actor.userId, week_start: weekStart, project_id: searchParams.obra },
        { include_entries: true }
      );
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error;
      existing = null;
    }
  } else {
    // Modo cloud (legado): Supabase.
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return <ObraChooser obras={[]} />;

    const { data: assignments } = await supabase
      .from("worker_projects")
      .select("project:projects(id, name, number, client:clients(name))")
      .eq("worker_id", user.id)
      .eq("status", "approved");
    obras = (assignments || []).map((a: any) => a.project).filter(Boolean);

    if (!searchParams?.obra) return <ObraChooser obras={obras as any[]} />;
    project = obras.find((o: any) => o.id === searchParams.obra);
    if (!project) return <ObraChooser obras={obras as any[]} />;

    const weekStart = format(startOfWeek(new Date(), { weekStartsOn: 1 }), "yyyy-MM-dd");
    const { data } = await supabase
      .from("work_sheets")
      .select("*, work_entries(*)")
      .eq("worker_id", user.id)
      .eq("week_start", weekStart)
      .eq("project_id", searchParams.obra)
      .maybeSingle();
    existing = data;
  }

  return <SheetForm project={project as any} existingSheet={existing as any} />;
}
