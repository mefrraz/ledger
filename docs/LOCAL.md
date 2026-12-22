# Instalação self-hosted do Ledger (Docker Compose)

Este guia descreve o método oficial de instalação do Ledger numa máquina ou servidor próprio, com Docker Compose. A instalação é autónoma: não usa Supabase, Vercel, n8n nem qualquer serviço cloud obrigatório.

O que fica a correr:

| Serviço | Imagem | Função | Dados |
|---|---|---|---|
| `db` | `postgres:16-alpine` | Base de dados PostgreSQL 16 | `deploy/local/data/postgres` |
| `app` | imagem local `ledger-local` (Node 20) | Aplicação Next.js, API REST, MCP e healthcheck | `deploy/local/data/storage` |
| `cron` | imagem local `ledger-local-cron` (Alpine) | Chamada a cada minuto a `/api/cron/notify-emails` (a agenda é decidida pela app) | nenhum (efémero) |

```
Browser / API / cliente MCP
        |
        v
   app :3000  --->  db :5432 (rede interna "ledger", sem porta publica)
        |  \
        |   +------> SMTP (notificacoes, convites, recuperacao de password)
        |
   cron (rede interna) ---> http://app:3000/api/cron/notify-emails (a cada minuto)
        |
   storage local (bind ./data/storage)
```

A aplicação é genérica e white-label. A marca por omissão desta instalação é **EQX Folha de Serviço**; ver a secção 10 (Marca).

---

## 1. Requisitos

- Linux com Docker Engine 24 ou superior e Docker Compose v2.20 ou superior.
- Git, `openssl`, `tar` e `curl` na máquina anfitriã.
- Cerca de 2 GB de RAM para a operação (4 GB recomendados durante o primeiro build) e pelo menos 5 GB de disco livre.
- Espaço em `/home` (ou outro caminho com espaço) para `deploy/local/data` e `deploy/local/backups`. O valor por omissão dos dados fica dentro do repositório, em `deploy/local/data`, que está no `.gitignore`.
- Acesso de saída à Internet para:
  - descarregar imagens e dependências no build;
  - entregar emails no servidor SMTP.
- Porta da aplicação livre (por omissão `3000/tcp`). Opcionalmente, um reverse proxy com TLS para exposição na Internet.
- Nenhum serviço externo é obrigatório: não é necessário Supabase, Vercel, n8n, DSH, base de dados gerida ou armazenamento cloud.

O utilizador que corre o Docker deve ter permissão para usar o socket do Docker (`docker ps` sem `sudo`, ou usar `sudo` nos comandos).

---

## 2. Portas e rede

| Porta | Serviço | Escuta | Notas |
|---|---|---|---|
| `APP_PORT` (3000) | `app` | `${APP_BIND:-0.0.0.0}:${APP_PORT:-3000}` | Única porta publicada por omissão. Acessível na LAN em `http://IP-DO-SERVIDOR:APP_PORT`. |
| `DB_PORT` (5433) | `db` | `127.0.0.1` (apenas se descomentar) | Desativada por omissão. O Postgres NÃO é exposto ao exterior. |
| nenhuma | `cron` | rede interna `ledger` | Só chama a app pelo nome `app:3000`. |

- Na LAN, use `http://IP-DO-SERVIDOR:APP_PORT` (por exemplo `http://192.168.1.50:3000`). Defina `APP_URL` com esse URL para que os links de email e convites fiquem corretos.
- `APP_BIND=127.0.0.1` limita a app ao loopback; é o modo recomendado quando existe um reverse proxy com TLS à frente.
- Para acesso à base de dados a partir do host (desenvolvimento ou diagnóstico), descomente em `deploy/local/docker-compose.yml`:

  ```yaml
  ports:
    - "127.0.0.1:${DB_PORT:-5433}:5432"
  ```

  e defina `DB_PORT=5433` em `deploy/local/.env`. A ligação fica limitada a `127.0.0.1`.
- Nunca publique a porta `5432` em `0.0.0.0`.
- Se existir firewall na máquina, abra apenas a porta da app (ou 80/443 do reverse proxy). Exemplo com `ufw`: `sudo ufw allow 3000/tcp`.

### Healthcheck

Com a stack saudável:

```bash
curl -s http://localhost:3000/api/health
```

Resposta esperada (exemplo, 200):

```json
{
  "status": "ok",
  "backend": "local",
  "db": "ok",
  "email": "configured",
  "emailTransport": "smtp",
  "checks": { "db": "ok", "email": "configured", "cron": "ok" },
  "cron": {
    "enabled": true,
    "last_run_at": "2026-12-18T09:00:00.000Z",
    "last_run_status": "success",
    "last_run_mode": "scheduled",
    "consecutive_failures": 0,
    "stale": false,
    "state": "ok"
  },
  "timestamp": "..."
}
```

- `email` pode ser `configured` ou `disabled`.
- `checks` e `cron` são aditivos (v10.12): `state` pode ser `ok`, `degraded`, `error`, `skipped`, `disabled`, `running`, `stale` ou `unknown` (ver secção 17). Uma falha do cron **não** devolve `503` nem marca o contentor como unhealthy; `503` continua reservado a configuração/BD em falha. Nunca expõe segredos, credenciais, destinatários nem detalhes de erro.
- Se a base de dados falhar, o endpoint devolve `503`.
- O healthcheck do contentor usa `/api/health` e, se a rota não existir (404), tenta `/auth/login` e `/`. Ver a secção 9 (Healthchecks).

---

## 3. Instalação passo a passo

### 3.1 Obter o código

```bash
git clone https://github.com/mefrraz/ledger.git
cd ledger

# Se a versão self-hosted estiver num branch próprio, faça checkout desse branch.
# Neste pacote: git checkout local-selfhost
```

### 3.2 Criar o ficheiro de configuração

```bash
cp deploy/local/.env.example deploy/local/.env
chmod 600 deploy/local/.env

# Gerar segredos (copie cada valor para AUTH_SECRET e CRON_SECRET)
openssl rand -hex 32
openssl rand -hex 32
```

Edite `deploy/local/.env` e preencha, no mínimo:

| Variável | O que colocar |
|---|---|
| `POSTGRES_PASSWORD` | Password longa e única para o utilizador `ledger` da base de dados. |
| `AUTH_SECRET` | Segredo com 32 ou mais caracteres (`openssl rand -hex 32`). Obrigatório. |
| `CRON_SECRET` | Segredo com 32 ou mais caracteres (`openssl rand -hex 32`). Obrigatório para o cron. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` | Dados do servidor SMTP. |
| `EMAIL_FROM` | Remetente dos emails, por exemplo `"EQX Folha de Serviço <no-reply@example.com>"`. |
| `ADMIN_EMAIL` | Email do administrador que recebe notificações. |
| `APP_URL` | URL público da app, por exemplo `http://192.168.1.50:3000` ou `https://ledger.example.com`. |
| `INVITE_CODE` | Código de convite para registo de trabalhadores. Vazio desativa o registo público. |
| `ADMIN_DELETE_PASSWORD` | Password para confirmar eliminação de utilizadores no painel admin. |

Notas:

- Se ainda não tiver SMTP, coloque `EMAIL_TRANSPORT=none` para arrancar sem email. Com `EMAIL_TRANSPORT=smtp` (valor do exemplo), `SMTP_HOST` e `EMAIL_FROM` (ou `SMTP_USER`) são obrigatórios; caso contrário a app recusa arrancar com um erro de configuração explícito.
- `TZ=Europe/Lisbon` define o fuso horário da agenda de emails automáticos, do cron e dos logs.
- `CRON_SCHEDULE="0 9 * * *"` é o fallback da agenda enquanto não existir configuração guardada no admin. A agenda ativa (diária, dias úteis, mensal, etc.) e o ativar/desativar gerem-se em `/hr/settings`, no cartão **Emails automáticos**; alterar aí não exige reiniciar o cron. Alterar `CRON_SCHEDULE` no `.env` só tem efeito enquanto não houver configuração guardada na BD e exige recriar a app.
- O `deploy/local/.env` está no `.gitignore`. Nunca o adicione ao Git.
- **Alternativa:** se preferir guardar o ficheiro na raiz do repositório como `.env`, faça `cp deploy/local/.env.example .env` e use `--env-file .env` em todos os comandos `docker compose` (em vez de `--env-file deploy/local/.env`). O `.env` da raiz também está no `.gitignore`.

### 3.3 Preparar as pastas de dados

```bash
mkdir -p deploy/local/data/postgres deploy/local/data/storage
chmod 700 deploy/local/data
```

- `deploy/local/data/postgres` é o `PGDATA` do Postgres. O contentor oficial ajusta o dono para o utilizador `postgres` no arranque.
- `deploy/local/data/storage` é o storage da app. O contentor da app corre com o utilizador não-root `ledger` (UID `1001`, GID `1001`). Se o seu utilizador do host não for `1001`, ajuste o dono:

  ```bash
  sudo chown -R 1001:1001 deploy/local/data/storage
  ```

- O storage contém dados de negócio e ficheiros enviados. Não o coloque em pastas públicas nem o inclua no Git.
- Para manter os dados noutro disco, substitua os binds em `deploy/local/docker-compose.yml` por caminhos absolutos com espaço (por exemplo `/home/ledger/ledger-data/postgres` e `/home/ledger/ledger-data/storage`).

### 3.4 Construir e arrancar

```bash
COMPOSE="docker compose --env-file deploy/local/.env -f deploy/local/docker-compose.yml"

$COMPOSE up -d --build
$COMPOSE ps
```

- O primeiro build descarrega as imagens base e as dependências npm; pode demorar alguns minutos.
- O entrypoint da app valida `AUTH_SECRET`, resolve `DATABASE_URL` (a partir de `POSTGRES_*`, se não estiver definida), aplica `npm run db:migrate` e só depois inicia `npm start`.
- A imagem base da app é Node 20 Alpine; a app corre como `ledger` (não-root) e expõe `PORT=3000`.
- O `cron` só arranca depois de a app ficar saudável (`depends_on: service_healthy`).

Verificar:

```bash
$COMPOSE ps                   # db, app e cron "healthy"/"running"
$COMPOSE logs -f app          # deve mostrar migracoes e o servidor a ouvir na 3000
curl -s http://localhost:3000/api/health
```

Forma curta equivalente (a partir da pasta `deploy/local`, onde o Compose carrega `.env` automaticamente):

```bash
cd deploy/local
docker compose up -d --build
docker compose ps
```

Para validar a configuração sem arrancar:

```bash
$COMPOSE config > /dev/null
```

### 3.5 Criar o primeiro administrador

Com a stack saudável:

```bash
$COMPOSE run --rm \
  -e ADMIN_EMAIL=admin@example.com \
  -e ADMIN_PASSWORD='uma-password-forte' \
  -e ADMIN_NAME='Administrador' \
  app npm run create-admin
```

- O comando corre o entrypoint (migrações idempotentes) e depois `npm run create-admin`.
- Também aceita argumentos: `... app npm run create-admin -- --email admin@example.com --password 'uma-password-forte' --name 'Administrador'`.
- `ADMIN_ROLE` pode ser `admin` (valor por omissão) ou `hr`.
- É idempotente: se o utilizador já existir, garante o perfil e o role sem duplicar; a password só é reescrita com `ADMIN_RESET_PASSWORD=1` (ou `--reset-password`).
- `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `ADMIN_NAME`, `ADMIN_ROLE` e `ADMIN_RESET_PASSWORD` também podem ser definidos temporariamente em `deploy/local/.env`; remova `ADMIN_PASSWORD` depois de criar o admin.
- Alternativa com o email já definido em `.env`: `$COMPOSE run --rm -e ADMIN_PASSWORD='uma-password-forte' app npm run create-admin`.

Semear dados de demonstração (opcional, apenas em instalações novas ou de teste):

```bash
$COMPOSE run --rm app npm run db:seed
```

O seed local é genérico e não contém dados de pessoas reais. Não o execute sobre uma base de dados de produção com dados reais.

### 3.6 Primeiro acesso

1. Abra `http://localhost:3000` (ou `http://IP-DO-SERVIDOR:APP_PORT`).
2. Inicie sessão com o administrador criado no passo 3.5.
3. Confirme ou altere `INVITE_CODE` e partilhe-o apenas com quem deve registar-se.
4. Crie clientes e obras no painel de RH.
5. Envie um email de teste (use o botão **Executar agora** em `/hr/settings`, cartão **Emails automáticos**, ou `curl -H "Authorization: Bearer $CRON_SECRET" "http://localhost:3000/api/cron/notify-emails?force=1"`) e confirme a receção.
6. Se aplicável, personalize a marca (ver secção 10) e faça rebuild.
7. Agende o backup (ver secção 8).

### 3.7 Exposição na Internet (opcional, recomendado com TLS)

O Compose não inclui reverse proxy nem certificados TLS. Para expor a app fora da LAN:

1. Defina em `deploy/local/.env`:

   ```env
   APP_BIND=127.0.0.1
   APP_URL=https://ledger.example.com
   ```

