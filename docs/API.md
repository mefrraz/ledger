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
- Respostas de operações administrativas (criar, editar, eliminar, convites, reset, obras e clientes) usam `Cache-Control: no-store`. No modo local, as listagens de clientes e obras também usam `no-store`.

### Erros

Formato padrão:

```json
{ "error": "Mensagem segura em português.", "code": "CODIGO" }
```

| HTTP | `code` típico | Significado |
|---|---|---|
| 400 | `VALIDATION` / `PASSWORD_POLICY` | Corpo ou campos inválidos (ex.: nome vazio, `client_id` em falta, `logo_url` inválido, JSON inválido, parâmetros de lista inválidos) |
| 401 | `UNAUTHENTICATED` | Chave em falta ou inválida |
| 403 | `FORBIDDEN` | Chave `read` / sem permissão / password de eliminação errada |
| 404 | `NOT_FOUND` | Trabalhador, cliente, obra ou recurso inexistente |
| 409 | `CONFLICT` | Email, `external_ref` ou nome de cliente duplicado; eliminação bloqueada por obras, folhas ou atribuições; conta desativada; último admin/RH; conta por ativar |
| 429 | `RATE_LIMITED` | Limite de pedidos excedido |
| 500 | `INTERNAL` | Erro interno (sem detalhes internos) |
| 501 | `NOT_IMPLEMENTED` | Endpoint administrativo disponível apenas no modo local (ex.: `POST`/`PATCH`/`DELETE` de clientes e obras) |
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

Sem `include`, a resposta mantém os campos atuais (`id`, `full_name`, `email`, `role`, `external_ref`, `company`, `created_at`) e acrescenta o estado da conta (v10.7):

| Campo | Descrição |
|---|---|
| `disabled` | `true` se a conta estiver desativada. |
| `onboarded` | `true` depois de a conta ter sido ativada (convite/set-password ou registo). |
| `last_login_at` | Data/hora do último login bem-sucedido; `null` se nunca iniciou sessão. Atualizado no login. |
| `email_verified_at` | Data/hora em que o email atual foi confirmado; `null` se não verificado. |
| `invite_status` | Estado derivado do convite: `ativo` (conta ativada), `pendente` (convite válido por usar), `expirado` (último convite expirou), `usado` (último convite já usado/revogado) ou `sem_convite` (conta não ativada sem token de convite). |
| `last_invite_at` | Data/hora do último token de convite emitido para o email; `null` se não existir. |

O estado é derivado no modo local a partir de `users`/`profiles`/`invite_tokens` e é consistente entre lista, `?external_ref=` e `/:id`. No modo cloud os campos antigos mantêm-se e os endpoints administrativos continuam a responder `501`.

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
      "onboarded": true,
      "last_login_at": "2026-12-18T10:15:00.000Z",
      "email_verified_at": "2026-12-17T09:00:00.000Z",
      "invite_status": "ativo",
      "last_invite_at": "2026-12-17T08:55:00.000Z",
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

Aceita `include=projects` e devolve `{ "trabalhador": { ... } }` (com os mesmos campos de estado da conta da lista, incluindo `onboarded`, `last_login_at`, `email_verified_at`, `invite_status` e `last_invite_at`) ou `404` (`NOT_FOUND`) se não existir. Se o valor não corresponder a nenhum `external_ref` e for um UUID, procura por `id` interno (conveniência). No modo cloud responde `501`.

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
    "onboarded": false,
    "last_login_at": null,
    "email_verified_at": null,
    "invite_status": "pendente",
    "last_invite_at": "2026-12-18T11:00:00.000Z",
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

