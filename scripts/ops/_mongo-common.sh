# shellcheck shell=bash
# Funciones comunes de mongo-backup.sh y mongo-restore-check.sh (se cargan con
# «source», no se ejecutan solas).
#
# Regla de oro: la URI de MongoDB lleva usuario y contraseña. NUNCA se imprime,
# ni se pasa por la línea de comandos (se vería en «ps»): a mongodump/mongorestore
# les llega en un archivo --config temporal con permisos 600, y a mongosh por
# una variable de entorno (solo la puede leer el mismo usuario o root).

set +x   # aunque alguien lance el script con «bash -x», aquí no se traza nada

NV_ENV_FILE="${NV_ENV_FILE:-/var/www/backend/eventAppBackend/.env}"
NV_BACKUP_DIR="${NV_BACKUP_DIR:-/var/backups/nightvibe}"
NV_LOG_FILE="${NV_LOG_FILE:-$NV_BACKUP_DIR/backup.log}"

# Hora de Madrid para nombres de archivo y el log (el servidor está en UTC).
nv_now()      { TZ=Europe/Madrid date '+%Y-%m-%dT%H:%M:%S%z'; }
nv_stamp()    { TZ=Europe/Madrid date '+%Y-%m-%d_%H%M'; }

# Una línea en backup.log: fecha, tipo, OK/ERROR y detalle SIN datos sensibles.
nv_log() {
  local kind="$1" status="$2" detail="$3"
  mkdir -p "$NV_BACKUP_DIR" 2>/dev/null || true
  printf '%s %s %s %s\n' "$(nv_now)" "$kind" "$status" "$detail" >> "$NV_LOG_FILE" 2>/dev/null || true
  chmod 600 "$NV_LOG_FILE" 2>/dev/null || true
}

# Quita usuario:contraseña de cualquier texto (por si una herramienta los
# escribiera en un error). mongodb://usuario:clave@host -> mongodb://***@host
nv_redact() { sed -E 's#(mongodb(\+srv)?://)[^@/[:space:]]*@#\1***@#g'; }

# Lee MONGO_URI del .env SIN ejecutarlo (no se hace «source» del .env).
# Deja el valor en NV_URI (variable no exportada). Admite «export», comillas
# simples/dobles y comentarios « # …» al final de valores sin comillas.
nv_read_uri() {
  NV_URI=""
  if [[ ! -r "$NV_ENV_FILE" ]]; then
    echo "No se puede leer el .env de producción ($NV_ENV_FILE)." >&2
    return 1
  fi
  local line val
  line="$(grep -E '^[[:space:]]*(export[[:space:]]+)?MONGO_URI[[:space:]]*=' "$NV_ENV_FILE" | tail -n 1 || true)"
  if [[ -z "$line" ]]; then
    echo "MONGO_URI no está en $NV_ENV_FILE." >&2
    return 1
  fi
  val="${line#*=}"
  val="${val#"${val%%[![:space:]]*}"}"          # espacios al principio
  if [[ "$val" == \"* ]]; then
    val="${val#\"}"; val="${val%%\"*}"
  elif [[ "$val" == \'* ]]; then
    val="${val#\'}"; val="${val%%\'*}"
  else
    val="${val%%[[:space:]]#*}"                  # « # comentario»
    val="${val%"${val##*[![:space:]]}"}"         # espacios al final
  fi
  val="${val%$'\r'}"
  if [[ "$val" != mongodb://* && "$val" != mongodb+srv://* ]]; then
    echo "MONGO_URI no parece una URI de MongoDB (no se muestra)." >&2
    return 1
  fi
  NV_URI="$val"
}

# Base de datos de producción: la de la ruta de la URI (…mongodb.net/<base>?…),
# que es la que usa la app (mongoose no recibe dbName). NV_PROD_DB la fuerza.
# Sin base en la URI se para: la app estaría usando «test» y no queremos
# adivinar.
# Base de la ruta de una URI (vacío si no tiene). Solo imprime el nombre.
nv_db_from_uri() {
  local rest path
  rest="${1#*://}"
  rest="${rest#*@}"                              # sin credenciales
  if [[ "$rest" == */* ]]; then
    path="${rest#*/}"
    printf '%s' "${path%%\?*}"
  fi
}

nv_prod_db() {
  local db
  db="$(nv_db_from_uri "$NV_URI")"
  db="${NV_PROD_DB:-$db}"
  if [[ -z "$db" ]]; then
    echo "La URI no indica base de datos; define NV_PROD_DB con el nombre de la de producción." >&2
    return 1
  fi
  if [[ ! "$db" =~ ^[A-Za-z0-9_-]+$ ]] || [[ "$db" == admin || "$db" == local || "$db" == config ]]; then
    echo "Nombre de base de datos de producción no válido." >&2
    return 1
  fi
  NV_DB="$db"
}

# URI sin la base de la ruta (para mongorestore y mongosh, que eligen la base
# ellos). Si no trae authSource, se añade authSource=admin, que es donde Atlas
# guarda sus usuarios (así quitar la ruta no cambia la autenticación).
nv_uri_without_db() {
  local scheme rest creds hostpart query
  scheme="${NV_URI%%://*}://"
  rest="${NV_URI#*://}"
  creds=""
  if [[ "${rest%%/*}" == *@* ]]; then
    creds="${rest%%@*}@"
    rest="${rest#*@}"
  fi
  hostpart="${rest%%[/?]*}"
  query=""
  [[ "$rest" == *\?* ]] && query="${rest#*\?}"
  if [[ "$query" != *authSource=* ]]; then
    query="${query:+$query&}authSource=admin"
  fi
  printf '%s%s%s/?%s' "$scheme" "$creds" "$hostpart" "$query"
}

# Archivo --config (YAML) para las herramientas de MongoDB con la URI dentro.
# Se crea con permisos 600 en un directorio privado y se borra al salir.
nv_tools_config() {
  local uri="$1" file
  file="$(mktemp "${NV_TMP_DIR:?}/tools.XXXXXX")"
  chmod 600 "$file"
  # Comillas simples de YAML: una comilla simple se escribe doble.
  printf "uri: '%s'\n" "${uri//\'/\'\'}" > "$file"
  printf '%s' "$file"
}

# Directorio temporal privado (700) que se borra al salir.
nv_make_tmp() {
  NV_TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/nv-mongo-ops.XXXXXX")"
  chmod 700 "$NV_TMP_DIR"
}
nv_cleanup_tmp() {
  [[ -n "${NV_TMP_DIR:-}" && -d "$NV_TMP_DIR" ]] && rm -rf -- "$NV_TMP_DIR"
  return 0
}

nv_require() {
  local cmd
  for cmd in "$@"; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
      echo "Falta «$cmd» (ver docs/ops/BACKUP.md, instalación)." >&2
      return 1
    fi
  done
}

# Tamaño legible (MB con un decimal).
nv_mb() { awk -v b="$1" 'BEGIN { printf "%.1fMB", b / 1048576 }'; }