2. Aplique: `$COMPOSE up -d`.
3. Configure um reverse proxy (Caddy, Nginx, Traefik, etc.) para terminar TLS em `ledger.example.com` e encaminhar para `http://127.0.0.1:3000`.
4. **Cabeçalhos de IP (obrigatório para rate limit/auditoria corretos)**: o proxy deve definir `X-Real-IP` com o IP do cliente e acrescentar o salto a `X-Forwarded-For`. No Nginx Proxy Manager (NPM), o proxy padrão já envia `X-Real-IP` e `X-Forwarded-For`; se usar Nginx diretamente, configure:

   ```nginx
   proxy_set_header X-Real-IP $remote_addr;
   proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
   proxy_set_header X-Forwarded-Proto $scheme;
   ```

   A aplicação usa `X-Real-IP` ou o **último** salto válido de `X-Forwarded-For`; o primeiro valor do `X-Forwarded-For` (controlado pelo cliente) é ignorado. A app **não** deve estar acessível diretamente sem o proxy (com `APP_BIND=127.0.0.1` ou firewall); se estiver, qualquer cliente pode falsificar estes cabeçalhos.
5. Se o proxy estiver noutro contentor/host, garanta que consegue alcançar a porta publicada da app; ajuste `APP_BIND` em conformidade.
6. Não exponha a porta da base de dados.

Mantenha `APP_URL` igual ao URL público (esquema, host e porta) para evitar redirecionamentos de login e links de email errados.

---

## 4. Referência de variáveis

O ficheiro de exemplo é `deploy/local/.env.example` (Compose) e `.env.local.example` (desenvolvimento local / modo cloud). Todos os segredos são lidos do ambiente; nenhum está no repositório.

### Aplicação

| Variável | Obrigatória | Por omissão | Descrição |
|---|---|---|---|
| `APP_PORT` | não | `3000` | Porta publicada no host. |
| `APP_BIND` | não | `0.0.0.0` | Interface onde a porta é publicada (`127.0.0.1` para reverse proxy). |
| `APP_URL` | recomendada | `http://localhost:3000` | URL público para links de email/convites. Também é passado como `NEXT_PUBLIC_APP_URL`. |
| `TZ` | não | `Europe/Lisbon` | Fuso horário da app, base de dados, cron e logs. |
| `DATA_BACKEND` | não | `local` | `local` no Compose. `supabase` apenas no modo cloud opcional. |
| `STORAGE_DIR` | não | `/app/data/storage` | Caminho do storage dentro do contentor; o bind aponta para `deploy/local/data/storage`. |
| `AUTH_SECRET` | sim | nenhum | Segredo de sessões com 32 ou mais caracteres. Gerar com `openssl rand -hex 32`. |
| `PORT` | não | `3000` | Porta interna do Next.js (definida na imagem). |

### Base de dados

| Variável | Obrigatória | Por omissão | Descrição |
|---|---|---|---|
| `POSTGRES_DB` | não | `ledger` | Nome da base de dados. |
| `POSTGRES_USER` | não | `ledger` | Utilizador do Postgres. |
| `POSTGRES_PASSWORD` | sim | nenhum | Password do Postgres. Obrigatória no primeiro arranque. |
| `DB_PORT` | não | `5433` | Porta local opcional (só se descomentar o mapeamento em `docker-compose.yml`). |
| `DATABASE_URL` | não | derivada | Se definida, tem prioridade. Se vazia, o entrypoint constrói `postgresql://$POSTGRES_USER:$POSTGRES_PASSWORD@db:5432/$POSTGRES_DB`. |

### Email e notificações

| Variável | Obrigatória | Por omissão | Descrição |
|---|---|---|---|
| `EMAIL_TRANSPORT` | não | `smtp` no Compose | `smtp`, `gmail`, `json`, `none` ou `auto`. |
| `SMTP_HOST` | sim com `smtp` | nenhum | Servidor SMTP. |
| `SMTP_PORT` | não | `587` | Porta SMTP (587 STARTTLS; 465 TLS implícito). |
| `SMTP_SECURE` | não | `false` | `true` para TLS implícito (tipicamente 465); `false` para STARTTLS (587). |
| `SMTP_USER` | não | nenhum | Utilizador SMTP. |
| `SMTP_PASS` | não | nenhum | Password ou app password SMTP. |
| `EMAIL_FROM` | sim com `smtp` (ou `SMTP_USER`) | nenhum | Remetente exibido, por exemplo `"EQX Folha de Serviço <no-reply@example.com>"`. |
| `EMAIL_REPLY_TO` | não | nenhum | Reply-To aplicado por omissão a todos os emails (ex.: `rh@eqx.pt` ou `"EQX RH <rh@eqx.pt>"`). Validado no arranque. |
| `ADMIN_EMAIL` | recomendada | nenhum | Destinatário das notificações de admin. |
| `ADMIN_DIGEST` | não | `1` no Compose | `1` agrupa as notificações num único email por execução do cron. |
| `CRON_SECRET` | sim | nenhum | Segredo do endpoint de cron; o sidecar envia `Authorization: Bearer $CRON_SECRET`. |
| `CRON_SCHEDULE` | não | `0 9 * * *` | Fallback da agenda cron de 5 campos (minuto hora dia mês dia-semana), no fuso `TZ`, enquanto não existir configuração guardada no admin. Validado no arranque. |
| `CRON_TARGET` | não | `http://app:3000/api/cron/notify-emails` | Endpoint interno chamado pelo sidecar a cada minuto. |

### Convites e administração

| Variável | Obrigatória | Por omissão | Descrição |
|---|---|---|---|
| `INVITE_CODE` | não | vazio | Código para registo de trabalhadores. Vazio desativa o registo público. |
| `ADMIN_DELETE_PASSWORD` | recomendada | vazio | Confirmação de eliminação de utilizadores no painel admin. |
| `ADMIN_PASSWORD` | só `create-admin` | vazio | Password a definir pelo `create-admin`; remover depois. |
| `ADMIN_NAME` | não | vazio | Nome do admin criado. |
| `ADMIN_ROLE` | não | `admin` | `admin` ou `hr`. |
| `ADMIN_RESET_PASSWORD` | não | `0` | `1` força a reescrita da password de um admin existente. |
| `SEED_PASSWORD` | não | vazio | Password opcional para os utilizadores do seed. |

### Marca

| Variável | Por omissão | Descrição |
|---|---|---|
| `NEXT_PUBLIC_APP_NAME` | `EQX Folha de Serviço` | Nome completo da aplicação. |
| `NEXT_PUBLIC_APP_SHORT_NAME` | `EQX` | Nome curto (PWA). |
| `NEXT_PUBLIC_LOGO_URL` | `/brand/eqx-logo.svg` | Logótipo horizontal (asset local). |
| `NEXT_PUBLIC_FAVICON_URL` | `/brand/favicon_eqx.png` | Favicon / ícone PWA. |
| `NEXT_PUBLIC_ICON_192_URL` | `/brand/icon-192.png` | Ícone PWA 192x192. |
| `NEXT_PUBLIC_ICON_512_URL` | `/brand/icon-512.png` | Ícone PWA 512x512. |
| `NEXT_PUBLIC_BRAND_PRIMARY` | `#F1C411` | Cor primária. |
| `NEXT_PUBLIC_BRAND_DARK` | `#1a1a1a` | Cor escura. |
| `NEXT_PUBLIC_BRAND_SOFT` | `#54595F` | Texto secundário. |
| `NEXT_PUBLIC_BRAND_MUTED` | `#7A7A7A` | Texto discreto. |
| `NEXT_PUBLIC_BRAND_LIGHT` | `#CFCFCF` | Linhas e bordas. |
| `NEXT_PUBLIC_BRAND_PAGE` | `#F7F7F7` | Fundo de página. |
| `NEXT_PUBLIC_BRAND_SUCCESS` | `#61CE70` | Sucesso. |
| `NEXT_PUBLIC_BRAND_OLIVE` | `#98C03E` | Acento secundário. |
| `NEXT_PUBLIC_EMAIL_ACCENT` | cor primária | Acento dos emails. |
| `NEXT_PUBLIC_EMAIL_BUTTON_TEXT` | `#1a1a1a` | Texto do botão dos emails. |

As variáveis `NEXT_PUBLIC_*` são embutidas no build do Next.js. Alterá-las exige rebuild da imagem (`$COMPOSE up -d --build`). Ver secção 10.

### Backup

| Variável | Obrigatória | Por omissão | Descrição |
|---|---|---|---|
| `BACKUP_RETENTION_DAYS` | não | `14` | Dias de retenção dos backups em `deploy/local/backups`. |

---

## 5. Operação do dia a dia

```bash
COMPOSE="docker compose --env-file deploy/local/.env -f deploy/local/docker-compose.yml"

# Estado
$COMPOSE ps

# Logs (app, db, cron)
$COMPOSE logs -f app
$COMPOSE logs -f cron
$COMPOSE logs --tail=200 db

# Reiniciar um servico
$COMPOSE restart app

# Parar tudo (os dados em deploy/local/data mantem-se)
$COMPOSE down

# Voltar a arrancar
$COMPOSE up -d

# Shell dentro da app (diagnostico)
$COMPOSE exec app sh

# Validar configuracao e variaveis
$COMPOSE config > /dev/null
```

- `$COMPOSE down` não apaga `deploy/local/data` nem `deploy/local/backups`.
- Apagar `deploy/local/data` (ou `deploy/local/data/postgres`) elimina a base de dados. Faca backup antes.
- Não use `docker compose down -v` esperando apagar dados: os dados estão em binds, não em volumes nomeados; apagar os binds é uma operação manual e destrutiva.
- Após atualizações, remova imagens antigas com `docker image prune` (não use `--volumes`).

### Atualizar (upgrade)

1. Faça um backup: `./deploy/local/backup.sh`.
2. Obtenha a nova versão:

   ```bash
   git fetch --tags
   git pull
   # ou: git checkout <tag-ou-commit>
   ```

3. Reveja alterações em `deploy/local/.env.example` e no `docker-compose.yml`; acrescente ao seu `.env` as variáveis novas, se existirem.

   Na v10.7, a variável nova é `EMAIL_REPLY_TO` (opcional; ex.: `rh@eqx.pt`). O `.env` de produção não é alterado automaticamente: acrescente-a quando quiser Reply-To nos emails. Para mostrar `rh@eqx.pt` no `From` é preciso SMTP autenticado de `mail.eqx.pt` (`SMTP_HOST=mail.eqx.pt`, `SMTP_USER`/`SMTP_PASS` da caixa e `EMAIL_FROM` com `rh@eqx.pt`); com Gmail, mantenha o From Gmail e use `EMAIL_REPLY_TO`.
   A v10.8 não introduz variáveis de ambiente novas.
4. Reconstrua e aplique:

   ```bash
   $COMPOSE up -d --build
   $COMPOSE ps
   $COMPOSE logs -f app
   ```

   As migrações (`npm run db:migrate`) são aplicadas automaticamente pelo entrypoint antes de `npm start`.

   A migração `0003_account_security_audit_email.sql` cria `user_sessions`, `email_verification_tokens`, `audit_log`, `email_log` e `users.email_verified_at`, e marca as contas existentes como verificadas (grandfathering). As sessões existentes (JWTs sem `sid`) continuam válidas e são adotadas automaticamente; ver a secção 14. **v10.13:** o backfill de `email_verified_at` suspende o trigger `users_updated_at` para não alterar `users.updated_at` em instalações novas; instalações já migradas com a versão anterior da `0003` não são alteradas (a migração não volta a correr) e mantêm o `updated_at` que receberam nessa altura. **v10.13:** a migração `0005_email_log_pending_status.sql` alarga `email_log_status_check` para aceitar `pending` (estado do convite assíncrono); não altera dados existentes.

   A migração `0004_work_sheets_submitted_at.sql` adiciona `work_sheets.submitted_at` e preenche as folhas já `submitted`/`reviewed` com `COALESCE(updated_at, created_at)` (o `updated_at` das linhas existentes não muda). Ver a secção 15.

5. Confirme `/api/health`, o login e um fluxo principal (folha, validação, email).
6. Se algo falhar, volte ao commit/tag anterior, reconstrua (`$COMPOSE up -d --build`) e, se a base de dados tiver sido migrada de forma incompatível, restaure o backup.

### Rollback

```bash
git checkout <commit-ou-tag-anterior>
$COMPOSE up -d --build
```

Se as migrações da versão nova já tiverem alterado o esquema, restaure o backup da base de dados com `deploy/local/restore.sh` (ver secção 8).

---

## 6. Scripts e comandos da app

| Script | Comando no contentor | Descrição |
|---|---|---|
| `db:migrate` | `$COMPOSE run --rm app npm run db:migrate` | Aplica as migrações Drizzle. Executado automaticamente no arranque. |
| `db:seed` | `$COMPOSE run --rm app npm run db:seed` | Semeia dados genéricos de demonstração. |
| `create-admin` | `$COMPOSE run --rm -e ADMIN_PASSWORD='...' app npm run create-admin` | Cria ou atualiza um administrador. |
| `db:generate` | `npm run db:generate` (desenvolvimento) | Gera novas migrações Drizzle a partir do schema. Não é necessário em produção. |
| `build` | executado no build da imagem | `next build`. |
| `start` | executado pelo contentor | `next start` na porta 3000. |

