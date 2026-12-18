#!/bin/sh
# Sidecar de cron do Ledger: agenda a chamada diaria ao endpoint de notificacoes.
set -eu

if [ -z "${CRON_SECRET:-}" ]; then
  echo "[ledger-cron] ERRO: CRON_SECRET nao definido. Defina-o em deploy/local/.env." >&2
  exit 1
fi

SCHEDULE="${CRON_SCHEDULE:-0 9 * * *}"
TARGET="${CRON_TARGET:-http://app:3000/api/cron/notify-emails}"
TZ_VALUE="${TZ:-Europe/Lisbon}"

# A agenda tem de ter exatamente 5 campos (minuto hora dia mes dia-semana) e
# nao pode conter metacaracteres de shell nem quebras de linha. Desativar o
# globbing e obrigatorio porque os campos usam "*".
NEWLINE='
'
case "$SCHEDULE" in
  *"$NEWLINE"*|*';'*|*'&'*|*'|'*|*'$'*|*'`'*|*'('*|*')'*|*'>'*|*'<'*|*'"'*|*"'"*|*'\'*)
    echo "[ledger-cron] ERRO: CRON_SCHEDULE contem caracteres invalidos." >&2
    exit 1
    ;;
esac
set -f
# shellcheck disable=SC2086
set -- $SCHEDULE
set +f
if [ "$#" -ne 5 ]; then
  echo "[ledger-cron] ERRO: CRON_SCHEDULE invalido (esperados 5 campos): ${SCHEDULE}" >&2
  exit 1
fi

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

printf '%s /usr/local/bin/ledger-cron-run >> /proc/1/fd/1 2>&1\n' "${SCHEDULE}" > /etc/crontabs/root
chmod 600 /etc/crontabs/root

echo "[ledger-cron] Agendado: ${SCHEDULE} (TZ=${TZ_VALUE}) -> ${TARGET}"
exec crond -f -l 2
