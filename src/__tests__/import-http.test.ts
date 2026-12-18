import { describe, expect, it } from "vitest";
import {
  MAX_IMPORT_REQUEST_BYTES,
  parseImportRequest,
  readRequestTextLimited,
  resolveDryRunInput,
} from "@/lib/import-http";
import { MAX_CSV_BYTES } from "@/lib/csv-import";
import { PayloadTooLargeError, ValidationError } from "@/lib/backend/errors";

const CSV = "full_name,email,external_ref\nJoão,joao@example.com,EQX-1\n";

function jsonRequest(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost:3000/api/v1/import/trabalhadores", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function formRequest(form: FormData): Request {
  return new Request("http://localhost:3000/api/hr/import/trabalhadores", {
    method: "POST",
    body: form,
  });
}

describe("import-http: dry_run/commit/mode", () => {
  it("por omissão é pré-visualização; commit exige indicação explícita", () => {
    expect(resolveDryRunInput({})).toBe(true);
    expect(resolveDryRunInput({ dry_run: false })).toBe(false);
    expect(resolveDryRunInput({ dry_run: "false" })).toBe(false);
    expect(resolveDryRunInput({ dry_run: true })).toBe(true);
    expect(resolveDryRunInput({ commit: true })).toBe(false);
    expect(resolveDryRunInput({ commit: false })).toBe(true);
    expect(resolveDryRunInput({ mode: "preview" })).toBe(true);
    expect(resolveDryRunInput({ mode: "commit" })).toBe(false);
    expect(resolveDryRunInput({ dry_run: false, mode: "commit" })).toBe(false);
  });

  it("rejeita combinações contraditórias ou valores inválidos", () => {
    expect(() => resolveDryRunInput({ dry_run: true, commit: true })).toThrowError(ValidationError);
    expect(() => resolveDryRunInput({ dry_run: false, mode: "preview" })).toThrowError(/contraditórios/);
    expect(() => resolveDryRunInput({ mode: "apagar" })).toThrowError(/mode inválido/);
    expect(() => resolveDryRunInput({ dry_run: "talvez" })).toThrowError(/booleano/);
  });
});

describe("import-http: pedido JSON (API v1)", () => {
  it("aceita csv + mapping e devolve bytes UTF-8 com dry_run por omissão", async () => {
    const parsed = await parseImportRequest(
      jsonRequest({
        csv: CSV,
        mapping: { full_name: 0, email: 1, external_ref: 2, projects: null },
        file_name: "../pasta/ficheiro.csv",
      })
    );
    expect(parsed.dryRun).toBe(true);
    expect(new TextDecoder().decode(parsed.csvBytes)).toBe(CSV);
    expect(parsed.mapping).toEqual({ full_name: 0, email: 1, external_ref: 2, projects: null });
    expect(parsed.fileName).toBe("ficheiro.csv");
  });

  it("respeita dry_run=false, commit=true e mode=commit", async () => {
    expect((await parseImportRequest(jsonRequest({ csv: CSV, dry_run: false }))).dryRun).toBe(false);
    expect((await parseImportRequest(jsonRequest({ csv: CSV, commit: true }))).dryRun).toBe(false);
    expect((await parseImportRequest(jsonRequest({ csv: CSV, mode: "commit" }))).dryRun).toBe(false);
    expect((await parseImportRequest(jsonRequest({ csv: CSV, mode: "preview" }))).dryRun).toBe(true);
  });

  it("rejeita JSON/csv em falta, tipo inválido e pedido acima do limite", async () => {
    await expect(parseImportRequest(jsonRequest("{"))).rejects.toBeInstanceOf(ValidationError);
    await expect(parseImportRequest(jsonRequest([]))).rejects.toBeInstanceOf(ValidationError);
    await expect(parseImportRequest(jsonRequest({ dry_run: false }))).rejects.toThrowError(/csv/);
    await expect(
      parseImportRequest(jsonRequest({ csv: "   " }))
    ).resolves.toMatchObject({ dryRun: true });
    await expect(
      parseImportRequest(jsonRequest({ csv: "x".repeat(MAX_CSV_BYTES + 1) }))
    ).rejects.toBeInstanceOf(PayloadTooLargeError);
    await expect(
      parseImportRequest(
        jsonRequest({ csv: CSV, mapping: { role: 0 } })
      )
    ).rejects.toThrowError(/desconhecido/);
  });

  it("lê o corpo com limite e valida UTF-8", async () => {
    const tooBig = new Request("http://localhost/x", {
      method: "POST",
      headers: { "content-length": String(MAX_IMPORT_REQUEST_BYTES + 10) },
      body: "x",
    });
    await expect(readRequestTextLimited(tooBig, MAX_IMPORT_REQUEST_BYTES)).rejects.toBeInstanceOf(
      PayloadTooLargeError
    );
    const oversizedBody = new Request("http://localhost/x", {
      method: "POST",
      body: new Uint8Array(40),
    });
    await expect(readRequestTextLimited(oversizedBody, 30)).rejects.toBeInstanceOf(
      PayloadTooLargeError
    );
    const invalidUtf8 = new Request("http://localhost/x", {
      method: "POST",
      body: new Uint8Array([0xff, 0xfe, 0xfd]),
    });
    await expect(readRequestTextLimited(invalidUtf8, 100)).rejects.toBeInstanceOf(ValidationError);
  });
});

