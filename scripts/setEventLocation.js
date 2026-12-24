// scripts/setEventLocation.js
// Ver o corregir a mano la ubicación de UN evento en el mapa.
//
// Uso:
//   node scripts/setEventLocation.js --event <id>
//       Solo lectura: dirección, coordenadas actuales, precisión, proveedor y
//       un enlace de Google Maps a esas coordenadas.
//   node scripts/setEventLocation.js --event <id> --lat 41.2371 --lng 1.8055
//       DRY-RUN: comprueba las coordenadas, enseña el enlace nuevo y la
//       distancia a las actuales. No escribe nada.
//   node scripts/setEventLocation.js --event <id> --lat 41.2371 --lng 1.8055 --apply
//       Guarda esas coordenadas exactas y marca la ubicación como manual
//       (geoPrecision y geoStatus "manual", geoProvider "manual").
//
// - Las coordenadas tienen que ser números y caer en España (península y
//   Baleares, Canarias, Ceuta o Melilla). Si no, no se escribe nada (exit 2).
// - Una ubicación manual no se sobrescribe al editar el evento salvo que cambie
//   la dirección (calle, código postal o ciudad): se guarda como consulta de
//   referencia (geoSourceAddress) la dirección actual del evento.
//   scripts/regeocodeFutureEvents.js --all tampoco la toca.
// - Solo cambia los campos de geocodificación (location, geoStatus,
//   geoPrecision, geoProvider, geoFormatted, geoSourceAddress, geoUpdatedAt),
//   con updateOne y sin hooks. No pregunta a ningún geocodificador.
// - Imprime el id, el título y la dirección del local: nada de usuarios.
require("dotenv").config();

const mongoose = require("mongoose");
const Event = require("../models/Event");
const { buildAddress } = require("../utils/geocode");

const MONGO_URI = process.env.MONGO_URI;

// Cajas (aproximadas, con margen) de España: [latMin, latMax, lngMin, lngMax]
const SPAIN_BOXES = [
  { name: "península y Baleares", box: [35.9, 43.9, -9.5, 4.6] },
  { name: "Canarias", box: [27.5, 29.5, -18.3, -13.3] },
  { name: "Ceuta", box: [35.86, 35.92, -5.38, -5.27] },
  { name: "Melilla", box: [35.26, 35.32, -2.97, -2.92] },
];

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1) return undefined;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? "" : v;
}

/** Número de --lat / --lng: acepta «41.23» y «41,23». null si no es un número finito. */
function parseCoord(raw) {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().replace(",", ".");
  if (!/^[-+]?\d+(\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function spainRegion(lat, lng) {
  const hit = SPAIN_BOXES.find(({ box: [a, b, c, d] }) => lat >= a && lat <= b && lng >= c && lng <= d);
  return hit ? hit.name : null;
}

/** Distancia en metros entre dos puntos [lat, lng] (haversine). */
function distanceM(a, b) {
  const R = 6371000;
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(b[0] - a[0]);
  const dLng = rad(b[1] - a[1]);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
const fmtDist = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1000).toFixed(m < 10000 ? 2 : 1)} km`);
const mapsLink = (lat, lng) => `https://www.google.com/maps?q=${lat},${lng}`;
/** [lat, lng] guardado en el evento, o null */
const coordsOf = (ev) => {
  const c = ev && ev.location && ev.location.coordinates;
  return Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]) ? [c[1], c[0]] : null;
};

function fail(msg) {
  console.error(`❌ ${msg}`);
  process.exitCode = 2;
}

