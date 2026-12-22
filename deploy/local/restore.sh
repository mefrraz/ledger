#!/usr/bin/env bash
# Restauro do Ledger self-hosted: repoe a base de dados e, opcionalmente, o storage.
# ATENCAO: substitui os dados atuais. Pare a app e o cron antes (o script faz isso).
#
# Uso:
#   ./deploy/local/restore.sh deploy/local/backups/ledger-db-YYYYMMDD-HHMMSS.dump \
#     [deploy/local/backups/ledger-storage-YYYYMMDD-HHMMSS.tar.gz]
# Para automacao (sem pedido de confirmacao): FORCE=1 ./deploy/local/restore.sh ...

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-${SCRIPT_DIR}/.env}"
COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/docker-compose.yml}"

if [ "$#" -lt 1 ] || [ "$#" -gt 2 ]; then
  echo "Uso: $0 <ledger-db-....dump> [ledger-storage-....tar.gz]" >&2
  exit 1
fi

DB_FILE="$1"
STORAGE_FILE="${2:-}"

if [ ! -f "$DB_FILE" ]; then
  echo "ERRO: ficheiro de base de dados nao encontrado: $DB_FILE" >&2
  exit 1
fi
if [ -n "$STORAGE_FILE" ] && [ ! -f "$STORAGE_FILE" ]; then
  echo "ERRO: ficheiro de storage nao encontrado: $STORAGE_FILE" >&2
  exit 1
fi
if [ ! -f "$ENV_FILE" ]; then
  echo "ERRO: $ENV_FILE nao existe. Copie deploy/local/.env.example para deploy/local/.env." >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

DB_USER="${POSTGRES_USER:-ledger}"
DB_NAME="${POSTGRES_DB:-ledger}"
COMPOSE=(docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE")
STORAGE_HOST_DIR="${SCRIPT_DIR}/data/storage"

if [ "${FORCE:-0}" != "1" ]; then
  printf "Isto substitui a base de dados e o storage atuais. Escreva SIM para continuar: "
  read -r answer
  if [ "$answer" != "SIM" ]; then
    echo "Cancelado."
    exit 1
  fi
fi

echo "[restore] A parar app e cron..."
"${COMPOSE[@]}" stop app cron 2>/dev/null || "${COMPOSE[@]}" stop app

echo "[restore] A restaurar base de dados $DB_NAME..."
"${COMPOSE[@]}" exec -T db dropdb -U "$DB_USER" --if-exists --force "$DB_NAME"
"${COMPOSE[@]}" exec -T db createdb -U "$DB_USER" "$DB_NAME"
"${COMPOSE[@]}" exec -T db pg_restore -U "$DB_USER" -d "$DB_NAME" \
  --no-owner --no-acl --exit-on-error < "$DB_FILE"

if [ -n "$STORAGE_FILE" ]; then
  echo "[restore] A restaurar storage em $STORAGE_HOST_DIR..."
  mkdir -p "$STORAGE_HOST_DIR"
  find "$STORAGE_HOST_DIR" -mindepth 1 -maxdepth 1 -exec rm -rf {} +
  tar -xzf "$STORAGE_FILE" -C "$STORAGE_HOST_DIR" --no-same-owner
else
  echo "[restore] Sem arquivo de storage; o storage atual fica como esta."
fi

echo "[restore] A iniciar a stack..."
"${COMPOSE[@]}" up -d

echo "[restore] OK. Verifique o estado com:"
echo "  docker compose --env-file deploy/local/.env -f deploy/local/docker-compose.yml ps"