- `email`: normalizado e único; atualiza `users.email` e `profiles.email`; **marca o novo email como não verificado** (`email_verified_at=null`), revoga os tokens de reset/convite/verificação emitidos para o email antigo, **incrementa `token_version` e invalida todas as sessões**; emite e tenta enviar um link de verificação para o novo endereço;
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
    "onboarded": true,
    "last_login_at": null,
    "email_verified_at": null,
    "invite_status": "ativo",
    "last_invite_at": "...",
    "created_at": "...",
    "projects": []
  },
  "verification": {
    "sent": true,
    "url": "http://localhost:3000/auth/verify-email?token=..."
  }
}
```

`verification` só está presente quando o email mudou. Se o envio falhar ou o transporte estiver desativado, `sent` é `false`, `url` contém o link para copiar (válido 24 horas, uso único) e `error` descreve o motivo (sem tokens nem segredos). O token de verificação nunca é guardado em claro nem registado em logs; a BD guarda apenas o SHA-256.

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
- **contas com histórico estão protegidas** (v10.7): se o utilizador tiver folhas de serviço (`work_sheets`) ou obras atribuídas (`worker_projects`), responde `409` (`CONFLICT`) com uma mensagem que indica desativar a conta em vez de eliminar, preservando o histórico;
- eliminação de contas sem histórico é permanente (cascata em perfil, sessões, tokens, atribuições; `SET NULL` em referências históricas). Para suspender acessos mantendo histórico, use `PATCH { "disabled": true }` ou o botão **Desativar conta** em `/hr/users/[id]`.

Resposta `200`: `{ "ok": true }`. Erros: `400`, `401`, `403`, `404`, `409`, `503`.

### 9. Verificação de email (admin)

```http
POST /api/v1/trabalhadores/:id/verify-email
Authorization: Bearer <CHAVE_ADMIN>
```

Emite um novo token de verificação (uso único, 24 horas, hash SHA-256 na BD) para o email atual da conta e tenta enviá-lo pelo transporte configurado. Emite um novo link mesmo que exista um pedido anterior (os anteriores são invalidados). Requer que o email ainda não esteja verificado (`409` se já estiver) e que a conta não esteja desativada.

Resposta `200`:

```json
{
  "ok": true,
  "sent": false,
  "url": "http://localhost:3000/auth/verify-email?token=...",
  "error": "Transporte de email não configurado (EMAIL_TRANSPORT/GMAIL/SMTP)."
}
```

O `url` é sempre devolvido ao chamador admin (fallback para copiar) e o token nunca é registado em logs. A página pública `/auth/verify-email?token=...` confirma o email (botão **Confirmar email**); o token só confirma o email para o qual foi emitido e deixa de valer se o email mudar. Erros: `400` (UUID inválido), `401`, `403`, `404`, `409` (email já verificado ou conta desativada); no modo cloud respondem `501`.

---

## Folhas, clientes e obras

### Listar folhas

```http
GET /api/v1/folhas?status=submitted&limit=50&since=2026-12-01T00:00:00.000Z
```

Requer API key (`Authorization: Bearer <chave>`); a chave `read` pode ler. No modo local, parâmetros opcionais:

- `status`: `draft`, `submitted` ou `reviewed` (o DSH usa `submitted` e `reviewed` em pedidos separados). Valor inválido: `400` (`VALIDATION`).
- `week_start`: segunda-feira da semana (`YYYY-MM-DD`). Formato/data inválidos: `400`.
- `since`: data/hora ISO 8601 (ex.: `2026-12-01T00:00:00.000Z` ou `2026-12-01`). Devolve folhas cuja data efetiva `COALESCE(submitted_at, updated_at, created_at)` seja `>= since`. Valor inválido: `400`.
- `limit`: inteiro entre 1 e 200 (por omissão `100`; valores acima de 200 são limitados a 200). Valor inválido: `400`.
- `offset`: inteiro `>= 0` (por omissão `0`). Valor inválido: `400`.

Ordenação: mais recente primeiro por `COALESCE(submitted_at, updated_at, created_at) DESC` (desempate por `created_at DESC` e `id DESC`).

Resposta (v10.8; campos atuais preservados e novos campos aditivos):

```json
{
  "folhas": [
    {
      "id": "uuid",
      "worker_id": "uuid",
      "week_start": "2026-01-05",
      "week_end": "2026-01-10",
      "client": "Cliente Um",
      "work_number": "OB-1",
      "status": "submitted",
      "created_at": "2026-01-04T09:00:00.000Z",
      "submitted_at": "2026-01-05T10:15:00.000Z",
      "updated_at": "2026-01-05T10:15:00.000Z",
      "hours": 38.5,
      "worker": {
        "id": "uuid",
        "full_name": "João Silva",
        "email": "joao.pessoal@example.com",
        "external_ref": "EQX-0001"
      },
      "project": {
        "id": "uuid-obra",
        "name": "Obra A",
        "client_id": "uuid-cliente",
        "client_name": "Cliente Um"
      }
    }
  ]
}
```

| Campo | Descrição |
|---|---|
| `submitted_at` | Data/hora da submissão (`work_sheets.submitted_at`); `null` em rascunhos. Mantém-se em edições de folhas já submetidas e ao validar (`reviewed`); é preenchida no backfill das folhas existentes com `COALESCE(updated_at, created_at)`. |
| `updated_at` | Data/hora da última atualização da folha. |
| `hours` | Total numérico de horas da folha: soma das entradas (`start_time`/`end_time`) em minutos dividida por 60, arredondada a 2 casas; `0` se não houver entradas. Ex.: `38.5`. |
| `worker` | `id`, `full_name`, `email` e `external_ref` (para mapear para `employee.eqx_id` no DSH); `external_ref` pode ser `null`. |
| `project` | `id`, `name`, `client_id` e `client_name`; `null` quando a folha não tem obra (`project_id` nulo). |

A lista não devolve `notes`, `work_entries` nem assinaturas/observações das entradas; para o detalhe completo usar `GET /api/v1/folhas/:id`.

No modo cloud legado a rota mantém a resposta anterior (sem `submitted_at`, `hours`, `external_ref` nem `project`); os filtros `status`, `week_start`, `limit`, `offset` e `since` (aproximado por `updated_at`) são aceites e validados. A página `/hr/folhas/[id]` é exclusiva do modo local.

### Detalhe de uma folha

```http
GET /api/v1/folhas/:id
```

Resposta: a folha completa com `work_entries` (entradas diárias, turnos e horas), `worker` (incluindo `id` e `external_ref`) e `project` (incluindo `client_id`/`client_name`). Inclui `submitted_at`; os restantes campos mantêm-se.

### Clientes

#### Listar clientes

```http
GET /api/v1/clientes
GET /api/v1/clientes?q=alfa&sort=name&order=asc
```

Modo local (v10.10): resposta `{ "ok": true, "clientes": [...] }`. Cada cliente mantém os campos atuais (`id`, `name`, `logo_url`, `created_at`) e acrescenta `updated_at` e `projects_count` (número de obras associadas).

Parâmetros opcionais (modo local):

- `q`: pesquisa parcial pelo nome, sem distinguir acentos nem maiúsculas/minúsculas (máximo 200 caracteres);
- `sort`: `name` (por omissão), `created_at` ou `updated_at`;
- `order`: `asc` (por omissão) ou `desc`.

Valores inválidos devolvem `400 VALIDATION`. A ordenação por omissão mantém-se por nome (`pt`). A chave `read` pode ler. Resposta com `Cache-Control: no-store`.

Exemplo:

```json
{
  "ok": true,
  "clientes": [
    {
      "id": "uuid",
      "name": "Cliente Um",
      "logo_url": "https://example.com/logo.png",
      "created_at": "2026-12-18T10:00:00.000Z",
      "updated_at": "2026-12-18T10:00:00.000Z",
      "projects_count": 2
    }
  ]
}
```

No modo cloud legado o `GET /api/v1/clientes` mantém a resposta anterior (`{ "clientes": [...] }` com `id`, `name`, `logo_url`, `created_at`); os parâmetros novos não são aplicados nesse ramo.

#### Criar cliente (admin)

```http
POST /api/v1/clientes
Authorization: Bearer <CHAVE_ADMIN>
Content-Type: application/json

