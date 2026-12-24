// scripts/regeocodeFutureEvents.js
// Eventos futuros (o en curso) SIN coordenadas: no salen en el mapa. Los lista
// con su dirección y la última consulta que se mandó al geocodificador
// (geoSourceAddress), y los vuelve a geocodificar con la lógica actual de
// utils/geocode.js: consulta sin datos repetidos y, si no da resultado, calle +
// ciudad, código postal + ciudad y solo ciudad.
//
// Uso:
//   node scripts/regeocodeFutureEvents.js            DRY-RUN: lista y enseña las consultas que haría (no pregunta ni escribe)
//   node scripts/regeocodeFutureEvents.js --lookup   DRY-RUN preguntando al geocodificador: enseña qué saldría, sin escribir
//   node scripts/regeocodeFutureEvents.js --apply    geocodifica y guarda las coordenadas
//   --all (con cualquiera de los anteriores): TODOS los eventos futuros o en
//         curso, no solo los que no tienen coordenadas (p. ej. para pasarlos a
//         Google). Nunca los de ubicación manual (geoPrecision / geoStatus
//         "manual", scripts/setEventLocation.js). Con --lookup enseña por
//         evento la coordenada vieja, la nueva y la distancia entre las dos.
//         Con --apply, si no encuentra nada, el evento se queda como estaba.
//
// - Solo cambia los campos de geocodificación del evento (location, geoStatus,
//   geoPrecision, geoProvider, geoFormatted, geoSourceAddress, geoUpdatedAt),
//   con updateOne y sin hooks. Si no encuentra nada, solo apunta geoStatus
//   failed (el evento sigue igual, sin coordenadas).
// - Nominatim: 1 petición por segundo como máximo (utils/geocode.js), así que
//   tarda hasta ~4 s por evento. No lo lances a la vez que otro script de
//   geocodificación.
// - «Futuro»: termina (endAt) o empieza (startAt / date) a partir de ahora.
// - Imprime ids, títulos, fechas y direcciones de los locales: nada de usuarios.
require("dotenv").config();

const mongoose = require("mongoose");
const Event = require("../models/Event");
const { geocodeAddress, geocodeQueries, applyGeo, buildAddress } = require("../utils/geocode");

const MONGO_URI = process.env.MONGO_URI;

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
/** [lat, lng] guardado en el evento, o null */
const coordsOf = (ev) => {
  const c = ev && ev.location && ev.location.coordinates;
  return Array.isArray(c) && c.length >= 2 && Number.isFinite(c[0]) && Number.isFinite(c[1]) ? [c[1], c[0]] : null;
};
const MANUAL = { $or: [{ geoPrecision: "manual" }, { geoStatus: "manual" }] };

const GEO_FIELDS = ["location", "geoStatus", "geoPrecision", "geoProvider", "geoFormatted", "geoSourceAddress", "geoUpdatedAt"];

function madrid(d) {
  if (!d) return "-";
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return "-";
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(date).map((x) => [x.type, x.value])
  );
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** Sin coordenadas: sin location o con coordinates vacío o incompleto. */
const NO_COORDS = {
  $or: [
    { "location.coordinates": { $exists: false } },
    { "location.coordinates": null },
    { "location.coordinates.1": { $exists: false } },
  ],
};

