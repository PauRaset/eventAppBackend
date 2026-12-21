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
#  - La temporal se borra colección a colección con drop() (en Atlas,
#    readWrite/readWriteAnyDatabase permiten drop() de colecciones pero NO
#    dropDatabase), comprobando antes de cada drop, dentro de mongosh, que la
#    base es exactamente <prod>_restorecheck. Si queda algo, lo dice y sale
#    con error.
#  - De producción solo se leen recuentos y estadísticas.
#
# Ojo con Atlas Flex (límite de almacenamiento del clúster): mientras dura,
# la temporal ocupa lo mismo que producción. Antes de empezar se comprueba que
# cabe: storageSize + indexSize (dbStats, scale 1) de todas las bases + los de
# producción <= 90 % de NV_CLUSTER_LIMIT_MB (5120 por defecto). Si esos datos
# no se pueden leer de forma fiable, NO se inventa un número: avisa y para;
# para seguir igualmente, NV_SKIP_SPACE_CHECK=1. Mejor en horas de poco tráfico.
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
#   NV_SKIP_SPACE_CHECK  1 = seguir aunque el espacio no se pueda calcular bien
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
  NV_SKIP_SPACE_CHECK="${NV_SKIP_SPACE_CHECK:-}" \
    mongosh --nodb --quiet --norc --eval '
      // Todo lo que usa este código está definido AQUÍ, en el nivel superior y
      // antes de usarse. Sin declaraciones «function» dentro de bloques: el
      // reescritor de mongosh las saca de su bloque y dejan de ver las
      // constantes de al lado (fallaba con «MAX_SANE is not defined»).
      const P = process.env.NV_PROD, T = process.env.NV_TARGET, MODE = process.env.NV_MODE;
      const PROTECTED = String(process.env.NV_PROTECTED || "").split(",").map((s) => s.trim()).filter(Boolean);
      const MAX_SANE = 1e15; // 1 PB: por encima, el dato no es fiable
      const MB = 1048576;

      // Segunda comprobación del destino, dentro de mongosh.
      const guard = () => {
        if (!P || !T || T !== P + "_restorecheck" || !T.endsWith("_restorecheck") || T === P || PROTECTED.includes(T)) {
          throw new Error("destino no permitido");
        }
      };

      // Tamaños de dbStats: número, Int32, Double, Long (int64), Decimal128,
      // EJSON o bigint. «Long + Long» en JS CONCATENA texto, así que todo pasa
      // por aquí. Lo que no se pueda leer bien devuelve NaN (nunca se inventa).
      const toBytes = (v) => {
        let n = NaN;
        if (typeof v === "number") n = v;
        else if (typeof v === "bigint") n = Number(v);
        else if (typeof v === "string") n = /^\s*\d+(\.\d+)?([eE][+-]?\d+)?\s*$/.test(v) ? Number(v) : NaN;
        else if (v && typeof v === "object") {
          if (typeof v.toNumber === "function") n = v.toNumber();                      // Long
          else if (v.$numberLong !== undefined) n = toBytes(String(v.$numberLong));
          else if (v.$numberDecimal !== undefined) n = toBytes(String(v.$numberDecimal));
          else if (v.$numberDouble !== undefined) n = toBytes(String(v.$numberDouble));
          else if (v.$numberInt !== undefined) n = toBytes(String(v.$numberInt));
          else if (v._bsontype === "Decimal128") n = toBytes(v.toString());
          else if (typeof v.valueOf === "function" && typeof v.valueOf() === "number") n = v.valueOf(); // Int32, Double
        }
        return Number.isFinite(n) && n >= 0 && n <= MAX_SANE ? n : NaN;
      };
      const mb = (b) => (b / MB).toFixed(1) + "MB";

      // storageSize + indexSize (bytes) de una base; si no se puede, NaN y el
      // motivo en problems.
      const dbBytes = (conn, name, problems) => {
        let st;
        try { st = conn.getDB(name).runCommand({ dbStats: 1, scale: 1 }); }
        catch (e) { problems.push("dbStats de " + name + " falló"); return NaN; }
        if (!st || toBytes(st.ok) !== 1) { problems.push("dbStats de " + name + " sin ok"); return NaN; }
        const s = toBytes(st.storageSize), i = toBytes(st.indexSize);
        if (Number.isNaN(s) || Number.isNaN(i)) { problems.push("storageSize/indexSize ilegibles en " + name); return NaN; }
        return s + i;
      };

      const precheck = (conn, tmp) => {
        const problems = [];
        let names = [];
        try {
          const dbs = conn.getDB("admin").adminCommand({ listDatabases: 1, nameOnly: true });
          if (dbs && toBytes(dbs.ok) === 1 && Array.isArray(dbs.databases)) names = dbs.databases.map((d) => d.name);
          else problems.push("listDatabases sin permiso o sin datos");
        } catch (e) { problems.push("listDatabases falló"); }
        const leftover = names.includes(T);
        // La temporal sobrante (si la hay) se borra antes de restaurar: no cuenta.
        let used = 0;
        for (const n of names) {
          if (["admin", "local", "config", T].includes(n)) continue;
          used += dbBytes(conn, n, problems);
        }
        const need = dbBytes(conn, P, problems);
        if (!names.includes(P) && !problems.length) problems.push("la base de producción no aparece en listDatabases");
        const limitMb = toBytes(process.env.NV_LIMIT_MB);
        if (Number.isNaN(limitMb) || limitMb <= 0) problems.push("NV_CLUSTER_LIMIT_MB no válido");
        const limit = limitMb * MB;
        const reliable = !problems.length && Number.isFinite(used) && Number.isFinite(need) && need > 0;
        if (reliable) {
          print("ESPACIO usado=" + mb(used) + " necesita=" + mb(need) + " limite=" + mb(limit) + " (storageSize+indexSize)");
          if (used + need > limit * 0.9) throw new Error("sin espacio en el clúster para la temporal (usado " + mb(used) + " + " + mb(need) + " > 90% de " + mb(limit) + ")");
        } else {
          print("AVISO: no se puede calcular el espacio del clúster de forma fiable: " + (problems.join("; ") || "datos incompletos"));
          if (process.env.NV_SKIP_SPACE_CHECK !== "1") {
            throw new Error("comprobación de espacio no fiable: mira el uso del clúster en Atlas y, si la base de producción cabe otra vez, repite con NV_SKIP_SPACE_CHECK=1");
          }
          print("AVISO: se sigue sin comprobar el espacio (NV_SKIP_SPACE_CHECK=1)");
        }
        if (leftover) {
          const r = emptyTmp(tmp);
          if (r.left.length) throw new Error("no se pudo vaciar la temporal sobrante " + T + ": quedan " + describeLeft(r) + "; no se restaura encima");
          print("RESTO borrado " + T + " (" + r.dropped + " colecciones)");
        }
      };

      const counts = (prod, tmp) => {
        for (const c of String(process.env.NV_COLLECTIONS || "").split(" ").filter(Boolean)) {
          print("COUNT " + c + " " + prod.getCollection(c).countDocuments({}) + " " + tmp.getCollection(c).countDocuments({}));
        }
      };

      // Vacía la temporal colección a colección (drop() sí lo permite
      // readWrite; dropDatabase no). Antes de cada drop: la base tiene que ser
      // exactamente <prod>_restorecheck. Devuelve lo que quede.
      const emptyTmp = (tmp) => {
        guard();
        if (tmp.getName() !== T || tmp.getName() !== P + "_restorecheck") throw new Error("destino no permitido");
        const names = tmp.getCollectionNames();
        const failed = [];
        for (const n of names) {
          guard();
          if (tmp.getName() !== T) throw new Error("destino no permitido");
          try { tmp.getCollection(n).drop(); }
          catch (e) { failed.push(n + " (" + (e && e.codeName || "error") + ")"); }
        }
        const left = tmp.getCollectionNames();
        return { dropped: names.length - left.length, left, failed };
      };
      const describeLeft = (r) => r.left.join(", ") + (r.failed.length ? " · fallaron: " + r.failed.join(", ") : "");

      const dropTmp = (tmp) => {
        const r = emptyTmp(tmp);
        if (r.left.length) {
          print("QUEDA " + describeLeft(r));
          throw new Error("no se pudo vaciar " + T + ": quedan " + r.left.length + " colecciones (" + describeLeft(r) + ")");
        }
        print("BORRADA " + T + " (" + r.dropped + " colecciones)");
      };

      guard();
      const conn = new Mongo(process.env.NV_MONGO_URI);
      const prod = conn.getDB(P), tmp = conn.getDB(T);
      if (MODE === "precheck") precheck(conn, tmp);
      else if (MODE === "counts") counts(prod, tmp);
      else if (MODE === "drop") dropTmp(tmp);
      else throw new Error("modo desconocido");
    ' 2>&1 | nv_redact
  return "${PIPESTATUS[0]}"
}