{ "name": "Cliente Um", "logo_url": "https://example.com/logo.png" }
```

Campos:

- `name`: obrigatório, texto não vazio, máximo 200 caracteres; espaços nas pontas são removidos;
- `logo_url`: opcional; URL `http(s)` absoluto ou caminho local começado por `/` (ex.: `/api/storage/branding/logo.png`); `null` ou texto vazio limpa o valor; máximo 2048 caracteres; são rejeitados `javascript:`, `data:`, `ftp:`, URLs protocol-relative (`//host`) e espaços/carateres de controlo.

O nome é **único sem distinguir maiúsculas/minúsculas e ignorando espaços nas pontas**. Um nome já existente devolve `409 CONFLICT` com a indicação do nome em conflito. A verificação é feita no backend dentro de uma transação com lock por nome; não é criado índice único na base de dados nesta fase (ver limitações no README).

Campos desconhecidos são ignorados. Resposta `201` com `Cache-Control: no-store`:

```json
{
  "ok": true,
  "cliente": {
    "id": "uuid",
    "name": "Cliente Um",
    "logo_url": "https://example.com/logo.png",
    "created_at": "2026-12-18T10:00:00.000Z",
    "updated_at": "2026-12-18T10:00:00.000Z",
    "projects_count": 0
  }
}
```

