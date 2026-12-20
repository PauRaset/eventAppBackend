// scripts/copyAgeToMinAge.js
// Fase M1: la edad mínima que se APLICA es Event.minAge (16, 18 o 21). El campo
// antiguo `age` era solo informativo. Este script copia `age` a `minAge` en los
// eventos que aún no tienen minAge y cuyo `age` es 16, 18 o 21, para que la edad
// que el club ya había puesto pase a aplicarse.
//
// Uso:  node scripts/copyAgeToMinAge.js            -> DRY-RUN (por defecto): cuenta y lista _id y valores
//       node scripts/copyAgeToMinAge.js --apply    -> copia age a minAge
//
// - No toca los eventos que ya tienen minAge (aunque sea distinto de age).
// - Los que tienen otro `age` (p. ej. 17, 25 o vacío) no se tocan: se cuentan
//   aparte y siguen como +18 hasta que el club fije minAge.
// - Idempotente: relanzarlo con --apply cuando ya no queda ninguno no cambia nada.
// - No se ejecuta solo (no lo llama nada de la app).
// - Solo imprime _id y edades (nada de títulos, clubs ni datos de personas).
require("dotenv").config();

const mongoose = require("mongoose");
const Event = require("../models/Event");
const { EVENT_MIN_AGES } = require("../utils/eventAge");

const MONGO_URI =
  process.env.MONGO_URI ||
  process.env.MONGODB_URI ||
  process.env.DATABASE_URL;

function pickMongoUri() {
  if (!MONGO_URI) {
    throw new Error("Missing MONGO_URI (or MONGODB_URI / DATABASE_URL) in environment.");
  }
  return MONGO_URI;
}

// Sin minAge: el campo no existe o es null
const NO_MIN_AGE = { $or: [{ minAge: { $exists: false } }, { minAge: null }] };
const toCopy = (age) => ({ $and: [NO_MIN_AGE, { age }] });

async function main() {
  const apply = process.argv.includes("--apply");
  await mongoose.connect(pickMongoUri(), require("../utils/mongoOptions"));
  console.log(
    `[copyAgeToMinAge] Conectado — ${apply ? "MODO APPLY, se copiará age a minAge" : "MODO DRY-RUN (por defecto), no se escribirá nada"}\n`
  );

  const candidates = await Event.collection
    .find({ $and: [NO_MIN_AGE, { age: { $in: EVENT_MIN_AGES } }] }, { projection: { _id: 1, age: 1 } })
    .sort({ _id: 1 })
    .toArray();

  candidates.forEach((e) => console.log(`  _id=${e._id} age=${e.age} -> minAge=${e.age}`));
  console.log(`\nEventos sin minAge con age ${EVENT_MIN_AGES.join("/")}: ${candidates.length}`);
  for (const v of EVENT_MIN_AGES) {
    console.log(`  age ${v}: ${candidates.filter((e) => e.age === v).length}`);
  }

  const others = await Event.collection.countDocuments({
    $and: [NO_MIN_AGE, { age: { $nin: EVENT_MIN_AGES } }],
  });
  console.log(`Eventos sin minAge con otro age (no se tocan, cuentan como +18): ${others}`);

  if (!apply) {
    console.log("DRY-RUN: no se ha modificado nada. Relanza con --apply para copiar.");
  } else if (candidates.length === 0) {
    console.log("Nada que hacer.");
  } else {
    // Mismo filtro, por valor: si alguno ha recibido minAge entretanto, no se toca
    let copied = 0;
    for (const v of EVENT_MIN_AGES) {
      const r = await Event.collection.updateMany(toCopy(v), { $set: { minAge: v } });
      copied += r.modifiedCount;
    }
    console.log(`minAge copiado en: ${copied}`);
    const left = await Event.collection.countDocuments({ $and: [NO_MIN_AGE, { age: { $in: EVENT_MIN_AGES } }] });
    console.log(`Quedan por copiar: ${left}${left ? " (se han creado eventos entretanto; relanzar)" : ""}`);
  }

  await mongoose.disconnect();
  process.exit(0);
}

main().catch(async (e) => {
  console.error("[copyAgeToMinAge] Error:", e?.message || e);
  try {
    await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