cleanup() {
  local rc=$?
  if (( TARGET_CREATED )); then
    local out
    if ! out="$(run_mongosh drop 2>&1)"; then
      echo "AVISO: no se pudo vaciar $TARGET; bórrala a mano (ver BACKUP.md). $(printf '%s\n' "$out" | grep '^QUEDA' | head -n 1)" >&2
    fi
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
  fail "comprobación previa fallida (destino, permisos o espacio; el motivo está justo encima; si es el espacio no fiable: NV_SKIP_SPACE_CHECK=1)"
fi

# ---- Restauración en la temporal ----
assert_target   # otra vez, justo antes de escribir
cfg="$(nv_tools_config "$BASE_URI")"
TARGET_CREATED=1
set +e
mongorestore --config="$cfg" --archive="$archive" --gzip \
  --nsInclude="${PROD}.*" --nsFrom="${PROD}.*" --nsTo="${TARGET}.*" \
  --stopOnError --quiet 2>&1 | nv_redact | grep -Ev '^\s*$' | tail -n 15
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
if drop_out="$(run_mongosh drop)"; then
  TARGET_CREATED=0
  printf '%s\n' "$drop_out" | grep '^BORRADA' || true
else
  TARGET_CREATED=0   # no reintentar en la salida: ya se ha intentado
  printf '%s\n' "$drop_out" >&2
  left="$(printf '%s\n' "$drop_out" | sed -n 's/^QUEDA //p' | head -n 1)"
  fail "no se pudo vaciar $TARGET; quedan: ${left:-desconocido} (bórrala a mano, ver BACKUP.md)"
fi

if (( bad )); then
  fail "$archive_name: recuentos por debajo de ${MIN_RATIO} de producción:$summary"
fi
nv_log "$KIND" "OK" "$archive_name edad=${age_h}h$summary"
echo
echo "OK: la copia $archive_name se restaura bien (temporal $TARGET borrada)."