O entrypoint (`deploy/local/entrypoint.sh`) valida `AUTH_SECRET` e `DATABASE_URL`, verifica a escrita em `STORAGE_DIR`, aplica `db:migrate` com até 10 tentativas e inicia `npm start`.

---

## 7. Cron e emails

### Cron sidecar

O serviço `cron` é uma imagem Alpine mínima com `crond` e `curl`. No arranque:

1. valida `CRON_SECRET`;
2. configura o fuso `TZ` (por omissão `Europe/Lisbon`);
3. agenda uma chamada a cada minuto (`* * * * *`);
4. chama `GET http://app:3000/api/cron/notify-emails` com `Authorization: Bearer $CRON_SECRET`;
5. escreve a saída nos logs do contentor (`docker compose logs -f cron`).

A aplicação decide se é hora de enviar. A cada chamada, o endpoint:

1. autentica `CRON_SECRET` (sem segredo -> 503; segredo errado -> 401);
2. lê as definições de `email_automation_settings` ou, se ainda não existir linha, o fallback `CRON_SCHEDULE` do ambiente (por omissão `0 9 * * *`) com os emails ativos;
3. se `enabled=false`, responde `{ "skipped": true, "reason": "emails automáticos desativados" }` sem enviar;
4. compara o minuto local (fuso `TZ`) com a agenda de 5 campos (suporta `*`, listas, intervalos e passos);
5. se não for devido, responde skipped (`fora da agenda`);
6. se for devido, faz um claim atómico do minuto local (`last_scheduled_slot`) e executa uma única vez; chamadas repetidas no mesmo minuto respondem `já executado neste minuto`;
7. envia notificações por enviar, lembretes e resumos e grava `last_run_at`, `last_run_status` (`success`, `partial`, `error`, `skipped`), `last_run_detail` e `last_run_mode` (`scheduled` ou `manual`);
8. se `EMAIL_TRANSPORT=none` (ou o transporte não estiver configurado), não envia: regista `skipped` e mantém a configuração guardada;
9. em erro (ou com falhas parciais), regista `error`/`partial` e o minuto seguinte do cron tenta de novo (mesmo fora da agenda), até uma execução bem-sucedida.

O sidecar não precisa de restart quando o admin altera a agenda ou ativa/desativa os emails: a decisão é sempre da aplicação.

### Emails automáticos no admin

Em `/hr/settings` (admin/RH) existe o cartão **Emails automáticos** com:

- ativar/desativar os emails automáticos;
- agenda cron de 5 campos (minuto hora dia do mês mês dia da semana), com exemplos: `0 9 * * *` (diário às 09:00), `0 9 * * 1-5` (dias úteis às 09:00) e `0 9 1 * *` (dia 1 de cada mês às 09:00);
- pré-visualização das próximas 5 execuções e descrição em português;
- estado do transporte (`smtp`, `gmail`, `json`, `none`) e aviso quando não envia (por exemplo, `Emails automáticos não serão enviados; configurar SMTP/Gmail.`);
- última execução (data/hora, estado, modo e resumo) e origem da agenda (BD ou fallback do ambiente);
- botão **Guardar** (Server Action autenticada admin/RH, sem segredos) e botão **Executar agora** (execução manual);
- a agenda aplica-se às notificações de submissão, lembretes de domingo/sexta e resumos semanais; convites, reenvios e reposições de password manuais continuam a funcionar independentemente.

Validação no servidor: exatamente 5 campos, minuto 0-59, hora 0-23, dia 1-31, mês 1-12, dia da semana 0-7 (0 e 7 = domingo), sem metacaracteres, até 100 caracteres e pelo menos uma ocorrência futura. O fuso é `TZ` (por omissão `Europe/Lisbon`).

Fallback: enquanto não existir linha em `email_automation_settings`, é usado `CRON_SCHEDULE` do ambiente (ou `0 9 * * *`) com `enabled=true`. A primeira execução agendada ou o primeiro **Guardar** cria a linha; a partir daí a agenda vem da BD e alterações ao `CRON_SCHEDULE` do ambiente deixam de ter efeito. A tabela é criada vazia pela migração `drizzle/0002_email_automation_settings.sql`.

### Execução manual e compatibilidade

- `runCronNow` (Server Action admin/RH) e `GET /api/cron/notify-emails?force=1` (ou `?manual=1`) executam o envio fora da agenda, mesmo com `enabled=false`; nesse caso devolvem um aviso (`warning`) e não alteram a agenda nem o estado ativado/desativado. Registam `last_run_mode=manual` e não ocupam o dedupe do minuto agendado.
- `EmailTrigger` (página de notificações) usa `runCronIfDue`: só executa se o minuto corresponder à agenda e se os emails estiverem ativos.
- `POST` continua aceite com `Authorization: Bearer $CRON_SECRET`; com `ADMIN_DIGEST=1`, o POST em tempo real mantém o comportamento legado de não enviar (o resumo é enviado pelo GET agendado).
- Com `ADMIN_DIGEST=1`, as notificações pendentes são agrupadas num único email por execução.

Testar manualmente:

```bash
# Execução manual imediata (fora da agenda)
curl -fsS -H "Authorization: Bearer $CRON_SECRET" \
  "http://localhost:3000/api/cron/notify-emails?force=1"

# A partir do contentor do cron (usa o segredo embutido no arranque; sem force,
# só executa se o minuto corresponder à agenda)
$COMPOSE exec cron /usr/local/bin/ledger-cron-run
```

Se alterar `CRON_SECRET`, recrie os contentores `app` e `cron`:

```bash
$COMPOSE up -d --force-recreate app cron
```

Alterar a agenda ou ativar/desativar no admin não requer restart nem redeploy. Alterar `CRON_SCHEDULE` no `.env` só tem efeito enquanto não existir configuração guardada na BD e requer recriar a app.

### SMTP

- Preencha `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` e `EMAIL_FROM`.
- Defina `EMAIL_REPLY_TO` (por exemplo `rh@eqx.pt`) para que as respostas aos emails sigam para o endereço de RH. O `Reply-To` é aplicado a todos os emails (convites, resets, verificação, notificações, cron e personalizados); um `replyTo` explícito no envio tem prioridade.
- **Remetente `rh@eqx.pt`**: o `From` vem de `EMAIL_FROM`. Com Gmail, o From tem de ser a conta Gmail (o `eqx.pt` tem DMARC `p=reject`, pelo que `rh@eqx.pt` no From via Gmail é rejeitado); use `EMAIL_REPLY_TO=rh@eqx.pt`. Para `rh@eqx.pt` no From, configure `EMAIL_TRANSPORT=smtp` com as credenciais SMTP autenticadas de `mail.eqx.pt` (`SMTP_HOST=mail.eqx.pt`, `SMTP_USER=rh@eqx.pt`, `SMTP_PASS=...`, `EMAIL_FROM="EQX RH <rh@eqx.pt>"`). O Ledger não inventa nem assume credenciais: sem essas variáveis, mantém o Gmail/Reply-To.
- Exemplos comuns: porta 587 com `SMTP_SECURE=false` (STARTTLS) ou porta 465 com `SMTP_SECURE=true` (TLS implícito).
- Muitos fornecedores exigem uma app password em vez da password da conta.
- Se o envio falhar, consulte `$COMPOSE logs -f app`; o healthcheck indica `email: configured` quando o transporte está configurado.
- Para desativar emails (por exemplo, durante a instalação), use `EMAIL_TRANSPORT=none` e reinicie a app. Os emails automáticos ficam registados como `skipped` sem enviar; a agenda pode continuar guardada em `/hr/settings`.

### Registo de emails (`/hr/emails/log`)

- Todos os envios feitos pelo serviço de email (convites, reenvios, resets, verificação de email, notificações, digest, lembretes de domingo/sexta, resumos semanais e emails personalizados) ficam registados em `email_log`: tipo, destinatário, assunto, estado (`pending`/`sent`/`failed`/`skipped`), erro seguro (sanitizado, sem tokens/URLs), provider (`smtp`/`gmail`/`json`/`none`), `message_id`, ator/contexto e data. O estado `pending` existe desde a v10.13 e é usado pelo convite assíncrono do `POST /api/v1/trabalhadores` (o mesmo registo passa depois a `sent`/`failed`/`skipped`); a página `/hr/emails/log` filtra e mostra `Pendente`.
- O registo nunca guarda tokens, links completos nem segredos; o token em claro só existe no email enviado e no URL de fallback devolvido ao admin.
- Em `/hr/emails` (botão **Registo de emails**) ou diretamente em `/hr/emails/log` (admin/RH) pode filtrar por tipo, estado, destinatário e datas, com paginação; é apenas leitura. O link também está na navegação lateral (**Registo de emails**).
- `email_log` é abrangido pela retenção automática diária de 365 dias (v10.13) e pela limpeza manual (`scripts/prune-audit-log.mjs --all`); ver secção 14 e 18.

### Recuperação de password e convites

- Emails de convite, recuperação de password e notificações usam o transporte configurado.
- O link nos emails usa `APP_URL`; se o domínio/porta estiver errado, os links ficam inválidos. Corrija `APP_URL` e recrie a app (`$COMPOSE up -d`).

---

## 8. Backup e restauro

### O que o backup guarda

`deploy/local/backup.sh` cria, em `deploy/local/backups` (permissões 700):

- `ledger-db-YYYYMMDD-HHMMSS.dump`: `pg_dump` em formato custom, sem owners/ACL, verificado com `pg_restore --list`;
- `ledger-storage-YYYYMMDD-HHMMSS.tar.gz`: arquivo do storage configurado em `STORAGE_DIR`, verificado com `tar -tzf`.

Requisitos: a stack tem de estar a correr (`db` e `app`). O script lê `POSTGRES_USER`, `POSTGRES_DB`, `STORAGE_DIR` e `BACKUP_RETENTION_DAYS` de `deploy/local/.env`.

```bash
./deploy/local/backup.sh
```

A retenção por omissão é de 14 dias (`BACKUP_RETENTION_DAYS`). Os ficheiros mais antigos são removidos. O `.env` (segredos) não entra no arquivo; guarde-o separadamente num gestor de passwords.

### Backup automático (cron do host)

Exemplo de entrada em `crontab -e` (ajuste o caminho do repositório):

```cron
0 3 * * * cd /home/ledger/ledger && ./deploy/local/backup.sh >> deploy/local/backups/backup.log 2>&1
```

- O script carrega `deploy/local/.env`; não precisa de exportar variáveis no crontab.
- Garanta que o utilizador do crontab consegue correr `docker compose` e escrever em `deploy/local/backups`.
- Teste a entrada manualmente antes de confiar nela.
- Copie regularmente os backups para fora do servidor (outro disco, NAS, armazenamento com versionamento) e proteja-os (contêm dados pessoais).

### Restauro

> **Atenção:** o restauro substitui a base de dados e, se indicado, o storage atuais. Faça um backup do estado atual antes de restaurar.

```bash
./deploy/local/restore.sh \
  deploy/local/backups/ledger-db-YYYYMMDD-HHMMSS.dump \
  deploy/local/backups/ledger-storage-YYYYMMDD-HHMMSS.tar.gz
```

O script:

1. pede confirmação (`SIM`); para automação use `FORCE=1`;
2. para `app` e `cron`;
3. recria a base de dados e aplica `pg_restore --exit-on-error`;
4. se fornecido, substitui o conteúdo de `deploy/local/data/storage` pelo arquivo;
5. arranca a stack e deixa as migrações correrem.

Verifique depois:

```bash
$COMPOSE ps
curl -s http://localhost:3000/api/health
$COMPOSE logs -f app
```

Teste o restauro periodicamente numa instalação separada. Um backup que nunca foi restaurado não é um backup validado.

### Restauro manual (referência)

Os comandos seguintes assumem `POSTGRES_USER=ledger` e `POSTGRES_DB=ledger`; ajuste se alterou esses valores.

```bash
$COMPOSE stop app cron
$COMPOSE exec -T db dropdb -U ledger --if-exists --force ledger
$COMPOSE exec -T db createdb -U ledger ledger
$COMPOSE exec -T db pg_restore -U ledger -d ledger --no-owner --no-acl --exit-on-error \
  < deploy/local/backups/ledger-db-YYYYMMDD-HHMMSS.dump

mkdir -p deploy/local/data/storage
find deploy/local/data/storage -mindepth 1 -maxdepth 1 -exec rm -rf {} +
tar -xzf deploy/local/backups/ledger-storage-YYYYMMDD-HHMMSS.tar.gz \
  -C deploy/local/data/storage --no-same-owner

$COMPOSE up -d
```

### Consistência

- O `pg_dump` é consistente com a base de dados no momento da execução.
- O `tar` do storage não é um snapshot atómico com o dump; faça backups em períodos de menor atividade e verifique os ficheiros após o restauro.
- Para dados críticos, agende backups mais frequentes e mantenha cópias off-site.

### Validação de backup/restauro e e2e (v10.12)

