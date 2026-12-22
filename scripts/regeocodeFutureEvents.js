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
  if (!MONGO_URI) throw new Error("Falta MONGO_URI en el entorno (.env)");
  await mongoose.connect(MONGO_URI, require("../utils/mongoOptions"));
  console.log(
    `[regeocode] Base de datos ${mongoose.connection.name}` +
      (apply ? "" : lookup ? " — DRY-RUN con consulta al geocodificador, no se escribirá nada" : " — DRY-RUN, no se escribirá nada ni se preguntará al geocodificador")
  );
  console.log(`[regeocode] Proveedor: ${process.env.GOOGLE_GEOCODING_KEY ? "Google" : "Nominatim (OSM)"}\n`);

  const now = new Date();
  const events = await Event.find({
    $and: [
      { $or: [{ endAt: { $gte: now } }, { startAt: { $gte: now } }, { startAt: null, date: { $gte: now } }] },
      NO_COORDS,
    ],
  })
    .select("_id title startAt date isPublished street postalCode city geoStatus geoSourceAddress geoUpdatedAt")
    .sort({ startAt: 1, date: 1 })
    .lean();

  console.log(`Eventos futuros o en curso sin coordenadas: ${events.length} (publicados: ${events.filter((e) => e.isPublished !== false).length})`);
  const sum = { exact: 0, postal: 0, city: 0, notFound: 0, skipped: 0 };
  for (const [i, ev] of events.entries()) {
    const parts = { street: ev.street, postalCode: ev.postalCode, city: ev.city };
    const queries = geocodeQueries(parts);
    console.log(`\n[${i + 1}/${events.length}] ${ev._id}  «${ev.title || ""}»  ${madrid(ev.startAt || ev.date)}  ${ev.isPublished === false ? "borrador" : "PUBLICADO"}`);
    console.log(`  dirección: calle «${ev.street || ""}» · CP «${ev.postalCode || ""}» · ciudad «${ev.city || ""}»`);
    console.log(`  antes: geoStatus ${ev.geoStatus || "-"} · consulta «${ev.geoSourceAddress || ""}»${ev.geoUpdatedAt ? ` (${madrid(ev.geoUpdatedAt)})` : ""}`);
    if (!queries.length) {
      console.log("  ⚠️ sin calle ni ciudad: no se puede geocodificar (hay que completar la dirección en el portal)");
      sum.skipped++;
      continue;
    }
    console.log(`  consultas: ${queries.map((q) => `«${q.q}» (${q.precision})`).join(" → ")}`);
    if (!lookup) continue;

    const geo = await geocodeAddress(parts);
    if (geo) {
      sum[geo.precision]++;
      console.log(`  ✔ ${geo.precision}: [${geo.lat}, ${geo.lng}] con «${geo.query}» → ${geo.formatted || ""}`);
    } else {
      sum.notFound++;
      console.log("  ✘ no encontrado");
    }
    if (apply) {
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
