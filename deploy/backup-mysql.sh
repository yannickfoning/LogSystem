#!/usr/bin/env bash
# Sauvegarde MySQL du conteneur logsystem-mysql.
# Usage : ./deploy/backup-mysql.sh [dossier]
set -euo pipefail
umask 077

OUT_DIR="${1:-./backups}"

mkdir -p "$OUT_DIR"
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
OUT_FILE="$OUT_DIR/logsystem-${STAMP}.sql.gz"
TMP_FILE=$(mktemp "$OUT_DIR/.logsystem-${STAMP}.XXXXXX")
trap 'rm -f -- "$TMP_FILE"' EXIT

docker exec logsystem-mysql sh -c \
  'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" exec mysqldump -u root --single-transaction --routines --events --databases "$MYSQL_DATABASE"' \
  | gzip > "$TMP_FILE"

mv -- "$TMP_FILE" "$OUT_FILE"
trap - EXIT

echo "Sauvegarde écrite : $OUT_FILE"