O backup/restauro de produção e o e2e são operações externas ao repositório e ficam a cargo de quem faz o deploy (o root), com confirmação do utilizador. Esta secção descreve o procedimento seguro; não altera nem substitui os scripts de backup externos à instalação (por exemplo, `/home/eqx/backup.sh`).

**Antes do deploy v10.12:**

1. Fazer backup da base de dados e do storage (`./deploy/local/backup.sh` ou o processo externo da instalação) e confirmar que os ficheiros foram criados/verificados. A v10.12 **não tem migração de schema**; o deploy é apenas de código/imagem.
2. Validar o restauro numa instalação/BD descartável (nunca por cima da produção sem confirmação): seguir a secção 8 com `deploy/local/restore.sh` ou o restauro manual, usando uma cópia do dump e um storage separado.
3. No restauro de validação, confirmar: `$COMPOSE ps` saudável, `GET /api/health` com `status: ok`/`db: ok`, login admin, contagem de utilizadores/obras, `/hr/monitorizacao` acessível e `audit_log`/`email_log` presentes.
4. Guardar o dump de pré-deploy e a cópia off-site antes de qualquer alteração.

**Depois do deploy (verificação e e2e):**

- Smoke mínimo: `GET /api/health` (200, `db: ok`, `checks.cron` preenchido), login admin/RH, `/hr/users/import` (pré-visualizar um CSV de exemplo em `dry_run`, sem confirmar em produção), `/hr/monitorizacao` e `GET /hr/settings` (transporte/agenda).
- E2E funcional: usar uma instalação temporária/descartável com BD própria (nunca a BD de produção com dados reais) e correr o e2e externo do root/Playwright (`e2e/`, `E2E_BASE_URL`, `E2E_ADMIN_EMAIL`, `E2E_ADMIN_PASSWORD`). O e2e do repositório é legado/externo e pode não cobrir a UI nova; validar manualmente o fluxo de importação (pré-visualizar, confirmar com contas de teste, ver resultado/links de fallback e auditoria) e a monitorização.
- Não executar importações de teste com dados reais nem confirmar convites para pessoas reais em produção; usar a BD descartável e `EMAIL_TRANSPORT=none`/`json` para validar o fallback.
- Se o restauro de produção for necessário, repetir a secção 8 com confirmação explícita e validar `GET /api/health` e os fluxos principais antes de reabrir o acesso.

---

## 9. Healthchecks e monitorização

| Componente | Verificação | Onde |
|---|---|---|
| `db` | `pg_isready -U $POSTGRES_USER -d $POSTGRES_DB` | healthcheck do Compose |
| `app` | `/api/health` (200 esperado; 503 se a BD falhar) | healthcheck do Compose e da imagem |
| `cron` | arranca apenas depois de `app` saudável | `depends_on` + logs |

- `$COMPOSE ps` mostra `healthy` para `db` e `app`. Se `app` estiver `unhealthy`, consulte `$COMPOSE logs app` e o healthcheck manual `curl -v http://localhost:3000/api/health`.
- O healthcheck da app (`deploy/local/healthcheck.mjs`) chama `http://127.0.0.1:3000/api/health`; se a rota não existir (404), tenta `/auth/login` e `/`. Qualquer resposta 5xx ou falha de ligação marca o contentor como não saudável.
- O healthcheck da imagem Docker é o mesmo script (`HEALTHCHECK` no `Dockerfile`); o Compose sobrepõe-no com a mesma verificação.
- Para monitorização externa, use `GET /api/health` (sem autenticação). Não exponha outras rotas internas. O campo `checks.cron`/`cron.state` permite alarmar sem tornar o contentor unhealthy por falha de email/cron (ver secção 17).
- **Monitorização operacional (admin/RH)**: `/hr/monitorizacao` (v10.12) mostra o estado do transporte, a última execução do cron e respetivo detalhe, falhas consecutivas, avisos de execuções em falta, últimos envios falhados (`email_log`), contagens das últimas 24 horas e alertas `cron.run.alert`. Não expõe credenciais SMTP nem tokens.
- O cron não tem healthcheck HTTP; verifique `docker compose ps` (`running`) e os logs.

---

## 10. Marca (white-label)

A instalação é entregue com a marca **EQX Folha de Serviço** (sigla **EQX**) e assets locais em `public/brand/`:

- `public/brand/eqx-logo.svg`: logótipo horizontal animado, usado no login, no layout e nos emails;
- `public/brand/favicon_eqx.png`: favicon 334x334;
- `public/brand/icon-192.png` e `public/brand/icon-512.png`: ícones PWA locais gerados a partir do favicon;
- cores da marca: `#F1C411`, `#1a1a1a`, `#54595F`, `#7A7A7A`, `#CFCFCF`, `#F7F7F7`, `#61CE70`, `#98C03E`.

O `manifest` usa o tema `#F1C411`, fundo `#F7F7F7` e os ícones locais 192x192 e 512x512. O logótipo, o favicon e os ícones são servidos pela própria instalação a partir de caminhos locais `/brand/...`; não são usadas URLs do Supabase nem links externos para logos. Os assets antigos (`ledger-logo.svg`, `ledger-favicon.svg`, `logo.png`, `favicon.png`, `favicon.svg` e `icons/*.svg`) foram removidos de `public/` e ficam no histórico Git.

### Trocar a marca

1. Coloque os seus ficheiros em `public/brand/` (recomendado) ou use URLs HTTPS acessíveis.
2. Edite `deploy/local/.env`:

   ```env
   NEXT_PUBLIC_APP_NAME=A Minha Empresa
   NEXT_PUBLIC_APP_SHORT_NAME=MinhaEmpresa
   NEXT_PUBLIC_LOGO_URL=/brand/minha-empresa-logo.svg
   NEXT_PUBLIC_FAVICON_URL=/brand/minha-empresa-favicon.png
   NEXT_PUBLIC_ICON_192_URL=/brand/minha-empresa-icon-192.png
   NEXT_PUBLIC_ICON_512_URL=/brand/minha-empresa-icon-512.png
   NEXT_PUBLIC_BRAND_PRIMARY="#0055AA"
   # restantes NEXT_PUBLIC_BRAND_* e NEXT_PUBLIC_EMAIL_*
   ```

3. Reconstrua a imagem (as `NEXT_PUBLIC_*` são embutidas no build):

   ```bash
   $COMPOSE up -d --build
   ```

4. Limpe a cache do browser/PWA se o favicon ou o service worker antigos persistirem (recarregar com cache limpa, ou desregistar o service worker nas definições do site).

Notas:

- O nome e o logótipo dos emails usam `NEXT_PUBLIC_APP_NAME` / `NEXT_PUBLIC_LOGO_URL`, com fallback para `${APP_URL}/brand/eqx-logo.svg`.
- O logótipo deve ser legível sobre fundo claro; a cor de acento dos emails é `NEXT_PUBLIC_EMAIL_ACCENT`.
- Não coloque o seu ficheiro `.env` no Git. Se usar um logótipo novo, pode mantê-lo em `public/brand/` (faz parte do repositório) ou servir de um URL externo.
- A marca predefinida é EQX Folha de Serviço: pode usá-la como está ou substituir nome, logótipo, favicon, ícones e cores.
- O logótipo animado é um SVG; alguns clientes de email não animam SVG (mostram o logótipo estático ou bloqueiam imagens). A aplicação web serve o SVG local: o ficheiro original tinha BOM e começava em `<svg>`, e o `next/image` do Next 14 só reconhece SVG com declaração XML; foi adicionada a declaração `<?xml version="1.0" encoding="UTF-8"?>` e removido o BOM, sem alterar cores, animação ou o restante conteúdo. Se o build ou o render falhar noutra instalação, usar uma versão estática local equivalente e documentar a alteração.
- No deploy desta instalação, o `.env` de produção tem de passar a usar os caminhos `/brand/...` (nome, sigla, logótipo, favicon e ícones) e a imagem tem de ser reconstruída. O antigo bind `deploy/local/data/branding` deixou de ser usado pelo Compose; pode ser arquivado depois de confirmar o novo logótipo.

---

## 11. Modo cloud opcional (legado)

A instalação self-hosted é o método recomendado. O modo cloud com Supabase e Vercel continua disponível para quem já tenha essa infraestrutura:

- Defina `DATA_BACKEND=supabase` e as variáveis `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (ver bloco comentado em `.env.local.example`).
- O deploy pode ser feito em Vercel ou noutro host Node; o cron pode ser chamado por um agendador externo (Vercel Cron, cron-job.org, etc.) com `Authorization: Bearer $CRON_SECRET`.
- O Compose em `deploy/local` é apenas para o modo local (`DATA_BACKEND=local`).
- No modo cloud, o transporte Gmail (`EMAIL_TRANSPORT=gmail`, `GMAIL_USER`, `GMAIL_APP_PASSWORD`) e as migrações em `supabase/` continuam disponíveis como referência.
- O modo cloud não é necessário para instalar, testar ou operar o Ledger localmente.

---

## 12. Segurança

- Gere segredos fortes (`openssl rand -hex 32`) para `AUTH_SECRET`, `CRON_SECRET` e `POSTGRES_PASSWORD`. Nunca use os placeholders do exemplo em produção.
- `deploy/local/.env` tem permissões `600` e está no `.gitignore`. Não partilhe o ficheiro nem o inclua em backups públicos.
- O Postgres não publica portas; só a app é exposta. Se descomentar `DB_PORT`, fica limitado a `127.0.0.1`.
- A app corre com utilizador não-root (`ledger`, UID 1001) e sem capacidades adicionais.
- Exponha a app na Internet apenas atrás de um reverse proxy com TLS; defina `APP_BIND=127.0.0.1` e `APP_URL=https://...`.
- Proteja o endpoint de cron com `CRON_SECRET`; rode o segredo periodicamente (`CRON_SECRET` na app e no cron, recriando ambos).
- Use uma app password SMTP e uma password de administrador distinta; ative `ADMIN_DELETE_PASSWORD` para eliminações.
- Os backups contêm dados pessoais: guarde-os cifrados, com acesso restrito e cópia off-site.
- O `.dockerignore` impede que `.env`, `data/`, backups e chaves entrem no contexto de build. A imagem não contém segredos.
- Não passe segredos como build args; apenas as variáveis públicas de marca (`NEXT_PUBLIC_*`) são embutidas no build.

---

## 13. Resolução de problemas

### O `docker compose config` ou o arranque falha por variáveis em falta

- Confirme que criou `deploy/local/.env` a partir de `deploy/local/.env.example` e que usa `--env-file deploy/local/.env` ou está na pasta `deploy/local`.
- Se guardou o ficheiro na raiz como `.env`, use `--env-file .env`.
- `AUTH_SECRET` vazio ou com menos de 32 caracteres: a app recusa arrancar com uma mensagem explícita. Gere com `openssl rand -hex 32`.
- `POSTGRES_PASSWORD` vazio: o Postgres não inicializa; defina a password antes do primeiro arranque.

### A app não fica saudável (`unhealthy` / `starting`)

1. `$COMPOSE logs app` e `$COMPOSE logs db`.
2. Confirme `$COMPOSE exec db pg_isready -U ledger -d ledger`.
3. Verifique `AUTH_SECRET`, `DATABASE_URL`/`POSTGRES_*`, permissões do storage e se as migrações correm: `$COMPOSE run --rm app npm run db:migrate`.
4. Confirme `curl -v http://localhost:3000/api/health` e se o contentor está a ouvir na porta 3000.
5. O `cron` pode ficar em espera enquanto a app não estiver saudável; é normal.

### Erro de autenticação na base de dados

- Se a base de dados já foi inicializada com uma password antiga, alterar `POSTGRES_PASSWORD` no `.env` não muda a password do utilizador existente. Opções:
  - repor a password antiga no `.env`; ou
  - alterar a password na base de dados com `ALTER USER`; ou
  - em instalação nova/teste, parar a stack, remover `deploy/local/data/postgres` e arrancar de novo (destrutivo).
- Evite chegar a este caso: defina `POSTGRES_PASSWORD` antes do primeiro `up`.

### Erro de permissões no storage

Sintoma: `sem permissao de escrita em /app/data/storage` ou erros ao guardar anexos.

```bash
sudo chown -R 1001:1001 deploy/local/data/storage
$COMPOSE up -d --force-recreate app
```

O contentor da app corre com UID 1001. Verifique também que o disco não está cheio (`df -h`).

### A porta 3000 já está ocupada

Altere `APP_PORT` em `deploy/local/.env` (por exemplo `APP_PORT=3001`), atualize `APP_URL` se necessário e aplique `$COMPOSE up -d`. Confirme com `ss -ltnp | grep 3000`.

### O build falha

- Verifique a ligação à Internet e o espaço em disco (`docker system df`, `df -h`).
- Tente sem cache: `$COMPOSE build --no-cache app`.
- Confirme que `package.json` e `package-lock.json` estão em sincronia (o Dockerfile usa `npm ci`).
- Se o erro for de uma dependência nativa (por exemplo `@node-rs/argon2`), confirme que está a usar a imagem `node:20-alpine` com `libc6-compat` (já incluída no Dockerfile) e que o build descarrega o binário musl correto. Se necessário, use uma base `node:20-bookworm-slim` compatível com glibc.
- Erros de `drizzle/` ou `scripts/` em falta indicam que o branch não tem a parte local completa; confirme o checkout.

