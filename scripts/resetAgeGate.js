// scripts/resetAgeGate.js
// Quita ageGateFailedAt a TODAS las cuentas que lo tienen, para que puedan
// repetir el alta. Pensado para el cambio de MIN_AGE de 18 a 16: quien lo
// intentó con 16 o 17 años quedó marcado y, sin esto, seguiría bloqueado.
// (Para una sola cuenta, a petición de soporte: scripts/clearAgeGate.js.)
//
// Uso:  node scripts/resetAgeGate.js            -> DRY-RUN (por defecto): cuenta y lista los _id
//       node scripts/resetAgeGate.js --apply    -> borra la marca
//
// Idempotente: solo toca cuentas que aún tienen la marca; relanzarlo con
// --apply cuando ya no queda ninguna no cambia nada.
// No se ejecuta solo (no lo llama nada de la app).
// Solo imprime _id (nunca teléfono, email, username ni fechas). No toca nada
// más de la cuenta: en estos casos no se guardó birthDate, así que el usuario
// vuelve a pasar por el alta completa y la edad se comprueba con el MIN_AGE
// que haya entonces.
require("dotenv").config();

const mongoose = require("mongoose");
const User = require("../models/User");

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

// Tiene la marca: cualquier valor que no sea null ni falte
const MARKED = { ageGateFailedAt: { $ne: null } };

async function main() {
  const apply = process.argv.includes("--apply");
  await mongoose.connect(pickMongoUri(), require("../utils/mongoOptions"));
  console.log(
    `[resetAgeGate] Conectado — ${apply ? "MODO APPLY, se borrará la marca" : "MODO DRY-RUN (por defecto), no se escribirá nada"}\n`
  );

  const marked = await User.collection
    .find(MARKED, { projection: { _id: 1 } })
    .sort({ _id: 1 })
    .toArray();

  marked.forEach((u) => console.log(`  _id=${u._id}`));
  console.log(`\nCuentas con ageGateFailedAt: ${marked.length}`);

  if (!apply) {
    console.log("DRY-RUN: no se ha modificado nada. Relanza con --apply para borrar la marca.");
  } else if (marked.length === 0) {
    console.log("Nada que hacer.");
  } else {
    // Mismo filtro: si alguna cambió entretanto, no se toca
    const r = await User.collection.updateMany(MARKED, { $set: { ageGateFailedAt: null } });
    console.log(`Marca borrada en: ${r.modifiedCount}`);
    const left = await User.collection.countDocuments(MARKED);
    console.log(`Quedan con la marca: ${left}${left ? " (alguien se ha marcado entretanto; relanzar)" : ""}`);
  }

  await mongoose.disconnect();
  process.exit(0);
}

main().catch(async (e) => {
  console.error("[resetAgeGate] Error:", e?.message || e);
  try {
    await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
