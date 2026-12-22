/**
 * Upload de rubricas (assinaturas) no modo local.
 * POST multipart/form-data, campo `file`; exige sessão de utilizador.
 * Devolve {path, url, rubrica}; o URL é servido por /api/storage/rubricas/...
 */
import { NextResponse } from "next/server";
import { getSessionActor } from "@/lib/auth/session";
import { toHttpError } from "@/lib/backend/http";
import { RUBRICA_MAX_BYTES, getStorageService, inferMimeFromName } from "@/lib/storage";
import { isLocalMode } from "@/lib/config";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    if (!isLocalMode()) return uploadCloudRubrica(request);

    const actor = await getSessionActor();
    if (!actor) {
      return NextResponse.json(
        { error: "Não autenticado.", code: "UNAUTHENTICATED" },
        { status: 401 }
      );
    }

    const contentType = request.headers.get("content-type") || "";
    if (!contentType.toLowerCase().includes("multipart/form-data")) {
      return NextResponse.json(
        { error: "Content-Type tem de ser multipart/form-data.", code: "VALIDATION" },
        { status: 400 }
      );
    }

    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json(
        { error: "Ficheiro em falta (campo 'file').", code: "VALIDATION" },
        { status: 400 }
      );
    }
    if (file.size === 0) {
      return NextResponse.json({ error: "Ficheiro vazio.", code: "VALIDATION" }, { status: 400 });
    }
    if (file.size > RUBRICA_MAX_BYTES) {
      return NextResponse.json(
        { error: `Ficheiro demasiado grande (máximo ${Math.round(RUBRICA_MAX_BYTES / 1024)} KB).`, code: "VALIDATION" },
        { status: 413 }
      );
    }

    const mimeType = file.type || inferMimeFromName(file.name) || "application/octet-stream";
    const data = new Uint8Array(await file.arrayBuffer());
    const service = getStorageService();
    const result = await service.uploadRubrica(actor, { data, mimeType });

    return NextResponse.json(
      { path: result.path, url: result.url, rubrica: result.record },
      { status: 201 }
    );
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}

/**
 * Modo cloud (legado): upload para o bucket publico `rubricas` do Supabase Storage,
 * usando a sessao Supabase do utilizador. Mantido para compatibilidade.
 */
async function uploadCloudRubrica(request: Request): Promise<NextResponse> {
  try {
    const { createClient } = await import("@/lib/supabase/server");
    const supabase = await createClient();
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) {
      return NextResponse.json({ error: "Não autenticado." }, { status: 401 });
    }
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      return NextResponse.json({ error: "Ficheiro em falta (campo 'file')." }, { status: 400 });
    }
    if (file.type && !file.type.startsWith("image/")) {
      return NextResponse.json({ error: "Apenas imagens são permitidas." }, { status: 400 });
    }
    if (file.size > RUBRICA_MAX_BYTES) {
      return NextResponse.json({ error: "Ficheiro demasiado grande (máximo 500 KB)." }, { status: 413 });
    }
    const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(-80) || "rubrica.png";
    const path = `${user.id}/${Date.now()}_${safeName}`;
    const { error } = await supabase.storage.from("rubricas").upload(path, file);
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    const { data: urlData } = supabase.storage.from("rubricas").getPublicUrl(path);
    return NextResponse.json({ path, url: urlData?.publicUrl || "" }, { status: 201 });
  } catch (error) {
    console.error("[storage] erro no upload cloud:", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Erro ao carregar a rubrica." }, { status: 500 });
  }
}
