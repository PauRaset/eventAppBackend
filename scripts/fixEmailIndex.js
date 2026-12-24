// scripts/fixEmailIndex.js
// Sustituye el índice único de email de users por uno único PARCIAL
// (email_unique_partial, partialFilterExpression { email: { $type: "string",
// $gt: "" } }): solo cuentan los emails de verdad. Con un índice único sin
// sparse ni filtro parcial, dos cuentas SIN email chocan y nadie nuevo puede
// registrarse por teléfono («motivo=duplicado_email»).
//
// Uso:
//   node scripts/fixEmailIndex.js             (DRY-RUN: dice qué haría, no cambia nada)
//   node scripts/fixEmailIndex.js --apply     (lo hace)
//   --also-sparse   cambia también un índice único sparse (por defecto solo los que no son ni sparse ni parciales)
//
// Pasos con --apply, por este orden (si uno falla, para):
//   1) Si hay emails de verdad repetidos, PARA y lista sus _id (el índice nuevo no se podría crear).
//   2) Crea email_unique_partial. Si MongoDB no deja tener dos índices con la
//      misma clave, borra antes el antiguo y, si la creación falla, lo vuelve a crear.
//   3) Borra el índice antiguo de email.
//   4) Los email null y "" pasan a ausentes ($unset). Solo ese campo.
//      Va DESPUÉS de quitar el antiguo: con un índice único sin sparse, un email
//      ausente cuenta como null y chocaría con las cuentas que ya no tienen
//      email. El índice parcial no cuenta ni null ni "", así que no hay ningún
//      momento sin unicidad de los emails de verdad.
// Solo toca índices cuya única clave es email. Nada de syncIndexes.
// Nunca imprime emails: solo nombres de índice, recuentos y _id.
require("dotenv").config();

const mongoose = require("mongoose");
const User = require("../models/User");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DATABASE_URL;
const NEW_NAME = User.EMAIL_INDEX_NAME;
const FILTER = User.EMAIL_PARTIAL_FILTER;

const isEmailOnly = (i) => Object.keys(i.key || {}).length === 1 && i.key.email !== undefined;
const isTarget = (i) => i.name === NEW_NAME || JSON.stringify(i.partialFilterExpression || null) === JSON.stringify(FILTER);
const describe = (i) =>
  `${i.name} ${JSON.stringify(i.key)} ${[i.unique ? "unique" : "no unique", i.sparse ? "sparse" : null, i.partialFilterExpression ? `partial ${JSON.stringify(i.partialFilterExpression)}` : null, i.collation ? "collation" : null].filter(Boolean).join(", ")}`;
// Opciones con las que recrear el índice antiguo si hay que deshacer
const optionsOf = (i) => {
  const o = { name: i.name };
  for (const k of ["unique", "sparse", "partialFilterExpression", "collation", "background"]) if (i[k] !== undefined) o[k] = i[k];
  return o;
};