Auditoria: `client.create` (ator `apiKey`, `entity_type=client`, `entity_id=<id>`, detalhe com `name` e `logo_url`; sem tokens).

Erros: `400` (`VALIDATION`), `401`, `403`, `409` (`CONFLICT`), `501` (modo cloud).

#### Atualizar cliente (admin)

```http
PATCH /api/v1/clientes/:id
Authorization: Bearer <CHAVE_ADMIN>
Content-Type: application/json

{ "name": "Cliente Um Editado", "logo_url": null }
```

Campos aceites (pelo menos um, senão `400`):

- `name`: não vazio, máximo 200; tem de continuar único (excluindo o próprio cliente) -> `409 CONFLICT`;
- `logo_url`: mesmas regras da criação; `null` ou `""` limpa.

Campos desconhecidos são ignorados. Resposta `200` com `{ "ok": true, "cliente": { ... } }` (mesma forma da lista, com `projects_count` e datas). Auditoria: `client.update` com `before`/`after` (`name`, `logo_url`).

Erros: `400` (id inválido, corpo vazio/sem campos reconhecidos, campos inválidos), `401`, `403`, `404` (cliente inexistente), `409` (nome duplicado), `501` (modo cloud).

#### Eliminar cliente (admin)

```http
DELETE /api/v1/clientes/:id
Authorization: Bearer <CHAVE_ADMIN>
```

Regra segura: o cliente só é apagado se **não tiver obras associadas**. Caso contrário devolve `409 CONFLICT` com uma mensagem que indica o número de obras e pede para reatribuir ou apagar as obras primeiro. As obras nunca são desassociadas em silêncio, para não deixar registos órfãos.

Resposta `200`: `{ "ok": true }` (com `no-store`). Auditoria: `client.delete` (detalhe com `name`).

Erros: `400` (id inválido), `401`, `403`, `404` (cliente inexistente), `409` (tem obras), `501` (modo cloud).

### Obras

#### Listar obras

```http
GET /api/v1/obras
GET /api/v1/obras?q=obra&client_id=<uuid>&sort=number&order=asc
```

Modo local (v10.10): resposta `{ "ok": true, "obras": [...] }`. Cada obra mantém os campos atuais (`id`, `name`, `number`, `location`, `client_id`, `client_name`, `client`) e acrescenta `sheets_count` (número de folhas de serviço associadas), `created_at` e `updated_at`.

Parâmetros opcionais (modo local):

- `q`: pesquisa parcial pelo nome da obra, número da obra ou nome do cliente, sem distinguir acentos nem maiúsculas/minúsculas (máximo 200 caracteres);
- `client_id`: filtra por cliente (UUID; `400` se inválido);
- `sort`: `name` (por omissão), `number`, `created_at` ou `updated_at`;
- `order`: `asc` (por omissão) ou `desc`.

Valores inválidos devolvem `400 VALIDATION`. A ordenação por omissão mantém-se por nome (`pt`); em `sort=number` os números são comparados de forma numérica e obras sem número ficam no fim. A chave `read` pode ler. Resposta com `Cache-Control: no-store`.

Exemplo:

```json
{
  "ok": true,
  "obras": [
    {
      "id": "uuid-obra",
      "name": "Obra A",
      "number": "A",
      "location": null,
      "client_id": "uuid-cliente",
      "client_name": "Cliente Um",
      "client": { "name": "Cliente Um" },
      "sheets_count": 3,
      "created_at": "2026-12-18T10:00:00.000Z",
      "updated_at": "2026-12-18T10:00:00.000Z"
    }
  ]
}
```

`client_id`, `client_name` e `client` podem ser `null` em obras legadas sem cliente. No modo cloud legado o `GET /api/v1/obras` mantém a resposta anterior (`client_name`, `client` e restantes campos, sem `ok`/`sheets_count`/datas novos); os parâmetros novos não são aplicados nesse ramo.

#### Criar obra (admin)

