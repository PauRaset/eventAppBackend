// scripts/checkUserIdentity.js
// SOLO LECTURA. ¿Por qué algunos usuarios no se identifican con el ID token de
// Firebase? Cuenta y lista (solo _id) los usuarios:
//   - sin firebaseUid (sin el campo, null o "")
//   - con firebaseUid duplicado (el mismo uid en varias cuentas)
//   - que comparten teléfono (el mismo número aunque esté guardado en distinto
//     formato: +34…, 34…, 0034…, sin prefijo, con espacios)
//   - con el teléfono guardado en un formato distinto de E.164 (+34612345678):
//     el código de antes solo encontraba la cuenta antigua con el número exacto
// y enseña los índices de firebaseUid y phoneNumber (si no son únicos, puede
// haber varias cuentas con firebaseUid "").
//
// Uso:
//   node scripts/checkUserIdentity.js          (resumen + hasta 50 _id por grupo)
//   node scripts/checkUserIdentity.js --all    (todos los _id)
//
// Nunca imprime teléfonos, uids, emails ni nombres: solo _id, roles y recuentos.
require("dotenv").config();

const mongoose = require("mongoose");
const User = require("../models/User");
const { normalizePhone } = require("../utils/identityLink");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DATABASE_URL;
const ALL = process.argv.includes("--all");
const MAX = ALL ? Infinity : 50;

const show = (label, list) => {
  console.log(`${label}: ${list.length}`);
  if (!list.length) return;
  const shown = list.slice(0, MAX);
  for (const line of shown) console.log(`    ${line}`);
  if (list.length > shown.length) console.log(`    … y ${list.length - shown.length} más (--all para verlos todos)`);
};
const roleTag = (u) => (u.role === "club" ? " [club]" : "");

async function main() {
  if (!MONGO_URI) throw new Error("Falta MONGO_URI en el entorno (.env)");
  await mongoose.connect(MONGO_URI, require("../utils/mongoOptions"));
  console.log("SOLO LECTURA: no cambia nada.\n");

  // Índices
  const indexes = await User.collection.indexes();
  for (const field of ["firebaseUid", "phoneNumber"]) {
    const ix = indexes.filter((i) => Object.keys(i.key || {}).length === 1 && i.key[field] === 1);
    const desc = ix.length
      ? ix.map((i) => `${i.name} (${i.unique ? "único" : "NO único"}${i.sparse ? ", sparse" : ""})`).join(", ")
      : "sin índice";
    console.log(`Índice de ${field}: ${desc}`);
  }
  console.log("");

  const noUid = { missing: [], nul: [], empty: [] };
  const byUid = new Map();
  const byPhone = new Map();
  const notE164 = [];
  let total = 0;
  let noUidWithPhone = 0;
  let noUidClubs = 0;
  const cursor = User.collection.find({}, { projection: { _id: 1, firebaseUid: 1, phoneNumber: 1, role: 1 } });
  for await (const u of cursor) {
    total++;
    const uid = u.firebaseUid;
    const hasUid = typeof uid === "string" && uid.trim() !== "";
    if (!hasUid) {
      if (!("firebaseUid" in u)) noUid.missing.push(u);
      else if (uid === null) noUid.nul.push(u);
      else noUid.empty.push(u);
      if (u.phoneNumber) noUidWithPhone++;
      if (u.role === "club") noUidClubs++;
    } else {
      const k = uid.trim();
      if (!byUid.has(k)) byUid.set(k, []);
      byUid.get(k).push(u);
    }
    if (u.phoneNumber) {
      const e164 = normalizePhone(u.phoneNumber);
      const key = e164 || `raw:${String(u.phoneNumber)}`;
      if (!byPhone.has(key)) byPhone.set(key, []);
      byPhone.get(key).push(u);
      if (e164 !== u.phoneNumber) notE164.push(u);
    }
  }

  console.log(`Usuarios: ${total}\n`);
  const noUidAll = [...noUid.missing, ...noUid.nul, ...noUid.empty];
  console.log(`Sin firebaseUid: ${noUidAll.length} (sin el campo: ${noUid.missing.length}, null: ${noUid.nul.length}, "": ${noUid.empty.length}; con teléfono: ${noUidWithPhone}; clubs: ${noUidClubs})`);
  show('  con firebaseUid "" (el código de antes NO las vinculaba: «no se pudo resolver el usuario»)', noUid.empty.map((u) => `${u._id}${roleTag(u)}`));
  show("  sin el campo o null", [...noUid.missing, ...noUid.nul].map((u) => `${u._id}${roleTag(u)}${u.phoneNumber ? "" : " (sin teléfono)"}`));
  console.log("");

  const dupUid = [...byUid.values()].filter((l) => l.length > 1);
  show(`firebaseUid duplicado (grupos; ${dupUid.reduce((n, l) => n + l.length, 0)} cuentas)`, dupUid.map((l) => l.map((u) => `${u._id}${roleTag(u)}`).join(", ")));
  console.log("");

  const shared = [...byPhone.values()].filter((l) => l.length > 1);
  show(`Teléfono compartido (grupos; ${shared.reduce((n, l) => n + l.length, 0)} cuentas; mismo número en distinto formato cuenta como el mismo)`,
    shared.map((l) => l.map((u) => `${u._id}${roleTag(u)}${typeof u.firebaseUid === "string" && u.firebaseUid.trim() ? "" : " (sin uid)"}`).join(", ")));
  console.log("");

  const notE164NoUid = notE164.filter((u) => !(typeof u.firebaseUid === "string" && u.firebaseUid.trim()));
  console.log(`Teléfono guardado en otro formato que E.164: ${notE164.length} (de ellos sin firebaseUid: ${notE164NoUid.length}; el código de antes no los encontraba por teléfono)`);
  show("  sin firebaseUid", notE164NoUid.map((u) => `${u._id}${roleTag(u)}`));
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
