#!/usr/bin/env bash
# Copia de seguridad diaria de la base de datos de PRODUCCIÓN de NightVibe.
#
#   mongodump --archive --gzip de la base de producción (la de MONGO_URI del
#   .env de producción) -> /var/backups/nightvibe/prod-AAAA-MM-DD_HHMM.archive.gz
#
# - La URI no se imprime nunca (ni en el log ni con -x): ver _mongo-common.sh.
# - Carpeta 700 y copias 600: contienen datos personales.
# - Antes comprueba que hay espacio libre suficiente.
# - Solo si la copia sale bien, borra las de más de 14 días (si falla, las
#   antiguas se quedan).
# - Una línea por ejecución en /var/backups/nightvibe/backup.log con fecha,
#   archivo, tamaño y OK/ERROR. Si falla, sale con código distinto de 0.
# - Solo LEE de la base de datos (mongodump no escribe en ella).
#
# Variables opcionales:
#   NV_ENV_FILE         .env de producción (/var/www/backend/eventAppBackend/.env)
#   NV_BACKUP_DIR       carpeta de copias (/var/backups/nightvibe)
#   NV_PROD_DB          base de producción si la URI no la indica
#   NV_RETENTION_DAYS   días que se guardan las copias (14)
#   NV_MIN_FREE_MB      espacio libre mínimo antes de empezar (1024)
#
# Uso: scripts/ops/mongo-backup.sh            (pensado para cron, ver docs/ops/BACKUP.md)

set -euo pipefail
set +x
umask 077

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_mongo-common.sh
source "$HERE/_mongo-common.sh"

RETENTION_DAYS="${NV_RETENTION_DAYS:-14}"
MIN_FREE_MB="${NV_MIN_FREE_MB:-1024}"
KIND="BACKUP"

fail() {
  # $1: motivo corto y fijo (nunca salida de herramientas ni la URI)
  nv_log "$KIND" "ERROR" "$1"
  echo "ERROR: $1" >&2
  exit 1
}

# Carpeta de copias: 700 (y se corrige si ya existía con otros permisos).
mkdir -p "$NV_BACKUP_DIR" || fail "no se puede crear $NV_BACKUP_DIR"
chmod 700 "$NV_BACKUP_DIR" || fail "no se pueden poner permisos 700 a $NV_BACKUP_DIR"

# Una sola copia a la vez (si cron se solapa con una manual, la segunda sale).
exec 9>"$NV_BACKUP_DIR/.backup.lock"
flock -n 9 || fail "ya hay otra copia en marcha"

nv_require mongodump flock df awk find || fail "faltan herramientas (mongodump, flock…)"
[[ "$RETENTION_DAYS" =~ ^[0-9]+$ && "$RETENTION_DAYS" -ge 1 ]] || fail "NV_RETENTION_DAYS no válido"
[[ "$MIN_FREE_MB" =~ ^[0-9]+$ ]] || fail "NV_MIN_FREE_MB no válido"

nv_make_tmp
trap nv_cleanup_tmp EXIT

nv_read_uri || fail "no se pudo leer MONGO_URI del .env de producción"
nv_prod_db || fail "no se sabe la base de producción (define NV_PROD_DB)"

# ---- Espacio libre: al menos NV_MIN_FREE_MB y el doble de la última copia ----
free_kb="$(df -Pk "$NV_BACKUP_DIR" | awk 'NR==2 { print $4 }')"
[[ "$free_kb" =~ ^[0-9]+$ ]] || fail "no se pudo medir el espacio libre"
need_kb=$(( MIN_FREE_MB * 1024 ))
last="$(find "$NV_BACKUP_DIR" -maxdepth 1 -type f -name 'prod-*.archive.gz' -printf '%T@ %p\n' 2>/dev/null | sort -n | tail -n 1 | cut -d' ' -f2- || true)"
if [[ -n "$last" ]]; then
  last_kb=$(( $(stat -c %s "$last") / 1024 ))
  (( last_kb * 2 > need_kb )) && need_kb=$(( last_kb * 2 ))
fi
(( free_kb >= need_kb )) || fail "espacio insuficiente: libres $((free_kb / 1024))MB, hacen falta $((need_kb / 1024))MB"

# ---- Copia ----
name="prod-$(nv_stamp).archive.gz"
final="$NV_BACKUP_DIR/$name"
partial="$final.partial"
[[ -e "$final" ]] && fail "ya existe $name (¿dos copias en el mismo minuto?)"

# URI sin la base de la ruta + --db explícito (así NV_PROD_DB no choca con la ruta).
cfg="$(nv_tools_config "$(nv_uri_without_db)")"
errlog="$NV_TMP_DIR/mongodump.err"
start=$(date +%s)
set +e
mongodump --config="$cfg" --db="$NV_DB" --archive="$partial" --gzip --quiet 2>"$errlog"
rc=$?
set -e
rm -f -- "$cfg"

if (( rc != 0 )); then
  rm -f -- "$partial"
  # Para diagnosticar: el error de mongodump, sin credenciales, en un archivo 600.
  nv_redact < "$errlog" | tail -n 20 > "$NV_BACKUP_DIR/last-error.txt" || true
  chmod 600 "$NV_BACKUP_DIR/last-error.txt" 2>/dev/null || true
  fail "mongodump terminó con código $rc (detalle en $NV_BACKUP_DIR/last-error.txt)"
fi

size=$(stat -c %s "$partial" 2>/dev/null || echo 0)
if (( size < 1024 )); then
  rm -f -- "$partial"
  fail "la copia ha salido vacía (${size} bytes)"
fi
chmod 600 "$partial"
mv -f -- "$partial" "$final"
rm -f -- "$NV_BACKUP_DIR/last-error.txt"
secs=$(( $(date +%s) - start ))

# ---- Retención: solo tras una copia buena. «Más de N días» = más de N*24 h ----
deleted=$(find "$NV_BACKUP_DIR" -maxdepth 1 -type f -name 'prod-*.archive.gz' -mmin +$(( RETENTION_DAYS * 24 * 60 )) -print -delete | wc -l | tr -d " ")
# Restos de copias interrumpidas (más de un día)
find "$NV_BACKUP_DIR" -maxdepth 1 -type f -name 'prod-*.archive.gz.partial' -mmin +1440 -delete 2>/dev/null || true

nv_log "$KIND" "OK" "$name $(nv_mb "$size") ${secs}s borradas=$deleted"
echo "OK: $final ($(nv_mb "$size"), ${secs}s; copias antiguas borradas: $deleted)"
