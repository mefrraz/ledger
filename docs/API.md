# API REST - Ledger

API pública REST para integração com a plataforma Ledger.

- **Base URL (instalação local):** `http://localhost:3000/api/v1` (ou `http://IP-DO-SERVIDOR:APP_PORT/api/v1`)
- **Base URL (modo cloud):** `https://[o-seu-dominio]/api/v1`
- **Autenticação:** header `Authorization: Bearer <API_KEY>`
- **Formato:** JSON

> As API keys são criadas e revogadas no painel admin em **API Keys** (`/hr/api-keys`) ou pelo script `scripts/create-api-key.mjs`. A chave só é mostrada uma vez, no momento da criação.

As chaves criadas nesta versão usam o prefixo `ldg_`. Chaves antigas com outro prefixo continuam válidas: a autenticação faz-se pelo hash SHA-256, não pelo prefixo.

---

## Autenticação e permissões

Todos os endpoints exigem a API key no header:

```http
Authorization: Bearer SUA_CHAVE
```

**Permissões por role:**

| Role | Leitura (`GET`) | Escrita (folhas, obras, clientes) | Gestão de colaboradores (criar/editar/convites/obras/eliminar) |
|---|---|---|---|
| `read` | Sim | Não (403) | Não (403) |
| `admin` | Sim | Sim | Sim |

- Sem header `Authorization` (ou chave inválida/revogada): `401`.
- Chave `read` em endpoints de escrita: `403`.
- **Rate limiting:** 60 pedidos por minuto por IP. Ao exceder: `429` com header `Retry-After` (segundos). O contador é em memória (instância única); em múltiplas réplicas usar rate limit no proxy/Redis.
- Respostas de operações administrativas (criar, editar, convites, reset, obras) usam `Cache-Control: no-store`.

### Erros

Formato padrão:

```json
{ "error": "Mensagem segura em português.", "code": "CODIGO" }
```

| HTTP | `code` típico | Significado |
|---|---|---|
| 400 | `VALIDATION` / `PASSWORD_POLICY` | Corpo ou campos inválidos |
| 401 | `UNAUTHENTICATED` | Chave em falta ou inválida |
| 403 | `FORBIDDEN` | Chave `read` / sem permissão / password de eliminação errada |
| 404 | `NOT_FOUND` | Trabalhador, obra ou recurso inexistente |
| 409 | `CONFLICT` | Email ou `external_ref` duplicado; conta desativada; último admin/RH; conta por ativar |
| 429 | `RATE_LIMITED` | Limite de pedidos excedido |
| 500 | `INTERNAL` | Erro interno (sem detalhes internos) |
| 501 | `NOT_IMPLEMENTED` | Endpoint administrativo disponível apenas no modo local |
| 503 | `CONFIG` | `ADMIN_DELETE_PASSWORD` não configurada |

---

## Chaves de API para integrações

Para criar/rodar/revogar chaves sem passar pelo painel:

```bash
# Criar (ou reutilizar se o ficheiro ja existir e a chave estiver ativa)
DATABASE_URL='postgresql://...' node scripts/create-api-key.mjs \
  --name "DSH Colaboradores" --role admin --output ~/.ledger_admin_token

# Rotacionar (revoga as chaves ativas com o mesmo nome e cria uma nova)
DATABASE_URL='postgresql://...' node scripts/create-api-key.mjs \
  --name "DSH Colaboradores" --role admin --rotate --output ~/.ledger_admin_token

# Revogar por nome ou por id
DATABASE_URL='postgresql://...' node scripts/create-api-key.mjs --name "DSH Colaboradores" --revoke
DATABASE_URL='postgresql://...' node scripts/create-api-key.mjs --revoke-id <UUID>

# Listar metadados (sem hash nem token)
DATABASE_URL='postgresql://...' node scripts/create-api-key.mjs --list
```