### Falha nas migrações

- `$COMPOSE logs app` mostra o erro; confirme `DATABASE_URL`/`POSTGRES_*` e que `db` está `healthy`.
- Aplique manualmente: `$COMPOSE run --rm app npm run db:migrate`.
- Se a base de dados estiver num estado inconsistente após uma migração interrompida, restaure o backup anterior.

### `create-admin` falha

- Confirme que a stack está saudável e migrada; o comando deve ser `$COMPOSE run --rm -e ADMIN_EMAIL=... -e ADMIN_PASSWORD='...' app npm run create-admin`.
- O email tem de ser válido e a password não pode ser vazia.
- Se o utilizador já existir e quiser repor a password: acrescente `-e ADMIN_RESET_PASSWORD=1` (ou `--reset-password`).
- Para `ADMIN_ROLE`, use `admin` ou `hr`.

### Emails não chegam

- Confirme `EMAIL_TRANSPORT`, `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` e `EMAIL_FROM`.
- Com `EMAIL_TRANSPORT=smtp`, a app exige `SMTP_HOST` e `EMAIL_FROM`/`SMTP_USER`; se faltarem, o arranque falha com erro de configuração.
- Em `/hr/settings`, cartão **Emails automáticos**, confirme o estado do transporte (um aviso indica se os emails não serão enviados), se os emails estão ativos, a agenda e a última execução. Com `EMAIL_TRANSPORT=none`, os envios ficam `skipped`.
- Teste a partir do host para o servidor SMTP (porta 587/465) e verifique firewall/credenciais.
- Veja `$COMPOSE logs -f app` e `$COMPOSE logs -f cron`.
- Temporariamente, use `EMAIL_TRANSPORT=none` para isolar problemas de email do resto da app.

### O cron não envia notificações

- Confirme `CRON_SECRET` igual no `.env` e que recriou `app` e `cron` após o alterar: `$COMPOSE up -d --force-recreate app cron`.
- Em `/hr/settings`, cartão **Emails automáticos**, confirme se os emails estão ativos, a agenda (`* * * * *` corre todos os minutos; `0 9 * * *` só às 09:00 no fuso `TZ`), o estado do transporte e a última execução (`last_run_status`, `last_run_detail`).
- Teste uma execução manual (secção 7): `GET /api/cron/notify-emails?force=1` com `Authorization: Bearer $CRON_SECRET`; um 401 indica segredo errado; um 503/500 indica problema na app/BD. O botão **Executar agora** faz o mesmo com sessão admin/RH.
- Verifique `ADMIN_DIGEST`: com `1`, o cron agrupa notificações; um POST em tempo real não envia email em modo digest.
- Confirme `TZ` (a agenda é avaliada nesse fuso; por omissão `Europe/Lisbon`).
- Se a última execução estiver em `error` ou `partial`, o minuto seguinte do cron tenta de novo; veja `$COMPOSE logs -f app` e `$COMPOSE logs -f cron`.
- Se nunca existiu configuração no admin, o fallback é `CRON_SCHEDULE` no serviço `app` (recriar a app após alterar o `.env`).

### Login em loop ou links de email errados

- `APP_URL` tem de corresponder ao URL real (esquema, host e porta). Por exemplo, se acede por `http://192.168.1.50:3000`, não deixe `APP_URL=http://localhost:3000`.
- Atrás de um reverse proxy, use o URL público HTTPS e `APP_BIND=127.0.0.1`.
- Limpe cookies antigos do domínio e repita o login.
- Alterar `AUTH_SECRET` invalida sessões existentes; todos os utilizadores terão de iniciar sessão novamente.

### Branding antigo ou favicon desatualizado

- As `NEXT_PUBLIC_*` são embutidas no build: alterações exigem `$COMPOSE up -d --build`.
- Limpe a cache do browser e, se necessário, desregiste o service worker PWA.
- Confirme que os ficheiros referenciados existem em `public/brand/` e que `NEXT_PUBLIC_LOGO_URL`/`NEXT_PUBLIC_FAVICON_URL`/`NEXT_PUBLIC_ICON_*_URL` estão corretos.

### `docker compose` sem permissão

- Adicione o utilizador ao grupo `docker` ou execute com `sudo`. Em instalações geridas, use o utilizador definido pela equipa de infraestrutura.

---

## 14. Contas, sessões, verificação de email, auditoria e password (v10.7)

Esta secção descreve o comportamento introduzido na v10.7. Nada disto exige 2FA/TOTP/passkeys; SSO fica para fase posterior. Em produção, a migração `0003` só é aplicada no deploy (o root revê e aplica); não foi executada por esta fase.

### Sessões de login

- Tabela `user_sessions`: `id` (UUID; é o `jti` da sessão no JWT), `user_id`, `created_at`, `last_seen`, `expires_at`, `ip`/`user_agent` opcionais e `revoked_at`. Retenção alinhada com o cookie (7 dias).
- Cada login bem-sucedido cria uma sessão e regista `users.last_login_at`; o JWT inclui `sid` (id da sessão) e o callback `jwt` revalida em cada acesso: utilizador ativo, `token_version` atual, sessão existente, pertencente ao utilizador, não revogada e não expirada. Sessão revogada, inexistente ou expirada não autentica.
- **Migração sem logout em massa**: JWTs emitidos antes da v10.7 não têm `sid`. Enquanto forem válidos, são aceites e adotados numa linha de `user_sessions` com id determinístico (derivado de `user_id` + `jti` do JWT), pelo que o mesmo cookie reutiliza sempre a mesma sessão, aparece na lista e pode ser revogado. `Terminar todas as sessões` invalida também estes tokens através de `token_version`. Estes JWTs expiram naturalmente no prazo de 7 dias.
- **Logout**: o evento `signOut` do Auth.js revoga a sessão atual (incluindo sessões legadas adotadas) e regista `auth.logout` na auditoria.
- **Invalidação**: alterar password (própria, admin ou reset), alterar email, alterar role, desativar a conta e terminar todas as sessões revogam as linhas ativas e incrementam `users.token_version` (como antes). Eliminar a conta remove as sessões por cascata.
- **Painel**: em `/hr/users/[id]`, o cartão **Sessões** (admin/RH) lista as sessões (criada, último acesso, expira, IP/dispositivo, estado ativa/revogada/expirada) e permite **Revogar** uma sessão ou **Terminar todas as sessões**. `Terminar todas` sobre a própria conta termina também a sessão atual e redireciona para o login. Ações protegidas por sessão admin/RH; chaves API `read` não acedem.
- Rotas e APIs continuam protegidas: middleware redireciona para `/auth/login` sem JWT; Server Components/Route Handlers revalidam a sessão na BD.

### Verificação de email

- `users.email_verified_at` (nullable). A migração `0003` marca as contas existentes como verificadas (`created_at`), para não tratar toda a base como não verificada; contas novas começam a `null`, exceto `create-admin` (bootstrap) e contas verificadas pelos fluxos abaixo.
- Ficam verificadas quando: o utilizador define a password pelo link de convite (`/auth/set-password`), conclui um reset de password (`/auth/reset-password`), ou confirma um link de verificação. Contas criadas por registo com código de convite ficam não verificadas e recebem um email de verificação; contas criadas via `createUser` interno/API admin (que usa convite) seguem o fluxo de convite.
- **Alterar email** (API `PATCH`, painel `/hr/users/[id]`, `/api/update-user` ou definições): marca `email_verified_at=null`, revoga tokens de convite/reset/verificação do email antigo, invalida sessões e emite um link de verificação para o novo email. Se o envio falhar ou o transporte estiver desativo, a resposta/ação devolve `url` de fallback para o admin copiar (visível no cartão **Estado da conta** e no modal de edição).
- Tokens: opacos (32 bytes), guardados apenas em SHA-256 em `email_verification_tokens`, uso único, validade de 24 horas, ligados ao email para o qual foram emitidos (se o email mudar, o token deixa de valer). Emitir um novo token invalida os anteriores. A página pública `/auth/verify-email?token=...` tem o botão **Confirmar email** (o token só é consumido nesse clique, não no carregamento da página); a rota é `POST /api/auth/verify-email`.
- **Política de login**: o login não é bloqueado por email não verificado. O estado fica visível no painel (`/hr/users/[id]`) e na área do trabalhador (`/worker/settings`, com aviso e botão para reenviar o email de verificação). Funcionalidades sensíveis podem passar a exigir email verificado numa fase futura; nesta fase não há bloqueio rígido para não deixar contas sem acesso por problemas de email.
- Fallback admin: botão **Enviar email de verificação** no cartão **Estado da conta** (`/hr/users/[id]`) e endpoint `POST /api/v1/trabalhadores/:id/verify-email`; o próprio trabalhador pode pedir um novo link a partir do aviso em `/worker/settings`. Enviar para conta já verificada devolve `409`.

### Política de password

- Regras (simples, sem 2FA): **10 a 128 caracteres** e pelo menos **3 de 4 tipos** (letras minúsculas, letras maiúsculas, números e símbolos). Mensagens claras e sem revelar a password.
- Aplicada em: criação de conta (`create-user`/API admin), `set-password` (convite), `reset-password`, alteração da própria password (`/api/auth/change-password`, `/worker/settings`, `/hr/settings`), definição de password por admin (`PATCH`/painel), registo com convite e `scripts/create-admin.mjs` (`--reset-password` incluído). O `scripts/seed.mjs` também valida `SEED_PASSWORD` e gera uma password conforme a política.
- **Contas existentes não são invalidadas**: o hash Argon2id atual continua válido; a política só é verificada quando a password é criada ou alterada. A mensagem de erro é apresentada no formulário e na API (`400 PASSWORD_POLICY`).

### Auditoria (`/hr/auditoria`)

- Tabela `audit_log`: `actor_type` (`user`, `apiKey`, `system`, `anonymous`), `actor_id`, `actor_email`, `actor_role`, `actor_label`, `action`, `entity_type`, `entity_id`, `details` (JSON limitado e sanitizado), `ip`, `user_agent`, `created_at`. `actor_id` não tem FK para preservar o histórico após eliminação de contas.
- Helper central `src/lib/audit.ts` (`recordAudit`): nunca lança (falha de auditoria não quebra a operação), redige chaves sensíveis (`password`, `token`, `api_key`, `hash`, etc.), sanitiza tokens em URLs/Bearer e limita strings a 500 caracteres e o JSON a ~6 KB. Nunca guarda passwords nem tokens.
- Eventos registados: login sucesso/falha (incluindo rate limit e conta desativada, quando possível), logout, revogação de sessão/todas as sessões, criar/alterar/desativar/reativar/eliminar utilizador, alteração de email/role, password (própria, admin, pedido de reset, reset concluído, ativação por convite), pedido/confirmação de verificação de email, convites (criação de código, uso, eliminação, criação/reenvio, pedido de reset/invite-link), clientes e obras (criar/alterar/eliminar e atribuições), definições de emails automáticos, execução manual do cron, operações administrativas feitas por API key admin (ator `apiKey` com id/nome da chave), validação de folhas (`sheet.validate`, com `bulk` verdadeiro/falso), eliminação de folhas (`sheet.delete`, com `entries_count`), eliminação de entradas (`entry.delete`) e retenção (`retention.prune`). Os eventos de folhas/entradas registam `worker_id`, semana, estado anterior/seguinte e dados operacionais da entrada, sem assinaturas nem tokens.
- UI: `/hr/auditoria` (admin/RH, leitura apenas), com filtros por ação, ator (email/nome/id), data inicial/final, paginação (25 por página) e detalhe JSON expansível. Ações de clientes/obras/settings/cron/etc. são filtráveis pelo nome da ação.
- **Retenção (v10.13)**: `audit_log` e `email_log` são abrangidos por 365 dias; `user_sessions` expiradas/revogadas e tokens expirados/usados (`password_reset_tokens`, `email_verification_tokens`, `invite_tokens`) por 30 dias de carência. A execução **automática** corre no endpoint de cron do sidecar (`/api/cron/notify-emails`), no máximo uma vez por dia, independentemente da agenda/estado dos emails, e regista `retention.prune` com as contagens; `?force=1` não corre retenção. A limpeza **manual** usa o script abaixo (simulação por omissão; só apaga com `--confirm`):

  ```bash
  # Simular (não apaga)
  $COMPOSE run --rm app node scripts/prune-audit-log.mjs --days 365
  $COMPOSE run --rm app node scripts/prune-audit-log.mjs --all --days 365
  # Apagar audit_log com mais de 365 dias (compatibilidade; só audit_log)
  $COMPOSE run --rm app node scripts/prune-audit-log.mjs --days 365 --confirm
  # Apagar todas as categorias (audit_log, email_log, sessões e tokens)
  $COMPOSE run --rm app node scripts/prune-audit-log.mjs --all --days 365 --confirm
  # Carencias diferentes (por omissao 30 dias)
  $COMPOSE run --rm app node scripts/prune-audit-log.mjs --all --session-grace-days 30 --token-grace-days 30 --confirm
  ```

  `--include-email-log`, `--include-sessions` e `--include-tokens` continuam disponíveis para escolher categorias; `--all` ativa as três. Faça backup antes de limpezas; a operação é irreversível. Nada foi apagado em produção nesta fase (a retenção automática só corre depois do deploy e do próximo ciclo do cron).

