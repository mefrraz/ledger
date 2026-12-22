import ImportUsersClient from "./ImportUsersClient";
import { isLocalMode } from "@/lib/config";
import { requireAdminPage } from "@/lib/auth/guards";

export const dynamic = "force-dynamic";

export default async function ImportUsersPage() {
  if (!isLocalMode()) {
    return (
      <div className="space-y-4">
        <h2 className="text-lg font-bold text-brand-dark">Importar trabalhadores (CSV)</h2>
        <div className="card text-sm text-brand-soft">
          A importação CSV está disponível apenas no modo local.
        </div>
      </div>
    );
  }
  await requireAdminPage();
  return <ImportUsersClient />;
}