describe("import-http: pedido multipart (UI admin)", () => {
  it("lê ficheiro, modo e mapping", async () => {
    const form = new FormData();
    form.append("file", new File([CSV], "trabalhadores.csv", { type: "text/csv" }));
    form.append("mode", "preview");
    form.append("mapping", JSON.stringify({ full_name: 0, email: 1, external_ref: 2, projects: null }));
    const parsed = await parseImportRequest(formRequest(form));
    expect(parsed.dryRun).toBe(true);
    expect(parsed.fileName).toBe("trabalhadores.csv");
    expect(new TextDecoder().decode(parsed.csvBytes)).toBe(CSV);
    expect(parsed.mapping?.projects).toBeNull();

    const commitForm = new FormData();
    commitForm.append("file", new File([CSV], "trabalhadores.csv", { type: "text/csv" }));
    commitForm.append("mode", "commit");
    const commit = await parseImportRequest(formRequest(commitForm));
    expect(commit.dryRun).toBe(false);
  });

  it("rejeita ficheiro em falta, vazio ou acima de 2 MB", async () => {
    const missing = new FormData();
    missing.append("mode", "preview");
    await expect(parseImportRequest(formRequest(missing))).rejects.toThrowError(/Ficheiro CSV/);

    const empty = new FormData();
    empty.append("file", new File([], "vazio.csv", { type: "text/csv" }));
    await expect(parseImportRequest(formRequest(empty))).rejects.toThrowError(/vazio/);

    const big = new FormData();
    big.append(
      "file",
      new File([new Uint8Array(MAX_CSV_BYTES + 1)], "grande.csv", { type: "text/csv" })
    );
    await expect(parseImportRequest(formRequest(big))).rejects.toBeInstanceOf(PayloadTooLargeError);
  });

  it("rejeita mapping inválido e modo inválido no formulário", async () => {
    const badMapping = new FormData();
    badMapping.append("file", new File([CSV], "ok.csv", { type: "text/csv" }));
    badMapping.append("mapping", "{invalido");
    await expect(parseImportRequest(formRequest(badMapping))).rejects.toThrowError(/mapping/);

    const badMode = new FormData();
    badMode.append("file", new File([CSV], "ok.csv", { type: "text/csv" }));
    badMode.append("mode", "apagar");
    await expect(parseImportRequest(formRequest(badMode))).rejects.toThrowError(/mode inválido/);
  });
});