### Eliminar conta no painel

- Em `/hr/users/[id]`, o cartão **Estado da conta** inclui **Desativar conta** / **Reativar conta** e a eliminação (**Eliminar utilizador**) com confirmação em dois passos e `ADMIN_DELETE_PASSWORD` (o mesmo contrato da API `DELETE /api/users/[id]` e `DELETE /api/v1/trabalhadores/:id`; `503` se não estiver configurada).
- Guardas: não permite eliminar a própria conta; não permite eliminar o último admin/RH (`409`); **bloqueia** contas com folhas de serviço ou obras atribuídas (`409`, mensagem a indicar **Desativar conta** para preservar o histórico). A UI desativa o botão e explica o motivo; a alternativa de desativação (que invalida sessões) está no mesmo cartão.
- A API existente mantém-se e passa a devolver `409 CONFLICT` para contas com histórico; a documentação em `docs/API.md` foi atualizada. Eliminações e desativações ficam auditadas (`user.delete`, `user.disable`, `user.enable`).

### Registo de emails e Reply-To

- Tabela `email_log` e página `/hr/emails/log` (admin/RH, leitura apenas, filtros por tipo/estado/destinatário/datas, paginação). O serviço de email grava `pending`/`sent`/`failed`/`skipped` em todas as tentativas (convites, resets, verificação, notificações, digest, lembretes, resumos e personalizados), com provider, `message_id`, ator/contexto e erro sanitizado. Nunca guarda tokens nem links completos. O estado `pending` (v10.13) só é usado no convite assíncrono do `POST /api/v1/trabalhadores`; os restantes envios mantêm `sent`/`failed`/`skipped` síncronos.
- `EMAIL_REPLY_TO` (env/Compose/`.env.example`) é aplicado a todos os emails; o `.env` de produção não foi alterado por esta fase. Para `rh@eqx.pt` no From, ver a subsecção **SMTP** acima.

---

## 15. Folhas: data de submissão, API e deep link (v10.8)

Esta secção descreve o comportamento introduzido na v10.8, do lado Ledger. Em produção, a migração `0004` só é aplicada no deploy (o root revê e aplica); não foi executada por esta fase.

### `submitted_at` e migração `0004`

- `work_sheets.submitted_at` (`timestamptz`, nullable) regista a submissão. A migração `0004_work_sheets_submitted_at.sql` adiciona a coluna e faz backfill das folhas existentes com `status` `submitted` ou `reviewed` usando `COALESCE(updated_at, created_at)`; `draft` fica `null`. O trigger de `updated_at` é suspenso durante o backfill para não alterar `updated_at` das linhas existentes. Nenhuma outra tabela é alterada.
- **Submissão**: ao passar a `submitted` (no worker, via `saveWorkSheetWithEntries`, ou no backend/admin), `submitted_at` é preenchida com a hora atual. Se a folha já estava submetida, edições subsequentes mantêm a primeira data; ao validar (`reviewed`) mantém-se. Se uma folha voltar a rascunho, `submitted_at` é limpa e uma nova submissão regista nova data. Folhas criadas já como `submitted` também recebem a data.
- **Validação direta sem submissão**: uma folha `draft` validada diretamente (`validar`/validação em massa) mantém `submitted_at` a `null`; a data efetiva da folha passa a ser `updated_at`.
- O campo é exposto no DTO do backend (`submitted_at`) em `listWorkSheets`/`getWorkSheet` e na API (`GET /api/v1/folhas` e `/:id`).

### API `GET /api/v1/folhas` (contrato DSH)

- Requer API key; a chave `read` pode ler. Parâmetros: `status` (`draft`/`submitted`/`reviewed`), `week_start`, `since` (ISO 8601), `limit` (por omissão 100, máximo 200) e `offset`. Valores inválidos devolvem `400 VALIDATION`.
- Resposta aditiva: `submitted_at`, `updated_at`, `hours` (soma das entradas em minutos/60, 2 casas; `0` sem entradas), `worker` (`id`, `full_name`, `email`, `external_ref`) e `project` (`id`, `name`, `client_id`, `client_name`; `null` sem obra). `client`, `work_number`, `status`, `created_at` e os restantes campos atuais mantêm-se; notas, assinaturas e entradas não são expostas na lista.
- Ordenação: `COALESCE(submitted_at, updated_at, created_at) DESC`. `since` usa a mesma expressão (`>= since`). No DSH, `worker.external_ref` é mapeado para `employee.eqx_id`; folhas sem `external_ref` aparecem sem ficha associada.
- No modo cloud legado a resposta mantém-se a anterior (sem os campos novos); os filtros são validados e `since` usa `updated_at` como aproximação. Detalhe completo em `docs/API.md`.

### Deep link `/hr/folhas/[id]`

- Página de leitura para admin/RH, destino do link `https://eqx.duckdns.org/hr/folhas/<sheet_id>` gerado pelo DSH. Sem sessão redireciona para `/auth/login`; worker é redirecionado para `/worker/dashboard`.
- Mostra trabalhador (nome, email, `external_ref`), semana, horas (formato `Xh Ym` e decimal), estado, empresa/obra e `work_number`, datas de submissão/atualização e a tabela de entradas (dia, turno, horário, descrição, tipo de trabalho e obra), com link para `/hr/users/<worker_id>`.
- Folha inexistente ou id inválido: `404`. Não tem ações novas de edição/validação; essas continuam no dashboard e na folha do trabalhador. No modo cloud legado a página responde `404`.
- A rota é servida pelo mesmo servidor/`APP_URL`; para o DSH, o link deve usar o domínio público configurado (`APP_URL`).

---

## 16. Clientes e obras: API admin (v10.10)

Esta secção descreve o comportamento introduzido na v10.10, do lado Ledger. Não há migração nem variáveis de ambiente novas; o deploy é apenas de código (rebuild da imagem) e é feito no fim com confirmação.

- **Endpoints (modo local)**: `POST /api/v1/clientes`, `PATCH`/`DELETE /api/v1/clientes/:id`, `POST /api/v1/obras`, `PATCH`/`DELETE /api/v1/obras/:id`. Exigem chave `admin` (`read` -> `403`; sem chave/inválida -> `401`); respostas `{ok:true,...}` e erros `{error, code}`, com `Cache-Control: no-store`; tudo auditado em `audit_log` (`client.*`, `project.*`, ator `apiKey` nas chamadas por chave).
- **Validação**: nome de cliente obrigatório e único sem distinguir maiúsculas/minúsculas nem espaços nas pontas (`409`); `logo_url` opcional (URL `http(s)` ou caminho local `/...`, máx. 2048); obras exigem `name` e `client_id` de cliente existente; `number`/`location` opcionais e limpáveis com `null`/`""`.
- **Guardas de eliminação**: cliente com obras (`409`), obra com folhas de serviço ou atribuições (`409`). A API não desassocia obras nem remove atribuições/histórico em silêncio; as mensagens indicam o que remover primeiro.
- **Listagens**: `GET /api/v1/clientes` e `GET /api/v1/obras` mantêm os campos atuais e acrescentam `ok`, `updated_at`, `projects_count`/`sheets_count`, `q` (sem acentos/maiúsculas), `sort`/`order` e, nas obras, `client_id`; parâmetros inválidos -> `400`. A ordenação por omissão mantém-se por nome.
- **UI admin**: `/hr/clients` e `/hr/projects` usam o mesmo backend (auditoria e guardas); os textos de confirmação de eliminação foram atualizados e o erro `409` é mostrado ao utilizador.
- **Modo cloud legado**: os endpoints administrativos novos respondem `501`; `GET /api/v1/clientes` e `GET /api/v1/obras` mantêm a resposta anterior. Detalhe do contrato em `docs/API.md`.

---

## 17. Importação CSV, monitorização e health (v10.12)

Esta secção descreve o comportamento introduzido na v10.12, do lado Ledger. **Não há migração nem variáveis de ambiente novas**; o deploy é apenas de código (rebuild da imagem) e fica para o fim, com confirmação. O DSH, o n8n, o `eqx_hr`, o Paperless e o `.env` de produção não são alterados por esta fase.

### Importação CSV de trabalhadores

- **UI admin/RH**: `/hr/users/import` (menu **Importar CSV** e botão **Importar CSV** em `/hr/users`). Permite descarregar o modelo CSV (`/api/hr/import/trabalhadores/modelo`), escolher um ficheiro, ajustar o mapeamento de colunas, pré-visualizar e confirmar. A rota de sessão é `POST /api/hr/import/trabalhadores` (multipart, campo `file`).
- **Formato**: CSV em UTF-8 (BOM opcional; encoding inválido é rejeitado), separador `,` ou `;` detetado no cabeçalho, aspas duplas RFC 4180 (incluindo aspas escapadas e quebras de linha em campos citados). Limites: **500 linhas de dados**, **2 MB** de CSV e 50 colunas; até 50 obras por linha. Linhas vazias ignoradas.
- **Colunas**: `full_name`, `email`, `external_ref` (obrigatórias) e `projects` (opcional); aliases aceites no cabeçalho (`nome`, `e-mail`, `EQX_ID`, `obras`, etc.). Colunas desconhecidas são ignoradas; `role` não é importável (aviso; todas as contas são `worker`). O mapeamento pode ser alterado na UI (campo -> coluna ou **Ignorar**); a API aceita `mapping` (índice, nome do cabeçalho ou `null`).
- **`projects`**: nomes de obras ou IDs UUID separados por `|` (ex.: `Obra A|Obra B`). Nomes comparados sem acentos/maiúsculas; nomes ambíguos exigem o ID; obras inexistentes são erro; obras repetidas são deduplicadas com aviso.
- **Validação por linha**: nome obrigatório (máx. 200), email válido/normalizado (máx. 320), `external_ref` não vazio (máx. 200), obras existentes, email e `external_ref` únicos no ficheiro **e** na BD (comparação sem distinguir maiúsculas). Duplicados no ficheiro marcam **todas** as linhas envolvidas; contas existentes ficam em erro individual e **nunca são sobrescritas**; a conta é sempre ligada por `external_ref`, nunca por email.
- **Pré-visualização**: mostra total, válidas, erros, duplicados e avisos; primeiras 50 linhas e lista completa de erros (`error_rows`). Não escreve nada (nem contas, nem convites, nem emails, nem auditoria).
- **Confirmação**: revalida contra a BD atual e cria, linha a linha, contas `worker` com `external_ref` e obras via `AuthService.provisionInvite` + serviço de email. Resultado por linha: `success`/`error`, `user_id`, `projects`, `invite {sent, url, error}` e erros. Resumo: criadas, falhadas, convites enviados, links de fallback. É **parcial** (linhas válidas são criadas mesmo que outras falhem) e **idempotente** (reenvio não duplica contas/convites; email/`external_ref` existentes devolvem erro).
- **Convites e fallback**: com o transporte configurado (`EMAIL_TRANSPORT` atual), o convite é enviado por email; em caso de falha ou transporte desativado, a conta é criada na mesma e o resultado inclui o `url` de fallback (`/auth/set-password?token=...`) para o RH copiar, com `error` seguro. `email_log` regista `sent`/`failed`/`skipped`; tokens/URLs nunca entram em `audit_log` nem em logs. A UI mostra o link de fallback e um botão **Copiar link**.
- **Auditoria**: cada confirmação regista `import.workers` em `audit_log` (`entity_type=import`, `entity_id=batch_id`, contagens, nome do ficheiro sanitizado, duração); cada conta criada mantém `user.create`/`invite.create`. O template em `/hr/users/import` apenas descarrega o cabeçalho (`full_name,email,external_ref,projects`), sem linhas de exemplo que possam ser importadas por engano.
- **API admin**: `POST /api/v1/import/trabalhadores` com chave `admin` (`read` -> `403`, sem chave -> `401`), corpo JSON `{csv, dry_run?, commit?, mode?, mapping?, file_name?}`; `dry_run` é `true` por omissão, pelo que confirmar exige `dry_run:false`, `commit:true` ou `mode:"commit"`. Responde `200` na pré-visualização, `201` na confirmação com contas criadas, `200` se processou sem criar, `400` em validação, `413 PAYLOAD_TOO_LARGE` acima de 2 MB, `501` no modo cloud. Contrato detalhado em `docs/API.md`.
- **Limitações**: importação apenas no modo local; linhas processadas sequencialmente (uma conta + um convite por linha), pelo que lotes grandes podem demorar e devem ser divididos; a importação não atualiza contas existentes (para alterações usar `/hr/users/[id]` ou a API de trabalhadores); não associa contas a fichas do DSH por email (essa ligação é feita fora, por `external_ref=eqx_id`).

### Monitorização e alertas

