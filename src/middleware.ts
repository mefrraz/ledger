import { updateSession } from "@/lib/supabase/middleware";
import { localMiddleware } from "@/lib/auth/middleware";
import type { NextRequest } from "next/server";

export async function middleware(request: NextRequest) {
  // Modo local: Auth.js + proteção de /hr e /worker sem Supabase.
  // Nota: só ativa com DATA_BACKEND=local explícito, para manter o modo cloud
  // existente (que não define DATA_BACKEND) exatamente como está.
  if (process.env.DATA_BACKEND === "local") {
    return localMiddleware(request);
  }
  return updateSession(request);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
