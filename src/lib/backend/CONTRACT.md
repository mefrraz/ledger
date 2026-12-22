# Contrato do modo local do Ledger (DATA_BACKEND=local)

Estado: **fundação concluída** e **app-refactor concluído** (páginas, layouts, Server Actions, componentes client, API v1, MCP, exportações e storage/email/cron usam a camada local quando `DATA_BACKEND=local`; os ramos Supabase legados mantêm-se para o modo cloud). Ver secções 8.5, 9 e 10.

A indentação e os nomes de campos seguem o schema existente (snake_case), para reduzir o diff nas páginas.

---

## 1. Modos e variáveis de ambiente

`src/lib/config/index.ts` valida o ambiente com Zod, de forma lazy (nunca no topo de módulos; `next build` passa sem env). `DATA_BACKEND` por omissão é `local`.

| Variável | Obrigatória | Default | Notas |
|---|---|---|---|
| `DATA_BACKEND` | não | `local` | `local` ou `supabase`. No Compose definir `DATA_BACKEND=local`. O código legado (Supabase) mantém-se intacto; o middleware só ativa o branch local quando `DATA_BACKEND=local` explícito. |
| `DATABASE_URL` | sim (local) | - | `postgresql://user:pass@host:5432/dbname`. Obrigatório com `DATA_BACKEND=local`. |
| `AUTH_SECRET` | sim (local) | - | >= 32 caracteres (`openssl rand -base64 32` ou `-hex 32`). Usado pelo Auth.js (JWE) e pelo middleware. |
| `APP_URL` | recomendado | `NEXT_PUBLIC_APP_URL` ou `http://localhost:3000` | URL público; links de email, redirects e cookies Secure. |
| `NEXT_PUBLIC_APP_URL` | não | - | Fallback de `APP_URL` (compatibilidade com páginas antigas). No Compose definir os dois com o mesmo valor. |
| `STORAGE_DIR` | não | `./data/storage` | Raiz do storage local. No Compose: `/app/data/storage`. |
| `PORT` | não | `3000` | Porta do `next start`. |
| `CRON_SECRET` | recomendado | - | Protege `/api/cron/notify-emails` no modo local (`Authorization: Bearer ...` em GET e POST). Sem ele o endpoint responde 503. |
| `CRON_SCHEDULE` | não | `0 9 * * *` | Fallback da agenda de emails automaticos (5 campos, validada no arranque, fuso `TZ`) enquanto nao existir linha em `email_automation_settings`. |
| `TZ` | não | `Europe/Lisbon` | Fuso horario da agenda de emails automaticos, cron, logs e base de dados. Validado como fuso IANA. |
| `INVITE_CODE` | não | - | Código de registo público controlado. Vazio: registo público desativado (só convites da BD). |
| `ADMIN_DELETE_PASSWORD` | não | - | Confirmacao de eliminacao de utilizadores. O backend nao a verifica; a rota/action de delete deve pedi-la e compara-la em tempo constante (ver secao 9). |
| `ADMIN_EMAIL` | não | - | Destinatario das notificacoes (cron) e email por omissao de `create-admin`. |
| `ADMIN_DIGEST` | não | `false` | `1`/`true`: um email agrupado por execucao do cron em vez de um por notificacao. |
| `EMAIL_TRANSPORT` | não | `auto` | `auto` (SMTP_HOST + remetente -> smtp; senao Gmail -> gmail; senao none), `smtp`, `gmail`, `json` (captura em memoria, dev/testes), `none`. |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS` | smtp | port 587, secure false | `EMAIL_TRANSPORT=smtp` exige `SMTP_HOST` e (`EMAIL_FROM` ou `SMTP_USER`). |
| `EMAIL_FROM` | recomendado | `SMTP_USER` ou `GMAIL_USER` | Remetente; aceita `Nome <email>`. |
| `EMAIL_REPLY_TO` | não | - | Reply-To por omissão para todos os emails (validado como email ou `Nome <email>`). |
| `GMAIL_USER`, `GMAIL_APP_PASSWORD` | gmail | - | Compatibilidade com o modo cloud (Gmail). |
| `NEXT_PUBLIC_APP_NAME`, `NEXT_PUBLIC_APP_SHORT_NAME`, `NEXT_PUBLIC_LOGO_URL`, `NEXT_PUBLIC_FAVICON_URL`, `NEXT_PUBLIC_ICON_192_URL`, `NEXT_PUBLIC_ICON_512_URL`, `NEXT_PUBLIC_BRAND_*`, `NEXT_PUBLIC_EMAIL_*` | não | EQX Folha de Serviço (assets locais `/brand/...`) | Marca. `NEXT_PUBLIC_*` sao embutidas no build do Next (build args no Docker). |
| `ADMIN_PASSWORD`, `ADMIN_NAME`, `ADMIN_ROLE`, `ADMIN_RESET_PASSWORD`, `SEED_PASSWORD` | nao | - | Apenas scripts (`create-admin`, `db:seed`); nao sao necessarias em runtime. |

`getConfig()` devolve `AppConfig` (inclui `branding`, `email.smtp`, `email.gmail`, `adminDigest`, etc.). Erros: `ConfigError` com lista `{path, message}` sem segredos. `resolveEmailTransport(config)` e `isEmailConfigured(config)` estao em `src/lib/config`.

Nota de compatibilidade cloud: o codigo cloud existente nao le `DATA_BACKEND`; continua a usar `NEXT_PUBLIC_SUPABASE_*` e `SUPABASE_SERVICE_ROLE_KEY` nas paginas/rotas atuais. `npm run build` passa sem nenhuma variavel definida (testado); as paginas `/auth/login` e `/auth/signup` criam o cliente Supabase apenas no handler (evita falhar o prerender sem env).

---

## 2. Base de dados local (Drizzle)

Ficheiros: `src/lib/db/schema.ts`, `src/lib/db/index.ts`, `src/lib/db/errors.ts`, `drizzle.config.ts`, `drizzle/0000_init_local.sql`, `drizzle/0001_triggers.sql`, `drizzle/0002_email_automation_settings.sql`, `drizzle/0003_account_security_audit_email.sql`, `drizzle/0004_work_sheets_submitted_at.sql`, `drizzle/meta/*`.

- 19 tabelas: `users`, `profiles`, `password_reset_tokens`, `user_sessions`, `email_verification_tokens`, `audit_log`, `email_log`, `clients`, `projects`, `work_sheets`, `work_entries`, `worker_projects`, `notifications`, `invites`, `invite_tokens`, `api_keys`, `weekly_email_log`, `email_automation_settings`, `rubricas`.
- **`email_automation_settings`**: singleton (`id = 1`), `enabled`, `cron_schedule` (5 campos, 1..100 chars), `updated_at`, `updated_by` -> `profiles`, `last_run_at`, `last_run_status` (`running`/`success`/`partial`/`error`/`skipped`), `last_run_detail`, `last_run_mode` (`scheduled`/`manual`), `last_scheduled_slot` (dedupe do minuto local). Criada vazia; sem linha, a app usa o fallback `CRON_SCHEDULE`.
- **Nao existe tabela `shifts`** no v10.5: `012_shifts.sql` cria a coluna `work_entries.shift` (`morning` | `afternoon`), que foi preservada. O turno e' sempre `work_entries.shift`.
- **Sem RLS**: a autorizacao e' feita em `src/lib/backend` (e nos helpers de auth). Nao ha politicas nem `auth.uid()`.
- **`profiles`**: `id` FK -> `users.id` ON DELETE CASCADE. `profiles.role` e' a fonte unica do role (`worker` | `admin` | `hr`). `profiles.email` espelha `users.email` (indice unico em `lower(email)`). `profiles.external_ref` (texto, unico, nullable) mapeia IDs externos. `onboarded` e `requires_approval` como no Supabase.
- **`users`**: `id`, `email` (unico, sempre normalizado em minusculas pelos servicos), `password_hash` (Argon2id), `disabled`, `token_version` (invalidacao de sessoes), `last_login_at`, `email_verified_at` (v10.7; contas existentes no backfill ficam verificadas com `created_at`), timestamps.
- **`user_sessions`** (v10.7): `id` (UUID = `sid` no JWT), `user_id` -> `users` CASCADE, `created_at`, `last_seen`, `expires_at` (7 dias), `ip`, `user_agent`, `revoked_at`. JWT legado sem `sid` é adotado com id determinístico (`deriveLegacySessionId`, baseado em `user_id` + `jti`).
- **`email_verification_tokens`** (v10.7): `user_id` -> `users` CASCADE, `email` (tem de coincidir com o email atual), `token_hash` (SHA-256 unico), `expires_at` (24 h), `used_at`, `created_at`.
- **`audit_log`** (v10.7): `actor_type` (`user`/`apiKey`/`system`/`anonymous`), `actor_id` (sem FK), `actor_email`, `actor_role`, `actor_label`, `action`, `entity_type`, `entity_id`, `details` (jsonb limitado/sanitizado), `ip`, `user_agent`, `created_at`. Ações estáveis: `auth.login.success|failed`, `auth.logout`, `session.revoke|revoke_all`, `user.create|update|email.change|role.change|disable|enable|delete|activate|password.*`, `invite.create|resend|code.create|code.delete|code.consume`, `client.*`, `project.*`, `settings.email_automation.update`, `cron.run.manual`, `email_verification.request|confirm`.
- **`email_log`** (v10.7): `type` (`invite`, `resend_invite`, `password_reset`, `email_verification`, `notification`, `notification_digest`, `weekly_reminder`, `weekly_stats`, `friday_reminder`, `custom`, `generic`), `recipient`, `subject`, `status` (`sent`/`failed`/`skipped`), `error` (sanitizado), `provider`, `message_id`, `actor_type`/`actor_id`/`actor_email`/`actor_role`, `context` (jsonb limitado), `created_at`. Nunca guarda tokens/links completos.
- **`password_reset_tokens`**: `user_id`, `token_hash` (SHA-256 hex, unico), `expires_at` (1 hora), `used_at` (uso unico), `created_at`.
- **`invite_tokens`**: `email`, `full_name`, `token` (SHA-256 hex do token entregue ao utilizador, unico), `created_by` -> `users`, `used_at`, `expires_at` (7 dias), `created_at`. **O token em claro nunca e' guardado.**
- **`invites`**: `code` unico, `label`, `expires_at`, `created_by`/`used_by` -> `profiles`, `role` (`worker` | `admin`), `requires_approval`, `project_ids` `uuid[]`, `used_at`.
- **`work_sheets`**: `worker_id` -> `profiles` CASCADE; `project_id` -> `projects` SET NULL; `status` (`draft` | `submitted` | `reviewed`, default `draft`, nullable como no Supabase); `submitted_at` (v10.8; `timestamptz` nullable, preenchida na submissao e no backfill `COALESCE(updated_at, created_at)` das folhas `submitted`/`reviewed`; mantida em edicoes/`reviewed` e limpa se voltar a `draft`); unique `work_sheets_worker_week_project_unique (worker_id, week_start, project_id)` (v10.0; `project_id NULL` continua distinto, como no Supabase); indices `(worker_id, week_start)`, `status`, `project_id`, `week_start`.
- **`work_entries`**: `sheet_id` -> `work_sheets` CASCADE; checks de `day`, `work_type`, `shift`; `signature` e `signature_url`; `start_time`/`end_time` (time); `date` (date string `YYYY-MM-DD`).
- **`worker_projects`**: PK `(worker_id, project_id)`, `status` (`pending` | `approved`), FKs para `profiles`/`projects` CASCADE.
- **`notifications`**: `type`, `message`, `worker_id` -> `profiles` SET NULL, `sheet_id` -> `work_sheets` SET NULL, `read`, `emailed_at`, `created_at`.
- **`api_keys`**: `client_name`, `key_hash` (SHA-256 hex unico), `role` (`read` | `admin`), `revoked`, `last_used_at`.
- **`weekly_email_log`**: unique `(worker_id, week_start, email_type)` com `email_type` (`reminder` | `stats` | `reminder_friday`), `worker_id` -> `profiles` CASCADE.
- **`rubricas`** (metadados de ficheiros de assinatura): `bucket` (default `rubricas`), `path` (relativo ao bucket, `<ownerId>/<uuid>.<ext>`), `owner_id` -> `profiles` SET NULL, `mime_type`, `size_bytes`, `is_public` (default `false`), unique `(bucket, path)`.
- **Triggers** (`0001_triggers.sql`): `updated_at` automatico em `users`, `profiles`, `clients`, `projects`, `work_sheets`, `work_entries`; `on_sheet_inserted` e `on_sheet_submitted` criam a notificacao `sheet_submitted` (equivalente aos triggers do Supabase). Nao ha `pg_net`/trigger de email: o envio e' feito pelo cron (secao 7).
- **Migracoes**: geradas com Drizzle (`drizzle-kit generate`) e complementadas com triggers/backfills. `npm run db:migrate` usa o migrator da Drizzle e `drizzle.__drizzle_migrations`: correr N vezes e' idempotente (testado 3x em BD vazia). `npm run db:generate` (dev) gera novas migracoes a partir do schema. A `0004` suspende o trigger `work_sheets_updated_at` durante o backfill de `submitted_at` para preservar `updated_at`.
- **Ligacao**: `getDb()` (singleton lazy), `getDbConnection()`, `closeDb()`, `pingDatabase()`, `createDatabase(url)` para testes/scripts. `getDb()` so funciona com `DATA_BACKEND=local`.

### Scripts (`scripts/`, Node 20+, `.mjs`, sem tsx)

| Script | Ficheiro | Notas |
|---|---|---|
| `npm run db:generate` | drizzle-kit | Dev apenas; gera `drizzle/NNNN_*.sql` + snapshot. |
| `npm run db:migrate` | `scripts/migrate.mjs` | Carrega `.env.local`/`.env` (dotenv), aplica `drizzle/`; usado pelo entrypoint Docker. |
| `npm run db:seed` | `scripts/seed.mjs` | Generico, idempotente, nao destrutivo: 2 clientes, 3 obras, 3 trabalhadores `demo.trabalhadorN@example.com`, 2 folhas de exemplo. Password: `SEED_PASSWORD` (min. 8) ou aleatoria impressa uma vez. |
| `npm run create-admin` | `scripts/create-admin.mjs` | Idempotente. Flags `--email --password --role --name --reset-password` ou env `ADMIN_EMAIL/ADMIN_PASSWORD/ADMIN_ROLE/ADMIN_NAME/ADMIN_RESET_PASSWORD=1`. Sem `--reset-password` nao reescreve password; garante profile/role, reativa conta, incrementa `token_version` quando muda role/password. Nunca imprime a password. |

Os scripts so usam dependencias de producao (`pg`, `drizzle-orm`, `@node-rs/argon2`, `dotenv`); `npm ci --omit=dev` chega para o runner. Parametros Argon2id partilhados: `scripts/lib/argon2.mjs` e `src/lib/auth/password.ts` (teste de compatibilidade cobre).

---

## 3. Autenticacao local (Auth.js v5)

Ficheiros: `src/lib/auth/{config,next-auth,index,session,middleware,cookies,service,password,argon2,tokens,rate-limit}.ts`, `src/types/next-auth.d.ts`, rota `src/app/api/auth/[...nextauth]/route.ts`.

- **Provider**: `Credentials` (`email`, `password`). `authorize(credentials, request)` chama `getAuthService().verifyCredentials({email, password, ip})`; IP de `X-Real-IP` (NPM) ou do **ultimo** salto valido de `X-Forwarded-For` (o primeiro XFF e ignorado; hardening v10.12).
- **Sessoes**: JWT (JWE) em cookie `authjs.session-token` (`__Secure-authjs.session-token` quando Secure). Defaults Auth.js: `HttpOnly`, `SameSite=Lax`, `Path=/`, `Secure` quando `APP_URL` e' https (ou `NODE_ENV=production` sem URL). Duracao 7 dias.
- **`token_version`**: o JWT guarda `tv` e `role`. Em cada `auth()`/pedido, o callback `jwt` chama `validateSession({userId, tokenVersion})`; se a conta estiver desativada, o role tiver mudado ou a password/`token_version` tiver mudado, devolve `null` e a sessao e' invalidada. O helper `getCurrentUser()` volta a ler o utilizador da BD (role/email/estado frescos).
- **Helpers** (`@/lib/auth` ou `@/lib/auth/session`):
  - `auth()` (Auth.js), `handlers` (GET/POST para a rota), `signIn`, `signOut` (reexportados).
  - `getCurrentUser(): Promise<AuthUser | null>`, `requireUser(): Promise<AuthUser>` (401), `requireRole(...roles): Promise<AuthUser>` (403).
  - `getSessionActor()`, `requireActor()` -> `Actor` para o backend.
  - `getApiKeyActor(request)` (Bearer + SHA-256 + rate limit 60/min por IP), `getRequestActor(request)` (API key ou sessao).
  - `AuthUser`: `{id, email, fullName, role, disabled, tokenVersion, onboarded, requiresApproval, externalRef, emailVerifiedAt, sessionId?}`.
  - Os helpers so funcionam com `DATA_BACKEND=local`; com `supabase` lancam `NotImplementedError` (usar o cliente Supabase existente ate a migracao).
- **Cookie**: `auth()` em Server Components/Route Handlers; `useSession()` no cliente (adicionar `<SessionProvider>` no layout se necessario) ou `signIn("credentials", {email, password, redirect: false, callbackUrl})`.
- **Erros de login**: `CredentialsSignin` com `code=credentials` (credenciais invalidas) ou `code=rate_limited` (limite excedido). O URL de erro e' `/auth/login?error=CredentialsSignin&code=...`.
- **Rate limit** (em memoria, por processo; instancia unica): login 10/5min por IP+email e 50/5min por IP; reset 5/15min por email e 20/15min por IP; set/reset password 10/10min por IP; registo 10/30min por IP. Em multi-instancia usar Redis/proxy. `clearAuthRateLimits()` para testes. `RateLimitError` tem `retryAfterSeconds` (header `Retry-After`).
- **Politica de password (v10.7)**: 10 a 128 caracteres (`MIN_PASSWORD_LENGTH=10`) e pelo menos 3 de 4 tipos (minúsculas, maiúsculas, números, símbolos); módulo puro `src/lib/password-policy.ts`. `validatePasswordPolicy` lanca `PasswordPolicyError`; usar `toBackendError`/`toHttpError` para mapear. Aplicada em `createUser`, `adminSetPassword`, `consumeInviteToken`, `resetPasswordWithToken`, `changeOwnPassword`, `registerWithInvite`, `create-admin` e `seed`. Contas existentes não são invalidadas.
- **Argon2id**: `memoryCost=19456` KiB, `timeCost=2`, `parallelism=1`, `outputLen=32`, `v=19`. O pacote nativo `@node-rs/argon2` esta em `experimental.serverComponentsExternalPackages` (`next.config.js`) para nao ser empacotado pelo webpack (Node 20 Alpine usa o binario musl prebuilt).
- **`AuthService`** (`createAuthService(db, {config, enforceRateLimit})`, `getAuthService()`):
  - `verifyCredentials({email, password, ip, userAgent})`: normaliza email, rate limit, dummy verify para emails inexistentes, bloqueia `disabled`, atualiza `last_login_at`, cria `user_sessions` e audita `auth.login.success`/`failed`.
  - `validateSession({userId, tokenVersion, sessionId?, tokenJti?, tokenExpiresAt?, ...})`: revalida utilizador, `token_version` e sessão (revogada/inexistente/expirada -> null); adota JWTs legados sem `sid` com id determinístico; atualiza `last_seen`. `getAuthUserById(userId)`.
  - `listSessions(actor, userId)`, `revokeSession(actor, userId, sessionId)`, `revokeAllUserSessions(actor, userId)` (revoga linhas + `token_version+1`), `endSession({userId, sessionId?, tokenJti?, ...})` (logout).
  - `issueEmailVerification(actor, userId)` (admin/RH ou o próprio), `verifyEmailWithToken({token, ip})`; `consumeInviteToken` e `resetPasswordWithToken` marcam `email_verified_at`.
  - `provisionInvite(actor, {email, full_name, role?, requires_approval?, project_ids?})`: cria/atualiza utilizador nao ativado (password temporaria aleatoria), emite `invite_tokens`, revoga tokens ativos anteriores, atribui obras aprovadas. Devolve `{user, profile, token, expires_at}` (token em claro so aqui). Actor: hr/admin ou API key admin.
  - `resendInvite(actor, userId)`: se `onboarded=false`; revoga tokens ativos e emite novo; devolve `{token, expires_at, user, profile}`.
  - `consumeInviteToken({token, password, ip})`: valida hash/validade/uso unico, define password, `token_version+1`, `onboarded=true`, marca email verificado, revoga outros tokens do email.
  - `registerWithInvite({code, full_name, email, password, ip})`: valida convite BD (role/requires_approval/project_ids) ou `INVITE_CODE`; cria utilizador+profile, consome convite atomicamente, atribui obras; email duplicado -> Conflict. Sem `INVITE_CODE` e sem convite -> `RegistrationDisabledError` (403); codigo errado -> `InviteInvalidError` (400, codigos `INVITE_EXPIRED`/`INVITE_USED`/`INVITE_INVALID`).
  - `requestPasswordReset({email, ip})`: resposta generica `{requested:true}`; se o utilizador existir devolve tambem `token` e `user` (para o chamador enviar email; nunca expor `token` na resposta HTTP). Tokens anteriores sao invalidados; TTL 1 hora.
  - `resetPasswordWithToken({token, password, ip})`: uso unico, expiracao, `token_version+1`, marca email verificado, revoga outros tokens.
  - `changeOwnPassword({userId, currentPassword, newPassword})`: exige password atual; `token_version+1`.
  - `revokeAllSessions(userId)`.
- **Rotas a criar no app-refactor** (finas, sem logica de negocio):
  - `POST /api/auth/register`: `registerWithInvite`; responde `{user, profile}`; mapear erros com `toHttpError`; rate limit por IP.
  - `POST /api/auth/set-password`: `consumeInviteToken({token, password, ip})`; devolve `{email, userId}` (a pagina pode depois fazer `signIn`).
  - `POST /api/auth/forgot-password`: `requestPasswordReset`; se houver `token`, enviar com `getEmailService().sendPasswordReset({to, fullName, token})`; responder sempre 200 generico.
  - `POST /api/auth/reset-password`: `resetPasswordWithToken`.
  - `POST /api/auth/change-password`: sessao + `changeOwnPassword`.
  - As rotas antigas `/api/set-password`, `/api/check-invite`, `/api/use-invite`, `/api/create-user`, `/api/resend-invite`, `/api/update-user`, `/api/update-profile`, `/api/users/[id]` continuam Supabase ate serem substituidas.
- **Middleware** (`src/middleware.ts` + `src/lib/auth/middleware.ts`): so com `DATA_BACKEND=local`; le o JWT com `getToken` (edge), redireciona `/*` -> `/auth/login` ou home por role, protege `/hr` (admin/hr) e `/worker` (sessao), ignora `/auth/*`, `/api/*` e estaticos. Rotas `/api/*` fazem a sua propria autorizacao. A validacao de `token_version`/`disabled` e' feita no Node (helpers + callback jwt).
- **Admin**: criar/editar/eliminar/desativar utilizadores e definir password via backend (`users` na secao 4), nao via Auth.js. `ADMIN_DELETE_PASSWORD`: a rota/action de eliminacao (REST e MCP) deve validar a password antes de chamar `backend.deleteUser` (`checkAdminDeletePassword` em `src/lib/admin-delete.ts`, tempo constante; o backend garante que nao se elimina a si proprio nem o ultimo admin/RH **ativo**). O modo legado validava email+password de um admin; recomenda-se pedir `ADMIN_DELETE_PASSWORD` em vez de reautenticar, ou manter a reautenticacao.

---

## 4. Camada backend (`src/lib/backend`)

Ficheiros: `types.ts` (DTOs, inputs, interface `Backend`), `errors.ts`, `authz.ts` (`Actor`, guards), `validation.ts`, `http.ts` (`toHttpError`), `local/*` (implementacao Drizzle), `index.ts` (`getBackend()`, `createLocalBackend(db)`).

### Atores e autorizacao

```ts
type Actor =
  | { kind: "user"; userId: string; role: "worker" | "admin" | "hr"; email?: string; fullName?: string }
  | { kind: "apiKey"; role: "read" | "admin"; keyId?: string; clientName?: string }
  | { kind: "system" };
```

| Operacao | worker | hr/admin | API key read | API key admin | system |
|---|---|---|---|---|---|
| Ler perfis | so o proprio | tudo | tudo | tudo | tudo |
| Criar/editar/eliminar utilizadores | nao | sim | nao | sim (exceto gerir API keys) | sim (guardas de ultimo admin/RH ativo, atomicas) |
| Clientes/obras: ler | so obras aprovadas atribuidas e respetivos clientes | tudo | tudo | tudo | tudo |
| Clientes/obras: escrever | nao | sim | nao | sim | sim |
| Atribuicoes: ler | so as suas | tudo | tudo | tudo | tudo |
| Atribuicoes: pedir/adicionar | so a si; `pending` se `requires_approval`, senao `approved` | qualquer | nao | sim | sim |
| Atribuicoes: aprovar/remover alheias | nao | sim | nao | sim | sim |
| Folhas/entradas: ler | so as suas | tudo | tudo | tudo | tudo |
| Folhas/entradas: criar/editar | so as suas, obras aprovadas, estado `draft`/`submitted`, nao edita `reviewed` | tudo | nao | sim | sim |
| Validar folhas (`reviewed`) | nao | sim | nao | sim | sim |
| Eliminar folha | so rascunhos proprios | tudo | nao | sim | sim |
| Notificacoes | nao | tudo | ler | ler/escrever | tudo |
| Convites | nao | gerir | nao | sim (gerir) | sim |
| `invite_tokens` | nao | gerir | nao | sim | sim |
| API keys | nao | gerir (so sessao/system) | nao | nao | sim |
| `weekly_email_log` | nao | ler | ler | ler/escrever | tudo |
| Rubricas (metadados) | criar/ler/apagar as proprias | tudo | ler | tudo | tudo |

Notas:
- `isAdminRole` = `admin` ou `hr` (equivalente ao `is_admin()` do Supabase). `worker` so o proprio.
- `getBackend()` devolve a implementacao local; com `DATA_BACKEND=supabase` lanca `NotImplementedError` (as paginas atuais continuam a usar Supabase diretamente). Nao existe adapter Supabase novo nesta fase.
- Todas as escritas usam transacoes quando tocam varias tabelas (createUser, updateProfile, adminSetPassword, provisionInvite, registerWithInvite, deleteClient, deleteProject, saveWorkSheetWithEntries, etc.).
- `notifications` de submissao sao criadas pelos triggers da BD; os servicos nao as duplicam.
- `signature`/`signature_url` guardam o URL de rubrica (`/api/storage/rubricas/<dono>/<ficheiro>`) ou texto livre legado.
- Timestamps nos DTOs sao `Date` (ou `null`); `week_start`/`week_end`/`date` sao strings `YYYY-MM-DD`; `start_time`/`end_time` sao strings `HH:MM:SS`. Todos os DTOs usam snake_case (alinhado com Supabase).

### Erros (`src/lib/backend/errors.ts`)

`BackendError { code, status, message, details? }`. Codigos: `UNAUTHENTICATED` (401), `FORBIDDEN` (403), `NOT_FOUND` (404), `VALIDATION` (400), `CONFLICT` (409), `RATE_LIMITED` (429, `retryAfterSeconds`), `REGISTRATION_DISABLED` (403), `INVITE_INVALID`/`INVITE_EXPIRED`/`INVITE_USED` (400), `TOKEN_INVALID`/`TOKEN_EXPIRED`/`TOKEN_USED` (400), `PASSWORD_POLICY` (400), `NOT_IMPLEMENTED` (501), `INTERNAL` (500).

Nas rotas: `import { toHttpError } from "@/lib/backend/http"; const {status, body, headers} = toHttpError(error); return NextResponse.json(body, {status, headers});` (`body = {error, code}`, `headers` inclui `Retry-After`; erros internos sao logados e devolvem "Erro interno."). `PasswordPolicyError` e' mapeado a `PASSWORD_POLICY`.

### Funcoes (interface `Backend`)

Todas recebem `actor` como primeiro argumento (exceto `authenticateApiKey`, `checkInvite`). Nomes em camelCase; DTOs em snake_case.

**Utilizadores/perfis**
- `listProfiles(actor, {role?, search?, limit?, orderBy?: "full_name"|"created_at", orderDir?})`
- `getProfile(actor, id)`, `getProfileByEmail(actor, email)`
- `createUser(actor, {email, full_name, role?, password?, company?, requires_approval?, external_ref?, onboarded?})` -> `{user, profile, temporary_password?}` (se nao passar password, gera e devolve uma vez)
- `updateProfile(actor, id, {full_name?, company?, email?, role?, requires_approval?, onboarded?, external_ref?, disabled?})` (worker so `full_name`/`company`; mudar role/email/desativar invalida sessoes; guarda de ultimo admin/RH **ativo**, atomica com advisory lock)
- `deleteUser(actor, id)` (nao elimina o proprio; nao elimina o ultimo admin/RH **ativo**; admins/RH desativados nao contam; guarda+eliminacao na mesma transacao/lock; cascata)
- `setUserDisabled(actor, id, disabled)` (nao desativa o proprio; bump `token_version`)
- `adminSetPassword(actor, id, newPassword)` (bump `token_version`, invalida reset tokens)

**Clientes**
- `listClients(actor, {include_project_count?, q?, sort?: "name"|"created_at"|"updated_at", order?})` -> `ClientDTO[]` com `projects: [{count}]` quando incluido (worker: so clientes de obras aprovadas); `q` pesquisa o nome sem acentos nem maiusculas; ordenacao por omissao `name asc` (logica `pt`)
- `getClient(actor, id, {include_project_count?})`, `createClient(actor, {name, logo_url?})`, `updateClient(actor, id, patch)`, `deleteClient(actor, id)` (v10.10: nome obrigatorio e unico sem distinguir maiusculas/minusculas, validado em transacao com advisory lock; `logo_url` v10.12: apenas `https://` publico ou caminho local seguro `/...`, sem `http://`, `/\host`, credenciais, IPs/hosts locais ou `..`, max. 2048; `deleteClient` bloqueia com `ConflictError` (409) se o cliente tiver obras e nunca desassocia obras)

**Obras**
- `listProjects(actor, {client_id?, worker_id?, status?, include_client?, include_sheet_count?, q?, sort?: "name"|"number"|"created_at"|"updated_at", order?})` (worker: forca `worker_id` e `status=approved`; admin pode filtrar por `worker_id`/`status`); `include_sheet_count` acrescenta `sheets_count`; `q` pesquisa nome/numero da obra e nome do cliente; ordenacao por omissao `name asc`
- `getProject(actor, id, {include_sheet_count?})` (worker so se tiver atribuicao), `createProject`, `updateProject`, `deleteProject` (v10.10: bloqueia com `ConflictError` (409) se houver `work_sheets` ou `worker_projects`; nao remove atribuicoes nem altera folhas)
- `ProjectDTO` inclui `client?: {name} | null`

**Atribuicoes**
- `listWorkerProjects(actor, {worker_id?, project_id?, status?, include_project?})` -> `{worker_id, project_id, status, created_at, project?: {id, name, number, client?}, worker?: {...}}`
- `assignWorkerProject(actor, {worker_id?, project_id, status?})`: worker so a si; `requires_approval` -> `pending`; admin/system -> `approved` por omissao
- `setWorkerProjectStatus(actor, worker_id, project_id, status)`
- `removeWorkerProject(actor, worker_id, project_id)` (worker so `pending` proprio; admin qualquer)
- `listPendingProjectRequests(actor)` (admin/RH/API key admin/system)

**Folhas e entradas**
- `listWorkSheets(actor, {worker_id?, project_id?, week_start?, week_start_from?, week_start_to?, status?, since?, include_entries?, include_worker?, include_project?, order_by?: "week_start"|"created_at"|"submitted_at", order_dir?, offset?, limit?})` (default: `week_start desc`, limite 500, max 2000; worker forca `worker_id`; `since` filtra por `COALESCE(submitted_at, updated_at, created_at) >= since`; `order_by: "submitted_at"` ordena pela mesma expressao; `offset` default 0)
- `getWorkSheet(actor, id, {include_entries?, include_worker?, include_project?})` (default true nos tres)
- `getWorkSheetByKey(actor, {worker_id, week_start, project_id}, {include_entries?})` -> DTO ou null
- `createWorkSheet(actor, {worker_id?, week_start, week_end, client?, work_number?, project_id?, status?, notes?, entries?})` -> DTO com entradas/worker/project. Submeter exige `project_id`, `client` e `work_number`; worker exige obra aprovada; worker nao pode `reviewed`.
- `updateWorkSheet(actor, id, {week_start?, week_end?, client?, work_number?, project_id?, status?, notes?})` (worker nao edita `reviewed`; trigger gera notificacao ao passar a `submitted`)
- `saveWorkSheetWithEntries(actor, {sheet_id?, sheet, entries})` -> `{sheet, entries}`: upsert por `sheet_id` ou pela chave `(worker_id, week_start, project_id)`; entradas com `id` sao update, sem `id` insert.
- `deleteWorkSheet(actor, id)` (worker: so rascunhos proprios)
- `validateWorkSheet(actor, id)` -> `reviewed`; `validateWorkSheets(actor, ids)` -> so `submitted`, devolve `{count}`
- `listWorkEntries(actor, sheet_id)` (ordem: dia 2a..sabado, manha antes de tarde)
- `upsertWorkEntries(actor, sheet_id, entries)` (id -> update; sem id -> insert; devolve todas as entradas da folha)
- `deleteWorkEntry(actor, id)`
- `WorkSheetDTO`: `{...colunas, submitted_at, worker?, project?, work_entries?}`; `worker` = `{id, full_name, email, external_ref}`; `project` = `{id, name, number, client_id, client_name, client?}` (v10.8; campos aditivos).

**Notificacoes**
- `listNotifications(actor, {unread_only?, unsent_only?, order?: "asc"|"desc", limit?})` (default desc, 100; worker negado; API key read permitida)
- `countUnreadNotifications(actor)`, `markNotificationRead(actor, id)`, `markAllNotificationsRead(actor)`, `clearNotifications(actor)` (delete), `markNotificationsEmailed(actor, ids)`, `createNotification(actor, {type?, message, worker_id?, sheet_id?})`

**Convites e tokens**
- `listInvites(actor)`, `createInvite(actor, {code?, label?, expires_at?, role?: "worker"|"admin", requires_approval?, project_ids?})` (codigo gerado se omitido; 3..32 `A-Z0-9_-`; valida project_ids), `deleteInvite(actor, id)`
- `checkInvite(code, config?)` -> `{valid: true, inviteId?, role, requiresApproval, projectIds, source: "db"|"env"} | {valid: false, reason?: "not_found"|"used"|"expired", disabled?}` (usa `INVITE_CODE` como fallback; `config` opcional para testes)
- `consumeInvite(actor, invite_id, user_id)` (atomico; so system/admin; usado por `registerWithInvite`)
- `createInviteToken(actor, {email, full_name, ttl_ms?})` -> `{token (em claro, uma vez), record}` (hash na BD; TTL 7 dias)
- `listInviteTokens(actor, {email?, unused_only?})`, `revokeInviteToken(actor, id)`

**API keys**
- `authenticateApiKey(raw_key)` -> `Actor | null` (SHA-256; `revoked=false`; atualiza `last_used_at`; formato `ldg_<48 hex>`; chaves legadas `eqx_...` continuam validas porque o lookup e' pelo hash)
- `listApiKeys(actor)`, `createApiKey(actor, {client_name, role?: "read"|"admin"})` -> `{key (uma vez), record}`, `revokeApiKey(actor, id)`. Gestao apenas por sessao hr/admin/system.

**Email log**
- `listWeeklyEmailLog(actor, {worker_id?, week_start?, email_type?})`
- `recordWeeklyEmail(actor, {worker_id, week_start, email_type})` -> `{recorded}` (idempotente via unique; `onConflictDoNothing`)

**Rubricas**
- `listRubricas(actor, {bucket?, owner_id?})` (worker: so as proprias)
- `getRubrica(actor | null, bucket, path)`: `is_public` permite anonimo; caso contrario dono, hr/admin, API key ou system; `UNAUTHENTICATED`/`FORBIDDEN`/`NOT_FOUND`
- `createRubrica(actor, {bucket?, path, owner_id?, mime_type, size_bytes, is_public?})` (worker: forca owner=self e `is_public=false`)
- `deleteRubricaMetadata(actor, bucket, path)` (dono ou admin)

### Como usar nas paginas/rotas

```ts
// Server Component / Server Action / Route Handler (Node)
import { requireActor, requireRole } from "@/lib/auth";
import { getBackend, toHttpError } from "@/lib/backend"; // toHttpError em "@/lib/backend/http"
import { redirect } from "next/navigation";

export default async function Page() {
  const actor = await requireActor(); // redirecionar para /auth/login se null numa pagina
  const backend = getBackend();
  const sheets = await backend.listWorkSheets(actor, { week_start: "2026-12-14", include_entries: true, include_worker: true });
  // ...
}
```

Em Route Handlers, envolver em `try/catch` e devolver `NextResponse.json(body, {status, headers})` com `toHttpError(error)`; em paginas, `getCurrentUser()`/`requireUser()` e `redirect("/auth/login")` quando `null` (ou usar `requireRole` e apanhar `UnauthenticatedError`/`ForbiddenError`).

Para API/MCP:
```ts
import { getApiKeyActor } from "@/lib/auth";
import { getBackend } from "@/lib/backend";
const actor = await getApiKeyActor(request);
if (!actor) return NextResponse.json({error: "Nao autorizado."}, {status: 401});
const backend = getBackend();
// actor.role === "read" ou "admin"; escrita: backend lanca ForbiddenError
```
`getRequestActor(request)` tenta API key e depois sessao.

---

## 5. Storage local

Ficheiros: `src/lib/storage/{paths,local,index,client}.ts`, rotas `src/app/api/storage/rubricas/route.ts` (POST upload) e `src/app/api/storage/[...path]/route.ts` (GET/DELETE).

- **Layout**: `<STORAGE_DIR>/rubricas/<ownerId>/<uuid>.<ext>` (privado) e `<STORAGE_DIR>/branding/<nome>` (publico). `STORAGE_DIR` default `./data/storage`.
- **Tipos**: png, jpg, gif, webp, svg; rubricas max 500 KB; verifica assinatura do conteudo (magic bytes / `<svg`). Branding max 2 MB (png/jpg/gif/webp/svg).
- **Path safety**: `normalizeStoragePath`, `assertSafeSegment`, `resolveWithinRoot`; rejeita `..`, caminhos absolutos, `\`, NUL, segmentos invalidos; leitura rejeita symlinks e confirma `realpath` dentro da raiz. Escrita atomica com `O_EXCL` e modo `0600`.
- **URLs**: `publicUrl('rubricas', <path>)` -> `/api/storage/rubricas/<owner>/<file>`; branding -> `/api/storage/branding/<name>`.
- **GET `/api/storage/branding/<nome>`**: publico, `Cache-Control: public`.
- **GET `/api/storage/rubricas/<owner>/<file>`**: verifica metadados e dono/role (dono, hr/admin, API key; anonimo so se `is_public`); 401/403/404; `Cache-Control: private, no-store`; `X-Content-Type-Options: nosniff`; CSP `default-src 'none'; style-src 'unsafe-inline'; sandbox`; `Referrer-Policy: no-referrer`.
- **DELETE `/api/storage/rubricas/<owner>/<file>`**: dono ou hr/admin; apaga ficheiro e metadados.
- **POST `/api/storage/rubricas`**: multipart campo `file`; exige sessao; dono = utilizador autenticado; devolve 201 `{path, url, rubrica}`. Limite 500 KB; erros via `toHttpError` (400/401/413).
- **`getStorageService()`** (server): `uploadRubrica(actor, {data, mimeType})`, `readRubrica(actor|null, path)`, `deleteRubrica(actor|null, path)`, `publicUrl(path)`, `getRubricaDataUrl(path)` (data URL para Word/exportacoes), `getRubricaBuffer(path)`, `putBranding`, `getBranding`, `publicBrandingUrl`.
- **Cliente** (`@/lib/storage/client`): `uploadRubricaFile(file)`, `deleteRubricaFile(path)`, `rubricaUrl(path)`, `brandingUrl(name)`, `extractRubricaPathFromUrl(value)`. **Nao importar `@/lib/storage` no browser** (tem `fs`/`pg`).
- **SignatureField**: substituir `supabase.storage.from("rubricas").upload/getPublicUrl` por `uploadRubricaFile(file)` (devolve `{path, url}`; guardar `url` em `entry.signature`). Em caso de erro mostrar `error.message`.
- **Exportacoes**: para incluir a assinatura como imagem no `.doc`/HTML, converter com `getRubricaDataUrl(extractRubricaPathFromUrl(entry.signature))`; se for texto legado, manter o texto. O URL normal exige sessao, por isso o data URL e' preferivel em ficheiros descarregados.
- **Branding**: `putBranding`/`getBranding` para logos servidos localmente; `public/brand/eqx-logo.svg` e `public/brand/favicon_eqx.png` continuam servidos estaticamente pelo Next. `NEXT_PUBLIC_LOGO_URL` pode apontar para `/brand/eqx-logo.svg` ou `/api/storage/branding/<nome>`.

---

## 6. Email

Ficheiros: `src/lib/email/{transport,templates,index}.ts`.

- **Transporte** (`createEmailTransportFromConfig(config)`): `smtp` (Nodemailer, `SMTP_*`, TLS verify configuravel por `SMTP_TLS_REJECT_UNAUTHORIZED=false`), `gmail` (`service: "gmail"`, `GMAIL_USER`/`GMAIL_APP_PASSWORD`), `json` (captura em memoria, `createJsonTransport({log:false})` para testes), `none` (desativado). `auto` resolve por `resolveEmailTransport`.
- **`createEmailService(config, transportOverride?)`** / `getEmailService()`:
  - `configured`, `kind`, `send(message)`, `sendRendered(to, rendered)`.
  - `sendInvite({to, fullName, token})` -> link `${APP_URL}/auth/set-password?token=...`
  - `sendResendInvite`, `sendPasswordReset({to, fullName, token})` -> `${APP_URL}/auth/reset-password?token=...`
  - `sendNotification({to, message})`, `sendNotificationDigest({to, notifications})`
  - `sendWeeklyReminder({to, fullName, weekStart?})`, `sendWeeklyStats({to, fullName, totalHours, sheetsCount})`, `sendFridayReminder({to, fullName})`
  - `sendCustom({to, subject, bodyText, vars})` (placeholders `{name}`, `{email}`, `{week_start}`, `{week_end}`, `{total_hours}`, `{sheets_count}`, `{obra_atual}`).
  - Sem transporte configurado, `send` devolve `{sent:false, skipped:true, reason}` (nao lanca) para nao falhar criacao de utilizadores; erros de envio lancam `EmailSendError`.
- **Templates**: layout HTML com marca configurável (`renderLayout`), `escapeHtml`, `inviteEmailTemplate`/`resendInviteEmailTemplate`/`passwordResetEmailTemplate`, `notificationEmail`/`notificationDigestEmail`, `weeklyReminderEmail`/`weeklyStatsEmail`/`fridayReminderEmail`, `customEmail`. Por omissão, marca EQX Folha de Serviço e logo local `/brand/eqx-logo.svg`; `NEXT_PUBLIC_LOGO_URL` aceita absoluto ou caminho; cores: `NEXT_PUBLIC_EMAIL_ACCENT`/`NEXT_PUBLIC_EMAIL_BUTTON_TEXT`/`NEXT_PUBLIC_BRAND_PRIMARY`.
- **Cron local** (`src/lib/cron/local.ts`, `runLocalCron({method?, now?, config?, db?, emailService?})`):
  1. Notificacoes por enviar -> `ADMIN_EMAIL` (digest se `ADMIN_DIGEST=true`; senao 1 email por notificacao); marca `emailed_at`.
  2. Domingo: lembrete a trabalhadores sem folha na semana que terminou no sabado anterior + resumo semanal a todos os trabalhadores com email; dedup por `weekly_email_log`.
  3. Sexta: lembrete da semana atual a quem nao submeteu; dedup `reminder_friday`.
  - **Correcao deliberada**: no modo local, o domingo usa `startOfWeek(now)` (semana que terminou no sabado anterior). O codigo cloud legado usava `subDays(now, 7)` e ficava uma semana atras; ao migrar o cron cloud, alinhar ou manter o comportamento antigo de forma explicita.
  - `POST` em modo digest e' ignorado (como no legado).
  - Tal como no codigo legado, os lembretes de domingo/sexta consideram qualquer folha existente para a semana como submetida (mesmo em `draft`); se se pretender exigir `submitted`, filtrar por `status` em `runLocalCron`.
  - Sem transporte configurado devolve `{skipped:true, reason}`.
- **Agenda e automacao** (`src/lib/cron/schedule.ts`, `src/lib/cron/automation.ts`, `src/lib/cron/display.ts`, `src/lib/backend/local/email-automation.ts`):
  - Matcher cron interno (5 campos, `*`, listas, intervalos, passos, domingo `0`/`7`), sem dependencias novas; validacao no servidor (intervalos, limites, sem metacaracteres, max. 100 chars, pelo menos uma ocorrencia futura); avaliacao no fuso `TZ` (por omissao `Europe/Lisbon`), com DST tratado por hora local de parede.
  - `runScheduledCron`: le `email_automation_settings` (fallback `CRON_SCHEDULE`), respeita `enabled`, verifica se o minuto local corresponde a agenda, faz claim atomico do minuto (`last_scheduled_slot`) para dedupe, corre `runLocalCron` e grava `last_run_*`. Em erro (ou falhas parciais) regista `error`/`partial` e o minuto seguinte do cron tenta de novo. `POST` em `ADMIN_DIGEST=1` mantem o skip legado.
  - `runManualCron`: executa sempre fora da agenda; com `enabled=false` executa na mesma e devolve `warning`; nao altera configuracao nem dedupe agendado.
  - `runCronNow` (Server Action admin/RH) e `?force=1`/`?manual=1` usam `runManualCron`; `runCronIfDue` (usado pelo `EmailTrigger`) usa `runScheduledCron`.
  - `getEmailAutomationSettings`/`updateEmailAutomationSettings` no backend local: leitura/escrita admin/RH (worker -> 403; sem segredos); validacao da agenda no servidor; `updated_by` preenchido para utilizadores.
- **Rota `/api/cron/notify-emails`**: `GET` e `POST`. Com `DATA_BACKEND=local`, exige `Authorization: Bearer $CRON_SECRET` (sem `CRON_SECRET` -> 503; errado -> 401) e corre `runScheduledCron` por omissao, ou `runManualCron` com `?force=1`/`?manual=1`. Com `DATA_BACKEND` diferente, mantem o codigo Supabase legado (incluindo `x-vercel-cron`/pg_net). O sidecar chama o endpoint a cada minuto (`* * * * *`); a agenda ativa/desativada e decidida pela app, sem restart do cron.

---

## 7. Healthcheck

`GET /api/health` (sem auth, `no-store`):
- `200 {status:"ok", backend:"local", db:"ok", email:"configured"|"disabled", emailTransport:"smtp"|..., timestamp}`.
- `503` se a configuracao ou a BD falharem (`{status:"error", backend, db:"error", error, timestamp}`) ou no modo cloud se faltar configuracao Supabase minima. Nunca expoe segredos. Usado pelo Docker/compose.

---

## 8. Mapa Supabase atual -> backend local (app-refactor)

Ficheiros ainda com Supabase (63): ver lista na secao 9. Para cada um, substituir as chamadas conforme a tabela. `A = await requireActor()` (ou `requireRole`), `B = getBackend()`, `S = requireUser()`. `id` de utilizador = `S.id` / `A.userId`.

### 8.1 `src/app/hr/actions.ts` (Server Actions)

| Chamada atual | Substituir por |
|---|---|
| `work_sheets.update({status:"reviewed"}).eq("id", id)` | `B.validateWorkSheet(A, id)` |
| `.in("id", ids).eq("status","submitted")` | `B.validateWorkSheets(A, ids)` |
| `profiles.update(data).eq("id", userId)` | `B.updateProfile(A, userId, data)` |
| `adminUpdateUser` (Supabase Admin API): email/password | `B.updateProfile(A, userId, {email})` e `B.adminSetPassword(A, userId, password)` (ou `auth.changeOwnPassword`) |
| `clients.insert/update/delete` | `B.createClient`, `B.updateClient`, `B.deleteClient` (v10.10: nome unico; delete bloqueado com obras) |
| `projects.update({client_id:null})` + `clients.delete` | `B.deleteClient(A, id)` (v10.10: bloqueia com 409 se houver obras; ja nao desassocia) |
| `projects.insert/update/delete` | `B.createProject`, `B.updateProject`, `B.deleteProject` |
| `invites.insert/delete` | `B.createInvite`, `B.deleteInvite` |
| `worker_projects.update(status approved)` | `B.setWorkerProjectStatus(A, workerId, projectId, "approved")` |
| `worker_projects.delete` | `B.removeWorkerProject(A, workerId, projectId)` |
| `api_keys.insert` (prefixo `ldg_`) | `B.createApiKey(A, {client_name, role})` (devolve `key` uma vez) |
| `api_keys.update({revoked:true})` | `B.revokeApiKey(A, id)` |

### 8.2 Rotas API

| Ficheiro | Chamadas atuais | Substituir por |
|---|---|---|
| `api/create-user/route.ts` | `auth.admin.createUser`, `profiles.update`, `invite_tokens.insert`, Gmail | `authService.provisionInvite(A, {email, full_name, role, project_ids})`; enviar com `getEmailService().sendInvite({to, fullName, token})`; rate limit; `toHttpError`. Resposta `{success:true, message}` (e `userId` se a UI precisar). |
| `api/resend-invite/route.ts` | `profiles.select`, `invite_tokens.insert`, Gmail | `authService.resendInvite(A, userId)`; `sendResendInvite`; `toHttpError`. |
| `api/set-password/route.ts` | `invite_tokens` lookup/update, `auth.admin.updateUserById`, `profiles.update({onboarded})` | `authService.consumeInviteToken({token, password, ip})`; devolver `{success:true, email}`; `toHttpError`. |
| `api/check-invite/route.ts` | `invites.select`/fallback `INVITE_CODE` | `B.checkInvite(code)`; mover para `/api/auth/check-invite` ou manter; `toHttpError`. |
| `api/use-invite/route.ts` | `invites.update({used_by, used_at})` | `B.consumeInvite(SYSTEM_ACTOR, inviteId, userId)` (ou deixar o registo atomico em `registerWithInvite`; a rota pode ser removida). |
| `api/assign-invite-obras/route.ts` | `invites.select`, `worker_projects.upsert` | `B.listInvites`/leitura do convite + `B.assignWorkerProject(A, {worker_id, project_id, status:"approved"})`; idealmente feito dentro de `registerWithInvite`. |
| `api/create-user` e `api/resend-invite` enviam `set-password` link | `NEXT_PUBLIC_APP_URL` | `getEmailService()` usa `APP_URL`; templates atuais. |
| `api/update-profile/route.ts` | `profiles.update` | `B.updateProfile(A, userId, {full_name})` (worker so o proprio). |
| `api/update-user/route.ts` | `auth.admin.updateUserById` | `B.updateProfile(A, userId, {email})` + `B.adminSetPassword(A, userId, password)`; se `S.id === userId` e so password: `auth.changeOwnPassword`. |
| `api/users/[id]/route.ts` (DELETE) | login email/password + `auth.admin.deleteUser` | `S = requireRole("admin","hr")`; validar `ADMIN_DELETE_PASSWORD` (ou credenciais) e chamar `B.deleteUser(S-as-actor, id)`; `toHttpError`. |
| `api/cron/notify-emails/route.ts` | Supabase + Gmail (cloud) | **Ja migrado**: branch local usa `runLocalCron`; o codigo cloud fica no mesmo ficheiro. |
| `api/send-emails/route.ts` | `profiles.select`, Gmail | `S = requireRole("admin","hr")`; `B.listProfiles(S, {role:"worker"})`/`getProfile` para emails; `getEmailService().sendCustom`; `toHttpError`; placeholder vars. |
| `api/export-sheet/[id]/route.ts` | `work_sheets.select`, `profiles.select`, Supabase auth | `S = requireUser()`; `B.getWorkSheet(S-as-actor, id, {...})` (ja aplica dono/admin); assinaturas via `getRubricaDataUrl(extractRubricaPathFromUrl(e.signature))`; `toHttpError`. |
| `api/v1/clientes/route.ts` + `clientes/[id]/route.ts` | `clients.select/insert/update/delete` | v10.10: `GET` (read/admin; `q`/`sort`/`order`/`projects_count`), `POST`/`PATCH`/`DELETE` (chave admin; validacao, unicidade, guarda de obras, auditoria) via `B.listClients`/`createClient`/`updateClient`/`deleteClient`; `no-store`; cloud `GET` inalterado e restantes `501`. |
| `api/v1/obras/route.ts` + `obras/[id]/route.ts` | `projects.select/insert/update/delete` | v10.10: `GET` (read/admin; `q`/`client_id`/`sort`/`order`/`sheets_count`), `POST`/`PATCH`/`DELETE` (chave admin; `client_id` obrigatorio/valido, guarda de folhas/atribuicoes, auditoria) via `B.listProjects`/`createProject`/`updateProject`/`deleteProject`; `no-store`; cloud `GET` inalterado e restantes `501`. |
| `api/v1/trabalhadores/route.ts` | `profiles.select` | `getApiKeyActor`; `B.listProfiles(actor)`. |
| `api/v1/folhas/route.ts` | `work_sheets.select` com join worker | v10.8: `authenticateApiV1` (read/admin); valida `status`/`week_start`/`since`/`limit`/`offset`; `B.listWorkSheets(actor, {status, week_start, since, include_entries:true, include_worker:true, include_project:true, order_by:"submitted_at", order_dir:"desc", offset, limit})` (default 100, max 200); resposta aditiva com `submitted_at`, `updated_at`, `hours` (`calcHours`), `worker` (id/email/external_ref) e `project` (client_id/client_name); sem notas/entradas/assinaturas. Cloud mantem resposta anterior (filtros validados; `since` por `updated_at`). |
| `api/v1/folhas/[id]/route.ts` | `work_sheets.select` + entries | `getApiKeyActor`; `B.getWorkSheet(actor, id, {include_entries:true, include_worker:true, include_project:true})` (404 se `NotFoundError`). |
| `api/v1/folhas/[id]/validar/route.ts` | `work_sheets.update` | `getApiKeyActor`; `B.validateWorkSheet(actor, id)` (API key read -> 403). |
| `api/v1/folhas/[id]/exportar/route.ts` | `work_sheets.select` | `getApiKeyActor`; `B.getWorkSheet`; helper de exportacao (reutilizar o do `export-sheet`). |
| `api/mcp/route.ts` | inumeras chamadas Supabase + `authenticateApiKey` | `getApiKeyActor`; `B.*` para todas as ferramentas. Mapa por ferramenta: `listar_trabalhadores` -> `listProfiles({role})`; `listar_folhas` -> `listWorkSheets({week_start, status})`; `detalhe_folha` -> `getWorkSheet`; `listar_clientes` -> `listClients`; `listar_obras` -> `listProjects`; `validar_folha` -> `validateWorkSheet`; `exportar_folha` -> `getWorkSheet` + export; `criar_obra`/`apagar_obra` -> `createProject`/`deleteProject`; `criar_cliente`/`apagar_cliente` -> `createClient`/`deleteClient`; `apagar_trabalhador` -> `deleteUser`; `atribuir_obra_folha` -> `updateWorkSheet`; `apagar_varios` -> `deleteUser` em loop; `criar_varias_obras` -> `createProject` em loop; `atribuir_obra` -> `assignWorkerProject`; `criar_convite`/`apagar_convite` -> `createInvite`/`deleteInvite`; `criar_conta` -> `provisionInvite` + `sendInvite`; `editar_obra`/`editar_cliente` -> `updateProject`/`updateClient`; `remover_atribuicao` -> `removeWorkerProject`. Escrita: `B` valida `API key admin`; leitura por `read`. Remover `canWrite`/`api-auth` Supabase. |
| `lib/api-auth.ts` | `authenticateApiKey` Supabase, `canWrite`, `RATE_LIMITED` | Substituir imports por `getApiKeyActor`/`B.authenticateApiKey` + `canWrite` local (`actor.kind==="apiKey" && actor.role==="admin"`). Pode ficar como wrapper fino para compatibilidade. |

### 8.3 Paginas Server Components (`src/app/**/page.tsx`)

Padrao: `const user = await requireUser()` (ou `getCurrentUser` + redirect) e `B.list*/get*`; agregacoes (horas, contagens) ficam na pagina com os helpers `calcMinutes`/`formatMinutes` de `@/lib/utils`.

| Ficheiro | Chamadas atuais | Substituir por |
|---|---|---|
| `app/page.tsx` | `auth.getUser`, `profiles.select(role)` | `getCurrentUser()`; redirect `/hr` ou `/worker/dashboard`; (em modo local o middleware ja redireciona `/`; manter fallback) |
| `app/hr/page.tsx` | `profiles`, `work_sheets` + `work_entries` + `worker` | `requireRole("admin","hr")`; `B.listProfiles(A,{role:"worker"})`; `B.listWorkSheets(A,{week_start:ws, include_entries:true, include_worker:true})`; `B.listWorkSheets(A,{include_entries:true, limit:200})` |
| `app/hr/clients/page.tsx` | `clients` + `projects(count)`, `projects`, `work_sheets` | `B.listClients(A)` (inclui `projects[0].count`), `B.listProjects(A)`, `B.listWorkSheets(A,{limit:1000})` |
| `app/hr/clients/[id]/page.tsx` | `clients.select`, `projects`, `work_sheets` | `B.getClient(A,id)`, `B.listProjects(A,{client_id:id})`, `B.listWorkSheets(A,{limit:1000})` |
| `app/hr/projects/page.tsx` | `projects` + client, `work_sheets` + worker, `clients`, `worker_projects` | `B.listProjects(A)`, `B.listWorkSheets(A,{include_worker:true, limit:1000})`, `B.listClients(A)`, `B.listWorkerProjects(A)` |
| `app/hr/projects/[project]/page.tsx` | `projects` + client, `work_sheets` + entries + worker, `worker_projects`, `clients` | `B.getProject(A,pid)`, `B.listWorkSheets(A,{project_id:pid, include_entries:true, include_worker:true, limit:500})`, `B.listWorkerProjects(A,{project_id:pid})`, `B.listClients(A)` |
| `app/hr/projects/requests/page.tsx` | `worker_projects` pending + join worker/project | `B.listPendingProjectRequests(A)` |
| `app/hr/users/[id]/page.tsx` | `profiles.single`, `work_sheets` + entries | `B.getProfile(A,id)`; `B.listWorkSheets(A,{worker_id:id, include_entries:true, limit:52})`; `notFound()` em `NotFoundError` |
| `app/hr/folhas/[id]/page.tsx` (v10.8) | novo | `requireAdminPage`; `B.getWorkSheet(A, id, {include_entries:true, include_worker:true, include_project:true})`; `notFound()` em `NotFoundError`/`ValidationError`; leitura apenas, link para `/hr/users/<worker_id>`; cloud -> `notFound()`. |
| `app/hr/notifications/page.tsx` | `notifications.select` | `B.listNotifications(A)` |
| `app/hr/invites/page.tsx` | `invites`, `projects` | `B.listInvites(A)`, `B.listProjects(A)` |
| `app/hr/emails/page.tsx` | `profiles`, `worker_projects` | `B.listProfiles(A,{role:"worker"})`, `B.listWorkerProjects(A)` |
| `app/hr/api-keys/page.tsx` | `api_keys` | `B.listApiKeys(A)` |
| `app/hr/mcp/page.tsx` | `api_keys` (count/lista) | `B.listApiKeys(A)` |
| `app/hr/reports/page.tsx` | `work_sheets` + entries + worker | `B.listWorkSheets(A,{include_entries:true, include_worker:true, ...})` |
| `app/hr/settings/page.tsx` | `profiles` | `B.getProfile(A, A.userId)` |
| `app/worker/dashboard/page.tsx` | `work_sheets` + entries + project | `S = requireUser()`; `B.listWorkSheets(A,{worker_id:S.id, include_entries:true, include_project:true, limit:60})` |
| `app/worker/sheet/[id]/page.tsx` | `work_sheets` + entries + project | `S`; `B.getWorkSheet(A,id)` (dono/admin; 404/403 -> `notFound()`); `project` do DTO |
| `app/worker/sheet/new/page.tsx` | `worker_projects` approved + project/client, `work_sheets` maybeSingle | `B.listProjects(A)` (worker: so aprovadas, com client), `B.getWorkSheetByKey(A,{worker_id:S.id, week_start, project_id})` |
| `app/worker/settings/page.tsx` | `profiles`, `work_sheets` + entries, `worker_projects` approved | `B.getProfile(A,S.id)`, `B.listWorkSheets(A,{worker_id:S.id, include_entries:true})`, `B.listWorkerProjects(A,{status:"approved"})` |

### 8.4 Componentes client e layouts

Nao podem chamar `getBackend()` (Node/DB). Opcoes: (a) passar dados do Server Component como props (preferivel para leitura); (b) Server Actions para mutacoes; (c) criar Route Handlers finos que usam `requireActor`/`requireRole` + `B` e devolvem JSON. Sugestao de endpoints (todos Node, auth por sessao; `toHttpError`):
- `/api/local/me` (perfil atual), `/api/local/notifications` (list/count/mark/clear), `/api/local/worker-projects` (list/assign/remove), `/api/local/sheets` (list/get/save/validate/delete), `/api/local/clients`, `/api/local/projects`, `/api/local/users`, `/api/local/invites`, `/api/local/api-keys`, `/api/local/emails/send`.
- Ou usar Server Actions em `src/app/hr/actions.ts` e `src/app/worker/actions.ts` (recomendado para mutacoes; dispensa endpoints).

| Ficheiro | Chamadas atuais | Substituir por |
|---|---|---|
| `app/hr/layout.tsx` | `auth.getUser`, `supabase.auth.signOut`, `profiles`, `notifications count` | `signOut()` de `next-auth/react`; dados (nome, contagem nao lidas) via Server Component wrapper/layout server ou endpoint; `useSession()` se necessario |
| `app/worker/layout.tsx` | `auth.getUser`, `signOut`, `profiles` | idem |
| `app/hr/actions.ts` | ver 8.1 | Server Actions com `requireActor`/`B`; `revalidatePath` mantem-se |
| `app/hr/BulkValidate.tsx` | `markManyAsReviewed` action | Server Action `validateWorkSheets` (ja em actions) |
| `app/hr/projects/[project]/ProjectDetailClient.tsx` | `work_sheets.update({status})` | action `validateWorkSheet` |
| `app/hr/notifications/MarkReadButton.tsx` | `notifications.update({read:true})` | action `markNotificationRead` |
| `app/hr/notifications/ClearAllButton.tsx` | `notifications.delete().not("id",...)` | `B.clearNotifications(A)`; disparar evento `notif-cleared` |
| `app/hr/notifications/EmailTrigger.tsx` | fetch `/api/cron/notify-emails` | continua; com `CRON_SECRET` (ou usar action local que chama `runLocalCron`) |
| `app/hr/users/UsersPageClient.tsx` | `profiles`, `work_sheets`, `projects` | props do servidor ou `/api/local/users`; `resend-invite` -> `resendInvite` |
| `app/hr/users/[id]/UserProfileClient.tsx` | `projects`, `worker_projects` CRUD, `update-profile`/`adminUpdateUser` | props + actions `assignWorkerProject`/`removeWorkerProject`; `B.updateProfile`/`B.adminSetPassword`; export via `/api/export-sheet/[id]` |
| `app/hr/users/[id]/DeleteUserButton.tsx` | `/api/users/[id]` (email/password) | action/rota com `requireRole` + `ADMIN_DELETE_PASSWORD` + `B.deleteUser` |
| `app/hr/users/AddUserButton.tsx` | `/api/create-user` | action/rota `provisionInvite` + `sendInvite` |
| `app/hr/users/BulkActions.tsx`, `BulkTransfer.tsx` | `projects`, `worker_projects.upsert`, delete users | actions `assignWorkerProject`/`deleteUser`; props de projetos |
| `app/hr/clients/AddClientButton.tsx`, `EditClient.tsx` | `clients.insert/update` | actions `createClient`/`updateClient` |
| `app/hr/projects/AddProjectGlobal.tsx`, `[project]/EditProject.tsx`, `clients/[id]/AddProjectButton.tsx` | `projects.insert/update` | actions `createProject`/`updateProject` |
| `app/hr/invites/InviteManager.tsx` | `invites`, `projects`, create/delete | actions `createInvite`/`deleteInvite`; props |
| `app/hr/emails/EmailClient.tsx`, `ComposerModal.tsx` | `work_sheets` + entries, `/api/send-emails` | props/`/api/local/sheets`; `/api/send-emails` migrado (8.2) |
| `app/hr/api-keys/ApiKeysClient.tsx` | `api_keys` via actions | actions `createApiKey`/`revokeApiKey` |
| `app/hr/settings/SettingsForm.tsx`, `EditProfile.tsx` | `profiles.update`, `/api/update-profile` | action `updateProfile` |
| `app/worker/settings/WorkerSettingsClient.tsx` | `/api/update-profile`, `supabase.auth.updateUser` | action `updateProfile` (full_name) + `changeOwnPassword` |
| `components/SheetForm.tsx` | `auth.getUser`, `work_sheets` insert/update/select, `work_entries` insert/update | action `saveWorkSheetWithEntries` (server) com o payload `{sheet, entries}`; remover `createClient()`; `worker_id` vem da sessao |
| `components/SignatureField.tsx` | `supabase.storage.from("rubricas")` | `uploadRubricaFile` (`@/lib/storage/client`); `value` = `url`; opcional `deleteRubricaFile` |
| `app/auth/login|signup|set-password|reset-password/page.tsx` | `supabase.auth.*` | paginas locais com `signIn("credentials")`/`signOut` + rotas da secao 3; manter variante cloud enquanto `DATA_BACKEND=supabase` (ou remover Supabase quando o cloud for desligado) |
| `app/auth/*` e `app/page.tsx` | ver acima | idem |
| `components/MonthCalendar.tsx` | (apenas tipos/imports) | verificar; sem chamadas de dados |
| `lib/api-auth.ts` | ver 8.2 | wrapper para `getApiKeyActor`/backend |
| `middleware.ts` | branch Supabase | branch local ja existe; apos migrar paginas, o branch Supabase pode ser removido quando o modo cloud for desligado |

### 8.5 Ordem recomendada do app-refactor

1. Rotas de auth locais + paginas `/auth/login`, `/auth/signup`, `/auth/set-password`, `/auth/reset-password` (com deteccao `DATA_BACKEND=local`); validar login/logout/convite/reset no browser.
2. Layouts `hr`/`worker` e `app/page.tsx` (sessao, signOut, contagem de notificacoes).
3. Paginas Server Components de leitura (`hr` dashboard, clientes, obras, utilizadores, notificacoes, relatorios, worker dashboard/settings/sheet) usando `B.list*/get*`.
4. Server Actions em `hr/actions.ts` + `worker/actions.ts`; ligar botoes/modais.
5. `SheetForm` + `SignatureField` (o fluxo critico de submissao e rubricas).
6. API v1 + exportacoes + MCP (API keys locais; remover Supabase de `src/app/api/mcp`, `src/lib/api-auth.ts`).
7. Remover imports Supabase das paginas/componentes restantes; `grep -rn "@supabase\|lib/supabase" src` deve ficar so em `src/lib/supabase/*` (ou zero, se o modo cloud for retirado).
8. Atualizar testes/e2e e a documentacao (`docs/LOCAL.md` secao "Primeiro acesso" so fica verdadeira depois do passo 1-5; neste momento o login local via API funciona, mas as paginas `/hr` e `/worker` ainda usam Supabase e devolvem 500 sem env Supabase).

---

## 9. Estado atual e pendencias

**Concluido e verificado**
- Schema Drizzle + 3 migracoes + triggers; `db:migrate` idempotente em Postgres 16 (testado 3x).
- Scripts `db:migrate`, `db:seed`, `create-admin` (idempotentes; testados em Postgres real).
- Backend local completo (utilizadores/perfis, clientes, obras, atribuicoes, folhas/entradas, notificacoes, convites/tokens, API keys, weekly email log, rubricas) com autorizacao worker/hr/admin/API key/system.
- Auth.js v5: Credentials + Argon2id + JWT cookie HttpOnly/SameSite/Secure (quando https) + `token_version`; helpers `auth`, `getCurrentUser`, `requireUser`, `requireRole`, `getSessionActor`, `requireActor`, `getApiKeyActor`; servico de convites/reset/provision/resend/change password; rate limit em memoria; rota `/api/auth/[...nextauth]`; middleware local.
- Storage local (rubricas privadas + branding publico), rotas GET/DELETE/POST, helpers client e exportacao.
- Email (SMTP/Gmail/json/none), templates, cron local, rota `/api/cron/notify-emails` com branch local; health `/api/health`.
- Testes: 10 ficheiros unitarios (99 testes) + 3 integracao (27 testes em Postgres real, saltados sem `TEST_DATABASE_URL`), incluindo matcher cron/DST e definicoes/agendamento/dedupe/endpoint de emails automaticos.
- Smoke HTTP manual: health 200; login NextAuth 200 + cookie `HttpOnly/SameSite=Lax`; sessao com role; `/hr` sem sessao -> 307; worker -> `/hr` 307; storage upload/GET (dono 200, anonimo 401, outro worker 403); cron 401 sem segredo / 200 com Bearer; rate limit (11a tentativa `rate_limited`); reset via `create-admin --reset-password` invalida cookie antigo (sessao null).
- `npm run build` passa sem nenhuma env (como no builder Docker) e com env cloud dummy; `npm run typecheck` passa. `next.config.js`: `experimental.serverComponentsExternalPackages: ["@node-rs/argon2"]`.

**Concluido no app-refactor**
- Rotas finas de auth locais: `/api/auth/register`, `/api/auth/set-password`, `/api/auth/forgot-password`, `/api/auth/reset-password`, `/api/auth/change-password`, `/api/auth/check-invite` (mais `/api/auth/[...nextauth]`). Validacao de `ADMIN_DELETE_PASSWORD` em `/api/users/[id]` (DELETE) com comparacao em tempo constante; `ADMIN_DELETE_PASSWORD` ausente -> 503.
- Paginas `/auth/*` com deteccao `DATA_BACKEND=local`: login/signup/set-password/reset-password usam Auth.js + rotas/acoes locais; componentes cloud Supabase mantidos (`*CloudForm.tsx`) para o modo cloud.
- Layouts `hr`/`worker` e `/hr/*`, `/worker/*`, `/` usam `requireRole`/`requireUser`/`getSessionActor` + `getBackend()` em modo local; ramos cloud mantidos (`HRCloudLayout`, `WorkerCloudLayout`, fetch Supabase). Worker so ve os seus dados (backend forca `worker_id`); admin/RH conforme matriz.
- `hr/actions.ts` e `worker/actions.ts`: Server Actions com ramo local (backend/auth) e ramo cloud legado; `SheetForm`, `SignatureField`, users/invites/clients/projects/notifications/emails/api-keys/settings ligados a estas acoes/props.
- `SheetForm` usa a action `saveWorkerSheet`; `SignatureField` usa `uploadRubricaFile` (`/api/storage/rubricas`); o ramo cloud do upload mantem o Storage Supabase. Rubricas embebidas em exportacoes via `getRubricaDataUrl` (`src/lib/export/work-sheet-doc.ts`).
- API v1, `export-sheet`, `send-emails`, `create-user`, `resend-invite`, `set-password`, `update-profile`, `update-user`, `users/[id]`, `check-invite` e MCP usam backend/auth/storage locais em modo local; ramos cloud legados mantidos. `/api/use-invite` e `/api/assign-invite-obras` respondem 410 em modo local (o registo e atomico em `/api/auth/register`).
- `src/lib/api-auth.ts` e wrapper local (`getApiKeyActor`); autenticacao cloud legada ficou em `src/lib/supabase/api-auth.ts`. Chaves `ldg_` e legadas `eqx_` validas por hash; roles read/admin; rate limit 60/min por IP.
- `external_ref`: exposto em `listar_trabalhadores` (MCP e `/api/v1/trabalhadores?external_ref=...`) e em `GET /api/v1/trabalhadores/:external_ref` (modo local).
- `EmailTrigger` em modo local chama a action `runCronIfDue` (so executa se o minuto corresponder a agenda e se os emails estiverem ativos; sessao admin/RH; sem expor `CRON_SECRET`); a execucao manual usa `runCronNow`/botao **Executar agora**; cron local continua a usar templates/backend/email locais.
- Validado com Postgres 16 temporario: `npm run typecheck`, `npm run lint`, `npm test` (85/85 com `TEST_DATABASE_URL`), `npm run build` sem env e smoke HTTP local (auth, paginas HR/worker, convites/registo, folha via Server Action, validacao, API v1, MCP, rubricas, exportacao Word com rubrica, cron, emails, delete com `ADMIN_DELETE_PASSWORD`).

**Limitacoes / pendencias**
- E2E de browser (cliques/formularios) nao foi executado nesta fase (sem browser no ambiente); os formularios foram validados por GET das paginas e pelos mesmos endpoints/acoes exercitados por HTTP.
- Sem testes HTTP automatizados das rotas NextAuth/API/storage/cron (smoke manual); `vitest` cobre unitarios + integracao do backend.
- `listar_convites` exige API key `admin` no modo local (contrato de autorizacao); no cloud legado continua acessivel a chaves read. Documentado em `docs/MCP.md`.
- `criar_trabalhador` (MCP) nao devolve o token do convite; o admin deve usar email configurado ou o fluxo de recuperacao de password.
- Modo cloud: os ramos Supabase foram preservados e o build compila, mas nao foi testado contra uma instancia Supabase real; `external_ref` e apenas modo local. Sem adapter Supabase para a interface `Backend`.
- `docs/LOCAL.md` pertence ao compose-brand (nao alterado); o primeiro acesso fica funcional com o app-refactor.
- `npm run build` regenera `public/sw.js` (next-pwa); artefacto de build, nao commitar.
- Rate limit em memoria (instancia unica); sem Redis.
- Emails: sem verificacao de email; sem reenvio automatico de falhas; SMTP sem fila.

---

## 10. Testes

- `npm test`: unitarios (`src/__tests__/*.test.ts`, exceto integracao) + integracao saltada se `TEST_DATABASE_URL` nao estiver definido.
- Integracao (Postgres real): `TEST_DATABASE_URL=postgresql://.../ledger_test npm test`. Por seguranca, o nome da BD tem de conter `test` (ou `ALLOW_DESTRUCTIVE_DB_TESTS=1`); o schema `public` e `drizzle` sao apagados no inicio. **Nunca apontar para producao/eqx_hr.**
  Exemplo com contentor descartavel:
  ```sh
  docker run -d --rm --name ledger-test-pg -e POSTGRES_USER=ledger -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=ledger_test -p 127.0.0.1:55433:5432 postgres:16-alpine
  TEST_DATABASE_URL=postgresql://ledger:pw@127.0.0.1:55433/ledger_test npm test
  docker stop ledger-test-pg
  ```
  Cobertura de integracao: migracoes/triggers/constraints; CRUD e autorizacao de utilizadores, clientes, obras, atribuicoes, folhas/entradas/notificacoes, API keys, convites/tokens, reset de password, `token_version`, storage (dono/role/publico/path traversal), cron (digest, lembretes, resumos, dedup, sexta) e emails automaticos (definicoes admin/RH vs worker, fallback env, enabled=false, transporte none, dedupe/concorrencia, retry apos erro, rota com CRON_SECRET e `?force=1`).
- `npm run typecheck` (`tsc --noEmit`).
- `npm run build` (modo Docker builder: sem env; modo cloud: com `NEXT_PUBLIC_SUPABASE_*` dummy).
- `node --check scripts/*.mjs scripts/lib/*.mjs`.

---

## 11. Limitacoes e decisoes a confirmar

- `profiles.email` e' unico (case-insensitive) e espelhado de `users.email`; `users.email` e' sempre normalizado para minusculas.
- `invite_tokens.token` e `password_reset_tokens.token_hash` guardam SHA-256; nao ha token em claro na BD. O resend/novo convite revoga tokens ativos anteriores do mesmo email.
- `api_keys` usa prefixo `ldg_` (chaves legadas `eqx_` continuam validas). Gestao de chaves exige sessao hr/admin (API keys nao gerem chaves).
- `notifications` sao criadas por trigger; `emailed_at` e' preenchido pelo cron. Um POST em digest nao envia.
- Cron local domingo: semana que terminou no sabado anterior (`startOfWeek(now)`); corrige o off-by-one do codigo cloud legado (`subDays(now, 7)`).
- Rubricas sao privadas por omissao; o URL publico direto so funciona para `is_public=true` ou com sessao/dono/role. Para exportacoes usar data URL.
- Password minima 8 (legado 6). Se for necessario manter 6 para compatibilidade de UX, alterar `MIN_PASSWORD_LENGTH` em `src/lib/auth/password.ts` e o formulario.
- `invites.role` aceita `worker`/`admin` (como no Supabase); `profiles.role` aceita `worker`/`admin`/`hr` (criacao direta de hr via `createUser`/`provisionInvite`).
- Sem `shifts` table (ver secao 2).
- `EMAIL_TRANSPORT=auto`: SMTP se `SMTP_HOST` + remetente; senao Gmail; senao desativado. `EMAIL_TRANSPORT=none` arranca sem email (convites/notificacoes ficam sem envio; a criacao de utilizadores nao falha).
- `DATA_BACKEND` default `local` no config; o branch cloud do middleware so e' desativado com `DATA_BACKEND=local` explicito, para nao alterar instalacoes cloud existentes que nao definem a variavel.
