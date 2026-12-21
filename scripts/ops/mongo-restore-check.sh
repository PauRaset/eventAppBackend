#!/usr/bin/env bash
# Comprobación de que las copias sirven: restaura la ÚLTIMA copia de
# /var/backups/nightvibe en una base TEMPORAL del mismo clúster
# (<base de producción>_restorecheck), cuenta los documentos de users, events,
# orders y tickets, los compara con producción y BORRA la temporal.
#
# Seguridad: NUNCA escribe en la base de producción ni en la de test.
#  - mongorestore con --nsInclude/--nsFrom/--nsTo: todo lo de <prod>.* va a
#    <prod>_restorecheck.*; sin --drop.
#  - El destino se comprueba DOS veces antes de restaurar: en bash (nombre
#    exacto <prod>_restorecheck, distinto de producción y de las bases
#    protegidas) y otra vez dentro de mongosh antes de tocar nada.
#  - Solo se borra (dropDatabase) una base cuyo nombre acaba en _restorecheck,
#    con la misma comprobación.
#  - De producción solo se leen recuentos y estadísticas.
#
# Ojo con Atlas Flex (límite de almacenamiento del clúster): mientras dura,
# la temporal ocupa lo mismo que producción. Antes de empezar se comprueba que
# cabe (NV_CLUSTER_LIMIT_MB, 5120 por defecto). Mejor en horas de poco tráfico.
#
# Variables opcionales:
#   NV_ENV_FILE          .env de producción (/var/www/backend/eventAppBackend/.env)
#   NV_BACKUP_DIR        carpeta de copias (/var/backups/nightvibe)
#   NV_PROD_DB           base de producción si la URI no la indica
#   NV_TEST_ENV_FILE     .env de test: de su MONGO_URI se saca el nombre de la
#                        base de test, que se protege además de producción
#   NV_TEST_DB           o el nombre de la base de test directamente
#   NV_PROTECTED_DBS     otras bases protegidas, separadas por comas
#   NV_CLUSTER_LIMIT_MB  almacenamiento máximo del clúster (5120 = Flex)
#   NV_MIN_RATIO         mínimo restaurado/producción por colección (0.9)
#
# Uso: scripts/ops/mongo-restore-check.sh [copia.archive.gz]
#      (sin argumento, la más reciente de NV_BACKUP_DIR)

set -euo pipefail
set +x
umask 077

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=_mongo-common.sh
source "$HERE/_mongo-common.sh"

KIND="RESTORECHECK"
COLLECTIONS="users events orders tickets"
CLUSTER_LIMIT_MB="${NV_CLUSTER_LIMIT_MB:-5120}"
MIN_RATIO="${NV_MIN_RATIO:-0.9}"
TARGET_CREATED=0

fail() {
  nv_log "$KIND" "ERROR" "$1"
  echo "ERROR: $1" >&2
  exit 1
}

nv_require mongorestore mongosh flock awk find || fail "faltan herramientas (mongorestore, mongosh…)"
[[ -d "$NV_BACKUP_DIR" ]] || fail "no existe $NV_BACKUP_DIR"

exec 9>"$NV_BACKUP_DIR/.restorecheck.lock"
flock -n 9 || fail "ya hay otra comprobación en marcha"

# ---- Copia a comprobar ----
archive="${1:-}"
if [[ -z "$archive" ]]; then
  archive="$(find "$NV_BACKUP_DIR" -maxdepth 1 -type f -name 'prod-*.archive.gz' -printf '%T@ %p\n' 2>/dev/null | sort -n | tail -n 1 | cut -d' ' -f2- || true)"
fi
[[ -n "$archive" && -f "$archive" && -r "$archive" ]] || fail "no hay copia que comprobar en $NV_BACKUP_DIR"
archive_name="$(basename "$archive")"
age_h=$(( ( $(date +%s) - $(stat -c %Y "$archive") ) / 3600 ))

nv_make_tmp
nv_read_uri || fail "no se pudo leer MONGO_URI del .env de producción"
nv_prod_db || fail "no se sabe la base de producción (define NV_PROD_DB)"
PROD="$NV_DB"
TARGET="${PROD}_restorecheck"
TEST_DB="${NV_TEST_DB:-}"
if [[ -n "${NV_TEST_ENV_FILE:-}" ]]; then
  # Base de test leída de su .env (solo el nombre; la URI de test no se usa).
  prod_env="$NV_ENV_FILE"; prod_uri="$NV_URI"
  NV_ENV_FILE="$NV_TEST_ENV_FILE"
  nv_read_uri || fail "no se pudo leer MONGO_URI del .env de test"
  TEST_DB="$(nv_db_from_uri "$NV_URI")"
  NV_ENV_FILE="$prod_env"; NV_URI="$prod_uri"; unset prod_uri
  [[ -n "$TEST_DB" ]] || fail "la URI de test no indica base de datos (usa NV_TEST_DB)"
  [[ "$TEST_DB" != "$PROD" ]] || fail "el .env de test apunta a la base de producción: revisa NV_TEST_ENV_FILE"
fi
PROTECTED="$PROD,$TEST_DB,${NV_PROTECTED_DBS:-},admin,local,config"