```http
POST /api/v1/obras
Authorization: Bearer <CHAVE_ADMIN>
Content-Type: application/json

{
  "name": "Obra A",
  "number": "OB-2026-001",
  "client_id": "uuid-cliente",
  "location": "Porto"
}
```

Campos:

- `name`: obrigatório, máximo 200;
- `client_id`: **obrigatório**, UUID de um cliente existente (`400 VALIDATION` se faltar, for inválido ou não existir);
- `number`: opcional, máximo 100; `null` ou `""` fica `null`;
- `location`: opcional, máximo 200; `null` ou `""` fica `null`.

Campos desconhecidos são ignorados. Resposta `201` com `Cache-Control: no-store`:

```json
{
  "ok": true,
  "obra": {
    "id": "uuid-obra",
    "name": "Obra A",
    "number": "OB-2026-001",
    "location": "Porto",
    "client_id": "uuid-cliente",
    "client_name": "Cliente Um",
    "client": { "name": "Cliente Um" },
    "sheets_count": 0,
    "created_at": "2026-12-18T10:00:00.000Z",
    "updated_at": "2026-12-18T10:00:00.000Z"
  }
}
```

Auditoria: `project.create` (detalhe com `name`, `number`, `client_id`, `location`).

Erros: `400` (campos inválidos ou cliente inexistente), `401`, `403`, `501` (modo cloud).

#### Atualizar obra (admin)

```http
PATCH /api/v1/obras/:id
Authorization: Bearer <CHAVE_ADMIN>
Content-Type: application/json

{ "name": "Obra A Editada", "number": "OB-2026-002", "client_id": "uuid-cliente-2", "location": "Gaia" }
```

Campos aceites (pelo menos um, senão `400`):

- `name`: não vazio, máximo 200;
- `number`: máximo 100; `null` ou `""` limpa;
- `location`: máximo 200; `null` ou `""` limpa;
- `client_id`: se enviado, tem de ser UUID de um cliente existente; `null` ou `""` devolve `400` (a API v1 não permite desassociar uma obra de cliente; obras sem cliente apenas existem em dados legados ou criados pela UI/MCP).

Campos desconhecidos são ignorados. Resposta `200` com `{ "ok": true, "obra": { ... } }` (mesma forma da lista, com `client_name`, `client`, `sheets_count` e datas). Auditoria: `project.update` com `before`/`after` (`name`, `number`, `client_id`, `location`).

Erros: `400` (id inválido, corpo vazio/sem campos reconhecidos, campos inválidos ou cliente inexistente), `401`, `403`, `404` (obra inexistente), `501` (modo cloud). Não existe regra de unicidade para nome/número de obras; `409` não é usado neste endpoint.

#### Eliminar obra (admin)

```http
DELETE /api/v1/obras/:id
Authorization: Bearer <CHAVE_ADMIN>
```

Regra segura: a obra só é apagada se **não tiver folhas de serviço (`work_sheets`) nem atribuições de trabalhadores (`worker_projects`)**. Se existir qualquer uma, devolve `409 CONFLICT` com uma mensagem que indica as contagens e o que remover primeiro; folhas, atribuições e a obra ficam intactas (não há `ON DELETE SET NULL` nem remoção de atribuições nesta operação).

Resposta `200`: `{ "ok": true }` (com `no-store`). Auditoria: `project.delete` (detalhe com `name` e `number`).

Erros: `400` (id inválido), `401`, `403`, `404` (obra inexistente), `409` (tem folhas ou atribuições), `501` (modo cloud).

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

# Listar clientes/obras com pesquisa, ordenacao e contagens
curl -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  "http://localhost:3000/api/v1/clientes?q=alfa&sort=name&order=asc"
curl -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  "http://localhost:3000/api/v1/obras?client_id=UUID-CLIENTE&sort=number"

# Criar cliente e obra
curl -X POST -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Cliente Um","logo_url":"https://example.com/logo.png"}' \
  http://localhost:3000/api/v1/clientes
curl -X POST -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Obra A","number":"OB-1","client_id":"UUID-CLIENTE","location":"Porto"}' \
  http://localhost:3000/api/v1/obras

# Atualizar cliente e obra
curl -X PATCH -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"name":"Cliente Um Editado","logo_url":null}' \
  http://localhost:3000/api/v1/clientes/UUID-CLIENTE
