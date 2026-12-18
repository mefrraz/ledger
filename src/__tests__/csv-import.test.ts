import { describe, expect, it } from "vitest";
import {
  CsvImportError,
  MAX_CSV_BYTES,
  MAX_IMPORT_ROWS,
  buildProjectIndex,
  buildTemplateCsv,
  decodeCsvBytes,
  detectDelimiter,
  parseCsvText,
  parseMappingInput,
  parseProjectsCell,
  resolveColumns,
  resolveProjectTokens,
  validateRowFields,
  type ImportMapping,
  type ProjectReference,
  type ResolvedMapping,
} from "@/lib/csv-import";

const PROJECTS: ProjectReference[] = [
  { id: "11111111-1111-4111-8111-111111111111", name: "Obra A" },
  { id: "22222222-2222-4222-8222-222222222222", name: "Obra B" },
  { id: "33333333-3333-4333-8333-333333333333", name: "Obra Repetida" },
  { id: "44444444-4444-4444-8444-444444444444", name: "Obra Repetida" },
];

function mappingAll(): ResolvedMapping {
  return { full_name: 0, email: 1, external_ref: 2, projects: 3 };
}

function context(overrides: {
  existingExternalRefs?: Map<string, string>;
  existingEmails?: Map<string, string>;
  projects?: ProjectReference[];
} = {}) {
  return {
    projects: buildProjectIndex(overrides.projects ?? PROJECTS),
    existingExternalRefs: overrides.existingExternalRefs ?? new Map<string, string>(),
    existingEmails: overrides.existingEmails ?? new Map<string, string>(),
  };
}

describe("CSV import: descodificação e limites", () => {
  it("descodifica UTF-8, remove BOM e rejeita encoding inválido/vazio/limite", () => {
    const text = decodeCsvBytes(new TextEncoder().encode("\uFEFFfull_name,email\nJoão,joao@example.com\n"));
    expect(text.startsWith("full_name")).toBe(true);

    expect(() => decodeCsvBytes(new Uint8Array([0xff, 0xfe, 0x00]))).toThrowError(/UTF-8/);
    expect(() => decodeCsvBytes(new Uint8Array())).toThrowError(/vazio/);
    try {
      decodeCsvBytes(new Uint8Array(MAX_CSV_BYTES + 1));
      throw new Error("devia lançar");
    } catch (error) {
      expect(error).toBeInstanceOf(CsvImportError);
      expect((error as CsvImportError).kind).toBe("too_large");
    }
  });

  it("deteta o separador fora de aspas", () => {
    expect(detectDelimiter("full_name,email,external_ref\nA,b@example.com,E1")).toBe(",");
    expect(detectDelimiter("full_name;email;external_ref\nA;b@example.com;E1")).toBe(";");
    expect(detectDelimiter('"Nome;com ponto e vírgula",email,external_ref\n')).toBe(",");
    expect(detectDelimiter("\n\n full_name ; email ; external_ref\n")).toBe(";");
  });
});

describe("CSV import: parser", () => {
  it("parseia aspas, aspas escapadas, separadores e quebras de linha dentro de campos", () => {
    const csv = [
      "full_name,email,external_ref,projects",
      '"João ""Zé"" Silva",joao@example.com,EQX-0001,"Obra A|Obra B"',
      '"Ana\nMaria",ana@example.com,EQX-0002,',
      "",
      "Rui,rui@example.com,EQX-0003,Obra;comma-inside",
    ].join("\r\n");
    const parsed = parseCsvText(csv);
    expect(parsed.delimiter).toBe(",");
    expect(parsed.headers).toEqual(["full_name", "email", "external_ref", "projects"]);
    expect(parsed.records).toHaveLength(3);
    expect(parsed.records[0].cells).toEqual(['João "Zé" Silva', "joao@example.com", "EQX-0001", "Obra A|Obra B"]);
    expect(parsed.records[1].cells[0]).toBe("Ana\nMaria");
    expect(parsed.records[1].line).toBe(3);
    expect(parsed.records[2].line).toBe(6);
    expect(parsed.records[2].cells[3]).toBe("Obra;comma-inside");
  });

  it("aceita ponto e vírgula e ignora linhas vazias", () => {
    const csv = "\nfull_name;email;external_ref;projects\n\nJoão;joao@example.com;EQX-1;Obra A|Obra B\n\n";
    const parsed = parseCsvText(csv);
    expect(parsed.delimiter).toBe(";");
    expect(parsed.headers).toEqual(["full_name", "email", "external_ref", "projects"]);
    expect(parsed.records).toHaveLength(1);
    expect(parsed.records[0].line).toBe(4);
    expect(parsed.records[0].cells).toEqual(["João", "joao@example.com", "EQX-1", "Obra A|Obra B"]);
  });

  it("rejeita aspas não fechadas e aspas inválidas no meio de campos", () => {
    expect(() => parseCsvText('full_name,email\n"João,joao@example.com\n')).toThrowError(
      /Aspas não fechadas/
    );
    expect(() => parseCsvText('full_name,email\nJo"ao,joao@example.com\n')).toThrowError(
      /Aspas inválidas/
    );
  });

  it("rejeita ficheiro vazio, sem dados e acima do limite de linhas", () => {
    expect(() => parseCsvText("   \n")).toThrowError(/vazio/);
    expect(() => parseCsvText("full_name,email,external_ref\n")).toThrowError(/não tem linhas/);
    const tooMany = ["full_name,email,external_ref"]
      .concat(
        Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, index) => `P${index},p${index}@example.com,E${index}`)
      )
      .join("\n");
    expect(() => parseCsvText(tooMany)).toThrowError(/máximo é 500/);
    const atLimit = ["full_name,email,external_ref"]
      .concat(
        Array.from({ length: MAX_IMPORT_ROWS }, (_, index) => `P${index},p${index}@example.com,E${index}`)
      )
      .join("\n");
    expect(parseCsvText(atLimit).records).toHaveLength(MAX_IMPORT_ROWS);
  });

  it("avisa sobre colunas adicionais além do cabeçalho", () => {
    const parsed = parseCsvText("full_name,email,external_ref\nJoão,joao@example.com,EQX-1,extra");
    expect(parsed.records[0].cells).toEqual(["João", "joao@example.com", "EQX-1", "extra"]);
    expect(parsed.warnings[0]).toContain("colunas adicionais");
  });

  it("template CSV tem BOM e cabeçalho esperado", () => {
    const template = buildTemplateCsv();
    expect(template.startsWith("\uFEFF")).toBe(true);
    expect(template.slice(1).trim()).toBe("full_name,email,external_ref,projects");
  });
});

