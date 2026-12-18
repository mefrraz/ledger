/**
 * Autenticação por API key do modo cloud (legado, Supabase).
 * Mantida apenas para os ramos cloud dos routes/MCP; o modo local usa
 * `@/lib/api-auth` (backend local).
 */
import { createClient } from "@supabase/supabase-js";
import crypto from "crypto";
import { checkRateLimit } from "@/lib/rate-limit";
import { getClientIpFromHeaders } from "@/lib/client-ip";

export interface ApiKeyAuth {
  role: "read" | "admin";
}

export async function authenticateApiKey(request: Request): Promise<ApiKeyAuth | null> {
  const ip = getClientIpFromHeaders(request.headers);
  const rl = checkRateLimit(`api:${ip}`, 60, 60_000);
  if (!rl.allowed) return null;

  const authHeader = request.headers.get("authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;

  const key = authHeader.slice(7).trim();
  if (!key) return null;

  const hash = crypto.createHash("sha256").update(key).digest("hex");

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceRoleKey) return null;

  const supabase = createClient(supabaseUrl, serviceRoleKey);
  const { data } = await supabase
    .from("api_keys")
    .select("role, revoked")
    .eq("key_hash", hash)
    .maybeSingle();

  if (!data || data.revoked) return null;

  await supabase.from("api_keys").update({ last_used_at: new Date().toISOString() }).eq("key_hash", hash);

  return { role: data.role as "read" | "admin" };
}

export function canWrite(role: "read" | "admin"): boolean {
  return role === "admin";
}

export const RATE_LIMITED = -32029;
