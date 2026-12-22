import ApiKeysClient from "./ApiKeysClient";
import { isLocalMode } from "@/lib/config";
import { actorFromAuthUser, requireAdminPage } from "@/lib/auth/guards";
import { getBackend } from "@/lib/backend";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function ApiKeysPage() {
  let keys: any[] = [];

  if (isLocalMode()) {
    const user = await requireAdminPage();
    const data = await getBackend().listApiKeys(actorFromAuthUser(user));
    keys = data.map((k) => ({
      id: k.id,
      client_name: k.client_name,
      role: k.role,
      revoked: k.revoked,
      created_at: k.created_at ? k.created_at.toISOString() : undefined,
      last_used_at: k.last_used_at ? k.last_used_at.toISOString() : undefined,
    }));
  } else {
    // Modo cloud (legado): Supabase.
    const supabase = await createClient();
    const { data } = await supabase
      .from("api_keys")
      .select("id, client_name, role, revoked, created_at, last_used_at")
      .order("created_at", { ascending: false });
    keys = data || [];
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-bold text-brand-dark">API Keys (MCP)</h1>
        <p className="text-sm text-brand-soft mt-1">
          Chaves de acesso para clientes MCP e outras integrações. A chave só é mostrada uma vez ao criar.
        </p>
      </div>
      <ApiKeysClient keys={keys as any[]} />
    </div>
  );
}
