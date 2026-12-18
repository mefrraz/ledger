#!/bin/sh
# Sidecar de cron do Ledger: chama o endpoint de emails automaticos a cada minuto.
#
# A agenda (diaria, dias uteis, mensal, etc.), o ativar/desativar e o fuso sao
# decididos pela aplicacao com base nas definicoes guardadas no admin (fallback:
# CRON_SCHEDULE no servico app). O sidecar nao precisa de restart quando o admin
# altera a agenda: so acorda o endpoint a cada minuto.
set -eu

if [ -z "${CRON_SECRET:-}" ]; then
  echo "[ledger-cron] ERRO: CRON_SECRET nao definido. Defina-o em deploy/local/.env." >&2
  exit 1
fi

TARGET="${CRON_TARGET:-http://app:3000/api/cron/notify-emails}"
TZ_VALUE="${TZ:-Europe/Lisbon}"

if [ -f "/usr/share/zoneinfo/${TZ_VALUE}" ]; then
  cp "/usr/share/zoneinfo/${TZ_VALUE}" /etc/localtime
  echo "${TZ_VALUE}" > /etc/timezone
fi
export TZ="${TZ_VALUE}"

# Script chamado pelo crond. Os valores ficam fixados no arranque do contentor.
cat > /usr/local/bin/ledger-cron-run <<EOF
#!/bin/sh
set -u
echo "[ledger-cron] \$(date -Is 2>/dev/null || date) a chamar ${TARGET}"
curl -fsS --max-time 120 --retry 3 --retry-delay 10 -X GET \\
  -H "Authorization: Bearer ${CRON_SECRET}" \\
  "${TARGET}"
echo
EOF
chmod 700 /usr/local/bin/ledger-cron-run

# A cada minuto: o endpoint decide se e devido executar (dedupe por minuto e
# agenda no fuso TZ). Nao usar CRON_SCHEDULE aqui.
printf '* * * * * /usr/local/bin/ledger-cron-run >> /proc/1/fd/1 2>&1\n' > /etc/crontabs/root
chmod 600 /etc/crontabs/root

echo "[ledger-cron] A chamar a cada minuto (TZ=${TZ_VALUE}) -> ${TARGET}; agenda definida na aplicacao."
exec crond -f -l 2
