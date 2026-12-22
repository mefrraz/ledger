# Servidor MCP - Ledger

Servidor MCP (Model Context Protocol) que permite a um cliente MCP (por exemplo, um agente de IA) ligar-se de forma segura à plataforma Ledger.

```
Cliente MCP (agente de IA)
        |
        |  MCP (HTTP, API key)
        v
Servidor MCP (/api/mcp)  --->  Base de dados (PostgreSQL local ou Supabase no modo cloud)
```

> **Regra de ouro:** o cliente MCP não tem acesso direto à base de dados. Só fala com o servidor MCP, que expõe apenas as ferramentas permitidas e aplica permissões por role.

---

## Endpoint

- **URL (instalação local):** `http://localhost:3000/api/mcp` (ou `http://IP-DO-SERVIDOR:APP_PORT/api/mcp`)
- **URL (modo cloud):** `https://[o-seu-dominio]/api/mcp`
- **Transporte:** streamable HTTP (HTTPS em produção), não stdio
- **Método:** `POST` (JSON-RPC 2.0)
- **Autenticação:** header `Authorization: Bearer <API_KEY>`

Se o cliente MCP correr noutro contentor da rede `ledger`, use `http://app:3000/api/mcp`.

---

## Autenticação

Cada pedido tem de incluir a API key no header:

```http
Authorization: Bearer SUA_CHAVE
```

As chaves são criadas e revogadas no painel admin em **API Keys** (`/hr/api-keys`). A chave só é mostrada uma vez, ao criar.

As chaves criadas nesta versão usam o prefixo `ldg_`; chaves antigas com outro prefixo continuam válidas (a autenticação é feita pelo hash SHA-256).

**Permissões por role:**

| Role | Pode ler | Pode validar folhas |
|---|---|---|
| `read` (Leitura) | Sim | Não |
| `admin` (Admin/RH) | Sim | Sim |

---

## Ferramentas

| Ferramenta | Descrição | Permissão |
|---|---|---|
| `listar_trabalhadores` | Lista perfis (trabalhadores, admin e RH); filtros opcionais `role`, `external_ref` e `include_projects`; devolve `disabled` e, com `include_projects`, `projects` | leitura |
| `listar_folhas` | Lista folhas (filtro por `week_start` e `status`) | leitura |
| `detalhe_folha` | Detalhe completo de uma folha (entradas, turnos, horas) | leitura |
| `listar_clientes` | Lista todos os clientes | leitura |
| `listar_obras` | Lista todas as obras (projetos) com `client_id`, `client_name` e `client` | leitura |
| `exportar_folha` | Exporta uma folha (dados para Word) | leitura |
| `validar_folha` | Marca uma folha como validada | admin/RH |
| `criar_obra` | Cria uma obra associada a um cliente existente (`nome`, `cliente_id` obrigatórios; `numero`/`localizacao` opcionais), tal como na API REST | admin/RH |
| `apagar_obra` | Apaga uma obra | admin/RH |
| `criar_cliente` | Cria um cliente | admin/RH |
| `apagar_cliente` | Apaga um cliente | admin/RH |
| `apagar_trabalhador` | Apaga um trabalhador (conta); exige `password` (`ADMIN_DELETE_PASSWORD`), tal como a API REST | admin/RH |
| `atribuir_obra_folha` | Atribui obra/cliente a uma folha | admin/RH |
| `atribuir_obra_trabalhador` | Atribui obra a um trabalhador (aprovada de imediato) | admin/RH |
| `apagar_trabalhadores_em_massa` | Apaga vários trabalhadores numa só chamada; exige `password` e devolve o resultado/erro por item (`resultados`) | admin/RH |
| `criar_obras_em_massa` | Cria várias obras associadas a um cliente existente (`nomes`, `cliente_id` obrigatórios) | admin/RH |
| `resumo_semana` | Resumo da semana: quem submeteu, horas e em falta | leitura |
| `listar_convites` | Lista os convites de acesso | admin/RH |
| `criar_convite` | Cria código de convite (prazo, papel, aprovação) | admin/RH |
| `apagar_convite` | Apaga um convite | admin/RH |
| `criar_trabalhador` | Cria conta worker (com `external_ref` opcional), atribui obras e tenta enviar email para definir password | admin/RH |
| `editar_obra` | Edita obra (nome, número, cliente, localização); omitir `cliente_id` mantém o cliente atual; não é possível remover o cliente | admin/RH |
| `editar_cliente` | Edita cliente (nome, logótipo) | admin/RH |
| `remover_obra_trabalhador` | Remove atribuição de obra a trabalhador | admin/RH |