async function main() {
  const apply = process.argv.includes("--apply");
  const alsoSparse = process.argv.includes("--also-sparse");
  if (!MONGO_URI) throw new Error("Falta MONGO_URI en el entorno (.env)");
  // autoIndex false: que Mongoose no cree los índices del esquema al conectar (este script decide)
  await mongoose.connect(MONGO_URI, { ...require("../utils/mongoOptions"), autoIndex: false });
  const col = User.collection;
  console.log(apply ? "APPLY\n" : "DRY-RUN: no cambia nada. Para hacerlo: --apply\n");

  const indexes = await col.indexes();
  const emailIx = indexes.filter(isEmailOnly);
  console.log(`Índices de email: ${emailIx.length ? "" : "ninguno"}`);
  for (const i of emailIx) console.log(`  ${describe(i)}`);
  const target = emailIx.find(isTarget);
  const old = emailIx.filter((i) => !isTarget(i) && i.unique && !i.partialFilterExpression && (!i.sparse || alsoSparse));
  const sparseLeft = emailIx.filter((i) => !isTarget(i) && i.unique && i.sparse && !i.partialFilterExpression && !alsoSparse);

  const [nNull, nEmpty, nAbsent] = await Promise.all([
    col.countDocuments({ email: { $type: "null" } }),
    col.countDocuments({ email: "" }),
    col.countDocuments({ email: { $exists: false } }),
  ]);
  console.log(`\nUsuarios con email null: ${nNull}, "": ${nEmpty}, ausente: ${nAbsent}`);

  if (!old.length && target) {
    console.log(`\nYa está: ${NEW_NAME} existe y no queda ningún índice único de email que lo impida.`);
    if (nNull || nEmpty) console.log(`(quedan ${nNull + nEmpty} email null/"": no chocan con el índice parcial)`);
    return;
  }
  if (!old.length && !target) {
    if (sparseLeft.length) {
      console.log(`\nEl índice único de email es sparse (${sparseLeft.map((i) => i.name).join(", ")}): las cuentas SIN email no chocan.`);
      console.log(`Solo chocan los email null o "" guardados (${nNull + nEmpty}). Para cambiarlo igualmente por el parcial: --also-sparse`);
      return;
    }
    console.log(`\nNo hay índice único de email: se crearía ${NEW_NAME}.`);
  }

  // 1) Emails de verdad repetidos (exactos: es lo que comprueba el índice)
  const dups = await col.aggregate([
    { $match: FILTER },
    { $group: { _id: "$email", ids: { $push: "$_id" }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } },
  ]).toArray();
  if (dups.length) {
    console.log(`\n✋ PARA: hay ${dups.length} email(s) de verdad repetidos; el índice único nuevo no se podría crear. _id:`);
    for (const d of dups) console.log(`  ${d.ids.map(String).join(", ")}`);
    process.exitCode = 2;
    return;
  }
  console.log("\nEmails de verdad repetidos: ninguno");

  const plan = [
    target ? null : `crear ${NEW_NAME} (único, parcial ${JSON.stringify(FILTER)})`,
    ...old.map((i) => `borrar ${i.name}`),
    nNull + nEmpty ? `pasar a ausente el email de ${nNull + nEmpty} usuario(s) (null o "")` : null,
  ].filter(Boolean);
  console.log(`\n${apply ? "Hace" : "Haría"}:\n  - ${plan.join("\n  - ")}`);
  if (!apply) return;

  // 2) Índice nuevo (si se puede, antes de quitar el antiguo: sin momento sin unicidad)
  if (!target) {
    try {
      await col.createIndex({ email: 1 }, { name: NEW_NAME, unique: true, partialFilterExpression: FILTER });
      console.log(`  ✔ creado ${NEW_NAME}`);
    } catch (err) {
      if (!old.length) throw err;
      console.log(`  · no se puede crear junto al antiguo (${err.codeName || err.code}): se borra antes el antiguo`);
      for (const i of old) {
        await col.dropIndex(i.name);
        console.log(`  ✔ borrado ${i.name}`);
      }
      try {
        await col.createIndex({ email: 1 }, { name: NEW_NAME, unique: true, partialFilterExpression: FILTER });
        console.log(`  ✔ creado ${NEW_NAME}`);
      } catch (err2) {
        console.log(`  ✘ no se pudo crear ${NEW_NAME} (${err2.message}); se vuelve a crear el antiguo`);
        for (const i of old) await col.createIndex(i.key, optionsOf(i)).catch((e) => console.log(`  ✘ tampoco el antiguo ${i.name}: ${e.message}`));
        throw err2;
      }
      old.length = 0; // ya borrados
    }
  }

  // 3) Índice antiguo
  for (const i of old) {
    await col.dropIndex(i.name);
    console.log(`  ✔ borrado ${i.name}`);
  }

  // 4) null / "" -> ausente (ya sin el índice antiguo)
  if (nNull + nEmpty) {
    const r = await col.updateMany({ $or: [{ email: { $type: "null" } }, { email: "" }] }, { $unset: { email: "" } });
    console.log(`  ✔ email ausente en ${r.modifiedCount} usuario(s) (null o "")`);
  }

  console.log("\nÍndices de email ahora:");
  for (const i of (await col.indexes()).filter(isEmailOnly)) console.log(`  ${describe(i)}`);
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