O script lê `DATABASE_URL` (ou `.env.local`/`.env`). Com `--output`, o ficheiro é criado com permissões `600` e a chave **não** é impressa. Sem `--output`, a chave é impressa uma única vez. Guarde a chave fora do repositório e nunca a coloque em logs, código cliente ou README. A BD guarda apenas o SHA-256.

---

## Trabalhadores (modo local)

O modo local associa a conta Ledger a um sistema externo (por exemplo, a ficha de Colaboradores do DSH) através de **`profiles.external_ref`**, que é único. O email da conta pode ser diferente do identificador externo. A conta é sempre criada com role `worker`; a gestão de role não é feita por esta API.

Os endpoints administrativos desta secção existem apenas com `DATA_BACKEND=local`. No modo cloud respondem `501` (o ramo cloud legado de `GET /api/v1/trabalhadores` e `GET /api/v1/obras` mantém-se).

### 1. Listar trabalhadores

```http
GET /api/v1/trabalhadores
```

Parâmetros opcionais (modo local):

- `external_ref`: procura pelo ID externo único (devolve também `trabalhador`, ou `null` se não existir);
- `email`: filtra por email (sem distinção de maiúsculas);
- `role`: `worker` (por omissão), `admin` ou `hr`;
- `include=projects`: acrescenta `projects` a cada trabalhador.

Sem `include`, a resposta mantém os campos atuais (`id`, `full_name`, `email`, `role`, `external_ref`, `company`, `created_at`) e acrescenta `disabled` (estado da conta).

Com `include=projects`, cada trabalhador inclui:

```json
{
  "projects": [
    { "id": "uuid-obra", "name": "Obra A", "client_id": "uuid-cliente", "client_name": "Cliente Um" }
  ]
}
```

`projects` lista as atribuições existentes em `worker_projects` (aprovadas ou pendentes), ordenadas por nome da obra. `client_id`/`client_name` podem ser `null` se a obra não tiver cliente.

Resposta:

```json
{
  "trabalhadores": [
    {
      "id": "uuid",
      "full_name": "Joao Silva",
      "email": "joao@example.com",
      "role": "worker",
      "external_ref": "EQX-0001",
      "company": null,
      "disabled": false,
      "created_at": "...",
      "projects": [
        { "id": "uuid-obra", "name": "Obra A", "client_id": "uuid-cliente", "client_name": "Cliente Um" }
      ]
    }
  ]
}
```

### 1.1 Procurar trabalhador por `external_ref`

```http
GET /api/v1/trabalhadores/:external_ref
```

Aceita `include=projects` e devolve `{ "trabalhador": { ... } }` ou `404` (`NOT_FOUND`) se não existir. Se o valor não corresponder a nenhum `external_ref` e for um UUID, procura por `id` interno (conveniência). No modo cloud responde `501`.

### 2. Criar trabalhador (admin)

```http
POST /api/v1/trabalhadores
Authorization: Bearer <CHAVE_ADMIN>
Content-Type: application/json

{
  "full_name": "João Silva",
  "email": "joao.pessoal@example.com",
  "external_ref": "EQX-0001",
  "project_ids": ["uuid-obra-a", "uuid-obra-b"]
}
```

Campos:

- `full_name` (obrigatório, máx. 200);
- `email` (obrigatório, normalizado para minúsculas; tem de ser único);
- `external_ref` (obrigatório, máx. 200; tem de ser único);
- `project_ids` (opcional; lista de UUIDs de obras existentes; são atribuídas de imediato como `approved`).

O email é verificado antes de qualquer escrita: um email já existente (mesmo de conta por ativar) devolve `409`. `role` é sempre `worker`; se for enviado `role` diferente de `worker`, devolve `400`.

Resposta `201`:

```json
{
  "ok": true,
  "trabalhador": {
    "id": "uuid",
    "full_name": "João Silva",
    "email": "joao.pessoal@example.com",
    "role": "worker",
    "external_ref": "EQX-0001",
    "company": null,
    "disabled": false,
    "created_at": "...",
    "projects": [
      { "id": "uuid-obra-a", "name": "Obra A", "client_id": "uuid-cliente", "client_name": "Cliente Um" }
    ]
  },
  "invite": {
    "sent": false,
    "url": "http://localhost:3000/auth/set-password?token=...",
    "error": "Transporte de email não configurado (EMAIL_TRANSPORT/GMAIL/SMTP)."
  }
}
```

`invite`:

- com `EMAIL_TRANSPORT=smtp`/`gmail` (ou `json` em testes) e envio bem-sucedido: `sent: true`;
- com `EMAIL_TRANSPORT=none` (ou `auto` sem SMTP/Gmail): `sent: false`, `url` com o link de convite e `error`;
- se o envio falhar: a conta **não** é perdida; `sent: false`, `url` para copiar e `error` seguro.

O `url` é sempre devolvido ao chamador admin para permitir copiar o link. O token nunca aparece noutro campo e nunca é registado em logs.

Erros: `400` (campos/email/obras inválidos), `401`, `403`, `409` (email ou `external_ref` duplicado).

### 3. Atualizar trabalhador (admin)

```http
PATCH /api/v1/trabalhadores/:id
Authorization: Bearer <CHAVE_ADMIN>
Content-Type: application/json

{ "email": "novo@example.com", "disabled": false, "external_ref": "EQX-0001" }
```

Campos aceites (todos opcionais, mas é necessário enviar pelo menos um):

- `email`: normalizado e único; atualiza `users.email` e `profiles.email`; **incrementa `token_version` e invalida todas as sessões**;
- `disabled`: booleano; `true` desativa (invalida sessões, proíbe desativar a própria conta por sessão e o último perfil admin/RH), `false` reativa;
- `external_ref`: não vazio e único; `null` limpa a associação (desassocia a conta sem apagar o utilizador, o email ou a password), deixando-a disponível para associar a outro colaborador.

`role` não pode ser alterado por este endpoint (`400` se tentar mudar). Campos desconhecidos são ignorados. `disabled` usa as mesmas guardas e invalidação de sessões que `setUserDisabled`.

Resposta `200`:

```json
{
  "ok": true,
  "trabalhador": {
    "id": "uuid",
    "full_name": "João Silva",
    "email": "novo@example.com",
    "role": "worker",
    "external_ref": "EQX-0001",
    "company": null,
    "disabled": false,
    "created_at": "...",
    "projects": []
  }
}
```

Erros: `400` (UUID/campos inválidos, role), `401`, `403`, `404`, `409` (email/`external_ref` duplicado; último admin/RH).

### 4. Reenviar convite (admin)

```http
POST /api/v1/trabalhadores/:id/resend-invite
Authorization: Bearer <CHAVE_ADMIN>
```

- Conta por ativar (`onboarded=false`): revoga tokens de convite ativos e emite um novo convite (7 dias, uso único), enviando email de reenvio quando configurado.
- Conta ativa (`onboarded=true`): gera um link de reset (1 hora, uso único) e envia o email de recuperação quando configurado.

Resposta `200`:

```json
{ "ok": true, "sent": false, "url": "http://localhost:3000/auth/set-password?token=...", "error": "..." }
```

`error` só está presente quando `sent=false`. Erros: `401`, `403`, `404`, `409` (conta desativada).

### 5. Reset de password (admin)

```http
POST /api/v1/trabalhadores/:id/reset-password
Authorization: Bearer <CHAVE_ADMIN>
```

Gera um token de reset de uso único (1 hora) para uma conta **ativa** e envia o email de recuperação quando configurado. O token anterior não utilizado é invalidado.

Resposta `200`:

```json
{ "ok": true, "sent": false, "url": "http://localhost:3000/auth/reset-password?token=...", "error": "..." }
```

Erros: `401`, `403`, `404`, `409` (conta desativada ou ainda não ativada; para contas por ativar usar `resend-invite` ou `invite-link`).