describe("CSV import: mapeamento de colunas", () => {
  it("deteta cabeçalhos e aliases, ignora desconhecidas e avisa sobre role", () => {
    const resolved = resolveColumns([
      "Nome",
      "E-mail",
      "EQX_ID",
      "Obras",
      "role",
      "Departamento",
    ]);
    expect(resolved.mapping).toEqual({ full_name: 0, email: 1, external_ref: 2, projects: 3 });
    expect(resolved.ignored_columns).toEqual(["role", "Departamento"]);
    expect(resolved.warnings.join(" ")).toContain("role");
    expect(resolved.warnings.join(" ")).toContain("Colunas ignoradas");
    expect(resolved.columns.find((column) => column.header === "role")?.field).toBeNull();
    expect(resolved.columns.find((column) => column.header === "role")?.ignored_reason).toContain(
      "worker"
    );
  });

  it("exige as colunas obrigatórias e aceita projects opcional", () => {
    expect(() => resolveColumns(["full_name", "email"])).toThrowError(/external_ref/);
    const resolved = resolveColumns(["full_name", "email", "external_ref", "notas"]);
    expect(resolved.mapping.projects).toBeNull();
    expect(resolved.warnings.join(" ")).toContain("projects não mapeada");
  });

  it("aceita mapeamento explícito por índice ou nome e permite ignorar", () => {
    const resolved = resolveColumns(
      ["a", "b", "c", "d", "e"],
      { full_name: 1, email: "c", external_ref: 4, projects: null }
    );
    expect(resolved.mapping).toEqual({ full_name: 1, email: 2, external_ref: 4, projects: null });
    expect(resolved.ignored_columns).toEqual(["a", "d"]);
  });

  it("rejeita mapeamento ambíguo, inexistente, duplicado ou desconhecido", () => {
    expect(() =>
      resolveColumns(["full_name", "email", "email", "external_ref"], { email: "email" })
    ).toThrowError(/ambígua/);
    expect(() =>
      resolveColumns(["full_name", "email", "external_ref"], { email: "fax" })
    ).toThrowError(/não encontrada/);
    expect(() =>
      resolveColumns(["full_name", "email", "external_ref"], { full_name: 0, email: 0 })
    ).toThrowError(/não pode ser usada/);
    expect(() =>
      resolveColumns(["full_name", "email", "external_ref"], { full_name: 99 })
    ).toThrowError(/não existe/);
    expect(() =>
      resolveColumns(["full_name", "email", "external_ref"], { role: 0 } as unknown as ImportMapping)
    ).toThrowError(/desconhecido/);
  });

  it("avisa sobre cabeçalhos duplicados", () => {
    const resolved = resolveColumns(["full_name", "email", "email", "external_ref"]);
    expect(resolved.mapping.email).toBe(1);
    expect(resolved.warnings.join(" ")).toContain("duplicada");
  });

  it("parseMappingInput valida o formato", () => {
    expect(parseMappingInput(undefined)).toBeUndefined();
    expect(parseMappingInput({ full_name: 0, email: null, external_ref: "EQX" })).toEqual({
      full_name: 0,
      email: null,
      external_ref: "EQX",
    });
    expect(() => parseMappingInput([])).toThrowError(/objeto/);
    expect(() => parseMappingInput({ foo: 1 })).toThrowError(/desconhecido/);
    expect(() => parseMappingInput({ email: -1 })).toThrowError(/índice/);
    expect(() => parseMappingInput({ email: true })).toThrowError(/inválido/);
  });
});

