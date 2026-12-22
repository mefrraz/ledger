#!/usr/bin/env node
/**
 * Limpeza manual e simulacao de retencao de dados operacionais.
 *
 * Por omissao apenas trata `audit_log` (compativel com a versao anterior).
 * Com `--all` (ou flags individuais) trata tambem:
 * - `email_log` (mais de `--days` dias);
 * - `user_sessions` expiradas/revogadas ha mais de `--session-grace-days` dias;
 * - `password_reset_tokens`, `email_verification_tokens` e `invite_tokens`
 *   expirados/usados ha mais de `--token-grace-days` dias.
 *
 * Sem `--confirm` apenas mostra as contagens (simulacao). Com `--confirm`
 * apaga. A retencao automatica diaria e feita pelo endpoint de cron do
 * sidecar (`/api/cron/notify-emails`), com os mesmos valores por omissao.
 *
 * Uso:
 *   DATABASE_URL='postgresql://...' node scripts/prune-audit-log.mjs --days 365
 *   DATABASE_URL='postgresql://...' node scripts/prune-audit-log.mjs --days 365 --confirm
 *   DATABASE_URL='postgresql://...' node scripts/prune-audit-log.mjs --all --days 365 --confirm
 *   ... --include-email-log   # compatibilidade: inclui apenas email_log
 *   ... --include-sessions
 *   ... --include-tokens
 *
 * Nunca apaga dados mais recentes do que os limites indicados; `--days` tem
 * de ser >= 1 e as carencias tem de ser >= 0.
 */
import { loadEnv } from "./lib/env.mjs";
import { createPool } from "./lib/db.mjs";

const DEFAULT_DAYS = 365;
const DEFAULT_SESSION_GRACE_DAYS = 30;
const DEFAULT_TOKEN_GRACE_DAYS = 30;

function parseArgs(argv) {
  const args = {
    days: DEFAULT_DAYS,
    confirm: false,
    includeEmailLog: false,
    includeSessions: false,
    includeTokens: false,
    sessionGraceDays: DEFAULT_SESSION_GRACE_DAYS,
    tokenGraceDays: DEFAULT_TOKEN_GRACE_DAYS,
    help: false,
  };
  const intValue = (raw, name) => {
    const value = raw === undefined ? NaN : Number.parseInt(raw, 10);
    if (!Number.isInteger(value) || String(value) !== String(raw).trim()) {
      console.error(`[erro] ${name} deve ser um inteiro.`);
      process.exit(1);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === "--help" || raw === "-h") args.help = true;
    else if (raw === "--confirm") args.confirm = true;
    else if (raw === "--all") {
      args.includeEmailLog = true;
      args.includeSessions = true;
      args.includeTokens = true;
    } else if (raw === "--include-email-log") args.includeEmailLog = true;
    else if (raw === "--include-sessions") args.includeSessions = true;
    else if (raw === "--include-tokens") args.includeTokens = true;
    else if (raw === "--days" || raw.startsWith("--days=")) {
      args.days = intValue(raw === "--days" ? argv[++i] : raw.slice("--days=".length), "--days");
    } else if (raw === "--session-grace-days" || raw.startsWith("--session-grace-days=")) {
      args.sessionGraceDays = intValue(
        raw === "--session-grace-days" ? argv[++i] : raw.slice("--session-grace-days=".length),
        "--session-grace-days"
      );
    } else if (raw === "--token-grace-days" || raw.startsWith("--token-grace-days=")) {
      args.tokenGraceDays = intValue(
        raw === "--token-grace-days" ? argv[++i] : raw.slice("--token-grace-days=".length),
        "--token-grace-days"
      );
    } else {
      console.error(`[erro] Opção desconhecida: ${raw}`);
      process.exit(1);
    }
  }
  return args;
}

function usage() {
  console.log(`Limpeza manual / simulacao de retencao.

  node scripts/prune-audit-log.mjs [opcoes]

Opcoes:
  --days N                 idade minima para audit_log/email_log (omissao: ${DEFAULT_DAYS})
  --confirm                apaga (sem --confirm apenas mostra contagens)
  --all                    inclui email_log, sessoes e tokens expirados
  --include-email-log      inclui email_log
  --include-sessions       inclui user_sessions expiradas/revogadas
  --include-tokens         inclui tokens expirados/usados
  --session-grace-days N   carencia apos expiracao/revogacao (omissao: ${DEFAULT_SESSION_GRACE_DAYS})
  --token-grace-days N     carencia apos expiracao/uso (omissao: ${DEFAULT_TOKEN_GRACE_DAYS})

Sem --confirm nada e apagado. --days tem de ser >= 1; carencias >= 0.`);
}

const TOKEN_TABLES = [
  ["password_reset_tokens", "reset"],
  ["email_verification_tokens", "verificacao"],
  ["invite_tokens", "convite"],
];