### 6. Link de convite/reset para copiar (admin)

```http
POST /api/v1/trabalhadores/:id/invite-link
Authorization: Bearer <CHAVE_ADMIN>
```

Devolve um link para copiar **sem enviar email**:

- conta por ativar: link de convite (`/auth/set-password?token=...`, 7 dias, uso único);
- conta ativa: link de reset (`/auth/reset-password?token=...`, 1 hora, uso único).

Cada chamada revoga os tokens ativos anteriores do mesmo tipo/conta. O URL/token nunca é registado em logs.

Resposta `200`:

```json
{ "ok": true, "url": "http://localhost:3000/auth/set-password?token=..." }
```

Erros: `401`, `403`, `404`, `409` (conta desativada).

### 7. Definir obras do trabalhador (admin)

```http
PUT /api/v1/trabalhadores/:id/obras
Authorization: Bearer <CHAVE_ADMIN>
Content-Type: application/json

{ "project_ids": ["uuid-obra-a", "uuid-obra-b"] }
```

Substitui a lista de obras do trabalhador numa transação:

- valida o trabalhador (`404`) e todas as obras (`400` se algum UUID não existir);
- adiciona as obras novas como `approved`;
- remove apenas as atribuições cujas obras foram retiradas;
- atribuições existentes mantêm o estado (por exemplo, uma atribuição `pending` incluída na lista continua `pending`).

Resposta `200`:

```json
{
  "ok": true,
  "projects": [
    { "id": "uuid-obra-a", "name": "Obra A", "client_id": "uuid-cliente", "client_name": "Cliente Um" },
    { "id": "uuid-obra-b", "name": "Obra B", "client_id": null, "client_name": null }
  ]
}
```

Erros: `400` (corpo/IDs inválidos ou obras inexistentes), `401`, `403`, `404`.

### 8. Eliminar trabalhador (admin, opcional, permanente)

```http
DELETE /api/v1/trabalhadores/:id
Authorization: Bearer <CHAVE_ADMIN>
X-Admin-Delete-Password: <ADMIN_DELETE_PASSWORD>
```

Ou com a password no corpo (`password`; alias `admin_delete_password`):

```json
{ "password": "<ADMIN_DELETE_PASSWORD>" }
```

O header `X-Admin-Password` também é aceite como alias de `X-Admin-Delete-Password`.

Regras:

- exige `ADMIN_DELETE_PASSWORD` configurada no servidor; se não estiver, responde `503` (`CONFIG`);
- password em falta: `400`; password errada: `403`;
- não elimina o último perfil admin/RH (`409`); não elimina a própria conta (quando aplicável a sessão de utilizador);
- eliminação é permanente (cascata em perfil, folhas, entradas, atribuições; `SET NULL` em referências históricas). Prefira `PATCH { "disabled": true }` para suspender acessos mantendo histórico.

Resposta `200`: `{ "ok": true }`. Erros: `400`, `401`, `403`, `404`, `409`, `503`.

---

## Folhas, clientes e obras

### Listar folhas

```http
GET /api/v1/folhas?week_start=2026-01-05&status=submitted
```

Parâmetros (opcionais):

- `week_start`: segunda-feira da semana (`YYYY-MM-DD`)
- `status`: `draft`, `submitted` ou `reviewed`

Resposta:

```json
{
  "folhas": [
    {
      "id": "uuid",
      "worker_id": "uuid",
      "week_start": "2026-01-05",
      "week_end": "2026-01-10",
      "client": "...",
      "work_number": "...",
      "status": "submitted",
      "worker": { "full_name": "...", "email": "..." }
    }
  ]
}
```

### Detalhe de uma folha

```http
GET /api/v1/folhas/:id
```

Resposta: a folha completa com `work_entries` (entradas diárias, turnos e horas).

### Listar clientes

```http
GET /api/v1/clientes
```

### Listar obras

```http
GET /api/v1/obras
```

