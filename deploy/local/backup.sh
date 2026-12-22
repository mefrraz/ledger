#!/usr/bin/env bash
# Backup do Ledger self-hosted: pg_dump (formato custom) + tar do storage local.
# Requer a stack a correr (servicos db e app).
#
# Uso:
#   ./deploy/local/backup.sh
# Variaveis opcionais:
#   ENV_FILE=deploy/local/.env
#   BACKUP_DIR=deploy/local/backups
#   BACKUP_RETENTION_DAYS=14

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-${SCRIPT_DIR}/.env}"
COMPOSE_FILE="${COMPOSE_FILE:-${SCRIPT_DIR}/docker-compose.yml}"
BACKUP_DIR="${BACKUP_DIR:-${SCRIPT_DIR}/backups}"

if [ ! -f "$ENV_FILE" ]; then
  echo "ERRO: $ENV_FILE nao existe. Copie deploy/local/.env.example para deploy/local/.env e configure-o." >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
DB_USER="${POSTGRES_USER:-ledger}"
DB_NAME="${POSTGRES_DB:-ledger}"
STORAGE_DIR="${STORAGE_DIR:-/app/data/storage}"
STAMP="$(date +%Y%m%d-%H%M%S)"

COMPOSE=(docker compose --env-file "$ENV_FILE" -f "$COMPOSE_FILE")

running="$("${COMPOSE[@]}" ps --status running --services 2>/dev/null || true)"
if ! printf '%s\n' "$running" | grep -qx 'db' || ! printf '%s\n' "$running" | grep -qx 'app'; then
  echo "ERRO: os servicos db e app tem de estar a correr. Inicie-os com:" >&2
  echo "  docker compose --env-file deploy/local/.env -f deploy/local/docker-compose.yml up -d" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR" 2>/dev/null || true

DB_FILE="$BACKUP_DIR/ledger-db-${STAMP}.dump"
STORAGE_FILE="$BACKUP_DIR/ledger-storage-${STAMP}.tar.gz"

echo "[backup] Base de dados -> $DB_FILE"
"${COMPOSE[@]}" exec -T db pg_dump -U "$DB_USER" -d "$DB_NAME" \
  --no-owner --no-acl --format=custom > "$DB_FILE"

if ! "${COMPOSE[@]}" exec -T db pg_restore --list < "$DB_FILE" > /dev/null; then
  echo "ERRO: o dump da base de dados nao passou a verificacao (pg_restore --list)." >&2
  rm -f "$DB_FILE"
  exit 1
fi

echo "[backup] Storage ($STORAGE_DIR) -> $STORAGE_FILE"
"${COMPOSE[@]}" exec -T app tar -czf - -C "$STORAGE_DIR" . > "$STORAGE_FILE"

if ! tar -tzf "$STORAGE_FILE" > /dev/null; then
  echo "ERRO: o arquivo do storage nao passou a verificacao (tar -tzf)." >&2
  rm -f "$STORAGE_FILE"
  exit 1
fi

echo "[backup] A aplicar retencao de ${RETENTION_DAYS} dias em $BACKUP_DIR"
find "$BACKUP_DIR" -maxdepth 1 -type f \
  \( -name 'ledger-db-*.dump' -o -name 'ledger-storage-*.tar.gz' \) \
  -mtime +"$RETENTION_DAYS" -delete

echo "[backup] OK: $(basename "$DB_FILE") ($(du -h "$DB_FILE" | cut -f1)) + $(basename "$STORAGE_FILE") ($(du -h "$STORAGE_FILE" | cut -f1))"
