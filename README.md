<p align="center">
  <img src="public/brand/eqx-logo.svg" alt="EQX Folha de Serviço" width="360" />
</p>

# EQX Folha de Serviço

Plataforma de gestão de folhas de serviço semanais, preparada para instalação **self-hosted**. O trabalhador preenche as horas e os trabalhos no telemóvel em minutos; o RH consulta, valida, gera documentos e exporta tudo.

A aplicação (Ledger) é genérica e **white-label**: a marca (nome, logótipo, favicon, ícones e cores) é definida por variáveis de ambiente e ficheiros em `public/brand/`. O repositório é entregue com a marca **EQX Folha de Serviço** (sigla **EQX**), com logótipo animado, favicon e ícones PWA locais em `public/brand/`; não são usadas URLs do Supabase nem links externos de logos.

**Versão atual:** v10.14 (22/12/2026). Ver a secção [Versão e estado](#versão-e-estado) para o que mudou e o que falta, e [Branding EQX e IDs eqx fixos](#branding-eqx-e-ids-eqx-fixos) para o branding local e os IDs fixos de `eqx_hr`.

> **Método oficial de instalação:** Docker Compose. Ver o guia completo em [`docs/LOCAL.md`](docs/LOCAL.md).

---

## Self-hosted local (recomendado)

A instalação local corre tudo em contentores na sua máquina ou servidor:

- **app**: Next.js 14 (Node 20), utilizador não-root, healthcheck em `/api/health`.
- **db**: PostgreSQL 16, sem porta pública, dados em `deploy/local/data/postgres`.
- **storage**: ficheiros e anexos em `deploy/local/data/storage`.
- **cron**: sidecar Alpine (crond + curl) que chama `/api/cron/notify-emails` a cada minuto; a aplicação decide se é devido com base na agenda configurada em `/hr/settings` (fallback `CRON_SCHEDULE`).
- **email**: SMTP (Nodemailer); o transporte Gmail continua disponível como opção.

Não são necessários Supabase, Vercel, n8n nem qualquer serviço cloud.

### Instalação rápida

Requisitos: Docker Engine e Docker Compose v2, Git, cerca de 2 GB de RAM e espaço em disco (por exemplo em `/home`).

```bash
git clone https://github.com/mefrraz/ledger.git
cd ledger
# Se a versao self-hosted estiver noutro branch: git checkout local-selfhost

cp deploy/local/.env.example deploy/local/.env
# Editar deploy/local/.env: gerar AUTH_SECRET e CRON_SECRET com "openssl rand -hex 32",
# definir POSTGRES_PASSWORD, EMAIL_*, ADMIN_EMAIL, APP_URL/AUTH_URL e restantes valores.
# Atrás de um reverse proxy com TLS, definir APP_URL e AUTH_URL com o URL público.

mkdir -p deploy/local/data/postgres deploy/local/data/storage

docker compose --env-file deploy/local/.env -f deploy/local/docker-compose.yml up -d --build
docker compose --env-file deploy/local/.env -f deploy/local/docker-compose.yml ps
```

Criar o primeiro administrador (depois de a app estar saudável):

```bash
docker compose --env-file deploy/local/.env -f deploy/local/docker-compose.yml run --rm \
  -e ADMIN_EMAIL=admin@example.com \
  -e ADMIN_PASSWORD='uma-password-forte' \
  app npm run create-admin
```

Aceder em `http://localhost:3000` (ou `http://IP-DO-SERVIDOR:APP_PORT` na rede local).

Os passos detalhados, portas, backup/restauro, cron, upgrade e resolução de problemas estão em [`docs/LOCAL.md`](docs/LOCAL.md).

### Comandos úteis

```bash
# Estado e logs
docker compose --env-file deploy/local/.env -f deploy/local/docker-compose.yml ps
docker compose --env-file deploy/local/.env -f deploy/local/docker-compose.yml logs -f app

# Backup (base de dados + storage) e restauro
./deploy/local/backup.sh
./deploy/local/restore.sh deploy/local/backups/ledger-db-YYYYMMDD-HHMMSS.dump \
  deploy/local/backups/ledger-storage-YYYYMMDD-HHMMSS.tar.gz

# Seed de demonstração e migrações manuais
docker compose --env-file deploy/local/.env -f deploy/local/docker-compose.yml run --rm app npm run db:seed
docker compose --env-file deploy/local/.env -f deploy/local/docker-compose.yml run --rm app npm run db:migrate
```

> O entrypoint da imagem já aplica `npm run db:migrate` antes de `npm start`.

---

## Funcionalidades

### Trabalhador

| Funcionalidade | Descrição |
|---|---|
| Folha semanal | Segunda a sábado, com turnos de manhã e de tarde |
| "Não trabalhei" | Marca o turno como não trabalhado |
| Validação em tempo real | Aviso imediato de sobreposição de turnos |
| Cards mobile por dia | Layout otimizado para telemóvel |
| Seleção de obras | Escolha de obras, com aprovação do admin |
| Definições | Nome, password e gestão de obras |

### RH / Admin

| Funcionalidade | Descrição |
|---|---|
| Dashboard | Estatísticas, submissões e pendentes |
| Gestão de utilizadores | Criar, editar, eliminar e convidar |
| Importar trabalhadores (v10.12) | `/hr/users/import`: modelo CSV, mapeamento de colunas, pré-visualização, confirmação parcial/idempotente, convites ou links de fallback e resultado por linha; limite 500 linhas/2 MB |
| Retenção de dados (v10.13) | Limpeza diária automática no cron do sidecar de `audit_log`/`email_log` (> 365 dias), sessões expiradas/revogadas e tokens expirados/usados (> 30 dias); simulação e limpeza manual via `scripts/prune-audit-log.mjs --all` |
| Sessões de login | Listar sessões por utilizador e revogar uma ou todas em `/hr/users/[id]` (JWT revalidado na BD) |
| Estado da conta e segurança | Estado da conta na API (`onboarded`, `last_login_at`, `invite_status`, `last_invite_at`, `email_verified_at`); política de password (10 a 128, 3 de 4 tipos) |
| Verificação de email | `email_verified_at`, tokens de uso único (24 h), página `/auth/verify-email`, reenvio pelo admin/trabalhador; o login não é bloqueado por email não verificado |
| Eliminar conta | Confirmação com `ADMIN_DELETE_PASSWORD`, guardas de último admin/RH e de contas com folhas/obras (alternativa: desativar) |
| Auditoria | Registo de logins, contas, sessões, convites, obras/clientes, definições e cron em `/hr/auditoria` (leitura apenas, filtros e paginação) |
| Ações em massa | Atribuir obra, eliminar e enviar emails |
| Convites de acesso | Códigos com prazo, permissões e obras associadas |
| Validação em massa | Validar várias folhas de uma vez |
| Deep link da folha | `/hr/folhas/[id]` (admin/RH): trabalhador, semana, horas, estado, empresa/obra, entradas e link para a ficha do trabalhador; leitura apenas, 404 para inexistente, sem acesso a workers |
| Obras e clientes | CRUD completo no painel e na API REST admin; nome de cliente único; eliminação bloqueada com `409` se houver obras, folhas ou atribuições |
| Emails | Templates, envio em massa e lembretes |
| Registo de emails | Tentativas de envio (`pending`/`sent`/`failed`/`skipped`), provider, erro seguro e ator/contexto em `/hr/emails/log` |
| Emails automáticos | Agenda cron configurável, ativar/desativar, pré-visualização, estado do transporte e última execução em `/hr/settings` |
| Monitorização (v10.12) | `/hr/monitorizacao`: transporte, última execução do cron, falhas consecutivas, últimos envios falhados (`email_log`), contagens das últimas 24 h e alertas `cron.run.alert`; alerta por email único após 3 falhas agendadas consecutivas, sem loops com SMTP em baixo |
| API Keys | Chaves para API REST e MCP |

### Integração (API + MCP)

| Funcionalidade | Descrição |
|---|---|
| API REST | `/api/v1` para trabalhadores, folhas, clientes, obras e validação |
| Importação CSV na API (v10.12) | `POST /api/v1/import/trabalhadores` (chave `admin`), `dry_run` por omissão, `mapping`/`file_name`, limite 2 MB/500 linhas, `201`/`200`/`400`/`413`/`501`; auditoria `import.workers` sem tokens |
| Folhas na API (v10.8) | `GET /api/v1/folhas` com `submitted_at`, `updated_at`, `hours`, `worker.external_ref` e `project` (`client_id`/`client_name`); filtros `status`, `week_start`, `since`, `limit` (máx. 200) e `offset`; resposta mais recente primeiro |
| Clientes e obras na API (v10.10) | `POST`/`PATCH`/`DELETE /api/v1/clientes` e `POST`/`PATCH`/`DELETE /api/v1/obras` com chave `admin` (`read` -> `403`), validações, `no-store`, auditoria e guardas de eliminação (`409`); corpo `{ok:true, cliente|obra}` e erros `{error, code}` |
| Listagem de clientes/obras | `GET /api/v1/clientes` e `GET /api/v1/obras` mantêm os campos atuais e acrescentam `projects_count`/`sheets_count`, `updated_at`, `q`, `sort`/`order` e (`obras`) `client_id`; ordenação por omissão mantém-se por nome |
| Administração de colaboradores | `POST`/`PATCH`/`DELETE /api/v1/trabalhadores`, `resend-invite`, `reset-password`, `invite-link`, `obras`; chave `admin`. Em `POST /api/v1/trabalhadores` com email configurado, a resposta é imediata e o convite é entregue em segundo plano (`invite.pending=true`; `email_log` `pending` -> `sent`/`failed`/`skipped`) |
| Contas e obras | Criar conta (email pode ser diferente do email de RH), alterar email (marca não verificado e envia verificação), desativar/reativar, reenviar convite, reset, verificar email (`verify-email`), atribuir obras; `external_ref` único para ligar a sistemas externos |
| Estado da conta | `GET /api/v1/trabalhadores`, `?external_ref=` e `/:id` expõem `onboarded`, `last_login_at`, `invite_status` (`ativo`/`pendente`/`expirado`/`usado`/`sem_convite`), `last_invite_at`, `email_verified_at` e `created_at` sem quebrar campos atuais |
| Leitura de obras | `GET /api/v1/trabalhadores?include=projects` e `GET /api/v1/obras` com `client_id`/`client_name` |
| Servidor MCP | `/api/mcp` com ferramentas tipadas para clientes MCP |
| API keys | Hash SHA-256, revogáveis e com permissões por role |
| Rate limiting (v10.13) | Chave `admin`: 600 pedidos/minuto por id da chave; chave `read` e pedidos sem chave válida: 60/minuto por IP; `429` com `Retry-After` |
| Health estendido (v10.12) | `GET /api/health` mantém 200/503 e acrescenta `checks` (`db`/`email`/`cron`) e `cron` (`last_run_*`, `consecutive_failures`, `stale`, `state`), sem segredos; falha de cron não devolve 503 |

### Email, convites e fallback

| Transporte | Comportamento |
|---|---|
| `smtp` / `gmail` | Envia convites e resets; `smtp` usa `SMTP_*` e `gmail` usa `GMAIL_USER`/`GMAIL_APP_PASSWORD` |
| `json` | Regista o email em vez de o enviar (útil em desenvolvimento/testes) |
| `none` | Não envia; as respostas admin devolvem `invite.url`/`url` para o RH copiar o link |

Com `smtp`/`gmail`, uma falha de envio não perde a conta: a resposta inclui o link de fallback. O Gmail exige uma **app password** (ou OAuth), não a password normal da conta.

`EMAIL_REPLY_TO` (opcional, ex.: `rh@eqx.pt`) é aplicado por omissão a todos os emails. O `From` continua a vir de `EMAIL_FROM`: com Gmail mantém-se o endereço Gmail (DMARC de `eqx.pt`); para `rh@eqx.pt` no From é necessário SMTP autenticado de `mail.eqx.pt`. Todos os envios ficam registados em `email_log` (`/hr/emails/log`), sem tokens nem segredos.

Os emails automáticos (notificações de submissão, lembretes de domingo/sexta e resumos semanais) seguem a agenda definida em `/hr/settings`, no fuso `TZ` (por omissão `Europe/Lisbon`). O sidecar chama o endpoint a cada minuto e a aplicação decide se é hora; ativar/desativar ou mudar a agenda não exige reiniciar o cron. Sem `EMAIL_TRANSPORT` configurado (ou com `none`), os envios automáticos ficam `skipped` e a UI mostra um aviso claro. Convites, reenvios e reposições de password manuais continuam independentes da agenda.

### White-label

| Funcionalidade | Descrição |
|---|---|
| Cores configuráveis | Variáveis `NEXT_PUBLIC_BRAND_*` e `NEXT_PUBLIC_EMAIL_*` |
| Nome configurável | `NEXT_PUBLIC_APP_NAME` e `NEXT_PUBLIC_APP_SHORT_NAME` |
| Logótipo e favicon | `NEXT_PUBLIC_LOGO_URL` e `NEXT_PUBLIC_FAVICON_URL` |
| Ícones PWA | `NEXT_PUBLIC_ICON_192_URL` e `NEXT_PUBLIC_ICON_512_URL` |
| Assets EQX por omissão | `public/brand/eqx-logo.svg` (animado), `favicon_eqx.png`, `icon-192.png` e `icon-512.png`, servidos em `/brand/...` |

Ver a secção de marca em [`docs/LOCAL.md`](docs/LOCAL.md).

---

## Branding EQX e IDs eqx fixos

### Branding local EQX

- Nome: **EQX Folha de Serviço**; sigla: **EQX**; manifest com tema `#F1C411` e fundo `#F7F7F7`; cores mantidas (`#F1C411`, `#1a1a1a`, `#54595F`, `#7A7A7A`, `#CFCFCF`, `#F7F7F7`, `#61CE70`, `#98C03E`).
- Assets locais em `public/brand/`: `eqx-logo.svg` (logótipo animado, ~646 KB), `favicon_eqx.png` (334x334), `icon-192.png` e `icon-512.png` (gerados a partir do favicon). São servidos pela própria instalação em `/brand/...`; o manifest, o layout, o login/auth e os emails usam estes caminhos locais.
- `src/lib/brand.ts`, `src/app/manifest.ts`, `src/app/layout.tsx`, `src/lib/config/index.ts` e os templates/rotas de email usam os defaults EQX. Os assets antigos (`ledger-logo.svg`, `ledger-favicon.svg`, `logo.png`, `favicon.png`, `favicon.svg`, `icons/icon-192.svg`, `icons/icon-512.svg`) foram removidos de `public/` e ficam no histórico Git.
- O antigo bind `deploy/local/data/branding` foi removido do Compose. O logótipo alvo é o SVG animado local. O ficheiro original tinha BOM e começava em `<svg>`; o `next/image` do Next 14 só reconhece SVG com declaração XML, pelo que foi adicionada a declaração `<?xml version="1.0" encoding="UTF-8"?>` e removido o BOM, sem alterar cores, animação ou o restante conteúdo. Não foi necessária versão estática.
- Testes: `src/__tests__/brand.test.ts` valida defaults, manifest, dimensões dos PNG e ausência de URLs externas/Supabase; `src/__tests__/config.test.ts` cobre os defaults de configuração.

### IDs eqx fixos (`eqx_hr`)

- `employee.eqx_id` é `text NOT NULL UNIQUE`; na cópia de 22/12/2026 tem 1070 valores únicos: `EQX-<n>` (máx. 11328) e `EQX-H-<n>` (máx. 11323). A ordenação é visual; nenhum código renumera nem alphabetiza IDs.
- SQL em `../tools/sql/employee_eqx_id.sql` (idempotente; **não aplicado em produção por esta alteração**):
  - sequência `public.employee_eqx_id_seq` começa em 11329 (`max(11328, max EQX-<n> existente) + 1`) e nunca recua;
  - trigger `trg_employee_eqx_id_assign` (`BEFORE INSERT`) aloca o próximo `EQX-<n>` a colaboradores novos com `eqx_id` NULL/vazio, com advisory lock transacional e salto de colisões; IDs explícitos (incluindo `EQX-H-...` e IDs externos de importações legadas) são preservados sem reescrita;
  - trigger `trg_employee_eqx_id_immutable` (`BEFORE UPDATE`) rejeita qualquer alteração de `eqx_id`; `UNIQUE employee_eqx_id_key` mantém-se;
  - rollback/delete consomem o valor da sequência (buraco intencional): um ID atribuído nunca é reutilizado.
- Testes: `../tools/sql/employee_eqx_id_TESTES.sql` (transacional, termina em `ROLLBACK`; a sequência não é transacional e avança) e `../tools/sql/employee_eqx_id_CONCORRENCIA_TESTE.mjs` (duas sessões, advisory lock, sequência, rollback, IDs explícitos e imutabilidade). Comandos e resultados em `../tools/sql/employee_eqx_id_ESTADO.md`.

### Deploy (root)

1. Fazer backup de `eqx_hr` antes de aplicar SQL.
2. Em `deploy/local/.env` (sem alterar segredos), atualizar as linhas de marca: `NEXT_PUBLIC_APP_NAME="EQX Folha de Serviço"`, `NEXT_PUBLIC_APP_SHORT_NAME=EQX`, `NEXT_PUBLIC_LOGO_URL=/brand/eqx-logo.svg`, `NEXT_PUBLIC_FAVICON_URL=/brand/favicon_eqx.png`. Opcional: `NEXT_PUBLIC_ICON_192_URL=/brand/icon-192.png` e `NEXT_PUBLIC_ICON_512_URL=/brand/icon-512.png` (ou remover as linhas para usar os defaults). O `deploy/local/data/branding` antigo pode ser arquivado; deixou de ser montado.
3. Rebuild/restart do stack Ledger: `docker compose --env-file deploy/local/.env -f deploy/local/docker-compose.yml up -d --build` (depois de confirmação; o deploy/restart é feito pelo root).
4. Aplicar o SQL em `eqx_hr`: `sudo docker exec -i eqx-postgres psql -U eqx -d eqx_hr -v ON_ERROR_STOP=1 < /home/dsh/eqx/tools/sql/employee_eqx_id.sql`.
5. Verificar em leitura (triggers, sequência, contagem e máximo de `EQX-<n>`). **Não executar os ficheiros de teste em produção:** a sequência avança mesmo com `ROLLBACK`.

---

## Stack

| Camada | Tecnologia |
|---|---|
| Frontend | Next.js 14 (App Router) + TypeScript |
| Estilos | Tailwind CSS 3 |
| Autenticação | Auth local (email/password, sessões por cookie) |
| Base de dados | PostgreSQL 16 + Drizzle ORM |
| Storage | Disco local (`STORAGE_DIR`) |
| Emails | Nodemailer (SMTP; Gmail opcional) |
| Deploy | Docker Compose (self-hosted) |
| PWA | next-pwa (instalável no telemóvel) |
| Testes | Vitest + Playwright |

O modo cloud com Supabase e Vercel continua disponível como opção legada (`DATA_BACKEND=supabase`), documentado em [`docs/LOCAL.md`](docs/LOCAL.md). Não é necessário para a instalação local.

### Backup

- `deploy/local/backup.sh` gera `pg_dump` (validado com `pg_restore -l`) e um tar do storage local.
- Numa instalação de produção, o backup deve incluir também `deploy/local/.env` e os ficheiros de marca locais; esses dados não entram no Git.
- O restauro deve ser testado para a base de dados e para o storage antes de ser considerado válido.

---

## Arquitetura

### Self-hosted local

```
Browser (Next.js)
    |
    |-- /api/v1/* -------------> API REST (API keys)
    |-- /api/mcp --------------> Servidor MCP (streamable HTTP)
    |-- /api/cron/notify-emails (cron sidecar a cada minuto, Authorization: Bearer)
    |
    |-- PostgreSQL 16 (contentor "db", rede interna, sem porta publica)
    |-- Storage local (volume ./data/storage)
    `-- SMTP (notificacoes e convites)
```

O cron sidecar corre na rede interna e chama a app por `http://app:3000/api/cron/notify-emails` com `Authorization: Bearer $CRON_SECRET` a cada minuto. A aplicação aplica a agenda guardada (ou o fallback `CRON_SCHEDULE`), o estado ativado/desativado e o dedupe por minuto. Execuções manuais usam `?force=1` ou o botão **Executar agora** em `/hr/settings`.

### Modo cloud (opcional, legado)

```
Browser (Next.js)
    |
    |-- Supabase SDK ------------> Supabase (Auth + DB + RLS)
    |-- /api/v1/* ---------------> API REST publica (API keys)
    `-- /api/mcp ----------------> Servidor MCP (streamable HTTP)
```

### Integração com IA (MCP)

Qualquer cliente MCP liga-se a `/api/mcp` com uma API key. O servidor expõe apenas as ferramentas permitidas, com permissões por role. Ver [`docs/MCP.md`](docs/MCP.md) e [`docs/API.md`](docs/API.md).

---

## Desenvolvimento local

```bash
npm install
cp .env.local.example .env.local
# Editar .env.local (Postgres local, AUTH_SECRET, SMTP, etc.)
npm run dev        # http://localhost:3000
```

O desenvolvimento fora do Docker precisa de um PostgreSQL acessível. Pode usar o contentor `db` do Compose: descomente a porta `127.0.0.1:${DB_PORT:-5433}:5432` em `deploy/local/docker-compose.yml` e aponte `DATABASE_URL` para `localhost:5433`.

```bash
npm test           # testes unitários (Vitest)
npm run build      # build de produção
npm run start      # servidor de produção
```

### Scripts

| Script | Descrição |
|---|---|
| `npm run dev` | Servidor de desenvolvimento |
| `npm run build` | Build de produção |
| `npm run start` | Servidor de produção (`next start`) |
| `npm run lint` | ESLint |
| `npm test` | Testes unitários |
| `npm run db:generate` | Gerar migrações Drizzle (desenvolvimento) |
| `npm run db:migrate` | Aplicar migrações à base de dados |
| `npm run db:seed` | Semear dados genéricos de demonstração |
| `npm run create-admin` | Criar ou atualizar um administrador |

---

## Estrutura do projeto

```
src/
├── app/
│   ├── api/
│   │   ├── v1/                    # API REST publica
│   │   ├── hr/                    # Rotas de sessao da UI admin (importacao CSV)
│   │   ├── mcp/                   # Servidor MCP
│   │   ├── cron/                  # Notificacoes e emails automaticos agendados
│   │   └── health/                # Healthcheck (/api/health)
│   ├── auth/                      # Login, registo, recuperacao de password
│   ├── hr/                        # Painel admin/RH
│   └── worker/                    # Area do trabalhador
├── components/                    # Componentes reutilizaveis
└── lib/
    ├── config/                    # Configuracao validada por env
    ├── db/                        # Schema e cliente Drizzle
    ├── auth/                      # Sessoes e passwords (modo local)
    ├── brand.ts                   # Configuracao da marca (white-label)
    ├── api-auth.ts                # Autenticacao por API key
    └── types.ts                   # Tipos partilhados
drizzle/                           # Migracoes SQL e metadados
scripts/                           # Migracoes, seed e criacao de admin
deploy/local/
├── docker-compose.yml             # Stack self-hosted (db, app, cron)
├── cron.Dockerfile                # Imagem do sidecar de cron
├── cron-entrypoint.sh             # Chamada ao endpoint de cron a cada minuto
├── entrypoint.sh                  # Validacao, migracoes e arranque da app
├── healthcheck.mjs                # Healthcheck da app
├── .env.example                   # Exemplo de configuracao local
├── backup.sh                      # Backup (pg_dump + storage)
└── restore.sh                     # Restauro
public/brand/                      # Logotipo animado, favicon e ícones PWA locais EQX
Dockerfile                         # Imagem de producao da app (multi-stage)
docs/
├── LOCAL.md                       # Instalacao self-hosted
├── API.md                         # Referencia da API REST
└── MCP.md                         # Servidor MCP
```

---

## Segurança

- Nenhum segredo faz parte do repositório; `.env*` está no `.gitignore`, com exceção dos exemplos `.env.local.example` e `deploy/local/.env.example`.
- Sessões de login registadas em `user_sessions`, revalidadas em cada acesso e revogáveis (uma ou todas) no painel; JWTs legados sem `sid` são adotados sem forçar logout em massa.
- Password: 10 a 128 caracteres e pelo menos 3 de 4 tipos (minúsculas, maiúsculas, números, símbolos); contas existentes não são invalidadas até alterarem a password.
- Auditoria central em `audit_log` (`/hr/auditoria`, leitura apenas) com detalhe sanitizado; inclui validação/eliminação de folhas e eliminação de entradas (`sheet.validate`, `sheet.delete`, `entry.delete`) e execuções de retenção (`retention.prune`). Retenção automática diária (365 dias para `audit_log`/`email_log`; 30 dias de carência para sessões e tokens expirados/usados) no cron do sidecar e limpeza manual via `scripts/prune-audit-log.mjs --all`.
- IP do cliente atrás do proxy (`X-Real-IP` do NPM ou último salto válido de `X-Forwarded-For`; o primeiro XFF é ignorado) em rate limit e auditoria; a app deve ficar atrás do reverse proxy.
- Último admin/RH **ativo** protegido de forma atómica (admins/RH desativados não contam); eliminação exige `ADMIN_DELETE_PASSWORD` no REST e no MCP.
- Horários/entradas validados no servidor (`start<end`, sem duplicados dia/turno nem sobreposição manhã/tarde); `logo_url` só aceita `https://` público ou caminho local seguro (`http://`, `/\host`, IPs/hosts locais e credenciais rejeitados).
- O Postgres não é exposto fora da rede dos contentores; a app corre com utilizador não-root.
- Gere `AUTH_SECRET`, `CRON_SECRET` e `POSTGRES_PASSWORD` antes do primeiro arranque.
- Para exposição na Internet, coloque um reverse proxy com TLS (por exemplo Caddy, Nginx ou Traefik) à frente da porta da app e defina `APP_BIND=127.0.0.1`.
- Guarde backups fora do servidor e proteja `deploy/local/.env`.

---

## Versão e estado

### v10.14 (22/12/2026)

- **Marca EQX local no Ledger**: nome visível **EQX Folha de Serviço**, sigla **EQX**, tema `#F1C411`, fundo `#F7F7F7`, logótipo animado, favicon e ícones PWA em `public/brand/` (`eqx-logo.svg`, `favicon_eqx.png`, `icon-192.png`, `icon-512.png`). Sem URLs do Supabase nem logos externos; o logótipo e o favicon são servidos pela própria aplicação.
- **Configuração EQX**: os exemplos `deploy/local/.env.example` e `.env.local.example` trazem `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_APP_SHORT_NAME`, `NEXT_PUBLIC_LOGO_URL`, `NEXT_PUBLIC_FAVICON_URL` e os ícones. O `deploy/local/.env` real continua **fora do repositório** (segredos); cada instalação copia os valores de marca do exemplo.
- **IDs fixos em `eqx_hr`**: `employee.eqx_id` passa a ser imutável e único, com novos IDs `EQX-<n>` gerados por sequência/trigger. A alteração vive em `eqx_hr` (`tools/sql/employee_eqx_id.sql`), não numa migração do Ledger; o Ledger continua a usar `external_ref = employee.eqx_id` e nunca o email.
- **Branding e documentação**: `src/lib/brand.ts`, layout, shells de RH/trabalhador, manifest, emails, `README`, `docs/LOCAL.md` e `docs/API.md` actualizados; `public/favicon*.png|svg` e `public/logo.png` antigos removidos.
- **Sem alterações de dados no Ledger**: esta versão não altera schema nem segredos; o backup pré-deploy e o SQL de `eqx_hr` foram tratados fora do repositório.
- **Testes**: novo teste de marca em `src/__tests__/brand.test.ts`; a suíte existente mantém-se.

### v10.13 (18/12/2026)

- **A2 - rate limit por chave API admin**: a API v1 passa a limitar a chave `admin` a **600 pedidos/minuto por id da chave** (`api_keys.id`), sem depender do IP; a chave `read`, os pedidos sem chave e as chaves inválidas/revogadas mantêm **60 pedidos/minuto por IP**. O limite é aplicado depois da autenticação da chave (as tentativas inválidas continuam limitadas por IP) e o excesso devolve `429 RATE_LIMITED` com `Retry-After`. O mesmo limite aplica-se ao MCP e aos endpoints v1 que usam `getApiKeyActor`; o MCP devolve `429` com `Retry-After` em vez de `401`. Contador em memória (instância única), como antes. Contrato em `docs/API.md` e `docs/MCP.md`.
- **M2 - convite não bloqueante no `POST /api/v1/trabalhadores`**: com transporte de email configurado, a conta e o `invite.url` são criados e a resposta `201` é imediata com `invite: { sent: false, pending: true, url }`; o envio é enfileirado (fila FIFO em processo, sequencial para não abrir dezenas de ligações SMTP) e atualiza o mesmo registo de `email_log` (`pending` -> `sent`/`failed`/`skipped`). Sem transporte configurado, o comportamento anterior mantém-se (`sent:false`, `url` e `error`, registo `skipped` síncrono). O `email_log` ganha o estado `pending` (migração `0005`, atualização do filtro/etiqueta em `/hr/emails/log`). Retries com o mesmo `email`/`external_ref` continuam a devolver `409` sem duplicar conta, convite ou email; a importação CSV mantém a entrega síncrona.
- **Auditoria de folhas e entradas**: validação individual e em massa de folhas (`sheet.validate`, com `bulk`), eliminação de folhas (`sheet.delete`, com `entries_count`) e eliminação de entradas (`entry.delete`) ficam registadas em `audit_log` com trabalhador, semana, estado anterior/seguinte e ator (incluindo chave API admin), sem tokens nem dados sensíveis.
- **Seed e migração `0003`**: o `scripts/seed.mjs` preenche `work_sheets.submitted_at` nas folhas de demonstração submetidas (sábado 17:00 UTC da semana; rascunhos a `null`). A migração `0003` passa a suspender o trigger `users_updated_at` durante o backfill de `email_verified_at`, para não alterar `users.updated_at` em instalações novas; a `0003` mantém a posição/`when` no journal, pelo que bases já migradas não a reexecutam e mantêm o `users.updated_at` desse backfill (documentado em `docs/LOCAL.md`). Migração nova: `0005` (estado `pending` em `email_log`).
- **Retenção automática e manual**: novo serviço `src/lib/retention.ts` e comando manual `scripts/prune-audit-log.mjs --all` (simulação por omissão; só apaga com `--confirm`), com os mesmos limites: `audit_log` e `email_log` > 365 dias; `user_sessions` expiradas/revogadas e tokens (`password_reset_tokens`, `email_verification_tokens`, `invite_tokens`) expirados/usados há > 30 dias. O endpoint `/api/cron/notify-emails` (chamado pelo sidecar a cada minuto) executa a retenção no máximo uma vez por dia, independentemente da agenda/estado dos emails, registando `retention.prune` em `audit_log`; `?force=1` não corre retenção. Nada foi apagado em produção nesta fase.
- **Documentação e contrato DSH**: `docs/API.md` atualizado com o rate limit, o contrato de `invite.pending` e a recomendação para o bulk do DSH (usar chave `admin`, aceitar `pending:true` como conta criada, não esperar por `sent:true`, tratar `409` como conta já existente e usar `GET /api/v1/trabalhadores?external_ref=` ou `invite-link` se o URL se tiver perdido). `docs/LOCAL.md` ganha a secção 18 (v10.13) e o README mantém SSO/`rh@eqx.pt` como pendentes.
- **Testes**: 233 testes (25 ficheiros), incluindo novos testes de integração em Postgres 16 descartável (`v113-ledger.integration.test.ts`) para o rate limit por chave/por IP e `Retry-After`, `invite.pending` com `email_log` `pending` -> `sent`/`failed` e retry `409`, ausência de transporte, auditoria de folhas/entradas, retenção (política, idempotência diária e cron agendado) e seed com `submitted_at`; `v107-scripts-migration` cobre `users.updated_at` na `0003` e `--all` no script de limpeza; `backend.integration` confirma as 6 migrações e o estado `pending` em `email_log`; `security-hardening` cobre o `429` do MCP com `Retry-After`. `npm run typecheck`, `npm run lint`, `npm test`, `npm run build` e smoke HTTP local (100 verificações, `EMAIL_TRANSPORT=json`, incluindo `invite.pending` e 61 pedidos com chave admin) executados com BD/servidor temporários.
- **Sem alterações externas**: não foram tocados `.env`, DSH, n8n, `eqx_hr`, Paperless, backup externo nem contentores de produção; não foi feito commit, tag, push, build Docker, deploy ou reinício de `ledger-*` nesta fase.

**Fora do âmbito v10.13:** idempotência forte por `Idempotency-Key` no Ledger (retries continuam a devolver `409`); envio assíncrono noutros emails (resend/reset/verificação e importação CSV continuam síncronos); 2FA/permissões multi-RH/Monday/push; SSO e `rh@eqx.pt` continuam pendentes. A adaptação do bulk do DSH ao contrato `invite.pending`, `429`/`Retry-After` e `409` foi feita na v10.13 do bundle DSH.

### v10.12 (18/12/2026)

- **Importação CSV de trabalhadores**: página admin/RH `/hr/users/import` (menu **Importar CSV** e botão em `/hr/users`), com descarga do modelo (`/api/hr/import/trabalhadores/modelo`), escolha de ficheiro UTF-8 (`,` ou `;`, aspas RFC 4180), mapeamento de colunas (`full_name`, `email`, `external_ref`, `projects`; colunas desconhecidas ignoradas; `role` não importável), pré-visualização (primeiras 50 linhas + erros/avisos + totais; nada é escrito) e confirmação com resultado por linha. Limites: 500 linhas de dados / 2 MB / 50 colunas / 50 obras por linha. `projects` aceita nomes de obras ou IDs UUID separados por `|`; nomes ambíguos exigem ID.
- **Criação e convites**: contas sempre `worker`, ligadas por `external_ref` (nunca por email) e com obras; criação via `AuthService.provisionInvite` e serviço de email atual, com convite enviado ou `url` de fallback (`/auth/set-password?token=...`) e erro seguro. Operação **parcial** (linhas válidas são criadas) e **idempotente** (reenvio não duplica contas/convites; email/`external_ref` já existentes ficam em erro individual; contas existentes nunca são alteradas). Auditoria `import.workers` por lote (`entity_type=import`, `batch_id`, contagens, ficheiro sanitizado, duração) + `user.create`/`invite.create` por conta e `email_log` por convite; tokens/URLs nunca em `audit_log` nem logs.
- **API admin**: `POST /api/v1/import/trabalhadores` com chave `admin` (`read` -> `403`, sem chave -> `401`), corpo JSON `{csv, dry_run?, commit?, mode?, mapping?, file_name?}`; `dry_run` é `true` por omissão; `201` quando cria contas, `200` na pré-visualização ou sem criação, `400` validação, `413 PAYLOAD_TOO_LARGE`, `501` no modo cloud. A UI usa a rota de sessão `POST /api/hr/import/trabalhadores` e o mesmo serviço (`src/lib/workers-import.ts`).
- **Monitorização e alertas**: página admin/RH `/hr/monitorizacao` (menu **Monitorização**) com estado do transporte, última execução do cron e detalhe, falhas consecutivas, avisos de execuções em falta/agenda inválida, últimos envios falhados (`email_log`, erro sanitizado), contagens das últimas 24 h e alertas recentes. Após 3 execuções agendadas consecutivas com falha (`error`/`partial`), regista `cron.run.scheduled`/`cron.run.alert` em `audit_log` e tenta **um único** email `cron_alert` ao `ADMIN_EMAIL`, apenas com transporte configurado; não repete enquanto o SMTP estiver em baixo nem durante a mesma sequência; um sucesso regista recuperação (`cron.run.scheduled` `success`, `recovered_from`) e fecha a sequência. Sem loops nem migração de schema.
- **Health estendido**: `GET /api/health` mantém os campos e códigos anteriores e, no modo local, acrescenta `checks` (`db`, `email`, `cron`) e `cron` (`enabled`, `last_run_at`, `last_run_status`, `last_run_mode`, `consecutive_failures`, `stale`, `state`). `state` é `ok`/`degraded`/`error`/`skipped`/`disabled`/`running`/`stale`/`unknown`; falhas de cron não devolvem 503 nem tornam o contentor unhealthy; nunca expõe segredos, destinatários, detalhes de erro ou `last_run_detail`. Modo cloud mantém a resposta anterior.
- **Hardening de segurança (revisão v10.12)**: (A1) IP do cliente resolvido por `X-Real-IP` (NPM) ou pelo **último** salto válido de `X-Forwarded-For`, nunca pelo primeiro, em rate limit e auditoria; (M1) guarda de último admin/RH **ativo** (admins/RH desativados não contam) atómica com `pg_advisory_xact_lock` em role/disable/delete, testada com concorrência; (M4) validação server-side de entradas (`start<end`, horas em falta/inválidas, duplicados `(day, shift)`, sobreposição manhã/tarde) com rollback e `calcMinutes` consistente (nunca negativo) em UI/API/cron/MCP; (M6) `logo_url` restrito a `https://` público ou caminho local seguro, rejeitando `http://`, `/\host`, credenciais, IPs/hosts locais e `..`; (M8) MCP `apagar_trabalhador`/lote exigem a mesma `ADMIN_DELETE_PASSWORD` do REST (tempo constante) e o lote devolve erros por item; `criar_obra`/`criar_obras_em_massa` exigem `cliente_id` existente e `editar_obra` não remove o cliente, alinhados com o REST. Detalhe em `docs/LOCAL.md` (secção 17), `docs/API.md` e `docs/MCP.md`.
- **Sem migração e sem alterações externas**: a v10.12 não altera o schema nem variáveis de ambiente obrigatórias; o `.env`, DSH, n8n, `eqx_hr`, Paperless e scripts de backup externos não são tocados. Backup/restauro de produção e e2e são executados externamente pelo root, com confirmação (procedimento em `docs/LOCAL.md`, secções 8 e 17). Não foi feito commit, tag, push, build Docker, deploy ou reinício de contentores nesta fase.
- **Testes**: 222 testes (24 ficheiros), incluindo 35 novos unitários (`csv-import`, `import-http`, `security-hardening`) e 26 novos testes de integração em Postgres 16 descartável para importação (quoting/delimitadores/encoding/limites, mapeamento, validação, duplicados, parcial/idempotência, convites `json`/fallback/falha SMTP, auditoria sem tokens, permissões, API v1, rota de sessão/template/página), monitorização, alertas persistentes (SMTP em baixo, recuperação e novo alerta), health, render de `/hr/monitorizacao` e hardening (A1 rate limit/auditoria, M1 admin desativado/concorrência, M4 horas/rollback, M6 `logo_url`, M8 MCP); `npm run typecheck`, `npm run lint`, `npm test`, `npm run build` e smoke HTTP local com BD/servidor temporários.

**Fora do âmbito v10.12:** importação/monitorização/health estendido no modo cloud (mantém `501`/resposta anterior); UI de importação no DSH; atualização de contas existentes por importação; importação de `role` ou associação por email; alertas por SMS/push ou integração com serviços externos; retry automático de emails de alerta com SMTP em baixo; 2FA/permissões multi-RH/Monday/push; backup/e2e externos (root).

### v10.10 (18/12/2026)

- **API REST admin de clientes e obras (lado Ledger para o DSH)**: novos `POST /api/v1/clientes`, `PATCH`/`DELETE /api/v1/clientes/:id`, `POST /api/v1/obras`, `PATCH`/`DELETE /api/v1/obras/:id` no modo local. Exigem chave `admin` (`read` -> `403`, sem chave/inválida -> `401`), respondem `{ok:true, cliente|obra}` / `{ok:true}` e erros `{error, code}`, com `Cache-Control: no-store`, validações e auditoria (`client.create|update|delete`, `project.create|update|delete`, ator `apiKey` nas chamadas por chave). O ramo cloud legado responde `501` a estes endpoints novos e mantém os `GET` anteriores.
- **Regras de validação**: nome de cliente obrigatório (máx. 200) e único sem distinguir maiúsculas/minúsculas nem espaços nas pontas (`409` em duplicado); `logo_url` opcional (URL `http(s)` ou caminho local `/...`, máx. 2048; rejeita `javascript:`, `data:`, `ftp:`, `//host`); obras exigem `name` e `client_id` de cliente existente; `number` (máx. 100) e `location` (máx. 200) opcionais e limpáveis com `null`/`""`; campos desconhecidos ignorados; `PATCH` sem campos reconhecidos devolve `400`.
- **Guardas de eliminação (sem órfãos nem perda de histórico)**: `DELETE /api/v1/clientes/:id` devolve `409` se o cliente tiver obras e nunca as desassocia; `DELETE /api/v1/obras/:id` devolve `409` se houver folhas de serviço (`work_sheets`) ou atribuições (`worker_projects`), sem remover atribuições nem alterar folhas. As mensagens de `409` indicam as contagens e o que remover primeiro.
- **Listagens aditivas**: `GET /api/v1/clientes` passa a devolver `{ok:true, clientes:[...]}` com `updated_at` e `projects_count`; `GET /api/v1/obras` passa a devolver `{ok:true, obras:[...]}` com `updated_at`, `created_at` e `sheets_count`. Parâmetros novos: `q` (pesquisa sem acentos/maiúsculas), `sort`/`order` (`name` por omissão; obras também `number`/`created_at`/`updated_at` e filtro `client_id`); parâmetros inválidos devolvem `400`. Chave `read` pode ler.
- **UI admin**: `/hr/clients` e `/hr/projects` continuam a usar o backend local (auditoria e validação partilhadas); os textos de confirmação de eliminação foram alinhados com as novas guardas e o erro `409` é mostrado ao utilizador. O DSH terá a sua própria UI sobre a API.
- **Sem migração**: a v10.10 não altera o schema; a unicidade de cliente é validada no backend (transação com advisory lock por nome). Em produção não foi executado nenhum deploy, commit, tag ou alteração de contentores nesta fase.
- **Testes**: 161 testes (18 ficheiros), incluindo 7 novos testes de integração em Postgres 16 descartável para CRUD de clientes/obras, permissões `admin`/`read`/sem chave, validações, unicidade, 404/409, guardas de eliminação, listagens com contagens/pesquisa/ordenação, auditoria sem tokens e ramo cloud (`501`); `npm run typecheck`, `npm run lint`, `npm test`, `npm run build` e smoke HTTP local com BD/servidor temporários.

**Fora do âmbito v10.10:** CRUD de clientes/obras no modo cloud (mantém `501` e os `GET` legados); índice único de nome de cliente na base de dados; desassociar uma obra de cliente via API v1; UI de gestão de empresas/obras no DSH; 2FA/permissões multi-RH/Monday/push.

### v10.8 (18/12/2026)

- **Submissão com data própria**: `work_sheets.submitted_at` (`timestamptz`, migração `0004`) é preenchida quando a folha passa a `submitted` (worker e backend), mantém-se em edições de folhas já submetidas e ao validar (`reviewed`) e é limpa se a folha voltar a rascunho; folhas existentes `submitted`/`reviewed` recebem `COALESCE(updated_at, created_at)` no backfill, sem alterar `updated_at`. Exposta no DTO (`submitted_at`) em `listWorkSheets`/`getWorkSheet`.
- **API `/api/v1/folhas` (lado Ledger para o DSH)**: resposta aditiva com `submitted_at`, `updated_at`, `hours` (soma das entradas, minutos/60, 2 casas), `worker` (`id`, `full_name`, `email`, `external_ref`) e `project` (`id`, `name`, `client_id`, `client_name`); `client`, `work_number` e `status` mantêm-se; sem notas, assinaturas nem entradas na lista. Filtros `status`, `week_start`, `since` (ISO; `COALESCE(submitted_at, updated_at, created_at) >= since`), `limit` (por omissão 100, máximo 200) e `offset`; ordenação mais recente primeiro; `status`/`since`/`week_start`/`limit`/`offset` inválidos devolvem `400`; chave `read` pode ler. O ramo cloud legado mantém a resposta anterior.
- **Deep link admin**: página `/hr/folhas/[id]` (admin/RH, leitura apenas) com trabalhador, semana, horas, estado, empresa/obra, entradas (dia, turno, horário, descrição, obra) e link para `/hr/users/<worker_id>`; `404` para folha inexistente ou id inválido; worker é redirecionado para `/worker/dashboard` e sem sessão para `/auth/login`. É o destino do link `https://eqx.duckdns.org/hr/folhas/<sheet_id>` gerado pelo DSH.
- **Migração**: `drizzle/0004_work_sheets_submitted_at.sql` (coluna + backfill). Em produção ainda não aplicada nesta fase; o deploy é feito no fim com confirmação.
- **Testes**: 154 testes (17 ficheiros), incluindo novos testes de integração em Postgres 16 descartável para a migração/backfill 0004, `submitted_at` no backend, contrato/filtros/validações da API e render/404 da página; `npm run typecheck`, `npm run lint`, `npm test`, `npm run build` e smoke HTTP local com BD/servidor temporários.

**Fora do âmbito v10.8:** paridade do modo cloud para os novos campos da API e para a página `/hr/folhas/[id]`; ações de edição/validação novas na página de detalhe (continuam no dashboard e na folha do trabalhador); alterações ao fluxo de submissão do trabalhador (apenas regista `submitted_at`).

### v10.7 (18/12/2026)

- **Estado da conta na API**: `GET /api/v1/trabalhadores` (lista, `?external_ref=` e `/:id`) expõe `onboarded`, `last_login_at`, `invite_status`, `last_invite_at` e `email_verified_at`, mantendo os campos atuais; `last_login_at` é atualizado no login.
- **Sessões**: nova tabela `user_sessions` integrada no JWT/Auth.js (`sid`), com revalidação em cada acesso, logout, expiração e revogação individual/total; sessões antigas são adotadas de forma determinística sem logout em massa. Painel em `/hr/users/[id]` (cartão **Sessões**). Password/email/role/desativar continuam a invalidar sessões via `token_version`.
- **Verificação de email**: `users.email_verified_at` (contas existentes marcadas como verificadas na migração), tokens de uso único com hash/expiração (24 h), página `/auth/verify-email`, envio em novos registos/alteração de email/trabalhador e fallback de link no admin. O login não é bloqueado por email não verificado; o estado é visível no admin e em `/worker/settings`.
- **Auditoria**: tabela `audit_log`, helper central com sanitização de detalhes, página `/hr/auditoria` (admin/RH, filtros por ação/ator/data e paginação, leitura apenas), retenção recomendada de 365 dias e script manual de limpeza.
- **Eliminação de conta na UI**: botão no detalhe do utilizador com confirmação por `ADMIN_DELETE_PASSWORD`, guardas de último admin/RH e de contas com folhas/obras (bloqueia com `409` e indica desativar); alternativa **Desativar conta**; API existente mantida e auditada.
- **Política de password**: 10 a 128 caracteres e pelo menos 3 de 4 tipos, aplicada em criação, set-password, reset, alteração, `create-admin` e `seed`; mensagens claras; contas existentes não são invalidadas.
- **Registo de emails e Reply-To**: tabela `email_log` gravada pelo serviço de email (convites, resets, verificação, notificações, cron e personalizados), página `/hr/emails/log` com filtros; `EMAIL_REPLY_TO` em config/Compose/`.env.example` aplicado a todos os emails; suporte a `rh@eqx.pt` no From apenas com SMTP autenticado de `mail.eqx.pt` (sem inventar credenciais; Gmail mantém From + Reply-To).
- **Migração**: `drizzle/0003_account_security_audit_email.sql` (4 tabelas novas + `users.email_verified_at` + backfill). Em produção ainda não aplicada nesta fase; o deploy é feito no fim com confirmação.
- **Testes**: 147 testes (16 ficheiros), incluindo novos testes de integração em Postgres 16 descartável para sessões, callbacks JWT, verificação de email, política de password, estado da conta, eliminação, auditoria, email log, SMTP local e migração/backfill; `npm run typecheck`, `npm run lint`, `npm test` e `npm run build` passam; smoke HTTP local com servidor e BD temporários.

**Fora do âmbito v10.7:** 2FA/TOTP/passkeys, SSO e permissões multi-RH (DSH #7).

### v10.6 (18/12/2026)

- Modo local completo (Docker Compose, Postgres próprio, Auth local, storage local, cron) com marca white-label e documentação para instalação self-hosted.
- API de administração de colaboradores: criar conta/convite, alterar email, desativar/reativar, reenviar convite, reset, link de convite e atribuição de obras; `external_ref` para associação a sistemas externos (por exemplo, DSH/Colaboradores).
- `GET /api/v1/trabalhadores?include=projects` e `GET /api/v1/obras` com cliente; MCP atualizado; 93 testes e smoke HTTP admin.
- Transporte `none` com links de convite/reset para copiar; fallback quando o email falha.
- Emails automáticos com agenda cron configurável no admin (`/hr/settings`): ativar/desativar, exemplos, pré-visualização das próximas execuções, estado do transporte e da última execução; sidecar chama o endpoint a cada minuto e a aplicação decide (fuso `TZ`, dedupe, fallback `CRON_SCHEDULE`, execução manual).
- Sidebar com acentuação PT-PT correta (`Relatórios`, `Notificações`, `Definições`, etc.), no desktop e no menu mobile.
- SMTP Gmail configurado na instalação de 18/12 com app password e remetente Gmail; convite real entregue. `From: rh@eqx.pt` pelo Gmail é bloqueado por DMARC (eqx.pt `p=reject; adkim=s; aspf=s`), por isso o remetente efetivo é o Gmail enquanto não for usado o SMTP autenticado de `mail.eqx.pt` ou ajustado SPF/DKIM/DMARC.
- Backup de produção inclui o dump da base de dados e os dados locais; restauro testado.

### O que falta

- **CRUD de clientes/obras no modo cloud**: o modo local tem a API admin completa; no cloud legado os endpoints administrativos novos respondem `501` e os `GET /api/v1/clientes` e `GET /api/v1/obras` mantêm a resposta antiga, sem `ok`, contagens, pesquisa ou ordenação novas.
- **Unicidade do nome de cliente sem índice único**: validada no backend (transação e advisory lock por nome); duplicados legados não são renomeados e escritas diretas na base de dados podem contornar a regra. Não há migração v10.10.
- **Desassociar obra de cliente via API v1**: `POST`/`PATCH /api/v1/obras` exigem `client_id` de cliente existente; obras sem cliente continuam a poder ser criadas/editadas pela UI/MCP ou existir em dados legados. `PATCH /api/v1/obras/:id` não devolve `409` (não há unicidade de nome/número de obra); `409` aplica-se a nome duplicado de cliente e às guardas de eliminação.
- **Eliminar obra com histórico**: uma obra com folhas de serviço ou atribuições está bloqueada (`409`). Para a apagar é preciso remover as atribuições e eliminar as folhas associadas, o que pode perder histórico; a alternativa é manter a obra.
- **Folhas v10.8 no modo cloud**: `submitted_at`, `hours`, `worker.external_ref` e `project` (com `client_id`/`client_name`) na lista e a página `/hr/folhas/[id]` existem apenas no modo local; o ramo cloud legado mantém a resposta anterior e a página responde 404. Sem validação contra Supabase real.
- **Mapeamento de folhas no DSH**: o DSH liga `worker.external_ref` a `employee.eqx_id`; folhas de trabalhadores sem `external_ref` aparecem sem ficha de colaborador associada. A associação continua a ser feita no admin de colaboradores (nunca por email).
- **`since` nas folhas**: compara com `COALESCE(submitted_at, updated_at, created_at)`; como `submitted_at` é mantida ao validar, uma folha antiga validada agora só é devolvida se a data de submissão estiver dentro da janela pedida.
- **Remetente `rh@eqx.pt`**: o envio pelo Gmail usa o endereço Gmail no `From` por causa do DMARC de eqx.pt; para mostrar `rh@eqx.pt` é preciso SMTP autenticado de `mail.eqx.pt` (password da caixa), "Send through your own mail server" no Gmail, ou ajuste de SPF/DKIM/DMARC. A v10.7 permite `EMAIL_REPLY_TO=rh@eqx.pt` e suporta `EMAIL_FROM` com `rh@eqx.pt` quando `EMAIL_TRANSPORT=smtp` aponta para `mail.eqx.pt`; as credenciais continuam a ser configuradas no `.env`. Ver `GUIA-SMTP-LEDGER.md` na instalação.
- **2FA/TOTP/passkeys e SSO**: fora do âmbito v10.7; ficam para fase posterior.
- **Verificação de email como bloqueio**: v10.7 expõe estado/aviso e reenvio; não bloqueia login nem folhas. Funcionalidades sensíveis podem exigir email verificado numa fase futura.
- **Sincronização Monday**: desenho Monday-first (webhook + reconciliação) documentado; implementação pendente.
- **Testes de browser**: Playwright preparado, mas sem execução e2e num browser real no servidor.
- **Modo cloud**: preservado e compilado, sem validação contra Supabase real.
- **Múltiplas réplicas**: rate limit em memória (incluindo o contador por chave API admin); usar Redis/proxy se houver mais de uma instância.
- **Eliminar conta no DSH**: a interface de Colaboradores do DSH usa desativar/reativar; no Ledger, `/hr/users/[id]` já permite eliminar (com `ADMIN_DELETE_PASSWORD` e guardas para contas com folhas/obras) ou desativar.
- **Importação CSV e monitorização no modo cloud**: a importação, a página `/hr/monitorizacao` e os campos `checks`/`cron` do health só existem no modo local; o cloud mantém `501` e a resposta anterior do health.
- **Importação CSV (limites operacionais)**: as linhas são processadas sequencialmente (uma conta e um convite por linha, com envio síncrono), pelo que lotes grandes podem demorar; a importação não atualiza contas existentes nem associa contas por email; contas existentes e duplicados ficam em erro individual. O e2e/backup de produção é externo e não foi executado por esta fase.
- **Convites assíncronos (v10.13, limites)**: a entrega em segundo plano é best-effort numa fila em processo (não sobrevive a um reinício do contentor). Se o processo terminar antes do envio, o `email_log` fica `pending` e o convite pode ser reenviado (`resend-invite`) ou obtido por `invite-link`; o URL/token nunca é guardado em `email_log`. O envio é sequencial (uma ligação SMTP de cada vez) e só o `POST /api/v1/trabalhadores` é não bloqueante; `resend-invite`, `reset-password`, `verify-email` e a importação CSV continuam a enviar de forma síncrona. Retries após timeout devolvem `409` (não há `Idempotency-Key`); o DSH deve usar a chave `admin` e aceitar `invite.pending`.
- **Retenção (v10.13, limites)**: a execução automática é feita no cron do sidecar (uma vez por dia, deduplicada por `retention.prune` em `audit_log`); se o sidecar estiver parado não corre. Os valores (365/365/30/30 dias) não são configuráveis por ambiente nesta fase; a limpeza manual usa `scripts/prune-audit-log.mjs` com `--all --confirm`. A retenção de `audit_log`/`email_log` pode remover registos necessários a investigação posterior a 365 dias; faça backup antes de limpezas manuais.
- **Alertas de cron**: um único email por sequência de 3 falhas agendadas consecutivas, apenas com transporte configurado; com o SMTP em baixo o alerta fica registado em `audit_log`/`email_log` (falha) e não é repetido. O `state` do cron no `/api/health` é informativo e não altera o estado do contentor.
- **Hardening v10.12**: A1/M6 aplicam-se ao modo local (o cloud legado mantém a resolução de IP/validação antigas); M1/M4 aplicam-se ao backend local (o cloud não tem guardas equivalentes); M8 aplica-se ao MCP local. Entradas legadas com horários inválidos/sobrepostos passam a ser rejeitadas quando a folha for atualizada (corrigir/remover a entrada). A confiança no `X-Real-IP`/`X-Forwarded-For` depende do proxy (NPM): a porta da app não deve estar exposta diretamente, sob pena de falsificação de IP. O limite de 3 falhas/1 alerta e a validação de entradas são deliberadamente simples; não há migração de dados legados.

---

## Contribuir

1. Abra uma issue ou descreva a alteração.
2. Crie um branch e implemente a alteração.
3. Garanta que `npm run build` e `npm test` passam.
4. Abra um pull request.

---

## Licença

© Ledger. Todos os direitos reservados, salvo indicação em contrário.
