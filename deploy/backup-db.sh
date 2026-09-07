#!/bin/sh
# Резервная копия SQLite плагина. Источник истины настроек (пул департаментов, «не в
# раздаче», маппинг имён из Google-таблицы, табель смен) живёт ТОЛЬКО в этом файле:
# посев из .env происходит один раз, при первом старте с пустой БД, и боевые значения
# могут от .env отставать (инцидент 2026-07-07 — как раз про такой рассинхрон).
#
# Ставится системным cron'ом, а не таймером в процессе (инвариант «никаких фоновых
# таймеров»). Ноль вызовов HDE. Пример строки в crontab:
#   17 4 * * * /opt/hde-assign/deploy/backup-db.sh >> /var/log/hde-assign-backup.log 2>&1
#
# .backup, а не cp: под WAL копирование файла на живой базе даёт рваный снимок.
set -eu

DB="${DB_PATH:-/opt/hde-assign/backend/assign.db}"
DEST="${BACKUP_DIR:-/var/backups/hde-assign}"
KEEP="${BACKUP_KEEP:-14}"

mkdir -p "$DEST"
STAMP=$(date -u +%Y%m%d-%H%M%S)
OUT="$DEST/assign-$STAMP.db"

sqlite3 "$DB" ".backup '$OUT'"
gzip -f "$OUT"

# Проверяем, что копия читается: молчаливо битый бэкап хуже отсутствующего —
# он создаёт ложную уверенность ровно до момента восстановления.
gzip -t "$OUT.gz"

# Ротация: держим последние $KEEP копий.
ls -1t "$DEST"/assign-*.db.gz 2>/dev/null | tail -n +$((KEEP + 1)) | while read -r old; do
  rm -f "$old"
done

echo "$(date -u +%FT%TZ) backup ok: $OUT.gz ($(stat -c %s "$OUT.gz") байт)"
