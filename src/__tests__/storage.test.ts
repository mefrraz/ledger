import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ValidationError } from "@/lib/backend/errors";
import {
  RUBRICA_MAX_BYTES,
  assertBrandingName,
  assertSafeSegment,
  buildRubricaPath,
  contentMatchesMime,
  createLocalStorage,
  extractRubricaPathFromUrl,
  inferMimeFromName,
  normalizeStoragePath,
  resolveWithinRoot,
  rubricaUrl,
  validateRubricaFile,
  type LocalStorage,
} from "@/lib/storage";

// PNG 1x1 válido (cabeçalho + IEND).
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PNG = Buffer.from(PNG_BASE64, "base64");
const OWNER = "11111111-1111-4111-8111-111111111111";

describe("storage: caminhos e validação", () => {
  it("normalizeStoragePath aceita caminhos relativos seguros", () => {
    expect(normalizeStoragePath("a/b/c.png")).toBe("a/b/c.png");
    expect(normalizeStoragePath("a/b.png")).toBe("a/b.png");
  });

  it("rejeita path traversal, absolutos, backslash, NUL e segmentos inválidos", () => {
    const bad = [
      "../etc/passwd",
      "a/../../b",
      "/etc/passwd",
      "a\\b",
      "a//b",
      "a/./b",
      "a/\0b",
      "",
      "a/..",
      "a/%2e%2e/b",
      "a/ b",
      "a/b;rm",
    ];
    for (const value of bad) {
      expect(() => normalizeStoragePath(value), value).toThrow(ValidationError);
    }
  });

  it("resolveWithinRoot nunca sai da raiz", () => {
    const root = path.join(os.tmpdir(), "ledger-root");
    expect(resolveWithinRoot(root, "a/b.png")).toBe(path.join(root, "a", "b.png"));
    expect(() => resolveWithinRoot(root, "../x")).toThrow(ValidationError);
    expect(() => resolveWithinRoot(root, "/etc/passwd")).toThrow(ValidationError);
  });

  it("assertSafeSegment/assertBrandingName rejeitam valores perigosos", () => {
    expect(assertSafeSegment("abc_123.png")).toBe("abc_123.png");
    for (const bad of ["..", ".", "a/b", "a\\b", "", "a b", "../x", "a\0b"]) {
      expect(() => assertSafeSegment(bad), bad).toThrow(ValidationError);
    }
    expect(assertBrandingName("ledger-logo.svg")).toBe("ledger-logo.svg");
    for (const bad of ["..", "../x", "a/b", ".hidden", "", "a b"]) {
      expect(() => assertBrandingName(bad), bad).toThrow(ValidationError);
    }
  });

  it("rubricaUrl codifica segmentos e extrai o caminho de volta", () => {
    const relative = `${OWNER}/abc.png`;
    const url = rubricaUrl(relative);
    expect(url).toBe(`/api/storage/rubricas/${OWNER}/abc.png`);
    expect(extractRubricaPathFromUrl(url)).toBe(relative);
    expect(extractRubricaPathFromUrl(`https://app.example.com${url}`)).toBe(relative);
    expect(extractRubricaPathFromUrl("/outro/sitio.png")).toBeNull();
    expect(extractRubricaPathFromUrl("../x")).toBeNull();
    expect(extractRubricaPathFromUrl(null)).toBeNull();
  });

  it("buildRubricaPath usa o owner UUID e uma extensão permitida", () => {
    const p = buildRubricaPath(OWNER, "png");
    expect(p).toMatch(new RegExp(`^${OWNER}/[0-9a-f-]{36}\\.png$`));
    expect(() => buildRubricaPath("nao-uuid", "png")).toThrow(ValidationError);
    expect(() => buildRubricaPath(OWNER, "../png")).toThrow(ValidationError);
  });

  it("inferMimeFromName e contentMatchesMime", () => {
    expect(inferMimeFromName("foto.JPG")).toBe("image/jpeg");
    expect(inferMimeFromName("x.bin")).toBeNull();
    expect(contentMatchesMime(PNG, "image/png")).toBe(true);
    expect(contentMatchesMime(PNG, "image/jpeg")).toBe(false);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    expect(contentMatchesMime(svg, "image/svg+xml")).toBe(true);
    expect(contentMatchesMime(Buffer.from("<html>nope</html>"), "image/svg+xml")).toBe(false);
  });

  it("validateRubricaFile valida tipo, tamanho, assinatura e vazio", () => {
    const ok = validateRubricaFile({ data: PNG, mimeType: "image/png" });
    expect(ok.extension).toBe("png");
    expect(ok.size).toBe(PNG.length);
    expect(() => validateRubricaFile({ data: PNG, mimeType: "image/jpeg" })).toThrow(ValidationError);
    expect(() => validateRubricaFile({ data: PNG, mimeType: "application/pdf" })).toThrow(ValidationError);
    expect(() => validateRubricaFile({ data: Buffer.alloc(0), mimeType: "image/png" })).toThrow(ValidationError);
    expect(() =>
      validateRubricaFile({ data: Buffer.concat([PNG, Buffer.alloc(RUBRICA_MAX_BYTES)]), mimeType: "image/png" })
    ).toThrow(ValidationError);
  });
});

