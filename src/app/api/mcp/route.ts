import { NextResponse } from "next/server";
import { isLocalMode } from "@/lib/config";
import { getApiKeyActor } from "@/lib/auth/session";
import { RATE_LIMITED } from "@/lib/api-auth";
import { RateLimitError } from "@/lib/backend/errors";
import { authenticateApiKey as authenticateCloud } from "@/lib/supabase/api-auth";
import { callToolLocal } from "./local";
import { callToolCloud } from "./cloud";

const SERVER_NAME = "ledger-mcp";
const SERVER_VERSION = "1.0.0";
const PROTOCOL_VERSION = "2024-11-05";

const TOOLS = [
  {
    name: "listar_trabalhadores",
    description: "Lista os perfis (trabalhadores, admin e RH). Sem filtro lista todos; usa role para filtrar. include_projects acrescenta as obras atribuidas a cada perfil.",
    inputSchema: {
      type: "object",
      properties: {
        role: { type: "string", enum: ["worker", "admin", "hr"], description: "Filtrar por role. Opcional — sem filtro lista todos os perfis." },
        external_ref: { type: "string", description: "Filtrar por external_ref (ID externo único). Opcional." },
        include_projects: { type: "boolean", description: "Incluir projects (id, name, client_id, client_name) em cada perfil. Opcional." },
      },
    },
  },
  {
    name: "listar_folhas",
    description: "Lista folhas de serviço, com filtro opcional por semana (week_start, formato YYYY-MM-DD) e estado (draft/submitted/reviewed).",
    inputSchema: {
      type: "object",
      properties: {
        week_start: { type: "string", description: "Segunda-feira da semana (YYYY-MM-DD). Opcional." },
        status: { type: "string", enum: ["draft", "submitted", "reviewed"], description: "Estado da folha. Opcional." },
      },
    },
  },
  {
    name: "detalhe_folha",
    description: "Devolve o detalhe completo de uma folha (entradas diárias, turnos, horas).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "ID da folha (UUID)." } },
      required: ["id"],
    },
  },
  {
    name: "listar_clientes",
    description: "Lista todos os clientes.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "listar_obras",
    description: "Lista todas as obras (projetos) com client_id, client_name e client associado.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "validar_folha",
    description: "Marca uma folha como validada (reviewed). Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "ID da folha (UUID)." } },
      required: ["id"],
    },
  },
  {
    name: "exportar_folha",
    description: "Exporta uma folha como documento Word (.doc). Devolve o conteúdo HTML do documento.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "ID da folha (UUID)." } },
      required: ["id"],
    },
  },
  {
    name: "criar_obra",
    description: "Cria uma obra (projeto) associada a um cliente existente, tal como na API REST. Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: {
        nome: { type: "string", description: "Nome da obra." },
        cliente_id: { type: "string", description: "ID do cliente existente (obrigatório; a API REST também exige client_id)." },
        numero: { type: "string", description: "Nº da obra. Opcional." },
        localizacao: { type: "string", description: "Localização. Opcional." },
      },
      required: ["nome", "cliente_id"],
    },
  },
  {
    name: "apagar_obra",
    description: "Apaga uma obra (projeto) sem folhas de serviço nem atribuições (409 caso contrário). Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "ID da obra (UUID)." } },
      required: ["id"],
    },
  },
  {
    name: "criar_cliente",
    description: "Cria um cliente. Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: { nome: { type: "string", description: "Nome do cliente." } },
      required: ["nome"],
    },
  },
  {
    name: "apagar_cliente",
    description: "Apaga um cliente sem obras associadas (409 caso contrário). Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "ID do cliente (UUID)." } },
      required: ["id"],
    },
  },
  {
    name: "apagar_trabalhador",
    description: "Apaga um trabalhador (conta). Exige a password de confirmação ADMIN_DELETE_PASSWORD (tal como o DELETE da API REST). Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "ID do trabalhador (UUID)." },
        password: { type: "string", description: "Password de confirmação (ADMIN_DELETE_PASSWORD)." },
      },
      required: ["id", "password"],
    },
  },
  {
    name: "atribuir_obra_folha",
    description: "Atribui obra/cliente a uma folha de serviço. Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: {
        folha_id: { type: "string", description: "ID da folha (UUID)." },
        obra_id: { type: "string", description: "ID da obra (UUID)." },
        work_number: { type: "string", description: "Nº da obra. Opcional." },
      },
      required: ["folha_id", "obra_id"],
    },
  },
  {
    name: "apagar_trabalhadores_em_massa",
    description: "Apaga vários trabalhadores de uma vez (uma só chamada). Exige a password ADMIN_DELETE_PASSWORD e devolve o resultado/erro por item. Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "Lista de IDs (UUID) dos trabalhadores a apagar." },
        password: { type: "string", description: "Password de confirmação (ADMIN_DELETE_PASSWORD)." },
      },
      required: ["ids", "password"],
    },
  },
  {
    name: "criar_obras_em_massa",
    description: "Cria várias obras de uma vez, associadas a um cliente existente (tal como na API REST). Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: {
        nomes: { type: "array", items: { type: "string" }, description: "Lista de nomes das obras a criar." },
        cliente_id: { type: "string", description: "ID do cliente existente a associar a todas as obras (obrigatório)." },
      },
      required: ["nomes", "cliente_id"],
    },
  },
  {
    name: "atribuir_obra_trabalhador",
    description: "Atribui uma obra a um trabalhador (aprovada de imediato). Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: {
        trabalhador_id: { type: "string", description: "ID do trabalhador (UUID)." },
        obra_id: { type: "string", description: "ID da obra (UUID)." },
      },
      required: ["trabalhador_id", "obra_id"],
    },
  },
  {
    name: "resumo_semana",
    description: "Resumo de uma semana: quem submeteu, horas por trabalhador e quem está em falta. Sem chamadas extra.",
    inputSchema: {
      type: "object",
      properties: {
        week_start: { type: "string", description: "Segunda-feira da semana (YYYY-MM-DD). Opcional — por defeito usa a semana atual." },
      },
    },
  },
  {
    name: "listar_convites",
    description: "Lista os convites de acesso (código, prazo, papel, usado por quem).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "criar_convite",
    description: "Cria um código de convite para registo de trabalhadores, com as obras que o trabalhador terá. Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Código do convite (ex: ABCD2345)." },
        label: { type: "string", description: "Etiqueta opcional (ex: Turma A)." },
        expires_at: { type: "string", description: "Prazo (ISO date). Opcional." },
        role: { type: "string", enum: ["worker", "admin"], description: "Papel da conta criada. Default: worker." },
        requires_approval: { type: "boolean", description: "Se a conta precisa de aprovação ao registar-se. Default: false." },
        obra_ids: { type: "array", items: { type: "string" }, description: "IDs das obras do trabalhador (atribuídas de imediato ao registar). Opcional — convites sem obras dão contas sem obras." },
      },
      required: ["code"],
    },
  },
  {
    name: "apagar_convite",
    description: "Apaga um convite de acesso. Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "ID do convite (UUID)." } },
      required: ["id"],
    },
  },
  {
    name: "criar_trabalhador",
    description: "Cria uma conta de trabalhador, associa o external_ref (ex.: eqx_id) e as obras indicadas e envia email com link para definir password. Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: {
        nome: { type: "string", description: "Nome completo." },
        email: { type: "string", description: "Email do trabalhador." },
        external_ref: { type: "string", description: "ID externo único (ex.: eqx_id). Opcional para compatibilidade; recomendado para a ficha de Colaboradores." },
        obra_ids: { type: "array", items: { type: "string" }, description: "IDs das obras do trabalhador. Opcional." },
      },
      required: ["nome", "email"],
    },
  },
  {
    name: "editar_obra",
    description: "Edita uma obra (nome, número, cliente, localização). O cliente não pode ser removido (omitir cliente_id mantém o atual), tal como na API REST. Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "ID da obra (UUID)." },
        nome: { type: "string", description: "Novo nome. Opcional." },
        numero: { type: "string", description: "Nº da obra. Opcional." },
        cliente_id: { type: "string", description: "ID de um cliente existente. Opcional; se indicado não pode ser vazio." },
        localizacao: { type: "string", description: "Localização. Opcional." },
      },
      required: ["id"],
    },
  },
  {
    name: "editar_cliente",
    description: "Edita um cliente (nome, logotipo). Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "ID do cliente (UUID)." },
        nome: { type: "string", description: "Novo nome. Opcional." },
        logo_url: { type: "string", description: "URL do logotipo. Opcional." },
      },
      required: ["id"],
    },
  },
  {
    name: "remover_obra_trabalhador",
    description: "Remove a atribuição de uma obra a um trabalhador. Requer permissão admin/RH.",
    inputSchema: {
      type: "object",
      properties: {
        trabalhador_id: { type: "string", description: "ID do trabalhador (UUID)." },
        obra_id: { type: "string", description: "ID da obra (UUID)." },
      },
      required: ["trabalhador_id", "obra_id"],
    },
  },
];


