#!/usr/bin/env node
/**
 * Limpeza manual de registos antigos de auditoria (e opcionalmente de email).
 *
 * A retenção recomendada é de 365 dias (ver docs/LOCAL.md). Este script NÃO
 * corre automaticamente e, por omissão, apenas mostra o que seria apagado.
 *
 * Uso:
 *   DATABASE_URL='postgresql://...' node scripts/prune-audit-log.mjs --days 365
 *   DATABASE_URL='postgresql://...' node scripts/prune-audit-log.mjs --days 365 --confirm
 *   ... --include-email-log   # limpa também email_log com a mesma idade
 *
 * Nunca apaga dados mais recentes do que `--days`; `--days` tem de ser >= 1.
 */
import { loadEnv } from "./lib/env.mjs";
import { createPool } from "./lib/db.mjs";

function parseArgs(argv) {
  const args = { days: 365, confirm: false, includeEmailLog: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === "--help" || raw === "-h") args.help = true;
    else if (raw === "--confirm") args.confirm = true;
    else if (raw === "--include-email-log") args.includeEmailLog = true;
    else if (raw === "--days" || raw.startsWith("--days=")) {
      const value = raw === "--days" ? argv[++i] : raw.slice("--days=".length);
      args.days = Number.parseInt(value, 10);
    } else {
      console.error(`[erro] Opção desconhecida: ${raw}`);
      process.exit(1);
    }
  }
  return args;
}

async function main() {
  loadEnv();
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(`Limpeza manual de registos antigos.

  node scripts/prune-audit-log.mjs [--days 365] [--confirm] [--include-email-log]

Sem --confirm apenas mostra a contagem de registos que seriam apagados.
--days tem de ser um inteiro >= 1.`);
    return;
  }
  if (!Number.isInteger(args.days) || args.days < 1) {
    console.error("[erro] --days deve ser um inteiro >= 1.");
    process.exit(1);
  }
  const pool = createPool();
  try {
    const auditCount = await pool.query(
      `SELECT count(*)::int AS n FROM audit_log WHERE created_at < now() - ($1::int * interval '1 day')`,
      [args.days]
    );
    const emailCount = args.includeEmailLog
      ? await pool.query(
          `SELECT count(*)::int AS n FROM email_log WHERE created_at < now() - ($1::int * interval '1 day')`,
          [args.days]
        )
      : null;
    console.log(
      `[prune] audit_log com mais de ${args.days} dias: ${auditCount.rows[0].n} registo(s)` +
        (emailCount ? `; email_log: ${emailCount.rows[0].n} registo(s)` : "")
    );
    if (!args.confirm) {
      console.log("[prune] Simulação (sem --confirm): nada foi apagado.");
      return;
    }
    const deletedAudit = await pool.query(
      `DELETE FROM audit_log WHERE created_at < now() - ($1::int * interval '1 day')`,
      [args.days]
    );
    let deletedEmail = 0;
    if (args.includeEmailLog) {
      const res = await pool.query(
        `DELETE FROM email_log WHERE created_at < now() - ($1::int * interval '1 day')`,
        [args.days]
      );
      deletedEmail = res.rowCount ?? 0;
    }
    console.log(
      `[prune] Apagados: audit_log=${deletedAudit.rowCount ?? 0}` +
        (args.includeEmailLog ? `, email_log=${deletedEmail}` : "")
    );
  } finally {
    await pool.end();
  }
}

main().catch((error) => {
  console.error("[prune] Falhou:", error?.message || error);
  process.exit(1);
});