describe("CSV import: obras e validação de linhas", () => {
  it("divide a célula de obras por | e resolve nomes/IDs sem acentos/maiúsculas", () => {
    expect(parseProjectsCell(" Obra A | Obra B || ")).toEqual(["Obra A", "Obra B"]);
    const index = buildProjectIndex(PROJECTS);
    const byName = resolveProjectTokens(["obra a", "OBRA B"], index);
    expect(byName.projectIds).toEqual([PROJECTS[0].id, PROJECTS[1].id]);
    expect(byName.errors).toEqual([]);
    const byId = resolveProjectTokens([PROJECTS[1].id], index);
    expect(byId.projectIds).toEqual([PROJECTS[1].id]);
    const repeated = resolveProjectTokens(["Obra A", "obra a"], index);
    expect(repeated.projectIds).toEqual([PROJECTS[0].id]);
    expect(repeated.warnings.join(" ")).toContain("repetida");
    const missing = resolveProjectTokens(["Obra Inexistente"], index);
    expect(missing.projectIds).toEqual([]);
    expect(missing.errors.join(" ")).toContain("não encontrada");
    const ambiguous = resolveProjectTokens(["Obra Repetida"], index);
    expect(ambiguous.errors.join(" ")).toContain("ambígua");
    const tooMany = resolveProjectTokens(
      Array.from({ length: 51 }, () => "Obra A"),
      index
    );
    expect(tooMany.errors.join(" ")).toContain("Demasiadas obras");
  });

  it("valida nome, email, external_ref, obras e conflitos com a BD", () => {
    const ctx = context({
      existingExternalRefs: new Map([["eqx-existente", "user-1"]]),
      existingEmails: new Map([["existente@example.com", "user-2"]]),
    });
    const ok = validateRowFields(
      ["  João   Silva ", " Joao@Example.com ", " EQX-0001 ", "Obra A|Obra B"],
      mappingAll(),
      ctx
    );
    expect(ok.errors).toEqual([]);
    expect(ok.full_name).toBe("João Silva");
    expect(ok.email).toBe("joao@example.com");
    expect(ok.external_ref).toBe("EQX-0001");
    expect(ok.project_ids).toEqual([PROJECTS[0].id, PROJECTS[1].id]);
    expect(ok.projects_raw).toEqual(["Obra A", "Obra B"]);

    const bad = validateRowFields(
      ["", "nao-e-email", "", "Obra Inexistente"],
      mappingAll(),
      ctx
    );
    expect(bad.errors).toEqual(
      expect.arrayContaining([
        "Nome obrigatório.",
        expect.stringContaining("Email inválido"),
        "external_ref obrigatório.",
        expect.stringContaining("Obra não encontrada"),
      ])
    );

    const conflicts = validateRowFields(
      ["Outro", "existente@example.com", "eqx-existente", ""],
      mappingAll(),
      ctx
    );
    expect(conflicts.errors).toContain("Já existe um utilizador com este email.");
    expect(conflicts.errors).toContain("O external_ref já está associado a outro perfil.");
  });

  it("aplica limites de tamanho e caracteres inválidos", () => {
    const ctx = context();
    const longName = validateRowFields(
      ["x".repeat(201), "a@example.com", "EQX-1", ""],
      mappingAll(),
      ctx
    );
    expect(longName.errors.join(" ")).toContain("Nome excede 200");
    const longRef = validateRowFields(
      ["Nome", "a@example.com", "R".repeat(201), ""],
      mappingAll(),
      ctx
    );
    expect(longRef.errors.join(" ")).toContain("external_ref excede 200");
    const controlRef = validateRowFields(
      ["Nome", "a@example.com", "EQX\u0001", ""],
      mappingAll(),
      ctx
    );
    expect(controlRef.errors.join(" ")).toContain("caracteres inválidos");
    const longProjects = validateRowFields(
      ["Nome", "a@example.com", "EQX-1", "Obra A|".repeat(200)],
      mappingAll(),
      ctx
    );
    expect(longProjects.errors.join(" ")).toContain("projects excede");
    const semProjects = validateRowFields(
      ["Nome", "a@example.com", "EQX-1", ""],
      { ...mappingAll(), projects: null },
      ctx
    );
    expect(semProjects.errors).toEqual([]);
    expect(semProjects.project_ids).toEqual([]);
  });
});
