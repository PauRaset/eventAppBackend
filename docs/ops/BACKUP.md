# Copia de seguridad diaria de MongoDB (producción)

Copia diaria de la base de datos de **producción** de NightVibe con `mongodump`,
guardada en el servidor (Hetzner, Ubuntu, usuario `pr`):

| Qué | Dónde |
|---|---|
| Scripts | `scripts/ops/` del repo → instalados en `/opt/nightvibe-ops/` |
| Copias | `/var/backups/nightvibe/prod-AAAA-MM-DD_HHMM.archive.gz` (hora de Madrid) |
| Log | `/var/backups/nightvibe/backup.log` (una línea por ejecución) |
| URI de MongoDB | `MONGO_URI` de `/var/www/backend/eventAppBackend/.env` |

- `mongo-backup.sh` hace la copia diaria. Solo **lee** de MongoDB, guarda 14 días
  y para si no hay espacio en disco.
- `mongo-restore-check.sh` restaura la última copia en una base temporal,
  `<prod>_restorecheck`, cuenta documentos y la borra. Sirve para comprobar de
  vez en cuando que las copias funcionan.

> ⚠️ Las copias contienen **datos personales** (usuarios, teléfonos, pedidos).
> La carpeta es 700 y los archivos 600. No las copies a tu portátil, a un
> bucket público ni las adjuntes a ningún sitio.

> 🔒 La URI (usuario y contraseña de Atlas) **nunca se imprime**: ni en el log,
> ni con `bash -x`, ni en la línea de comandos. Los scripts no hacen `source`
> del `.env`: leen solo `MONGO_URI`. A `mongodump`/`mongorestore` se la pasan en
> un archivo `--config` temporal con permisos 600 (se borra al acabar) y a
> `mongosh` por una variable de entorno. Si una herramienta escribe un error, se
> guarda sin credenciales (`mongodb+srv://***@…`).

---

## 1. Instalar las herramientas (una vez)

Hacen falta **MongoDB Database Tools ≥ 100.10.0** (la primera versión
compatible con MongoDB 8.0), que traen `mongodump` y `mongorestore`, y
**mongosh** para la comprobación. Se instalan del repositorio oficial de
MongoDB 8.0 para Ubuntu (22.04 *jammy* o 24.04 *noble*). **No** se instala el
servidor de MongoDB.

```bash
sudo apt-get update && sudo apt-get install -y gnupg curl
curl -fsSL https://www.mongodb.org/static/pgp/server-8.0.asc \
  | sudo gpg -o /usr/share/keyrings/mongodb-server-8.0.gpg --dearmor
echo "deb [ arch=amd64,arm64 signed-by=/usr/share/keyrings/mongodb-server-8.0.gpg ] https://repo.mongodb.org/apt/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME")/mongodb-org/8.0 multiverse" \
  | sudo tee /etc/apt/sources.list.d/mongodb-org-8.0.list
sudo apt-get update
sudo apt-get install -y mongodb-database-tools mongodb-mongosh
mongodump --version     # debe decir 100.10.0 o superior
mongosh --version
```

`flock`, `df`, `find` y `awk` ya vienen con Ubuntu.

## 2. Instalar los scripts

Se copian a `/opt/nightvibe-ops` para que los despliegues de la app no los
toquen. Mientras la rama `ops/backup` no esté en `main`, se sacan de la rama
con `git show`. Esto no cambia los archivos del checkout de producción, solo
baja la rama.

```bash
cd /var/www/backend/eventAppBackend
git fetch origin ops/backup
sudo mkdir -p /opt/nightvibe-ops
for f in _mongo-common.sh mongo-backup.sh mongo-restore-check.sh; do
  git show "origin/ops/backup:scripts/ops/$f" | sudo tee "/opt/nightvibe-ops/$f" > /dev/null
done
sudo chown root:root /opt/nightvibe-ops/*.sh
sudo chmod 755 /opt/nightvibe-ops/*.sh
```

Para actualizarlos más adelante, repite el mismo bloque.

## 3. Carpeta de copias

```bash
sudo mkdir -p /var/backups/nightvibe
sudo chown pr:pr /var/backups/nightvibe
sudo chmod 700 /var/backups/nightvibe
test -r /var/www/backend/eventAppBackend/.env && echo ".env legible por pr"
```

## 4. Primera copia, a mano

```bash
/opt/nightvibe-ops/mongo-backup.sh
tail -n 3 /var/backups/nightvibe/backup.log
ls -lh /var/backups/nightvibe/
```