# mongosh recibe la URI por entorno (no por argumentos, que se ven en «ps»).
BASE_URI="$(nv_uri_without_db)"
run_mongosh() {
  # $1: modo (precheck | counts | drop). Salida sin credenciales.
  NV_MONGO_URI="$BASE_URI" NV_PROD="$PROD" NV_TARGET="$TARGET" NV_PROTECTED="$PROTECTED" \
  NV_MODE="$1" NV_COLLECTIONS="$COLLECTIONS" NV_LIMIT_MB="$CLUSTER_LIMIT_MB" \
    mongosh --nodb --quiet --norc --eval '
      const P = process.env.NV_PROD, T = process.env.NV_TARGET, MODE = process.env.NV_MODE;
      const PROTECTED = process.env.NV_PROTECTED.split(",").map((s) => s.trim()).filter(Boolean);
      function guard() {
        // Segunda comprobación del destino, dentro de mongosh.
        if (!P || !T || T !== P + "_restorecheck" || !T.endsWith("_restorecheck") || T === P || PROTECTED.includes(T)) {
          throw new Error("destino no permitido");
        }
      }
      guard();
      const conn = new Mongo(process.env.NV_MONGO_URI);
      const prod = conn.getDB(P), tmp = conn.getDB(T);
      if (MODE === "precheck") {
        // Atlas Flex cuenta los datos SIN comprimir (BSON) + índices de todas
        // las bases: dataSize + indexSize de cada una (no el tamaño en disco).
        const bytes = (st) => (st.dataSize || 0) + (st.indexSize || 0);
        const dbs = conn.getDB("admin").adminCommand({ listDatabases: 1, nameOnly: true });
        if (!dbs.ok) throw new Error("listDatabases no permitido");
        let used = 0;
        for (const d of dbs.databases) {
          if (["admin", "local", "config", T].includes(d.name)) continue; // la temporal sobrante se borra antes
          used += bytes(conn.getDB(d.name).stats());
        }
        const need = bytes(prod.stats());
        const limit = Number(process.env.NV_LIMIT_MB) * 1048576;
        print("ESPACIO usado=" + (used / 1048576).toFixed(1) + "MB necesita=" + (need / 1048576).toFixed(1) + "MB limite=" + process.env.NV_LIMIT_MB + "MB");
        if (used + need > limit * 0.9) throw new Error("sin espacio en el clúster para la temporal");
        if (dbs.databases.some((d) => d.name === T)) { guard(); tmp.dropDatabase(); print("RESTO borrado " + T); }
      } else if (MODE === "counts") {
        for (const c of process.env.NV_COLLECTIONS.split(" ")) {
          print("COUNT " + c + " " + prod.getCollection(c).countDocuments({}) + " " + tmp.getCollection(c).countDocuments({}));
        }
      } else if (MODE === "drop") {
        guard();
        tmp.dropDatabase();
        print("BORRADA " + T);
      }
    ' 2>&1 | nv_redact
  return "${PIPESTATUS[0]}"
}

cleanup() {
  local rc=$?
  if (( TARGET_CREATED )); then
    run_mongosh drop >/dev/null 2>&1 || echo "AVISO: no se pudo borrar $TARGET; bórrala a mano (ver BACKUP.md)." >&2
  fi
  nv_cleanup_tmp
  return $rc
}
trap cleanup EXIT

# ---- Comprobación 1 (bash): el destino es exactamente <prod>_restorecheck ----
assert_target() {
  [[ "$TARGET" == "${PROD}_restorecheck" ]] || fail "destino inesperado"
  [[ "$TARGET" == *_restorecheck ]] || fail "el destino no acaba en _restorecheck"
  [[ "$TARGET" != "$PROD" ]] || fail "el destino es producción"
  local p
  IFS=',' read -r -a _prot <<< "$PROTECTED"
  for p in "${_prot[@]}"; do
    [[ -z "$p" || "$TARGET" != "$p" ]] || fail "el destino es una base protegida"
  done
}
assert_target

# ---- Comprobación 2 (mongosh) + espacio + restos de una comprobación anterior ----
echo "Copia: $archive_name (hace ${age_h} h) · producción: $PROD · temporal: $TARGET"
if ! run_mongosh precheck; then
  fail "comprobación previa fallida (destino, permisos o espacio en el clúster)"
fi

# ---- Restauración en la temporal ----
assert_target   # otra vez, justo antes de escribir
cfg="$(nv_tools_config "$BASE_URI")"
TARGET_CREATED=1
set +e
mongorestore --config="$cfg" --archive="$archive" --gzip \
  --nsInclude="${PROD}.*" --nsFrom="${PROD}.*" --nsTo="${TARGET}.*" \
  --stopOnError 2>&1 | nv_redact | grep -Ev '^\s*$' | tail -n 15
rc=${PIPESTATUS[0]}
set -e
rm -f -- "$cfg"
(( rc == 0 )) || fail "mongorestore terminó con código $rc"

# ---- Recuentos ----
counts="$(run_mongosh counts)" || fail "no se pudieron contar los documentos"
echo
printf '%-10s %12s %12s\n' "colección" "producción" "copia"
bad=0
summary=""
while read -r tag coll prod_n copy_n; do
  [[ "$tag" == COUNT ]] || continue
  printf '%-10s %12s %12s\n' "$coll" "$prod_n" "$copy_n"
  summary="$summary $coll=$copy_n/$prod_n"
  if awk -v p="$prod_n" -v c="$copy_n" -v r="$MIN_RATIO" 'BEGIN { exit !((p > 0 && c == 0) || c < p * r) }'; then
    bad=1
  fi
done <<< "$counts"
[[ -n "$summary" ]] || fail "sin recuentos"

# ---- Borrar la temporal ----
if run_mongosh drop >/dev/null; then
  TARGET_CREATED=0
else
  fail "no se pudo borrar $TARGET (bórrala a mano)"
fi

if (( bad )); then
  fail "$archive_name: recuentos por debajo de ${MIN_RATIO} de producción:$summary"
fi
nv_log "$KIND" "OK" "$archive_name edad=${age_h}h$summary"
echo
echo "OK: la copia $archive_name se restaura bien (temporal $TARGET borrada)."