Resposta (modo local):

```json
{
  "obras": [
    {
      "id": "uuid",
      "name": "Obra A",
      "number": "A",
      "location": null,
      "client_id": "uuid-cliente",
      "client_name": "Cliente Um",
      "client": { "name": "Cliente Um" }
    }
  ]
}
```

`client_id` e `client` já existiam; `client_name` foi acrescentado (sem remover campos). `client_id`, `client_name` e `client` podem ser `null` se a obra não tiver cliente. No modo cloud o campo `client_name` também é calculado a partir de `client.name`; os restantes campos mantêm-se.

### Validar folha (admin/RH)

```http
POST /api/v1/folhas/:id/validar
```

Marca a folha como `reviewed`. Requer role `admin` na API key.

Resposta:

```json
{ "success": true, "message": "Folha validada." }
```

### Exportar folha (Word)

```http
GET /api/v1/folhas/:id/exportar
```

Devolve o documento Word (`.doc`) da folha.

---

## Testar com curl

```bash
# Guardar a chave admin apenas em variavel de ambiente (nunca em ficheiros do repo)
export LEDGER_ADMIN_TOKEN="$(cat ~/.ledger_admin_token)"

# Listar trabalhadores com obras
curl -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  "http://localhost:3000/api/v1/trabalhadores?external_ref=EQX-0001&include=projects"

# Listar obras com cliente
curl -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  http://localhost:3000/api/v1/obras

# Criar trabalhador
curl -X POST -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"full_name":"João Silva","email":"joao.pessoal@example.com","external_ref":"EQX-0001","project_ids":["UUID-OBRA"]}' \
  http://localhost:3000/api/v1/trabalhadores

# Alterar email (invalida sessoes)
curl -X PATCH -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"email":"joao.novo@example.com"}' \
  http://localhost:3000/api/v1/trabalhadores/UUID

# Desativar / reativar
curl -X PATCH -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  -H "Content-Type: application/json" -d '{"disabled":true}' \
  http://localhost:3000/api/v1/trabalhadores/UUID

# Definir obras
curl -X PUT -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  -H "Content-Type: application/json" -d '{"project_ids":["UUID-A","UUID-B"]}' \
  http://localhost:3000/api/v1/trabalhadores/UUID/obras

# Link de convite/reset para copiar (sem enviar email)
curl -X POST -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  http://localhost:3000/api/v1/trabalhadores/UUID/invite-link

# Reenviar convite / reset
curl -X POST -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  http://localhost:3000/api/v1/trabalhadores/UUID/resend-invite
curl -X POST -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  http://localhost:3000/api/v1/trabalhadores/UUID/reset-password

# Eliminar (password de confirmacao no header)
curl -X DELETE -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  -H "X-Admin-Delete-Password: $ADMIN_DELETE_PASSWORD" \
  http://localhost:3000/api/v1/trabalhadores/UUID

# Validar uma folha
curl -X POST -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  http://localhost:3000/api/v1/folhas/UUID/validar
```

Em producao, substitua `http://localhost:3000` pelo valor de `APP_URL`. Os links em `invite.url`/`url` usam sempre `APP_URL`.

---

## Endpoint interno de cron (emails automáticos)

Este endpoint não faz parte da API pública `/api/v1`; é chamado pelo sidecar `cron` (a cada minuto) ou por um agendador externo e é autenticado com `CRON_SECRET`, não com API key.