Debe salir `OK: /var/backups/nightvibe/prod-…archive.gz (…MB, …s; …)` y en el
log una línea `… BACKUP OK prod-….archive.gz …MB …s borradas=0`.

La base que se copia es la de la ruta de `MONGO_URI` (`…mongodb.net/<base>?…`),
que es la que usa la app. Si la URI no indica base, el script **para** en vez
de adivinar. En ese caso, pásale el nombre con `NV_PROD_DB=<base>`, también en
la línea de cron.

## 5. Cron: cada noche a las 04:30 hora de Madrid

El servidor está en UTC y Madrid cambia de hora (UTC+1 en invierno, UTC+2 en
verano). La línea se lanza a las 02:30 y a las 03:30 UTC y solo sigue la que
cae a las 04 en Madrid. Así funciona todo el año sin tocarla.

```bash
crontab -e      # como pr
```

Añade esta línea (los `%` van escapados porque en cron son saltos de línea):

```cron
30 2,3 * * * [ "$(TZ=Europe/Madrid date +\%H)" = "04" ] && /opt/nightvibe-ops/mongo-backup.sh >> /var/backups/nightvibe/cron.out 2>&1
```

`cron.out` solo recoge la salida normal y errores de arranque, y nunca contiene
la URI. El resultado de cada noche está en `backup.log`.

## 6. Revisar el log

```bash
tail -n 20 /var/backups/nightvibe/backup.log
grep ERROR /var/backups/nightvibe/backup.log | tail
ls -lht /var/backups/nightvibe/ | head
```

Formato de una línea:

```
2026-12-22T04:30:07+0100 BACKUP OK prod-2026-12-22_0430.archive.gz 84.2MB 41s borradas=1
2026-12-23T04:30:02+0100 BACKUP ERROR mongodump terminó con código 1 (detalle en /var/backups/nightvibe/last-error.txt)
2026-12-28T11:02:40+0100 RESTORECHECK OK prod-2026-12-28_0430.archive.gz edad=6h users=…/… events=…/… orders=…/… tickets=…/…
```

- **ERROR** hace que el script salga con un código distinto de 0. El detalle de
  `mongodump`, sin credenciales, queda en `last-error.txt` y se borra con la
  siguiente copia buena.
- **Retención**: tras cada copia **buena** se borran las de más de 14 días. Si la
  copia falla, no se borra nada. Solo se borran archivos `prod-*.archive.gz` de
  la carpeta principal; las subcarpetas (por ejemplo `keep/`) no se tocan.
- **Espacio**: antes de empezar se exige al menos 1 GB libre y el doble de la
  última copia. Se cambia con `NV_MIN_FREE_MB`.
- Si no ves la línea de una noche, mira `cron.out` y `grep CRON /var/log/syslog`.

## 7. Comprobar que las copias sirven (de vez en cuando, por ejemplo una vez al mes)

```bash
NV_TEST_ENV_FILE=<ruta del .env de test> /opt/nightvibe-ops/mongo-restore-check.sh
```

El script:

1. Coge la copia más reciente; también puedes pasarle una ruta concreta como
   argumento.
2. Comprueba **dos veces** el destino antes de restaurar:
   - en bash: debe ser exactamente `<prod>_restorecheck`, distinto de la base
     de producción y de la de test;
   - dentro de mongosh, con la misma regla.

   Con `NV_TEST_ENV_FILE` lee el nombre de la base de test de su `.env` y la
   protege; de esa URI solo usa el nombre. También vale `NV_TEST_DB=<nombre>`.
3. Comprueba que cabe en el clúster: la temporal ocupa lo mismo que producción
   y Atlas Flex tiene un límite de 5 GB entre todas las bases. Suma
   `storageSize + indexSize` de `dbStats` (scale 1) de todas las bases, le
   añade lo de producción y exige que quede por debajo del 90 % del límite.
   Si esos datos no se pueden leer de forma fiable (sin permiso, campos que
   faltan o valores absurdos), **no se inventa un número**: avisa y para. Mira
   el uso del clúster en Atlas (*Metrics* / tamaño de datos) y, si producción
   cabe otra vez, repite con `NV_SKIP_SPACE_CHECK=1`. Un cálculo fiable que no
   cabe sigue siendo error aunque pongas esa variable.
4. Restaura con
   `--nsInclude=<prod>.* --nsFrom=<prod>.* --nsTo=<prod>_restorecheck.*`, sin
   `--drop`.