async function countTokens(pool, table, graceDays) {
  const result = await pool.query(
    `SELECT count(*)::int AS n FROM "${table}"
      WHERE expires_at < now() - ($1::int * interval '1 day')
         OR (used_at IS NOT NULL AND used_at < now() - ($1::int * interval '1 day'))`,
    [graceDays]
  );
  return result.rows[0].n;
}

async function deleteTokens(pool, table, graceDays) {
  const result = await pool.query(
    `DELETE FROM "${table}"
      WHERE expires_at < now() - ($1::int * interval '1 day')
         OR (used_at IS NOT NULL AND used_at < now() - ($1::int * interval '1 day'))`,
    [graceDays]
  );
  return result.rowCount ?? 0;
}

async function main() {
  loadEnv();
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    usage();
    return;
  }
  if (!Number.isInteger(args.days) || args.days < 1) {
    console.error("[erro] --days deve ser um inteiro >= 1.");
    process.exit(1);
  }
  if (!Number.isInteger(args.sessionGraceDays) || args.sessionGraceDays < 0) {
    console.error("[erro] --session-grace-days deve ser um inteiro >= 0.");
    process.exit(1);
  }
  if (!Number.isInteger(args.tokenGraceDays) || args.tokenGraceDays < 0) {
    console.error("[erro] --token-grace-days deve ser um inteiro >= 0.");
    process.exit(1);
  }

  const pool = createPool();
  try {
    const auditCount = await pool.query(
      `SELECT count(*)::int AS n FROM audit_log WHERE created_at < now() - ($1::int * interval '1 day')`,
      [args.days]
    );
    console.log(
      `[prune] audit_log com mais de ${args.days} dias: ${auditCount.rows[0].n} registo(s)`
    );

    let emailCount = null;
    if (args.includeEmailLog) {
      emailCount = await pool.query(
        `SELECT count(*)::int AS n FROM email_log WHERE created_at < now() - ($1::int * interval '1 day')`,
        [args.days]
      );
      console.log(
        `[prune] email_log com mais de ${args.days} dias: ${emailCount.rows[0].n} registo(s)`
      );
    }

    let sessionCount = null;
    if (args.includeSessions) {
      sessionCount = await pool.query(
        `SELECT count(*)::int AS n FROM user_sessions
          WHERE expires_at < now() - ($1::int * interval '1 day')
             OR (revoked_at IS NOT NULL AND revoked_at < now() - ($1::int * interval '1 day'))`,
        [args.sessionGraceDays]
      );
      console.log(
        `[prune] user_sessions expiradas/revogadas ha mais de ${args.sessionGraceDays} dias: ${sessionCount.rows[0].n} registo(s)`
      );
    }

    const tokenCounts = {};
    if (args.includeTokens) {
      for (const [table] of TOKEN_TABLES) {
        tokenCounts[table] = await countTokens(pool, table, args.tokenGraceDays);
      }
      const total = Object.values(tokenCounts).reduce((sum, n) => sum + n, 0);
      const detail = TOKEN_TABLES.map(([table, label]) => `${label}=${tokenCounts[table]}`).join(", ");
      console.log(
        `[prune] tokens expirados/usados ha mais de ${args.tokenGraceDays} dias: ${total} registo(s) (${detail})`
      );
    }

    if (!args.confirm) {
      console.log("[prune] Simulação (sem --confirm): nada foi apagado.");
      return;
    }

    const deletedAudit = await pool.query(
      `DELETE FROM audit_log WHERE created_at < now() - ($1::int * interval '1 day')`,
      [args.days]
    );
    const parts = [`audit_log=${deletedAudit.rowCount ?? 0}`];
    if (args.includeEmailLog) {
      const res = await pool.query(
        `DELETE FROM email_log WHERE created_at < now() - ($1::int * interval '1 day')`,
        [args.days]
      );
      parts.push(`email_log=${res.rowCount ?? 0}`);
    }
    if (args.includeSessions) {
      const res = await pool.query(
        `DELETE FROM user_sessions
          WHERE expires_at < now() - ($1::int * interval '1 day')
             OR (revoked_at IS NOT NULL AND revoked_at < now() - ($1::int * interval '1 day'))`,
        [args.sessionGraceDays]
      );
      parts.push(`user_sessions=${res.rowCount ?? 0}`);
    }
    if (args.includeTokens) {
      let deletedTokens = 0;
      for (const [table] of TOKEN_TABLES) {
        deletedTokens += await deleteTokens(pool, table, args.tokenGraceDays);
      }
      parts.push(`tokens=${deletedTokens}`);
    }
    console.log(`[prune] Apagados: ${parts.join(", ")}`);
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error("[prune] Falhou:", error?.message || error);
  process.exit(1);
});