// ── Handler MCP (JSON-RPC sobre HTTP) ──
export async function POST(request: Request) {
  const local = isLocalMode();
  let localActor: Awaited<ReturnType<typeof getApiKeyActor>> = null;
  let role: "read" | "admin";

  if (local) {
    try {
      localActor = await getApiKeyActor(request);
    } catch (error) {
      if (error instanceof RateLimitError) {
        return NextResponse.json(
          {
            jsonrpc: "2.0",
            id: null,
            error: { code: RATE_LIMITED, message: error.message },
          },
          {
            status: 429,
            headers: {
              "Retry-After": String(error.retryAfterSeconds),
              "Cache-Control": "no-store",
            },
          }
        );
      }
      throw error;
    }
    if (!localActor || localActor.kind !== "apiKey") {
      return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Não autorizado." } }, { status: 401 });
    }
    role = localActor.role;
  } else {
    const auth = await authenticateCloud(request);
    if (!auth) {
      return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Não autorizado." } }, { status: 401 });
    }
    role = auth.role;
  }

  let body: any;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido." } }, { status: 400 });
  }

  const { method, id, params } = body;

  switch (method) {
    case "initialize":
      return NextResponse.json({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      });

    case "tools/list":
      return NextResponse.json({ jsonrpc: "2.0", id, result: { tools: TOOLS } });

    case "tools/call": {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const text = local && localActor
        ? await callToolLocal(toolName, toolArgs, localActor)
        : await callToolCloud(toolName, toolArgs, role);
      return NextResponse.json({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text }] },
      });
    }

    case "ping":
      return NextResponse.json({ jsonrpc: "2.0", id, result: {} });

    default:
      return NextResponse.json({ jsonrpc: "2.0", id, error: { code: -32601, message: `Método desconhecido: ${method}` } });
  }
}