describe("storage: ficheiros locais", () => {
  let root: string;
  let storage: LocalStorage;

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "ledger-storage-"));
    storage = createLocalStorage({ root });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("put/get/delete de rubricas e publicUrl", async () => {
    const put = await storage.putRubrica(OWNER, { data: PNG, mimeType: "image/png" });
    expect(put.path).toMatch(new RegExp(`^${OWNER}/[0-9a-f-]{36}\\.png$`));
    expect(put.url).toBe(`/api/storage/rubricas/${put.path}`);
    expect(put.url).toBe(storage.publicUrl("rubricas", put.path));

    const got = await storage.getRubrica(put.path);
    expect(got.data.equals(PNG)).toBe(true);
    expect(got.contentType).toBe("image/png");
    expect(await storage.exists("rubricas", put.path)).toBe(true);

    expect(await storage.deleteRubrica(put.path)).toBe(true);
    expect(await storage.deleteRubrica(put.path)).toBe(false);
    await expect(storage.getRubrica(put.path)).rejects.toThrow();
  });

  it("rejeita path traversal na leitura e escrita", async () => {
    await expect(storage.getRubrica("../../etc/passwd")).rejects.toThrow(ValidationError);
    await expect(storage.get("rubricas", "../fora.png")).rejects.toThrow(ValidationError);
    await expect(storage.put("rubricas", "../fora.png", PNG, "image/png")).rejects.toThrow(ValidationError);
    await expect(storage.put("outro", "a.png", PNG, "image/png")).rejects.toThrow(ValidationError);
  });

  it("rejeita symlinks (escape por link simbólico)", async () => {
    const outside = path.join(root, "..", `ledger-outside-${Date.now()}.png`);
    await writeFile(outside, PNG);
    try {
      await mkdir(path.join(root, "rubricas", OWNER), { recursive: true });
      await symlink(outside, path.join(root, "rubricas", OWNER, "link.png"));
      await expect(storage.get("rubricas", `${OWNER}/link.png`)).rejects.toThrow();
    } finally {
      await rm(outside, { force: true });
    }
  });

  it("branding: put/get públicos e nome validado", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="10" height="10"/></svg>');
    const put = await storage.putBranding("logo.svg", svg, "image/svg+xml");
    expect(put.url).toBe("/api/storage/branding/logo.svg");
    const got = await storage.getBranding("logo.svg");
    expect(got.contentType).toBe("image/svg+xml");
    expect(got.data.equals(svg)).toBe(true);
    await expect(storage.putBranding("../logo.svg", svg, "image/svg+xml")).rejects.toThrow(ValidationError);
    await expect(storage.putBranding("logo.exe", svg, "application/octet-stream")).rejects.toThrow(ValidationError);
  });
});
