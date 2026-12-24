// scripts/checkUserIndexes.js
// SOLO LECTURA. ¿Por qué no se pueden crear usuarios nuevos por teléfono
// («no se pudo resolver el usuario · motivo=duplicado_email»)?
//   1) Índices de la colección users: nombre, campos, unique, sparse,
//      partialFilterExpression y collation.
//   2) Qué campos guarda findOrCreateSpectator al crear un usuario por
//      teléfono (en particular, si guarda email y con qué valor).
//   3) Para cada índice ÚNICO, si una cuenta nueva choca con las existentes:
//      un índice único sin sparse ni filtro parcial trata el campo ausente como
//      null, así que dos cuentas sin ese campo no pueden existir a la vez.
//   4) Cuántos usuarios tienen email ausente, null o "" (por rol), y lo mismo
//      con los demás campos únicos; y si hay emails de verdad repetidos.
//
// Uso: node scripts/checkUserIndexes.js
// Nunca imprime emails, teléfonos, uids ni nombres: solo nombres de índice,
// recuentos y _id.
require("dotenv").config();

const mongoose = require("mongoose");
const User = require("../models/User");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DATABASE_URL;

/**
 * Campos de un usuario recién creado por teléfono, como los escribe
 * findOrCreateSpectatorDetailed: upsert por firebaseUid con $setOnInsert
 * (_id, username, role, visibilidad de asistencias, phoneNumber) y
 * setDefaultsOnInsert. Se calcula con el propio esquema (sin escribir nada).
 */
function newPhoneUserShape() {
  const _id = new mongoose.Types.ObjectId();
  const doc = new User({
    _id,
    firebaseUid: "x",
    username: "x",
    role: "spectator",
    phoneNumber: "x",
    attendancesVisibility: "public",
  });
  return doc.toObject({ depopulate: true, virtuals: false, getters: false });
}

const fmt = (v) => (v === undefined ? "ausente" : v === null ? "null" : v === "" ? '""' : "con valor");

async function main() {
  if (!MONGO_URI) throw new Error("Falta MONGO_URI en el entorno (.env)");
  // autoIndex false: que Mongoose no cree los índices del esquema al conectar (este script decide)
  await mongoose.connect(MONGO_URI, { ...require("../utils/mongoOptions"), autoIndex: false });
  console.log("SOLO LECTURA: no cambia nada.\n");

  // 1) Índices
  const indexes = await User.collection.indexes();
  console.log(`Índices de users (${indexes.length}):`);
  for (const i of indexes) {
    const opts = [
      i.unique ? "unique" : null,
      i.sparse ? "sparse" : null,
      i.partialFilterExpression ? `partial ${JSON.stringify(i.partialFilterExpression)}` : null,
      i.collation ? `collation ${i.collation.locale}/${i.collation.strength}` : null,
    ].filter(Boolean).join(", ");
    console.log(`  ${i.name}  ${JSON.stringify(i.key)}  ${opts || "-"}`);
  }

  // 2) Lo que guarda una cuenta nueva por teléfono
  const shape = newPhoneUserShape();
  console.log(`\nfindOrCreateSpectator, al crear un usuario por teléfono: email ${fmt(shape.email)} (no se guarda), ` +
    `phoneNumber del token, firebaseUid del token, username user_xxxxxx.`);

  // 3) Índices únicos que hacen chocar a una cuenta nueva
  console.log("\nÍndices únicos frente a una cuenta nueva:");
  let problems = 0;
  for (const i of indexes.filter((x) => x.unique && x.name !== "_id_")) {
    const fields = Object.keys(i.key);
    const absent = fields.filter((f) => shape[f] === undefined || shape[f] === null || shape[f] === "");
    if (!absent.length) {
      console.log(`  ${i.name}: la cuenta nueva siempre trae ${fields.join(", ")} -> solo choca con un valor repetido de verdad`);
      continue;
    }
    if (i.partialFilterExpression || i.sparse) {
      const nullish = i.partialFilterExpression ? "" : " (sparse: los null y \"\" guardados SÍ cuentan y chocan entre sí)";
      console.log(`  ${i.name}: la cuenta nueva no trae ${absent.join(", ")}; ${i.partialFilterExpression ? "parcial" : "sparse"} -> no choca${nullish}`);
      continue;
    }
    problems++;
    const nulls = await User.collection.countDocuments({ $or: absent.map((f) => ({ [f]: null })) });
    console.log(`  ⚠️ ${i.name}: ÚNICO sin sparse ni parcial y la cuenta nueva no trae ${absent.join(", ")}: ` +
      `cuenta como null y choca con ${nulls ? `las ${nulls} cuenta(s) que ya lo tienen ausente o null` : "la siguiente cuenta sin ese campo"} -> NO SE PUEDE CREAR`);
  }
  if (!problems) console.log("  (ninguno bloquea las altas)");

  // 4) Recuentos por rol
  const roles = (await User.collection.distinct("role")).map((r) => (r === undefined ? null : r));
  for (const field of ["email", "phoneNumber", "firebaseUid", "username", "facebookId", "instagramId"]) {
    const rows = [];
    for (const role of roles) {
      const base = role === null ? { role: { $in: [null] } } : { role };
      const [abs, nul, empty, total] = await Promise.all([
        User.collection.countDocuments({ ...base, [field]: { $exists: false } }),
        User.collection.countDocuments({ ...base, [field]: { $type: "null" } }),
        User.collection.countDocuments({ ...base, [field]: "" }),
        User.collection.countDocuments(base),
      ]);
      rows.push(`${role || "(sin rol)"} ${total}: ausente ${abs}, null ${nul}, "" ${empty}`);
    }
    console.log(`\n${field}:\n  ${rows.join("\n  ")}`);
  }

  // Emails de verdad repetidos (exactos y sin distinguir mayúsculas)
  const dupExact = await User.collection.aggregate([
    { $match: { email: { $type: "string", $gt: "" } } },
    { $group: { _id: "$email", ids: { $push: "$_id" }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
  ]).toArray();
  const dupCi = await User.collection.aggregate([
    { $match: { email: { $type: "string", $gt: "" } } },
    { $group: { _id: { $toLower: { $trim: { input: "$email" } } }, ids: { $push: "$_id" }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
  ]).toArray();
  console.log(`\nEmails de verdad repetidos: exactos ${dupExact.length}, sin distinguir mayúsculas/espacios ${dupCi.length}`);
  for (const d of dupCi) console.log(`  ${d.ids.map(String).join(", ")}`);
}

main()
  .catch((e) => {
    console.error("ERROR:", e?.message || e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
    process.exit(process.exitCode || 0);
  });