async function main() {
  const id = arg("--event");
  const latRaw = arg("--lat");
  const lngRaw = arg("--lng");
  const apply = process.argv.includes("--apply");
  const setting = latRaw !== undefined || lngRaw !== undefined;

  if (!id || !mongoose.Types.ObjectId.isValid(id)) return fail("Uso: node scripts/setEventLocation.js --event <id> [--lat <lat> --lng <lng> [--apply]]");
  if (apply && !setting) return fail("--apply necesita --lat y --lng");

  let lat = null;
  let lng = null;
  if (setting) {
    lat = parseCoord(latRaw);
    lng = parseCoord(lngRaw);
    if (lat === null || lng === null) return fail(`--lat y --lng tienen que ser números (p. ej. --lat 41.2371 --lng 1.8055); recibido lat=«${latRaw ?? ""}» lng=«${lngRaw ?? ""}»`);
    if (!spainRegion(lat, lng)) return fail(`[${lat}, ${lng}] no cae en España (¿latitud y longitud al revés?). No se escribe nada.`);
  }

  if (!MONGO_URI) throw new Error("Falta MONGO_URI en el entorno (.env)");
  await mongoose.connect(MONGO_URI, require("../utils/mongoOptions"));
  console.log(`[setEventLocation] Base de datos ${mongoose.connection.name}` + (setting && !apply ? " — DRY-RUN, no se escribirá nada" : ""));

  const ev = await Event.findById(id)
    .select("_id title street postalCode city location geoStatus geoPrecision geoProvider geoFormatted geoSourceAddress geoUpdatedAt")
    .lean();
  if (!ev) return fail(`No existe el evento ${id}`);

  const address = buildAddress({ street: ev.street, postalCode: ev.postalCode, city: ev.city });
  const cur = coordsOf(ev);
  console.log(`\n${ev._id} · ${ev.title || "(sin título)"}`);
  console.log(`  dirección:    calle «${ev.street || ""}» · CP «${ev.postalCode || ""}» · ciudad «${ev.city || ""}»`);
  console.log(`  consulta:     «${address}»${ev.geoSourceAddress && ev.geoSourceAddress !== address ? ` (la última geocodificada fue «${ev.geoSourceAddress}»)` : ""}`);
  console.log(`  coordenadas:  ${cur ? `[${cur[0]}, ${cur[1]}]` : "sin coordenadas (no sale en el mapa)"}`);
  console.log(`  estado:       ${ev.geoStatus || "-"} · precisión ${ev.geoPrecision || "-"} · proveedor ${ev.geoProvider || "-"}`);
  if (ev.geoFormatted) console.log(`  resultado:    ${ev.geoFormatted}`);
  if (ev.geoUpdatedAt) console.log(`  actualizado:  ${new Date(ev.geoUpdatedAt).toISOString()}`);
  if (cur) console.log(`  Google Maps:  ${mapsLink(cur[0], cur[1])}`);

  if (!setting) return;

  console.log(`\n  nuevas:       [${lat}, ${lng}] (${spainRegion(lat, lng)})${cur ? ` · a ${fmtDist(distanceM(cur, [lat, lng]))} de las actuales` : ""}`);
  console.log(`  Google Maps:  ${mapsLink(lat, lng)}`);
  if (!address) console.log("  ⚠ el evento no tiene dirección: si luego se le pone una, se geocodificará y se perderá la ubicación manual");

  if (!apply) {
    console.log("\n  DRY-RUN: no se ha escrito nada. Añade --apply para guardarlas como ubicación manual.");
    return;
  }

  const $set = {
    location: { type: "Point", coordinates: [lng, lat] },
    geoStatus: "manual",
    geoPrecision: "manual",
    geoProvider: "manual",
    geoFormatted: "",
    geoSourceAddress: address,
    geoUpdatedAt: new Date(),
  };
  // Solo si nadie ha cambiado la dirección ni la geocodificación entretanto
  const r = await Event.collection.updateOne(
    {
      _id: ev._id,
      street: ev.street === undefined ? null : ev.street,
      postalCode: ev.postalCode === undefined ? null : ev.postalCode,
      city: ev.city === undefined ? null : ev.city,
      geoUpdatedAt: ev.geoUpdatedAt == null ? null : ev.geoUpdatedAt,
    },
    { $set }
  );
  if (r.matchedCount !== 1) return fail("El evento ha cambiado mientras tanto (dirección o ubicación): no se ha escrito nada. Vuelve a lanzarlo.");
  console.log("\n  ✔ Guardado como ubicación manual (geoPrecision y geoStatus «manual»).");
}

main()
  .catch((e) => {
    console.error(`\n❌ ${e.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await mongoose.disconnect();
    } catch {}
    process.exit(process.exitCode || 0);
  });