5. Cuenta `users`, `events`, `orders` y `tickets` en producción (solo lectura)
   y en la temporal, y enseña una tabla.
6. Borra la temporal, también si algo falla a medias. La vacía **colección a
   colección** con `drop()`, porque en Atlas `readWrite` y
   `readWriteAnyDatabase` permiten borrar colecciones pero no `dropDatabase`.
   Antes de cada `drop()` comprueba dentro de mongosh que la base es
   exactamente `<prod>_restorecheck`. Una base sin colecciones desaparece
   sola. Si queda alguna colección, lo dice (`QUEDA …`) y termina con ERROR.
7. Escribe `RESTORECHECK OK/ERROR` en `backup.log`.

Da ERROR si alguna colección sale vacía o con menos del 90 % de lo que hay hoy
en producción (`NV_MIN_RATIO`). Que la copia tenga un poco menos que producción
es normal: es de las 04:30.

Hazla en horas de poco tráfico: Flex limita las operaciones por segundo.

**Permisos en Atlas**: el usuario de `MONGO_URI` tiene que poder escribir en
`<prod>_restorecheck`. Con `readWriteAnyDatabase` ya puede. Si sale
`not authorized`, en Atlas → *Database Access* añade al usuario el privilegio
`readWrite` sobre la base `<prod>_restorecheck`. No le des más de eso: no hace
falta `dropDatabase`.

Si el script se corta de golpe (por ejemplo, se cae la sesión SSH) o avisa de
que no pudo vaciar la temporal, bórrala a mano, también colección a colección:

```bash
source /opt/nightvibe-ops/_mongo-common.sh && nv_read_uri && nv_prod_db && \
NV_MONGO_URI="$(nv_uri_without_db)" NV_T="${NV_DB}_restorecheck" NV_P="$NV_DB" mongosh --nodb --quiet --eval '
  const t = process.env.NV_T; if (t !== process.env.NV_P + "_restorecheck") throw new Error("no");
  const d = new Mongo(process.env.NV_MONGO_URI).getDB(t);
  for (const n of d.getCollectionNames()) d.getCollection(n).drop();
  print("quedan en " + t + ": " + (d.getCollectionNames().join(", ") || "nada"));'
```

Si aun así queda algo, bórrala desde Atlas → *Browse Collections*. La
siguiente comprobación también intenta vaciarla al empezar, y no restaura
encima si no puede.

---

## 8. Restaurar en caso de desastre

> ⚠️ **Lee todo antes de empezar.** Restaurar una copia **vuelve los datos a
> las 04:30 de ese día**. Se pierde todo lo creado después: altas, pedidos y
> entradas pagados, check-ins, fotos y mensajes. Hazlo con calma y, si puedes,
> con otra persona revisando cada comando.

> ⚠️ Producción y test están en el **mismo clúster**. Asegúrate en cada comando
> de que el destino es la base correcta.

> ℹ️ Atlas Flex también hace una instantánea diaria del clúster entero. Restaurarla
> pisa **todas** las bases, incluida la de test. Para recuperar solo producción,
> usa estas copias.

### Paso 1 · Para la app

Para el proceso del backend como lo arranques (pm2, systemd…) para que nadie
escriba mientras restauras. Mientras tanto, la app no responde: avisa si hace
falta.

### Paso 2 · Guarda el estado actual, aunque esté roto

```bash
/opt/nightvibe-ops/mongo-backup.sh
```

Si luego hace falta rescatar algo de lo que había, estará ahí.

### Paso 3 · Elige la copia y apártala

```bash
ls -lht /var/backups/nightvibe/prod-*.archive.gz | head -n 20
mkdir -p /var/backups/nightvibe/keep && chmod 700 /var/backups/nightvibe/keep
cp -p /var/backups/nightvibe/prod-AAAA-MM-DD_HHMM.archive.gz /var/backups/nightvibe/keep/
```

En `keep/` no la borra la retención de 14 días.

### Paso 4 · Restaura en una base NUEVA (recomendado)

Así no se pisa nada: si algo sale mal, la base actual sigue intacta.
Cuidado con el espacio: en Flex hay que tener sitio para las dos bases a la vez.