**Todas as ferramentas de escrita exigem role admin/RH.** O role é verificado antes de executar (a chave de leitura não basta). O rate limiting aplica-se a todas as ferramentas.

---

## Protocolo (JSON-RPC 2.0)

### 1. Inicializar

```http
POST /api/mcp
Authorization: Bearer SUA_CHAVE
Content-Type: application/json

{
  "jsonrpc": "2.0",
  "id": 1,
  "method": "initialize",
  "params": {
    "protocolVersion": "2024-11-05",
    "capabilities": {},
    "clientInfo": { "name": "meu-cliente", "version": "1.0" }
  }
}
```

Resposta (exemplo):

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2024-11-05",
    "capabilities": { "tools": {} },
    "serverInfo": { "name": "ledger-mcp", "version": "1.0.0" }
  }
}
```

### 2. Listar ferramentas

```json
{ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }
```

### 3. Chamar uma ferramenta

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "method": "tools/call",
  "params": {
    "name": "listar_folhas",
    "arguments": { "status": "submitted" }
  }
}
```

Resposta (o resultado vem em `content[0].text` como JSON):

```json
{
  "jsonrpc": "2.0",
  "id": 3,
  "result": {
    "content": [ { "type": "text", "text": "{\"folhas\": [...]}" } ]
  }
}
```

---

## Testar com curl

```bash
# Listar ferramentas
curl -X POST http://localhost:3000/api/mcp \
  -H "Authorization: Bearer SUA_CHAVE" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

# Listar trabalhadores
curl -X POST http://localhost:3000/api/mcp \
  -H "Authorization: Bearer SUA_CHAVE" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"listar_trabalhadores","arguments":{}}}'
```

Em produção, substitua `http://localhost:3000` pelo valor de `APP_URL`.

---

## Configuração (passo a passo)

1. **Criar uma API key** no painel admin em **API Keys** > "Criar chave" (escolha o nome do cliente e a permissão `Admin/RH` ou `Leitura`).
2. **Guardar a chave** (só é mostrada uma vez).
3. **Configurar o cliente MCP** com:
   - URL do MCP: `http://localhost:3000/api/mcp` (ou `$APP_URL/api/mcp`);
   - Transporte: streamable HTTP;
   - API key: a chave criada no passo 1.

No modo local, as migrações da base de dados são aplicadas automaticamente pelo Compose (`npm run db:migrate`) e as API keys são guardadas no PostgreSQL local. No modo cloud, o schema de referência está em `supabase/migrations/`.

---

## Notas do modo local