curl -X PATCH -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"location":"Gaia","number":"OB-2"}' \
  http://localhost:3000/api/v1/obras/UUID-OBRA

# Eliminar (409 se o cliente tiver obras ou a obra tiver folhas/atribuicoes)
curl -X DELETE -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  http://localhost:3000/api/v1/clientes/UUID-CLIENTE
curl -X DELETE -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  http://localhost:3000/api/v1/obras/UUID-OBRA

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

# Listar folhas submetidas recentes (formato DSH v10.8: submitted_at/hours/external_ref)
curl -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  "http://localhost:3000/api/v1/folhas?status=submitted&limit=50&since=2026-12-01T00:00:00.000Z"

# Validar uma folha
curl -X POST -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  http://localhost:3000/api/v1/folhas/UUID/validar

# Emitir/reenviar link de verificacao de email (devolve url de fallback)
curl -X POST -H "Authorization: Bearer $LEDGER_ADMIN_TOKEN" \
  http://localhost:3000/api/v1/trabalhadores/UUID/verify-email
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
  - Cada execução manual fica registada em `audit_log` (`cron.run.manual`, com o ator admin/RH quando aplicável e o resumo sem segredos).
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

Todos os envios (convites, resets, verificação, notificações, digest, lembretes, resumos e emails personalizados) ficam registados em `email_log` (`type`, `recipient`, `subject`, `status` `sent`/`failed`/`skipped`, `error` sanitizado, `provider`, `message_id`, ator/contexto, `created_at`). O registo é consultável em `/hr/emails/log` (admin/RH). `EMAIL_REPLY_TO` é aplicado por omissão a todos os emails.

---

## Segurança

- As API keys são guardadas em **hash SHA-256** (nunca em claro) e podem ser revogadas.
- Permissões por role (`read` vs `admin`): o role é verificado antes de cada operação; endpoints administrativos exigem `admin`.
- Tokens de convite e reset são opacos, guardados apenas em hash SHA-256, com expiração e uso único. O token em claro só aparece em `invite.url`/`url` (resposta admin com `no-store`) e no email; nunca em listagens, objetos `trabalhador` ou logs.
- Emails de convite/reset nunca perdem a conta: em caso de falha ou transporte desativado, a resposta devolve `sent:false` e o `url` para copiar.
- Eliminar uma conta com folhas/obras é bloqueado (`409`); use desativar. As contas eliminadas sem histórico ficam auditadas (`user.delete`).
- Clientes com obras (`409`) e obras com folhas de serviço ou atribuições de trabalhadores (`409`) não podem ser eliminados pela API. A API nunca desassocia obras nem remove atribuições ou histórico em silêncio; as eliminações bem-sucedidas ficam auditadas (`client.delete`, `project.delete`).
- Sessões de login: cada login cria uma linha em `user_sessions`; o JWT guarda o `sid` e é revalidado em cada acesso. Sessões revogadas/expiradas/inexistentes não autenticam. Alterações de password, email, role ou desativação revogam as sessões (e incrementam `token_version`). Sessões antigas (sem `sid`) são aceites e adotadas de forma determinística enquanto o token for válido; `terminar todas as sessões` invalida também esses tokens via `token_version`.
- Ações administrativas (incluindo as feitas por API key admin) ficam registadas em `audit_log` com ator, entidade e detalhe sanitizado (sem passwords/tokens). O registo é consultável em `/hr/auditoria`.
- Password (v10.7): 10 a 128 caracteres e pelo menos 3 de 4 tipos (minúsculas, maiúsculas, números, símbolos); aplica-se em criação, convite/set-password, reset, alteração e `create-admin`. Contas existentes não são invalidadas até alterarem a password.
- **Rate limiting:** 60 pedidos por minuto por IP; `429` com `Retry-After`.
- No modo local, os dados ficam no PostgreSQL da instalação; no modo cloud, a service role do Supabase fica apenas no servidor (nunca exposta ao cliente). Os endpoints administrativos de colaboradores (`POST`/`PATCH`/`DELETE` de trabalhadores, convites, reset e `PUT` de obras) e de clientes/obras (`POST`/`PATCH`/`DELETE` de clientes e obras) respondem `501` no modo cloud; os `GET /api/v1/clientes` e `GET /api/v1/obras` mantêm o ramo cloud anterior.
- Nunca coloque API keys em código cliente, repositórios ou logs.