```bash
COPIA=/var/backups/nightvibe/keep/prod-AAAA-MM-DD_HHMM.archive.gz
NUEVA=nightvibe_restored_AAAAMMDD     # nombre nuevo, que NO exista

source /opt/nightvibe-ops/_mongo-common.sh
nv_make_tmp && nv_read_uri && nv_prod_db && echo "producción: $NV_DB → nueva: $NUEVA"
# ⚠️ Comprueba que «nueva» no es la de producción ni la de test antes de seguir.
CFG="$(nv_tools_config "$(nv_uri_without_db)")"
mongorestore --config="$CFG" --archive="$COPIA" --gzip \
  --nsInclude="${NV_DB}.*" --nsFrom="${NV_DB}.*" --nsTo="${NUEVA}.*"
nv_cleanup_tmp
```

Comprueba la nueva base antes de usarla:

```bash
NV_MONGO_URI="$(nv_uri_without_db)" NV_N="$NUEVA" mongosh --nodb --quiet --eval '
  const d = new Mongo(process.env.NV_MONGO_URI).getDB(process.env.NV_N);
  for (const c of ["users","events","orders","tickets"]) print(c, d.getCollection(c).countDocuments({}));'
```

Para que la app la use, cambia **solo el nombre de la base** en la ruta de
`MONGO_URI` del `.env` de producción (`…mongodb.net/<base>?…` →
`…mongodb.net/nightvibe_restored_AAAAMMDD?…`). Edítalo con un editor, sin
imprimirlo en pantalla. El usuario de Atlas necesita `readWrite` sobre la base
nueva. Luego arranca la app.

Cuando todo vaya bien durante unos días, la base antigua se puede borrar desde
Atlas para liberar espacio. Mientras tanto, la copia del paso 2 sigue en el
servidor.

### Paso 4 bis · Restaurar ENCIMA de producción (solo si no hay otra opción)

> ⛔ `--drop` **borra** cada colección de producción antes de volver a
> crearla con lo que trae la copia. No tiene vuelta atrás salvo la copia del
> paso 2. Úsalo solo si no puedes cambiar el nombre de la base.

```bash
COPIA=/var/backups/nightvibe/keep/prod-AAAA-MM-DD_HHMM.archive.gz
source /opt/nightvibe-ops/_mongo-common.sh
nv_make_tmp && nv_read_uri && nv_prod_db && echo "SE VA A SOBRESCRIBIR: $NV_DB"
CFG="$(nv_tools_config "$(nv_uri_without_db)")"
mongorestore --config="$CFG" --archive="$COPIA" --gzip \
  --nsInclude="${NV_DB}.*" --drop
nv_cleanup_tmp
```

### Paso 5 · Después de restaurar

- **Pagos posteriores a la copia**: los pedidos y entradas pagados en Stripe
  después de la hora de la copia **no estarán**. En el panel de Stripe, busca
  los `checkout.session.completed` posteriores y reenvíalos al webhook, uno a
  uno y comprobando el resultado. Stripe guarda los eventos 30 días. Cuenta con
  que cada uno vuelve a emitir las entradas y a mandar el email.
- **Archivos subidos** (`uploads/`): no van en esta copia, porque están en el
  disco del servidor y no en MongoDB.
- Arranca la app, revisa el log y prueba: iniciar sesión, ver un evento y el
  check-in de una entrada.
- Apunta en algún sitio qué copia se restauró y a qué hora.

---

## Variables de los scripts

| Variable | Por defecto | Para qué |
|---|---|---|
| `NV_ENV_FILE` | `/var/www/backend/eventAppBackend/.env` | `.env` de producción (de él se lee solo `MONGO_URI`) |
| `NV_BACKUP_DIR` | `/var/backups/nightvibe` | carpeta de copias y del log |
| `NV_PROD_DB` | la de la ruta de la URI | base de producción si la URI no la indica |
| `NV_RETENTION_DAYS` | `14` | días que se guardan las copias |
| `NV_MIN_FREE_MB` | `1024` | espacio libre mínimo para empezar (y el doble de la última copia) |
| `NV_TEST_ENV_FILE` / `NV_TEST_DB` | — | base de test que la comprobación protege |
| `NV_PROTECTED_DBS` | — | otras bases protegidas (separadas por comas) |
| `NV_CLUSTER_LIMIT_MB` | `5120` | almacenamiento máximo del clúster (Flex: 5 GB) |
| `NV_SKIP_SPACE_CHECK` | — | `1` = seguir si el espacio no se puede calcular de forma fiable |
| `NV_MIN_RATIO` | `0.9` | mínimo restaurado/producción por colección |