- `listar_trabalhadores` aceita `external_ref` (ID externo único do perfil) e `include_projects` (booleano). Devolve `disabled` sempre que possível; com `include_projects`, cada perfil inclui `projects: [{id, name, client_id, client_name}]`.
- `listar_convites`, `criar_convite` e `apagar_convite` exigem chave `admin` (os códigos de convite não são expostos a chaves de leitura).
- `listar_obras` inclui `client_id` e `client_name` (além do objeto `client` já existente).
- `apagar_obra` e `apagar_cliente` aplicam as mesmas guardas da API REST (v10.10): uma obra com folhas de serviço ou atribuições e um cliente com obras não são apagados; a ferramenta devolve `{ "error": "..." }` com a indicação do que remover primeiro. As eliminações bem-sucedidas ficam auditadas (`project.delete`, `client.delete`).
- **Eliminação de contas (hardening v10.12)**: `apagar_trabalhador` e `apagar_trabalhadores_em_massa` exigem a mesma `ADMIN_DELETE_PASSWORD` do `DELETE /api/v1/trabalhadores/:id` (comparação em tempo constante). Sem `ADMIN_DELETE_PASSWORD` configurada devolvem erro de configuração e não apagam nada; password ausente/errada devolve `{ "error": "..." }` (código `CONFIG`/`VALIDATION`/`FORBIDDEN`) sem revelar a password. O lote continua a processar os itens válidos e devolve `resultados: [{ id, success, error? }]`, `apagados`, `falhados` e `total`; `success` é `true` apenas se todos os itens foram apagados. A guarda de último admin/RH ativo aplica-se item a item (um admin/RH desativado não conta como salvaguarda) e os erros são reportados nesse item, sem abortar os restantes.
- **Obras com cliente (hardening v10.12)**: `criar_obra` exige `cliente_id` de um cliente existente (como o `POST /api/v1/obras`); `criar_obras_em_massa` exige `cliente_id` e aplica-o a todas as obras; `editar_obra` valida `cliente_id` quando indicado e não permite limpá-lo (`cliente_id` vazio -> erro; omitir mantém o cliente atual). Os erros de cliente inexistente/inválido são devolvidos como `{ "error": "..." }`, tal como no REST.
- **Eliminação/obras no modo cloud**: estas regras de hardening são aplicadas no modo local; o modo cloud legado mantém o comportamento anterior.
- `criar_trabalhador` aceita `external_ref` (ID externo único, ex.: `eqx_id`; opcional para compatibilidade, recomendado para a ficha de Colaboradores), cria a conta worker, atribui as obras indicadas e tenta enviar o email com o link para definir a password. O token do convite **não** é devolvido na resposta da ferramenta; com `EMAIL_TRANSPORT=none` o email é ignorado e a conta fica criada (o link pode ser obtido pela API REST admin, em `invite-link`).
- `exportar_folha` devolve o HTML do documento Word com as rubricas já embebidas como data URL (lidas do storage local).
- `validar_folha` regista `sheet.validate` em `audit_log` (ator = chave API, `bulk: false`), tal como a validação na UI/API; a resposta MCP não muda.
- As ferramentas de escrita exigem chave `admin`; as chaves `read` só consultam. As chaves legadas `eqx_` continuam válidas (a autenticação é pelo hash SHA-256).

### Administração de colaboradores

Para o fluxo completo de gestão de contas e obras (criar/editar email, desativar/reativar, reenviar convite, reset de password, link de convite/reset, definir obras e eliminar), use a API REST admin documentada em [docs/API.md](API.md):

- `POST /api/v1/trabalhadores`
- `PATCH /api/v1/trabalhadores/:id`
- `POST /api/v1/trabalhadores/:id/resend-invite`
- `POST /api/v1/trabalhadores/:id/reset-password`
- `POST /api/v1/trabalhadores/:id/invite-link`
- `PUT /api/v1/trabalhadores/:id/obras`
- `DELETE /api/v1/trabalhadores/:id`

O MCP mantém as ferramentas equivalentes mais simples (`criar_trabalhador`, `atribuir_obra_trabalhador`, `remover_obra_trabalhador`, `apagar_trabalhador`, `listar_trabalhadores`, `listar_obras`) por compatibilidade.

## Segurança

- As API keys são guardadas em **hash SHA-256** (nunca em claro) e podem ser revogadas.
- As chaves são separadas por cliente e por role: `read` (só consulta) ou `admin` (pode escrever e validar).
- **Rate limiting (v10.13):** chave `admin` com máximo de **600 pedidos por minuto por id da chave**; chave `read` e pedidos sem chave válida com máximo de **60 pedidos por minuto por IP**. Em excesso, o MCP devolve `429` com `Retry-After` (e erro JSON-RPC `-32029`). O IP é resolvido a partir de `X-Real-IP` (definido pelo NPM) ou do **último** salto válido de `X-Forwarded-For`; o primeiro valor do `X-Forwarded-For` (controlado pelo cliente) é ignorado. Mantenha a app atrás do reverse proxy e não exponha a porta da app diretamente.
- O acesso à base de dados fica sempre do lado do servidor MCP; no modo cloud, a service role do Supabase nunca é exposta ao cliente.
- Use HTTPS (reverse proxy) quando o servidor MCP estiver acessível fora da rede local.
