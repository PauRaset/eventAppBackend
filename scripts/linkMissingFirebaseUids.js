// scripts/linkMissingFirebaseUids.js
// Vincula de una vez el firebaseUid de las cuentas que no lo tienen (sin el
// campo, null o ""), buscando su teléfono en Firebase (Firebase Admin
// getUserByPhoneNumber). Las mismas reglas que al entrar con el token
// (utils/identityLink.js):
//   - teléfono normalizable (E.164) y que no comparta con otra cuenta
//   - el uid de Firebase no lo tiene ya otra cuenta
//   - nunca a una cuenta eliminada o eliminándose (DeletedAccount: por el uid
//     o por el _id)
//   - cuentas club: se vinculan, pero marcadas con ⚠️
//
// Uso:
//   node scripts/linkMissingFirebaseUids.js            (DRY-RUN: pregunta a Firebase y dice qué haría)
//   node scripts/linkMissingFirebaseUids.js --dry-run  (lo mismo)
//   node scripts/linkMissingFirebaseUids.js --apply    (vincula)
//
// - Solo escribe firebaseUid (updateOne, sin hooks) y solo si la cuenta sigue
//   sin uid. Nada más.
// - A Firebase: una consulta por cuenta, como mucho 20 por segundo.
// - Solo imprime _id y el resultado: nunca teléfonos, uids, emails ni nombres.
require("dotenv").config();

const mongoose = require("mongoose");
const User = require("../models/User");
const DeletedAccount = require("../models/DeletedAccount");
const { uidHash, userIdHash } = require("../utils/accountHash");
const { normalizePhone } = require("../utils/identityLink");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DATABASE_URL;
const MIN_INTERVAL_MS = 50; // 20 por segundo a Firebase
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const noUidFilter = { $or: [{ firebaseUid: { $exists: false } }, { firebaseUid: null }, { firebaseUid: "" }] };

async function main() {
  const apply = process.argv.includes("--apply");
  if (apply && process.argv.includes("--dry-run")) throw new Error("usa --dry-run o --apply, no los dos a la vez");
  if (!MONGO_URI) throw new Error("Falta MONGO_URI en el entorno (.env)");
  await mongoose.connect(MONGO_URI, require("../utils/mongoOptions"));
  const admin = require("../middlewares/firebaseAdmin");
  console.log(apply ? "APPLY: vincula los que se puedan\n" : "DRY-RUN: pregunta a Firebase pero no cambia nada. Para vincular: --apply\n");

  // Teléfonos normalizados de TODAS las cuentas: para detectar los compartidos
  const phoneCount = new Map();
  for await (const u of User.collection.find({ phoneNumber: { $nin: [null, ""] } }, { projection: { phoneNumber: 1 } })) {
    const k = normalizePhone(u.phoneNumber) || `raw:${u.phoneNumber}`;
    phoneCount.set(k, (phoneCount.get(k) || 0) + 1);
  }

  const users = await User.collection.find(noUidFilter, { projection: { _id: 1, role: 1, phoneNumber: 1, firebaseUid: 1 } }).sort({ _id: 1 }).toArray();
  const tally = {};
  const count = (k) => (tally[k] = (tally[k] || 0) + 1);
  let last = 0;
  for (const u of users) {
    const tag = `${u._id}${u.role === "club" ? " [club]" : ""}`;
    const out = (k, msg) => {
      count(k);
      console.log(`  ${msg} ${tag}`);
    };
    if (!u.phoneNumber) { out("sin_telefono", "·  sin teléfono:"); continue; }
    const e164 = normalizePhone(u.phoneNumber);
    if (!e164) { out("telefono_no_valido", "·  teléfono no válido:"); continue; }
    if ((phoneCount.get(e164) || 0) > 1) { out("telefono_compartido", "✋ teléfono compartido con otra cuenta:"); continue; }

    const wait = last + MIN_INTERVAL_MS - Date.now();
    if (wait > 0) await sleep(wait);
    last = Date.now();
    let fbUser = null;
    try {
      fbUser = await admin.auth().getUserByPhoneNumber(e164);
    } catch (err) {
      const code = err && (err.code || (err.errorInfo && err.errorInfo.code));
      if (code === "auth/user-not-found") { out("no_en_firebase", "·  ese teléfono no está en Firebase:"); continue; }
      out("error_firebase", `✘  error de Firebase (${code || "desconocido"}):`);
      continue;
    }
    const uid = fbUser && fbUser.uid;
    if (!uid) { out("no_en_firebase", "·  ese teléfono no está en Firebase:"); continue; }

    const owner = await User.findOne({ firebaseUid: uid }).select("_id").lean();
    if (owner) { out("uid_ya_usado", `✋ su uid ya lo tiene la cuenta ${owner._id}:`); continue; }
    const deleted = await DeletedAccount.exists({ $or: [{ uidHash: uidHash(uid) }, { userIdHash: userIdHash(String(u._id)) }] });
    if (deleted) { out("cuenta_eliminada", "✋ cuenta eliminada o eliminándose:"); continue; }

    const club = u.role === "club" ? " ⚠️ CUENTA CLUB" : "";
    if (!apply) { out("vinculable", `✔  se vincularía${club}:`); continue; }
    try {
      const r = await User.collection.updateOne(
        { _id: u._id, $or: noUidFilter.$or },
        { $set: { firebaseUid: uid, updatedAt: new Date() } }
      );
      if (r.modifiedCount) out("vinculado", `✔  vinculado${club}:`);
      else out("carrera", "·  ya no estaba sin uid (se vinculó a la vez):");
    } catch (err) {
      if (err && err.code === 11000) out("uid_ya_usado", "✋ su uid lo ha cogido otra cuenta a la vez:");
      else throw err;
    }
  }

  console.log(`\nCuentas sin firebaseUid: ${users.length}`);
  for (const [k, n] of Object.entries(tally).sort()) console.log(`  ${k}: ${n}`);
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
