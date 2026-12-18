<p align="center">
  <img src="public/ledger-logo.svg" alt="Ledger" width="360" />
</p>

# Ledger

Plataforma de gestão de folhas de serviço semanais, preparada para instalação **self-hosted**. O trabalhador preenche as horas e os trabalhos no telemóvel em minutos; o RH consulta, valida, gera documentos e exporta tudo.

A aplicação é genérica e **white-label**: a marca (nome, logótipo, favicon e cores) é definida por variáveis de ambiente e ficheiros em `public/`. O repositório é entregue com a marca neutra **Ledger**, sem referências a empresas, domínios ou serviços externos.

**Versão atual:** v10.6 (18/12/2026). Ver a secção [Versão e estado](#versão-e-estado) para o que mudou e o que falta.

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
| Ações em massa | Atribuir obra, eliminar e enviar emails |
| Convites de acesso | Códigos com prazo, permissões e obras associadas |
| Validação em massa | Validar várias folhas de uma vez |
| Obras e clientes | CRUD completo |
| Emails | Templates, envio em massa e lembretes |
| Emails automáticos | Agenda cron configurável, ativar/desativar, pré-visualização, estado do transporte e última execução em `/hr/settings` |
| API Keys | Chaves para API REST e MCP |

### Integração (API + MCP)

| Funcionalidade | Descrição |
|---|---|
| API REST | `/api/v1` para trabalhadores, folhas, clientes, obras e validação |
| Administração de colaboradores | `POST`/`PATCH`/`DELETE /api/v1/trabalhadores`, `resend-invite`, `reset-password`, `invite-link`, `obras`; chave `admin` |
| Contas e obras | Criar conta (email pode ser diferente do email de RH), alterar email, desativar/reativar, reenviar convite, reset, atribuir obras; `external_ref` único para ligar a sistemas externos |
| Leitura de obras | `GET /api/v1/trabalhadores?include=projects` e `GET /api/v1/obras` com `client_id`/`client_name` |
| Servidor MCP | `/api/mcp` com ferramentas tipadas para clientes MCP |
| API keys | Hash SHA-256, revogáveis e com permissões por role |
| Rate limiting | 60 pedidos por minuto por IP |

### Email, convites e fallback

| Transporte | Comportamento |
|---|---|
| `smtp` / `gmail` | Envia convites e resets; `smtp` usa `SMTP_*` e `gmail` usa `GMAIL_USER`/`GMAIL_APP_PASSWORD` |
| `json` | Regista o email em vez de o enviar (útil em desenvolvimento/testes) |
| `none` | Não envia; as respostas admin devolvem `invite.url`/`url` para o RH copiar o link |

Com `smtp`/`gmail`, uma falha de envio não perde a conta: a resposta inclui o link de fallback. O Gmail exige uma **app password** (ou OAuth), não a password normal da conta.

Os emails automáticos (notificações de submissão, lembretes de domingo/sexta e resumos semanais) seguem a agenda definida em `/hr/settings`, no fuso `TZ` (por omissão `Europe/Lisbon`). O sidecar chama o endpoint a cada minuto e a aplicação decide se é hora; ativar/desativar ou mudar a agenda não exige reiniciar o cron. Sem `EMAIL_TRANSPORT` configurado (ou com `none`), os envios automáticos ficam `skipped` e a UI mostra um aviso claro. Convites, reenvios e reposições de password manuais continuam independentes da agenda.

### White-label

| Funcionalidade | Descrição |
|---|---|
| Cores configuráveis | Variáveis `NEXT_PUBLIC_BRAND_*` e `NEXT_PUBLIC_EMAIL_*` |
| Nome configurável | `NEXT_PUBLIC_APP_NAME` e `NEXT_PUBLIC_APP_SHORT_NAME` |
| Logótipo e favicon | `NEXT_PUBLIC_LOGO_URL` e `NEXT_PUBLIC_FAVICON_URL` |
| Assets neutros | `public/ledger-logo.svg` e `public/ledger-favicon.svg` por omissão |

Ver a secção de marca em [`docs/LOCAL.md`](docs/LOCAL.md).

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
Dockerfile                         # Imagem de producao da app (multi-stage)
docs/
├── LOCAL.md                       # Instalacao self-hosted
├── API.md                         # Referencia da API REST
└── MCP.md                         # Servidor MCP
```

---

## Segurança

- Nenhum segredo faz parte do repositório; `.env*` está no `.gitignore`, com exceção dos exemplos `.env.local.example` e `deploy/local/.env.example`.
- O Postgres não é exposto fora da rede dos contentores; a app corre com utilizador não-root.
- Gere `AUTH_SECRET`, `CRON_SECRET` e `POSTGRES_PASSWORD` antes do primeiro arranque.
- Para exposição na Internet, coloque um reverse proxy com TLS (por exemplo Caddy, Nginx ou Traefik) à frente da porta da app e defina `APP_BIND=127.0.0.1`.
- Guarde backups fora do servidor e proteja `deploy/local/.env`.

---

## Versão e estado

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

- **Remetente `rh@eqx.pt`**: o envio pelo Gmail usa o endereço Gmail no `From` por causa do DMARC de eqx.pt; para mostrar `rh@eqx.pt` é preciso SMTP autenticado de `mail.eqx.pt` (password da caixa), "Send through your own mail server" no Gmail, ou ajuste de SPF/DKIM/DMARC. Ver `GUIA-SMTP-LEDGER.md` na instalação.
- **Sincronização Monday**: desenho Monday-first (webhook + reconciliação) documentado; implementação pendente.
- **Testes de browser**: Playwright preparado, mas sem execução e2e num browser real no servidor.
- **Modo cloud**: preservado e compilado, sem validação contra Supabase real.
- **Múltiplas réplicas**: rate limit em memória; usar Redis/proxy se houver mais de uma instância.
- **Eliminar conta no DSH**: a API admin tem `DELETE` com `ADMIN_DELETE_PASSWORD`; a interface de Colaboradores usa desativar/reativar.

---

## Contribuir

1. Abra uma issue ou descreva a alteração.
2. Crie um branch e implemente a alteração.
3. Garanta que `npm run build` e `npm test` passam.
4. Abra um pull request.

---

## Licença

© Ledger. Todos os direitos reservados, salvo indicação em contrário.
