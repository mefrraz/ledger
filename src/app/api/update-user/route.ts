import { NextResponse } from "next/server";
import { createClient as createServiceClient } from "@supabase/supabase-js";
import { isLocalMode } from "@/lib/config";
import { requireUser } from "@/lib/auth/session";
import { getAuthService } from "@/lib/auth/service";
import { getBackend } from "@/lib/backend";
import { toHttpError } from "@/lib/backend/http";
import { isAdminRole } from "@/lib/backend/authz";
import { ForbiddenError, ValidationError } from "@/lib/backend/errors";
import { createClient as createServerClient } from "@/lib/supabase/server";
import { getEmployeeAdminService } from "@/lib/employees-admin";
import { passwordPolicyError } from "@/lib/password-policy";

export async function POST(request: Request) {
  if (isLocalMode()) return localUpdateUser(request);

  // Modo cloud (legado): Supabase Admin API.
  try {
    const serverClient = await createServerClient();
    const { data: { user } } = await serverClient.auth.getUser();
    if (!user) return NextResponse.json({ error: "Não autenticado." }, { status: 401 });

    const body = await request.json();
    const { userId, email, password } = body;
    if (!userId) return NextResponse.json({ error: "userId é obrigatório" }, { status: 400 });

    if (user.id !== userId) {
      const { data: profile } = await serverClient.from("profiles").select("role").eq("id", user.id).single();
      if (!profile || (profile.role !== "admin" && profile.role !== "hr")) {
        return NextResponse.json({ error: "Apenas administradores." }, { status: 403 });
      }
    }

    const hasEmail = email && typeof email === "string" && email.includes("@");
    if (typeof password === "string" && password.length > 0) {
      const policyError = passwordPolicyError(password);
      if (policyError) return NextResponse.json({ error: policyError }, { status: 400 });
    }
    const hasPassword = password && typeof password === "string" && password.length >= 6;
    if (!hasEmail && !hasPassword) {
      return NextResponse.json({ success: true, skipped: true });
    }

    if (hasEmail && user.id !== userId) {
      const { data: profile } = await serverClient.from("profiles").select("role").eq("id", user.id).single();
      if (!profile || (profile.role !== "admin" && profile.role !== "hr")) {
        return NextResponse.json({ error: "Apenas administradores podem mudar emails." }, { status: 403 });
      }
    }

    const supabase = createServiceClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
    const updateData: { email?: string; password?: string } = {};
    if (hasEmail) updateData.email = email;
    if (hasPassword) updateData.password = password;

    const { error } = await supabase.auth.admin.updateUserById(userId, updateData);
    if (error) {
      if (error.message?.includes("same as old") || error.message?.includes("different")) {
        return NextResponse.json({ success: true });
      }
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    console.error("update-user error:", err);
    return NextResponse.json({ error: err instanceof Error ? err.message : "Erro interno" }, { status: 500 });
  }
}

async function localUpdateUser(request: Request): Promise<NextResponse> {
  try {
    const user = await requireUser();
    const actor = { kind: "user" as const, userId: user.id, role: user.role, email: user.email, fullName: user.fullName };
    const body = (await request.json().catch(() => ({}))) as {
      userId?: unknown;
      email?: unknown;
      password?: unknown;
      currentPassword?: unknown;
    };
    const userId = typeof body.userId === "string" ? body.userId : "";
    if (!userId) throw new ValidationError("userId é obrigatório.");
    const email = typeof body.email === "string" && body.email.trim() ? body.email.trim() : undefined;
    const password = typeof body.password === "string" && body.password ? body.password : undefined;
    const currentPassword = typeof body.currentPassword === "string" ? body.currentPassword : undefined;

    if (!email && !password) return NextResponse.json({ success: true, skipped: true });

    if (userId !== user.id && !isAdminRole(user.role)) {
      throw new ForbiddenError("Apenas administradores.");
    }

    const backend = getBackend();
    let verification: { sent: boolean; url: string | null; error?: string } | undefined;
    let previousEmail: string | null = null;
    if (email) {
      if (userId !== user.id && !isAdminRole(user.role)) throw new ForbiddenError("Apenas administradores podem mudar emails.");
      const before = await backend.getProfile(actor, userId);
      previousEmail = (before.email ?? "").trim().toLowerCase();
      await backend.updateProfile(actor, userId, { email });
      if (previousEmail !== email.trim().toLowerCase()) {
        try {
          const delivery = await getEmployeeAdminService().sendEmailVerification(actor, userId);
          verification = { sent: delivery.sent, url: delivery.url, ...(delivery.error ? { error: delivery.error } : {}) };
        } catch (error) {
          verification = { sent: false, url: null, error: toHttpError(error).body.error };
        }
      }
    }
    if (password) {
      if (isAdminRole(user.role)) {
        await backend.adminSetPassword(actor, userId, password);
      } else if (userId === user.id) {
        if (!currentPassword) throw new ValidationError("Indique currentPassword para alterar a própria password.");
        await getAuthService().changeOwnPassword({ userId: user.id, currentPassword, newPassword: password });
      } else {
        throw new ForbiddenError("Apenas administradores.");
      }
    }
    return NextResponse.json({ success: true, ...(verification ? { verification } : {}) });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}