- **Página `/hr/monitorizacao`** (admin/RH, leitura apenas; menu **Monitorização**): estado do transporte (`smtp`/`gmail`/`json`/`none`, configurado, `ADMIN_EMAIL` para alertas, reply-to), última execução do cron (estado, agenda, próxima execução, detalhe, falhas consecutivas, alerta registado, aviso de execuções em falta ou agenda inválida), últimos envios falhados (`email_log`, com erro sanitizado), contagens das últimas 24 horas e alertas `cron.run.alert` recentes. Não mostra credenciais, `SMTP_*` nem segredos.
- **Alertas de cron**: cada execução agendada com falha (`error`/`partial`) regista `cron.run.scheduled` em `audit_log`; após **3 execuções agendadas consecutivas com falha**, regista `cron.run.alert` (com `consecutive_failures`, `last_status`, `email_sent`, `email_error` sanitizado) e tenta enviar **um único** email `cron_alert` ao `ADMIN_EMAIL`, apenas quando o transporte está configurado. O alerta não é repetido enquanto a sequência não for interrompida por uma execução bem-sucedida (que regista `cron.run.scheduled` com `status=success` e `recovered_from`). Com o SMTP em baixo não há repetição de envios (o email de alerta falha uma vez por sequência e fica em `email_log`); a página de monitorização e a auditoria continuam visíveis. Após recuperação, uma nova sequência de falhas gera um novo alerta.
- **Sem migração**: o estado da sequência é derivado de `audit_log` (`cron.run.scheduled`/`cron.run.alert`), sem colunas novas em `email_automation_settings`. O `email_log.type` aceita `cron_alert` (texto livre; o filtro de tipo em `/hr/emails/log` já inclui **Alerta de cron**).
- **Health**: `GET /api/health` mantém os campos e códigos anteriores (200/503) e, no modo local, acrescenta `checks` (`db`, `email`, `cron`) e `cron` (`enabled`, `last_run_at`, `last_run_status`, `last_run_mode`, `consecutive_failures`, `stale`, `state`). `state`: `ok`, `degraded` (parcial), `error`, `skipped`, `disabled`, `running`, `stale` (sem execuções recentes face à agenda) ou `unknown` (sem execuções). Falhas de cron não devolvem 503 nem tornam o contentor unhealthy; `503` continua reservado a configuração/BD. O endpoint é público e não expõe segredos, destinatários, detalhes de erro nem `last_run_detail`.
- **Sem loops**: os emails de alerta só são tentados quando o transporte está configurado e no máximo uma vez por sequência de falhas; não há retry de alerta enquanto o SMTP estiver em baixo. O alerta é distinto dos emails automáticos normais e não é contado como notificação/lembrete.

### Hardening de segurança (revisão v10.12)

Correções aplicadas na mesma passagem, sem migração e sem alterar o `.env` nem os contratos existentes (apenas restrições adicionais):