async function main() {
  const apply = process.argv.includes("--apply");
  const lookup = apply || process.argv.includes("--lookup");
  const all = process.argv.includes("--all");
  if (!MONGO_URI) throw new Error("Falta MONGO_URI en el entorno (.env)");
  await mongoose.connect(MONGO_URI, require("../utils/mongoOptions"));
  console.log(
    `[regeocode] Base de datos ${mongoose.connection.name}` +
      (apply ? "" : lookup ? " — DRY-RUN con consulta al geocodificador, no se escribirá nada" : " — DRY-RUN, no se escribirá nada ni se preguntará al geocodificador")
  );
  console.log(`[regeocode] Proveedor: ${process.env.GOOGLE_GEOCODING_KEY ? "Google (Places si Geocoding no da un punto exacto; Nominatim si Google falla o no encuentra nada)" : "Nominatim (OSM)"}`);
  console.log(`[regeocode] ${all ? "--all: TODOS los eventos futuros o en curso (salvo los de ubicación manual)" : "Solo los que no tienen coordenadas (--all para todos)"}\n`);

  const now = new Date();
  const future = { $or: [{ endAt: { $gte: now } }, { startAt: { $gte: now } }, { startAt: null, date: { $gte: now } }] };
  const manualCount = all ? await Event.countDocuments({ $and: [future, MANUAL] }) : 0;
  const events = await Event.find({
    $and: [future, all ? { $nor: [MANUAL] } : NO_COORDS],
  })
    .select("_id title startAt date isPublished street postalCode city location geoStatus geoPrecision geoProvider geoSourceAddress geoUpdatedAt")
    .sort({ startAt: 1, date: 1 })
    .lean();

  if (all) {
    console.log(`Eventos futuros o en curso: ${events.length} (publicados: ${events.filter((e) => e.isPublished !== false).length}; con coordenadas: ${events.filter((e) => coordsOf(e)).length}) · de ubicación manual, que no se tocan: ${manualCount}`);
  } else {
    console.log(`Eventos futuros o en curso sin coordenadas: ${events.length} (publicados: ${events.filter((e) => e.isPublished !== false).length})`);
  }
  const sum = { exact: 0, postal: 0, city: 0, notFound: 0, skipped: 0 };
  for (const [i, ev] of events.entries()) {
    const parts = { street: ev.street, postalCode: ev.postalCode, city: ev.city };
    const queries = geocodeQueries(parts);
    console.log(`\n[${i + 1}/${events.length}] ${ev._id}  «${ev.title || ""}»  ${madrid(ev.startAt || ev.date)}  ${ev.isPublished === false ? "borrador" : "PUBLICADO"}`);
    console.log(`  dirección: calle «${ev.street || ""}» · CP «${ev.postalCode || ""}» · ciudad «${ev.city || ""}»`);
    const oldC = coordsOf(ev);
    console.log(`  antes: geoStatus ${ev.geoStatus || "-"} · consulta «${ev.geoSourceAddress || ""}»${ev.geoUpdatedAt ? ` (${madrid(ev.geoUpdatedAt)})` : ""}` +
      (all ? ` · ${oldC ? `[${oldC[0]}, ${oldC[1]}] ${ev.geoPrecision || "-"} (${ev.geoProvider || "-"})` : "sin coordenadas"}` : ""));
    if (!queries.length) {
      console.log("  ⚠️ sin calle ni ciudad: no se puede geocodificar (hay que completar la dirección en el portal)");
      sum.skipped++;
      continue;
    }
    console.log(`  consultas: ${queries.map((q) => `«${q.q}» (${q.precision})`).join(" → ")}`);
    if (!lookup) continue;

    const geo = await geocodeAddress({ ...parts, name: ev.title });
    if (geo) {
      sum[geo.precision]++;
      console.log(`  ✔ ${geo.precision}: [${geo.lat}, ${geo.lng}] con «${geo.query}» → ${geo.formatted || ""} (${geo.provider})`);
      if (all) {
        console.log(oldC
          ? `  vieja [${oldC[0]}, ${oldC[1]}] → nueva [${geo.lat}, ${geo.lng}] · distancia ${fmtDist(distanceM(oldC, [geo.lat, geo.lng]))}`
          : `  vieja: sin coordenadas → nueva [${geo.lat}, ${geo.lng}]`);
      }
    } else {
      sum.notFound++;
      console.log(`  ✘ no encontrado${all && oldC ? ` (se quedan las de antes: [${oldC[0]}, ${oldC[1]}])` : ""}`);
    }
    if (apply && all) {
      // --all: sin resultado, no se toca nada. Con resultado, solo si nadie lo
      // ha cambiado entretanto (geoUpdatedAt) y no se ha vuelto manual.
      if (!geo) continue;
      const patch = applyGeo({}, geo, buildAddress(parts));
      const $set = {};
      for (const k of GEO_FIELDS) if (patch[k] !== undefined) $set[k] = patch[k];
      await Event.collection.updateOne(
        { $and: [{ _id: ev._id }, { geoUpdatedAt: ev.geoUpdatedAt == null ? null : ev.geoUpdatedAt }, { $nor: [MANUAL] }] },
        { $set }
      );
    } else if (apply) {
      const patch = applyGeo({}, geo, buildAddress(parts));
      const $set = {};
      for (const k of GEO_FIELDS) if (patch[k] !== undefined) $set[k] = patch[k];
      // Solo si sigue sin coordenadas (si alguien lo editó entretanto, no se pisa)
      await Event.collection.updateOne({ $and: [{ _id: ev._id }, NO_COORDS] }, { $set });
    }
  }

  console.log("\n═══ Resumen ═══");
  if (lookup) {
    console.log(`  exactos: ${sum.exact} · por código postal: ${sum.postal} · por ciudad: ${sum.city} · no encontrados: ${sum.notFound} · sin dirección: ${sum.skipped}`);
  } else {
    console.log(`  ${events.length - sum.skipped} para geocodificar · ${sum.skipped} sin dirección`);
  }
  console.log(apply ? "  Guardado." : `  DRY-RUN: no se ha escrito nada.${lookup ? "" : " --lookup para ver qué saldría, --apply para guardarlo."}`);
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
