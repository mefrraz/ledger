/**
 * Serviço de ficheiros do storage local.
 * GET  /api/storage/branding/<nome>          -> público (logos)
 * GET  /api/storage/rubricas/<dono>/<ficheiro> -> privado; dono, hr/admin ou API key
 * DELETE /api/storage/rubricas/<dono>/<ficheiro> -> dono ou hr/admin
 */
import { NextResponse } from "next/server";
import { getSessionActor } from "@/lib/auth/session";
import { toHttpError } from "@/lib/backend/http";
import { ValidationError } from "@/lib/backend/errors";
import {
  BRANDING_BUCKET,
  RUBRICA_BUCKET,
  assertBrandingName,
  assertSafeSegment,
  getStorageService,
  normalizeStoragePath,
} from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  "Referrer-Policy": "no-referrer",
};

function parsePath(segments: string[] | undefined): string[] {
  if (!Array.isArray(segments) || segments.length === 0) throw new ValidationError("Caminho inválido.");
  return segments.map((segment) => assertSafeSegment(segment));
}

export async function GET(_request: Request, { params }: { params: { path: string[] } }) {
  try {
    const parts = parsePath(params.path);
    const service = getStorageService();

    if (parts[0] === BRANDING_BUCKET) {
      if (parts.length !== 2) throw new ValidationError("Caminho de marca inválido.");
      const name = assertBrandingName(parts[1]);
      const file = await service.getBranding(name);
      return new NextResponse(new Uint8Array(file.data), {
        status: 200,
        headers: {
          "Content-Type": file.mimeType,
          "Content-Length": String(file.data.length),
          "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
          ...SECURITY_HEADERS,
        },
      });
    }

    if (parts[0] === RUBRICA_BUCKET) {
      if (parts.length !== 3) throw new ValidationError("Caminho de rubrica inválido.");
      const relativePath = normalizeStoragePath(`${parts[1]}/${parts[2]}`);
      const actor = await getSessionActor();
      const file = await service.readRubrica(actor, relativePath);
      return new NextResponse(new Uint8Array(file.data), {
        status: 200,
        headers: {
          "Content-Type": file.mimeType,
          "Content-Length": String(file.data.length),
          "Content-Disposition": `inline; filename="${file.filename.replace(/[^A-Za-z0-9._-]/g, "_")}"`,
          "Cache-Control": file.record.is_public ? "public, max-age=300" : "private, no-store",
          ...SECURITY_HEADERS,
        },
      });
    }

    return NextResponse.json({ error: "Ficheiro não encontrado.", code: "NOT_FOUND" }, { status: 404 });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}

export async function DELETE(_request: Request, { params }: { params: { path: string[] } }) {
  try {
    const parts = parsePath(params.path);
    if (parts[0] !== RUBRICA_BUCKET || parts.length !== 3) {
      return NextResponse.json(
        { error: "Só é possível apagar rubricas.", code: "VALIDATION" },
        { status: 400 }
      );
    }
    const relativePath = normalizeStoragePath(`${parts[1]}/${parts[2]}`);
    const actor = await getSessionActor();
    if (!actor) {
      return NextResponse.json(
        { error: "Não autenticado.", code: "UNAUTHENTICATED" },
        { status: 401 }
      );
    }
    const service = getStorageService();
    await service.deleteRubrica(actor, relativePath);
    return NextResponse.json({ success: true, path: relativePath });
  } catch (error) {
    const { status, body, headers } = toHttpError(error);
    return NextResponse.json(body, { status, headers });
  }
}
