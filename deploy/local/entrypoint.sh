#!/bin/sh
# Entrypoint da app Ledger: valida configuracao minima, aplica migracoes e inicia a app.
set -eu

cd /app

echo "[ledger] A preparar arranque..."

if [ -z "${AUTH_SECRET:-}" ] || [ "${#AUTH_SECRET}" -lt 32 ]; then
  echo "[ledger] ERRO: AUTH_SECRET nao definido ou com menos de 32 caracteres. Gere um segredo com 'openssl rand -hex 32' e defina-o em deploy/local/.env." >&2
  exit 1
fi

if [ -z "${DATABASE_URL:-}" ]; then
  if [ -n "${POSTGRES_PASSWORD:-}" ]; then
    export DATABASE_URL="postgresql://${POSTGRES_USER:-ledger}:${POSTGRES_PASSWORD}@db:5432/${POSTGRES_DB:-ledger}"
    echo "[ledger] DATABASE_URL derivada de POSTGRES_*."
  else
    echo "[ledger] ERRO: DATABASE_URL nao definido e POSTGRES_PASSWORD vazio. Configure deploy/local/.env." >&2
    exit 1
  fi
fi

STORAGE_DIR="${STORAGE_DIR:-/app/data/storage}"
mkdir -p "$STORAGE_DIR" 2>/dev/null || true
if [ ! -w "$STORAGE_DIR" ]; then
  echo "[ledger] ERRO: sem permissao de escrita em $STORAGE_DIR. O contentor corre com UID 1001; ajuste o dono com 'sudo chown -R 1001:1001 deploy/local/data/storage'." >&2
  exit 1
fi

echo "[ledger] A aplicar migracoes (npm run db:migrate)..."
attempt=1
until npm run db:migrate; do
  if [ "$attempt" -ge 10 ]; then
    echo "[ledger] ERRO: migracoes falharam apos ${attempt} tentativas." >&2
    exit 1
  fi
  attempt=$((attempt + 1))
  echo "[ledger] Nova tentativa de migracao (${attempt}/10)..." >&2
  sleep 2
done

echo "[ledger] Migracoes aplicadas. A iniciar aplicacao..."
exec "$@"
