import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { isLocalMode } from "@/lib/config";
import { getConfig } from "@/lib/config";
import { requireUser } from "@/lib/auth/session";
import { getBackend } from "@/lib/backend";
import { toHttpError } from "@/lib/backend/http";
import { isAdminRole } from "@/lib/backend/authz";
import { ForbiddenError, ValidationError } from "@/lib/backend/errors";

function timingSafeEqualText(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export async function DELETE(_req: Request, { params }: { params: { id: string } }) {
  if (isLocalMode()) return localDeleteUser(_req, params.id);

  // Modo cloud (legado): reautentica admin com email/password e usa service role.
  try {
    const { email, password } = await _req.json();
    if (!email || !password) {
      return NextResponse.json({ error: "Email e password obrigatórios." }, { status: 400 });
    }
    const authClient = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!);
    const { data: authData, error: authError } = await authClient.auth.signInWithPassword({ email, password });
    if (authError || !authData.user) {
      return NextResponse.json({ error: "Credenciais de admin inválidas." }, { status: 403 });
    }
    const { data: adminProfile } = await authClient.from("profiles").select("role").eq("id", authData.user.id).single();
    if (!adminProfile || (adminProfile.role !== "admin" && adminProfile.role !== "hr")) {
      return NextResponse.json({ error: "Apenas administradores podem eliminar utilizadores." }, { status: 403 });
    }
    const serviceClient = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const { error } = await serviceClient.auth.admin.deleteUser(params.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erro interno." }, { status: 500 });
  }
}

async function localDeleteUser(request: Request, id: string): Promise<NextResponse> {
  try {
    const user = await requireUser();
    if (!isAdminRole(user.role)) throw new ForbiddenError("Apenas administradores podem eliminar utilizadores.");

    const expected = getConfig().adminDeletePassword;
    if (!expected) {
      return NextResponse.json(
        { error: "ADMIN_DELETE_PASSWORD não configurada. Defina-a no ambiente para permitir eliminações.", code: "CONFIG" },
        { status: 503 }
      );
    }

    const body = (await request.json().catch(() => ({}))) as { password?: unknown };
    if (typeof body.password !== "string" || !body.password) {
      throw new ValidationError("Password de confirmação obrigatória.");
    }
    if (!timingSafeEqualText(body.password, expected)) {
      return NextResponse.json({ error: "Password de confirmação inválida.", code: "FORBIDDEN" }, { status: 403 });
    }

    const actor = { kind: "user" as const, userId: user.id, role: user.role, email: user.email, fullName: user.fullName };
    await getBackend().deleteUser(actor, id);
    return NextResponse.json({ success: true });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}