- **A1 - IP do cliente (`X-Forwarded-For`)**: centralizado em `src/lib/client-ip.ts`. `X-Real-IP` (definido pelo NPM) tem prioridade; sem ele, usa-se o **último** salto válido de `X-Forwarded-For`; o primeiro valor do XFF (controlado pelo cliente) nunca é usado. Aplica-se ao rate limit (API v1, MCP, login, check-invite, forgot/reset/set-password, create-user) e ao IP registado em `audit_log`. Valores inválidos são ignorados; sem IP válido fica `unknown`. O proxy deve definir `X-Real-IP`/`X-Forwarded-For` (secção 3.7) e a porta da app não deve ficar exposta diretamente.
- **M1 - último admin/RH ativo**: a guarda em `users.ts` conta só `admin`/`hr` com `users.disabled=false`, excluindo o alvo. Desativar, despromover ou eliminar o último admin/RH ativo devolve `409 CONFLICT`; um admin/RH desativado não serve de salvaguarda. A verificação e a escrita (role, disabled, delete) correm na mesma transação com `pg_advisory_xact_lock`, pelo que pedidos concorrentes sobre os dois últimos admins ativos resultam num sucesso e num `409` (nunca ficam zero admins ativos).
- **M4 - horários/entradas no servidor**: `createWorkSheet`, `saveWorkSheetWithEntries` e `upsertWorkEntries` validam no servidor `start_time < end_time`, horas em falta/formato inválido, duplicados `(day, shift)` e sobreposição manhã/tarde (`fim da manhã <= início da tarde`). Em erro devolve `400 VALIDATION` e a transação é revertida (sem folhas/entradas parciais). A regra é a mesma da UI (`validateSheet`) e `calcMinutes` ignora entradas inválidas/invertidas (nunca negativo); `hours` na API (`calcHours`), o cron local e o MCP usam a mesma base de cálculo. Entradas legadas que violem as regras passam a ser rejeitadas na próxima atualização da folha (corrigir/remover a entrada inválida).
- **M6 - `logo_url`**: validação restritiva em `optionalLogoUrl` (`src/lib/backend/validation.ts`): apenas `https://` com hostname público (sem credenciais, IPs literais, `localhost`/`.local`/`.internal`/`.lan`/`.home`/`.arpa` ou hosts sem domínio) ou caminho local seguro (`/...`, sem `//`, `\`, `..`, espaços/controlo; `/api/` só sob `/api/storage/`). Rejeita `http://`, `/\host` e protocol-relative; alinhado com `next/image` (o `remotePatterns` só permite `https://`). Aplica-se ao backend, API REST, UI e MCP (`editar_cliente`).
- **M8 - MCP**: `apagar_trabalhador` e `apagar_trabalhadores_em_massa` exigem `password` (`ADMIN_DELETE_PASSWORD`, comparação em tempo constante, helper `src/lib/admin-delete.ts` partilhado com o REST); o lote devolve `resultados` por item (`success`/`error`) e `apagados`/`falhados`/`total` (`success` só se todos forem apagados), sem abortar nos erros individuais (ex.: último admin ativo, inexistente). `criar_obra` e `criar_obras_em_massa` exigem `cliente_id` de um cliente existente e `editar_obra` não permite remover o cliente (omitir mantém), alinhados com o REST. O hardening MCP aplica-se ao modo local; o ramo cloud legado mantém o comportamento anterior.

### Testes e validação desta fase

- Testes novos: unitários (`csv-import`, `import-http`, `security-hardening`) e integração v10.12 (`v112-workers-import`, `v112-monitoring`, `security-hardening`) cobrindo CSV quoting/delimitadores/encoding/limites, mapeamento, validação, duplicados no ficheiro e na BD, operação parcial/idempotente, convites via `json`/fallback/falha SMTP, `email_log`, auditoria sem tokens, permissões (admin/RH/worker/API key `admin`/`read`), API v1, rota de sessão/template, monitorização, alertas persistentes (incluindo SMTP em baixo e recuperação), health e render da página; e A1 (X-Real-IP/último XFF em rate limit e auditoria), M1 (admin desativado não conta; concorrência), M4 (start<end, duplicados, sobreposição, rollback), M6 (`logo_url`), M8 (MCP: password de eliminação, erros por item, obras com cliente).
- Executado com Postgres 16 temporário descartável e servidor temporário, nunca produção; `public/sw.js` não é alterado no commit (se o build o gerar, reverter).

---

## 18. Fase v10.13: rate limit admin, convite não bloqueante, auditoria de folhas e retenção

Esta secção descreve o comportamento introduzido na v10.13. Em produção nada foi executado, apagado, migrado ou reiniciado por esta fase; o deploy e a aplicação das migrações `0003` (corrigida) e `0005` ficam para o root, com confirmação do utilizador.

### A2 - rate limit por chave API admin

- **Chave `admin`**: 600 pedidos/minuto por **id da chave** (`api_keys.id`), independentemente do IP. É o limite para o bulk administrativo do DSH (por exemplo, 50 trabalhadores com ~4 chamadas cada). Chaves admin diferentes têm contadores independentes.
- **Chave `read`**: 60 pedidos/minuto por IP (como antes).
- **Sem chave, chave inválida ou revogada**: 60 pedidos/minuto por IP (a proteção contra força bruta mantém-se; o contador por chave só é incrementado depois de a chave ser autenticada e as tentativas inválidas contam no limite do IP).
- Ao exceder: `429 RATE_LIMITED` com `Retry-After` (segundos). Na API v1 o header é aplicado por `toHttpError`; no MCP a resposta é `429` com JSON-RPC `-32029` e `Retry-After`.
- O mesmo limite é aplicado em `authenticateApiV1` (API v1 local) e em `getApiKeyActor` (MCP e endpoints `folhas/[id]`, `validar`, `exportar`). O contador é em memória (instância única), pelo que em múltiplas réplicas é preciso rate limit no proxy/Redis. O IP continua a ser `X-Real-IP`/último salto XFF (A1).
- Contrato detalhado em `docs/API.md` e `docs/MCP.md`.

### M2 - convite não bloqueante no `POST /api/v1/trabalhadores`

- Com transporte de email configurado (`smtp`/`gmail`/`json`), a conta e o `invite.url` são criados e a resposta `201` é imediata com `invite: { sent:false, pending:true, url }`. O envio é enfileirado numa fila FIFO em processo (`src/lib/background-queue.ts`) e executado por `setImmediate`, depois de a resposta ser devolvida; a fila é sequencial (uma ligação SMTP de cada vez) para não abrir dezenas de ligações num bulk.
- `email_log`: é reservado um registo `pending` antes da resposta (migração `0005` alarga `email_log_status_check`); o envio atualiza o **mesmo** registo para `sent`/`failed`/`skipped` (`existingId`), com `message_id`/erro sanitizado. Se o processo reiniciar antes do envio, o registo fica `pending`; o convite pode ser reenviado (`resend-invite`) ou obtido com `invite-link`. O URL/token nunca é guardado em `email_log` nem em `audit_log`/logs.
- Sem transporte (`EMAIL_TRANSPORT=none` ou `auto` sem SMTP/Gmail): mantém-se o caminho síncrono anterior (`sent:false`, `url`, `error`, `email_log` `skipped`, sem `pending`).
- **Retries não duplicam**: `email` e `external_ref` continuam únicos; um retry com os mesmos dados devolve `409 CONFLICT` e não cria conta, convite nem email. Não foi adicionado `Idempotency-Key`; o DSH deve tratar `201` (mesmo com `pending:true`) como conta criada e `409` como já existente, consultando `GET /api/v1/trabalhadores?external_ref=...`/`invite-link` se o URL se tiver perdido.
- O envio assíncrono aplica-se apenas ao `POST /api/v1/trabalhadores` (e ao `create(..., { asyncInvite: true })` do serviço); `resend-invite`, `reset-password`, `verify-email`, `invite-link` e a importação CSV continuam síncronos.
- O DTO `trabalhador` não muda; `invite.pending` é aditivo. `email_log` e `/hr/emails/log` aceitam/filtram `pending`.

### Auditoria de validação/eliminação de folhas e entradas

- `sheet.validate` (validação individual e em massa; `details.bulk` verdadeiro/falso, `worker_id`, `week_start`, `status_before`, `status_after`);
- `sheet.delete` (eliminação de folha; `worker_id`, `week_start`, `status`, `client`, `work_number`, `entries_count`);
- `entry.delete` (eliminação de entrada; `sheet_id`, `worker_id`, `day`, `shift`, `date`, `work_type`).
- O ator é o da operação (sessão admin/RH, chave API admin ou trabalhador quando aplicável); os detalhes são sanitizados pelo helper central e não incluem tokens nem assinaturas.

### Seed e migrações `0003`/`0005`

- `scripts/seed.mjs`: as folhas de demonstração submetidas recebem `submitted_at` (sábado 17:00 UTC da semana); os rascunhos ficam `null`. Bases de demonstração já semeadas antes desta correção mantêm `submitted_at` a `null` nessas folhas (o seed é idempotente e não reescreve folhas existentes); para as corrigir, apagar/recriar a base de demonstração ou submeter/validar de novo.
- Migração `0003` (já commitada): o backfill de `email_verified_at` passa a suspender `users_updated_at` (à semelhança da `0004` em `work_sheets`), para não alterar `users.updated_at` em instalações novas. Instalações já migradas com a versão anterior da `0003` não são alteradas (a migração não volta a correr) e mantêm o `updated_at` que receberam nessa altura; não é feito restauro retroativo desse campo. O SQL da `0003` foi ajustado sem alterar o `when`/ordem no journal, pelo que bases já migradas não reexecutam a migração.
- Migração `0005_email_log_pending_status.sql`: alarga o `CHECK` de `email_log.status` para `pending`; não altera dados. É a única migração nova da v10.13.

### Retenção automática e manual

- Serviço `src/lib/retention.ts`: `audit_log`/`email_log` > 365 dias; `user_sessions` expiradas/revogadas há > 30 dias; `password_reset_tokens`, `email_verification_tokens` e `invite_tokens` expirados/usados há > 30 dias (transação única; contagens devolvidas).
- **Automática**: o endpoint `/api/cron/notify-emails` (chamado pelo sidecar a cada minuto) chama `maybeRunScheduledRetention` antes do cron de emails; corre no máximo uma vez por dia (dedupe pelo último `retention.prune` em `audit_log`) e regista `retention.prune` com contagens e limites. Uma falha de retenção é registada no log e não impede o cron de emails; `?force=1` não corre retenção.
- **Manual**: `scripts/prune-audit-log.mjs` continua a simular por omissão e a só apagar com `--confirm`. Sem flags mantém o comportamento anterior (só `audit_log`); `--all` inclui `email_log`, `user_sessions` e tokens; `--include-email-log`, `--include-sessions`, `--include-tokens`, `--session-grace-days N` e `--token-grace-days N` permitem escolher/carecer. `--days` tem de ser >= 1 e as carências >= 0.
- Os limites por omissão não são configuráveis por env nesta fase; se for necessário mudar, alterar as constantes em `src/lib/retention.ts` e os defaults do script.
- Nada foi apagado em produção nesta fase; a retenção automática só atua depois do deploy e do primeiro ciclo do cron.

### Contrato final para o DSH (v10.13)

1. usar `Authorization: Bearer <chave admin>`; o limite passa a ser 600/min por chave (antes 60/min por IP);
2. em `POST /api/v1/trabalhadores`, aceitar `201` com `invite.pending:true`/`sent:false` e usar `invite.url` se precisar do link; não esperar por `sent:true`;
3. após timeout, não repetir cegamente: `409` significa conta/convite já existente; consultar por `external_ref` e, se necessário, pedir `invite-link`/`resend-invite`;
4. `429` inclui `Retry-After` (segundos); respeitar antes de repetir;
5. os restantes endpoints mantêm os contratos atuais (sem `pending`).

### Testes e validação desta fase

- Novo `src/__tests__/v113-ledger.integration.test.ts` (9 testes) em Postgres 16 descartável: A2 (600/min admin por chave, 60/min read e sem chave válida, `Retry-After`, independência por chave/IP), M2 (pending -> sent, sem transporte, envio controlado não bloqueante, falha SMTP -> failed, retry 409 sem duplicar), auditoria de folhas/entradas, retenção (política, idempotência diária, cron agendado) e seed com `submitted_at`.
- `v107-scripts-migration.integration.test.ts`: `users.updated_at` preservado na `0003` e `prune-audit-log --all` (dry-run e confirmação, sessões/tokens/email).
- `backend.integration.test.ts`: contagem de migrações atualizada para 6 e validação do estado `pending` em `email_log`.
- Executado com Postgres 16 temporário descartável (contentor temporário removido no fim) e servidor temporário, nunca produção; `npm run build` e `scripts/smoke-admin-api.mjs` com `EMAIL_TRANSPORT=json`/`SMOKE_EXPECT_SENT=1` passaram 100 verificações (incluindo `invite.pending` no POST e 61 pedidos com chave admin no mesmo IP); `public/sw.js` revertido após o build.

---

## 19. Notas e limitações atuais

- **Build:** a imagem usa `next start` (Node 20, `node_modules` de produção, `.next`, `public`, `drizzle/`, `scripts/`). O modo `output: standalone` não está ativado em `next.config.js`; pode ser adotado numa iteração futura para reduzir a imagem. O `next.config.js` não foi alterado por esta entrega.
- **Scripts:** `db:migrate`, `db:seed` e `create-admin` são scripts `.mjs` puros (Node 20) e requerem apenas dependências de produção. O `db:generate` é de desenvolvimento.
- **Modo cloud legado:** `vercel.json`, `supabase/` e o bloco cloud de `.env.local.example` mantêm-se para referência do modo cloud opcional. Podem conter referências antigas de marca/domínios da versão anterior; não são usados pelo modo local e não devem ser introduzidas novas. O antigo `deploy/vps` (backup de Supabase em VPS) foi removido por ser legado do modo cloud.
- **Código em migração:** o branding local EQX foi aplicado em `src/**`, `public/brand/`, `README.md`, `docs/`, `.env.local.example` e `deploy/local/`. O modo cloud legado (`supabase/`, `vercel.json`, `mockups/`, `e2e/`, `playwright.config.ts`) mantém-se apenas como referência e pode conter referências antigas; não é usado pelo modo local. A configuração de marca desta instalação é feita por `NEXT_PUBLIC_*` e pelos assets de `public/brand/` descritos acima.
- **TLS/reverse proxy:** não incluídos; a app publica HTTP na porta `APP_PORT`. Use um reverse proxy para HTTPS.
- **Backup:** não há serviço de backup automático no Compose; use `deploy/local/backup.sh` com o cron do host. O backup não é um snapshot atómico entre BD e storage.
- **Alta disponibilidade:** instalação de nó único (Postgres local); não há replicação nem failover.
- **Healthcheck:** depende de `/api/health`; se a rota não existir na versão em uso, o script tenta `/auth/login` e `/`.
- **Primeiro arranque:** a base de dados é inicializada com a `POSTGRES_PASSWORD` do primeiro arranque; alterações posteriores no `.env` não a alteram sem intervenção na BD.
- **v10.7 (âmbito e limites):** 2FA/TOTP/passkeys, SSO e o âmbito multi-RH (DSH #7) estão fora desta fase. O email não verificado não bloqueia login nem folhas; é um estado visível. A verificação de email e as sessões só existem no modo local; o modo cloud mantém o comportamento legado para essas áreas. A retenção de sessões é de 7 dias (cookie) e o `last_seen` é atualizado a cada validação bem-sucedida; desde a v10.13, `audit_log`/`email_log` têm retenção automática diária de 365 dias e as sessões/tokens expirados ou usados são limpos com 30 dias de carência (secção 18). O email de verificação é enviado pelo transporte configurado; com `EMAIL_TRANSPORT=none` fica registado como `skipped` e o admin pode usar o link de fallback.
- **v10.8 (âmbito e limites):** os novos campos da API (`submitted_at`, `hours`, `worker.external_ref`, `project`) e a página `/hr/folhas/[id]` só existem no modo local; o modo cloud legado mantém a resposta anterior e a página responde `404`. A página não substitui o dashboard nem acrescenta validação/edição. `since` usa a data efetiva `COALESCE(submitted_at, updated_at, created_at)`, pelo que uma folha antiga validada recentemente não entra numa janela `since` posterior à submissão. `hours` é arredondado a 2 casas e nunca é negativo. O mapeamento para colaboradores no DSH depende de `worker.external_ref = employee.eqx_id`; não é feito por email.
- **v10.10 (âmbito e limites):** o CRUD de clientes/obras na API só existe no modo local (cloud: `501` e `GET` legado). A unicidade do nome de cliente é validada no backend (transação com advisory lock), sem índice único na BD; duplicados legados não são renomeados. `POST`/`PATCH` de obras exigem `client_id` de cliente existente (não é possível desassociar via API v1); `PATCH` de obras não devolve `409` (não há unicidade de nome/número de obra). Eliminar uma obra com folhas/atribuições exige removê-los primeiro, o que pode perder histórico.
- **v10.12 (âmbito e limites):** a importação CSV, a monitorização e o health estendido só existem no modo local; o modo cloud mantém o comportamento legado (`501` na importação; health sem `checks`/`cron`). A importação é sequencial e não atualiza contas existentes; contas existentes ou duplicadas ficam em erro individual. O alerta de cron é enviado no máximo uma vez por sequência de falhas (3 execuções agendadas consecutivas com `error`/`partial`) e não é repetido enquanto o SMTP estiver em baixo; não há alerta por SMS/push nem integração com serviços externos. O estado do cron no health é informativo e não altera o estado do contentor. Não há migração nem alteração ao `.env`, DSH, n8n ou backup externo; backup/restauro de produção e e2e são executados externamente pelo root, conforme a secção 8. **Hardening:** A1/M6 aplicam-se a todo o modo local (cloud legado mantém a resolução de IP/validação antigas); M1/M4 aplicam-se ao backend local (modo cloud não tem guardas equivalentes); M8 aplica-se ao MCP local. A validação M4 é aplicada a partir desta versão: folhas legadas com horários inválidos/sobrepostos passam a ser rejeitadas quando forem atualizadas (corrigir as entradas nesses casos). A resolução de IP confia no proxy (NPM): com a porta da app exposta diretamente, `X-Real-IP`/`X-Forwarded-For` podem ser falsificados.
- **v10.13 (âmbito e limites):** o rate limit por chave admin e o convite assíncrono só existem no modo local (o cloud legado mantém o comportamento anterior); o contador é em memória e a fila de convites é em processo (não sobrevive a um reinício). `POST /api/v1/trabalhadores` pode devolver `invite.pending:true`; não há `Idempotency-Key` (retries devolvem `409`), pelo que a adaptação do bulk do DSH é externa. A retenção automática depende do sidecar estar a correr e corre no máximo uma vez por dia; os limites (365/365/30/30) não são configuráveis por env. A limpeza de `audit_log`/`email_log` é irreversível após 365 dias. As migrações `0003` (ajuste de trigger) e `0005` (`pending`) só são aplicadas no deploy; bases já migradas com a `0003` antiga mantêm o `users.updated_at` desse backfill. 2FA/permissões multi-RH/Monday/push e SSO continuam fora; `rh@eqx.pt` no `From` continua dependente de SMTP autenticado de `mail.eqx.pt`/SPF/DKIM/DMARC.

---

## 20. Checklist pós-instalação

- [ ] `deploy/local/.env` criado, com `chmod 600`, segredos fortes e `APP_URL` correto.
- [ ] `deploy/local/data/postgres` e `deploy/local/data/storage` criados; permissões do storage ajustadas (UID 1001).
- [ ] `$COMPOSE ps` mostra `db` e `app` saudáveis e `cron` a correr.
- [ ] `curl -s http://localhost:3000/api/health` devolve `status: ok` e `db: ok`.
- [ ] Administrador criado e login testado.
- [ ] `INVITE_CODE` e `ADMIN_DELETE_PASSWORD` definidos; fluxo de convite testado.
- [ ] SMTP testado (email de convite/recuperação ou execução manual do cron).
- [ ] `./deploy/local/backup.sh` executado com sucesso e restauro testado numa cópia.
- [ ] Backups agendados e cópia off-site configurada.
- [ ] Firewall/reverse proxy revistos; `DB_PORT` não exposto.
- [ ] Marca personalizada (se aplicável) e rebuild efetuado.
- [ ] v10.7: `EMAIL_REPLY_TO` definido (se aplicável), `/hr/emails/log` e `/hr/auditoria` acessíveis, sessões visíveis em `/hr/users/[id]`, `ADMIN_DELETE_PASSWORD` definida e política de password testada (mín. 10, 3 de 4 tipos).
- [ ] v10.8: migração `0004` aplicada (coluna `work_sheets.submitted_at` e backfill), `GET /api/v1/folhas?status=submitted&limit=5` devolve `submitted_at`, `hours`, `worker.external_ref` e `project`, página `/hr/folhas/<id>` acessível como admin/RH (404 para id inexistente e redirect para worker), deep link do DSH a apontar para `APP_URL`.
- [ ] v10.10: `POST`/`PATCH`/`DELETE /api/v1/clientes` e `/api/v1/obras` testados com chave `admin` (`read` -> `403`), `DELETE` com obras/folhas/atribuições devolve `409`, `GET` devolve contagens/pesquisa/ordenação, operações visíveis em `/hr/auditoria` e confirmação de que não é necessária migração.
- [ ] v10.12: `/hr/users/import` acessível como admin/RH (worker redirecionado), modelo CSV descarrega, pré-visualização não escreve, confirmação cria contas com `external_ref`/obras e convite (ou link de fallback), reenvio não duplica e auditoria `import.workers` visível; `/hr/monitorizacao` mostra transporte/cron/falhas/alertas; `GET /api/health` devolve `checks`/`cron` sem segredos e sem 503 por falha de cron; `cron.run.alert`/`cron_alert` verificados com transporte funcional e em baixo; backup pré-deploy e restauro de validação feitos fora de produção.
- [ ] Hardening v10.12: proxy configura `X-Real-IP`/`X-Forwarded-For` e a porta da app não está exposta diretamente; rate limit/auditoria usam o IP real (não o primeiro XFF); dois admins ativos não podem ser ambos removidos em concorrência e um admin desativado não conta; entradas com `start>=end`, duplicadas ou sobrepostas são rejeitadas com `400`; `http://`, `/\host` e hosts locais/privados são rejeitados em `logo_url`; `apagar_trabalhador`/lote MCP exigem `ADMIN_DELETE_PASSWORD` e devolvem erros por item; `criar_obra`/`editar_obra` MCP exigem/mantêm cliente existente.
- [ ] v10.13: migrações `0003` (ajuste de trigger, sem efeito em bases já migradas) e `0005` (`email_log.status pending`) aplicadas; `POST /api/v1/trabalhadores` com chave admin devolve `invite.pending` e o convite atualiza `email_log` de `pending` para `sent`/`failed`; o bulk do DSH usa a chave `admin` e trata `409`/`Retry-After`; `/hr/emails/log` mostra `Pendente`; validação/eliminação de folhas e entradas aparece em `/hr/auditoria` (`sheet.validate`, `sheet.delete`, `entry.delete`); o cron diário regista `retention.prune` e a limpeza manual `--all` foi simulada; `scripts/seed.mjs` preenche `submitted_at`.