- `GET`/`POST /api/cron/notify-emails` com `Authorization: Bearer $CRON_SECRET`.
  - Sem `CRON_SECRET` configurado: `503`. Segredo inválido: `401`.
  - Sem `?force=1`: execução agendada. A aplicação lê `email_automation_settings` (ou o fallback `CRON_SCHEDULE`, por omissão `0 9 * * *`), respeita `enabled`, compara o minuto local no fuso `TZ` (por omissão `Europe/Lisbon`), faz dedupe por minuto local (`last_scheduled_slot`) e regista `last_run_at`, `last_run_status`, `last_run_detail` e `last_run_mode`.
  - Fora da agenda, já executado no minuto ou com `enabled=false`: `200` com `{ "skipped": true, "reason": "...", "mode": "scheduled", ... }` e sem envio.
  - Com `EMAIL_TRANSPORT=none` (ou transporte não configurado): não envia; regista `last_run_status=skipped` e responde `{ "skipped": true, "reason": "transporte de email não configurado", "ran": true, ... }`.
  - Em erro: regista `last_run_status=error` (ou `partial`, se houve falhas parciais de envio) e o minuto seguinte do cron tenta de novo. O endpoint responde com o erro HTTP correspondente.
  - `?force=1` (ou `?manual=1`): execução manual, mesmo fora da agenda. Se `enabled=false`, executa na mesma e devolve `warning`; não altera `enabled`, a agenda nem o dedupe do minuto agendado. `last_run_mode` fica `manual`.
  - `POST` com `ADMIN_DIGEST=1` mantém o comportamento legado de não enviar (o resumo é enviado pelo `GET` agendado).

Configuração e estado (admin/RH em `/hr/settings`, cartão **Emails automáticos**):

| Campo (`email_automation_settings`) | Descrição |
|---|---|
| `enabled` | `true`/`false`: ativa ou desativa os envios automáticos. |
| `cron_schedule` | Agenda de 5 campos (minuto hora dia do mês mês dia da semana), validada no servidor; máximo 100 caracteres; sem metacaracteres. |
| `updated_at`, `updated_by` | Data/hora e utilizador admin/RH da última alteração da configuração. |
| `last_run_at`, `last_run_status` | Data/hora e estado da última execução (`running`, `success`, `partial`, `error`, `skipped`). |
| `last_run_detail`, `last_run_mode` | Resumo legível (sem segredos) e modo (`scheduled` ou `manual`). |
| `last_scheduled_slot` | Minuto local (`YYYY-MM-DDTHH:mm`) da última tentativa agendada, usado para dedupe. |

Exemplos:

```bash
# Execução manual imediata
curl -fsS -H "Authorization: Bearer $CRON_SECRET" \
  "http://localhost:3000/api/cron/notify-emails?force=1"

# Chamada agendada (o sidecar faz isto a cada minuto)
curl -fsS -H "Authorization: Bearer $CRON_SECRET" \
  http://localhost:3000/api/cron/notify-emails
```

Limitações: a agenda é avaliada ao minuto; o fuso é o `TZ` da instalação (não configurável por utilizador); `json` não envia emails reais; alterações a `CRON_SCHEDULE` no ambiente só se aplicam enquanto não existir linha na BD (depois, a agenda vem do admin); o sidecar não precisa de restart quando a agenda muda.

---

## Segurança

- As API keys são guardadas em **hash SHA-256** (nunca em claro) e podem ser revogadas.
- Permissões por role (`read` vs `admin`): o role é verificado antes de cada operação; endpoints administrativos exigem `admin`.
- Tokens de convite e reset são opacos, guardados apenas em hash SHA-256, com expiração e uso único. O token em claro só aparece em `invite.url`/`url` (resposta admin com `no-store`) e no email; nunca em listagens, objetos `trabalhador` ou logs.
- Emails de convite/reset nunca perdem a conta: em caso de falha ou transporte desativado, a resposta devolve `sent:false` e o `url` para copiar.
- **Rate limiting:** 60 pedidos por minuto por IP; `429` com `Retry-After`.
- No modo local, os dados ficam no PostgreSQL da instalação; no modo cloud, a service role do Supabase fica apenas no servidor (nunca exposta ao cliente). Os endpoints administrativos de colaboradores (`POST`/`PATCH`/`DELETE` de trabalhadores, convites, reset e `PUT` de obras) respondem `501` no modo cloud.
- Nunca coloque API keys em código cliente, repositórios ou logs.
