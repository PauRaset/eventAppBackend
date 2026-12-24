// scripts/fixClubPrivacy.js
// Las cuentas club son SIEMPRE públicas (utils/privacy.js). Este script lista
// las cuentas con role club que tienen guardado algo de privacidad restringido
// o solicitudes de seguimiento pendientes, y con --apply las deja públicas y
// convierte esas solicitudes en seguimientos.
//
// Uso:
//   node scripts/fixClubPrivacy.js                 (DRY-RUN: solo lista, no cambia nada)
//   node scripts/fixClubPrivacy.js --apply         (las pone en público y acepta las solicitudes)
//   node scripts/fixClubPrivacy.js --inspect <id>  (solo lectura: por qué una cuenta sale privada;
//                                                   <id> = _id del usuario club o del documento Club)
//
// - Las cuentas nuevas se crean con momentsVisibility 'followers' y
//   locationVisibility 'private' (defectos del modelo): casi todos los clubs
//   salen por eso. Con la regla «club siempre público» ya no influyen; el
//   recuento «con isPrivate true» son los que la app enseñaba como privados.
// - Restringido = isPrivate true, alguna visibilidad (asistencias, momentos,
//   ubicación; en la raíz o en privacySettings) distinta de public, o los campos
//   antiguos fuera del esquema privateProfile / profilePrivate / privacy 'private'.
// - --apply: pone isPrivate false y las visibilidades en public (raíz y
//   privacySettings), quita los campos antiguos, y acepta las solicitudes
//   pendientes con la misma función que usa la app al pasar de privado a
//   público (acceptAllPendingFollowRequests: seguimiento completo, contadores,
//   borra las notificaciones follow_request; sin pushes). Solo cuentas con
//   role club; la escritura vuelve a exigir role club.
// - Solo imprime ids, nombres públicos de club, campos, fechas y recuentos:
//   nunca teléfonos, emails ni datos de quien pidió seguir.
require("dotenv").config();

const mongoose = require("mongoose");
const User = require("../models/User");
const Club = require("../models/Club");
const Notification = require("../models/Notification");
const { publicDisplayName } = require("../utils/publicName");
const { VISIBILITY_KEYS } = require("../utils/privacy");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DATABASE_URL;
const HEX24 = /^[a-f0-9]{24}$/i;

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

// Fecha en hora de Madrid: "2026-12-20 18:05"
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
const cut = (s, n) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const pad = (s, n) => String(s).padEnd(n);

// Documento en bruto (colección): así se ven también los campos fuera del esquema
const RAW_FIELDS = {
  _id: 1, role: 1, username: 1, entityName: 1, entName: 1, phoneNumber: 1, isPrivate: 1,
  attendancesVisibility: 1, momentsVisibility: 1, locationVisibility: 1, privacySettings: 1,
  privateProfile: 1, profilePrivate: 1, privacy: 1, followRequestsReceived: 1,
  createdAt: 1, updatedAt: 1, onboardingCompletedAt: 1,
};

/** Campos de privacidad restringidos de una cuenta (en bruto): ["isPrivate=true", ...] */
function restrictedFields(u) {
  const out = [];
  if (u.isPrivate === true) out.push("isPrivate=true");
  for (const k of VISIBILITY_KEYS) {
    if (u[k] != null && u[k] !== "public") out.push(`${k}=${u[k]}`);
    const nested = u.privacySettings && u.privacySettings[k];
    if (nested != null && nested !== "public") out.push(`privacySettings.${k}=${nested}`);
  }
  if (u.privateProfile) out.push(`privateProfile=${u.privateProfile}`);
  if (u.profilePrivate) out.push(`profilePrivate=${u.profilePrivate}`);
  if (u.privacy === "private") out.push("privacy=private");
  return out;
}

/** Solicitudes pendientes hacia el club: recibidas + las que solo constan en quien las envió. */
async function pendingRequests(u) {
  const received = (u.followRequestsReceived || []).map(String);
  const halfSent = await User.find({ followRequestsSent: u._id }).select("_id").lean();
  return new Set([...received, ...halfSent.map((x) => String(x._id))].filter((id) => id !== String(u._id))).size;
}

async function listClubs() {
  const clubs = await User.collection.find({ role: "club" }, { projection: RAW_FIELDS }).sort({ _id: 1 }).toArray();
  const rows = [];
  for (const u of clubs) {
    const fields = restrictedFields(u);
    const pending = await pendingRequests(u);
    if (fields.length || pending) rows.push({ u, fields, pending });
  }
  // Primero los que salían como privados (isPrivate o campos antiguos), luego los demás
  const shown = (r) => (r.fields.some((f) => /^(isPrivate|privateProfile|profilePrivate|privacy)=/.test(f)) ? 0 : 1);
  rows.sort((a, b) => shown(a) - shown(b));
  return { total: clubs.length, rows };
}

function printRows({ total, rows }) {
  const privateCount = rows.filter((r) => r.u.isPrivate === true).length;
  console.log(`Cuentas club: ${total}. Con privacidad restringida o solicitudes pendientes: ${rows.length} (con isPrivate true: ${privateCount})`);
  console.log("(las visibilidades momentsVisibility=followers y locationVisibility=private son los valores por defecto de las cuentas nuevas;");
  console.log(" desde este cambio no influyen en un club, pero --apply también las deja en public)\n");
  if (!rows.length) return;
  console.log(pad("id", 25) + pad("nombre", 30) + pad("solicitudes", 12) + pad("actualizada (Madrid)", 21) + "campos restringidos");
  for (const { u, fields, pending } of rows) {
    console.log(
      pad(String(u._id), 25) + pad(cut(publicDisplayName(u) || "(sin nombre)", 29), 30) + pad(pending, 12) +
      pad(madrid(u.updatedAt), 21) + (fields.join(", ") || "-")
    );
  }
}

async function applyFix(rows) {
  // Requerido aquí (no arriba): solo hace falta al escribir
  const { acceptAllPendingFollowRequests } = require("../controllers/socialController");
  const set = { isPrivate: false };
  for (const k of VISIBILITY_KEYS) {
    set[k] = "public";
    set[`privacySettings.${k}`] = "public";
  }
  let fixed = 0;
  let accepted = 0;
  for (const { u, fields } of rows) {
    const label = `${u._id} «${cut(publicDisplayName(u), 40)}»`;
    if (fields.length) {
      const unset = {};
      if (u.privateProfile !== undefined) unset.privateProfile = "";
      if (u.profilePrivate !== undefined) unset.profilePrivate = "";
      if (u.privacy === "private") unset.privacy = "";
      const r = await User.collection.updateOne(
        { _id: u._id, role: "club" },
        { $set: { ...set, updatedAt: new Date() }, ...(Object.keys(unset).length ? { $unset: unset } : {}) }
      );
      if (r.modifiedCount) {
        fixed++;
        console.log(`  ✔ ${label}: público (antes: ${fields.join(", ")})`);
      } else {
        console.log(`  · ${label}: sin cambios (ya no es club o ya estaba en público)`);
        continue;
      }
    }
    const fresh = await User.findById(u._id).select("_id role").lean();
    if (!fresh || fresh.role !== "club") continue;
    const res = await acceptAllPendingFollowRequests(u._id);
    accepted += res.accepted || 0;
    if (res.accepted) console.log(`  ✔ ${label}: ${res.accepted} solicitud(es) convertida(s) en seguimiento`);
  }
  return { fixed, accepted };
}

/** --inspect: por qué una cuenta (o el dueño de un Club) sale privada. Solo lectura. */
async function inspect(id) {
  if (!HEX24.test(String(id || ""))) throw new Error("--inspect necesita un _id (24 caracteres hex)");
  let u = await User.collection.findOne({ _id: new mongoose.Types.ObjectId(id) }, { projection: RAW_FIELDS });
  if (!u) {
    const club = await Club.findById(id).select("_id name ownerUserId status createdAt").lean();
    if (!club) throw new Error(`--inspect ${id}: no hay ningún usuario ni Club con ese _id`);
    console.log(`Documento Club «${club.name || "(sin nombre)"}» ${club._id} [${club.status || "-"}], creado ${madrid(club.createdAt)}`);
    const { clubOwnerUserOf } = require("../utils/clubEvents");
    const owner = await clubOwnerUserOf(club);
    let ownerAny = owner;
    if (!ownerAny) {
      // ¿Existe el dueño pero sin role club?
      const k = String(club.ownerUserId || "").trim();
      const or = [{ firebaseUid: k }];
      if (HEX24.test(k)) or.push({ _id: new mongoose.Types.ObjectId(k) });
      ownerAny = k ? await User.collection.findOne({ $or: or }, { projection: { _id: 1, role: 1 } }) : null;
      if (!ownerAny) {
        console.log("  Su dueño (ownerUserId) no corresponde a ningún usuario.");
        return;
      }
    }
    console.log(`  Cuenta del dueño: ${ownerAny._id}\n`);
    u = await User.collection.findOne({ _id: new mongoose.Types.ObjectId(String(ownerAny._id)) }, { projection: RAW_FIELDS });
  }

  console.log(`Cuenta ${u._id} «${publicDisplayName(u) || "(sin nombre)"}»`);
  console.log(`  role: ${u.role || "(sin role)"}${u.role === "club" ? "" : "   ⚠️ NO es club: la regla «club siempre público» no se le aplica"}`);
  console.log(`  creada: ${madrid(u.createdAt)} · alta completada: ${madrid(u.onboardingCompletedAt)} · última modificación del documento: ${madrid(u.updatedAt)}`);
  console.log(`  isPrivate: ${u.isPrivate === undefined ? "(no guardado)" : u.isPrivate}`);
  for (const k of VISIBILITY_KEYS) {
    console.log(`  ${k}: raíz ${u[k] === undefined ? "(no guardado)" : u[k]} · privacySettings ${u.privacySettings && u.privacySettings[k] !== undefined ? u.privacySettings[k] : "(no guardado)"}`);
  }
  const legacy = ["privateProfile", "profilePrivate", "privacy"].filter((k) => u[k] !== undefined).map((k) => `${k}=${u[k]}`);
  console.log(`  campos antiguos fuera del esquema: ${legacy.join(", ") || "ninguno"}`);
  const fields = restrictedFields(u);
  console.log(`  → restringido: ${fields.join(", ") || "nada"}`);

  const pending = await pendingRequests(u);
  const reqs = await Notification.find({ user: u._id, type: "follow_request" }).select("createdAt").sort({ createdAt: 1 }).lean();
  const firstReq = reqs[0] && reqs[0].createdAt;
  const lastFollowBefore = firstReq
    ? await Notification.findOne({ user: u._id, type: "follow", createdAt: { $lt: firstReq } }).select("createdAt").sort({ createdAt: -1 }).lean()
    : null;
  console.log(`  solicitudes pendientes: ${pending} · notificaciones follow_request: ${reqs.length}` +
    (reqs.length ? ` (la primera ${madrid(firstReq)}, la última ${madrid(reqs[reqs.length - 1].createdAt)})` : ""));
  if (firstReq) {
    console.log(`  → privado como mínimo desde ${madrid(firstReq)} (primera solicitud de seguimiento)` +
      (lastFollowBefore ? `; el último seguimiento directo antes fue el ${madrid(lastFollowBefore.createdAt)}, así que se puso privado entre esas dos fechas` : ""));
  } else if (u.isPrivate === true) {
    console.log(`  → nadie le ha pedido seguir: no se puede acotar desde cuándo (como mucho, la última modificación: ${madrid(u.updatedAt)})`);
  }
  console.log("  (isPrivate solo lo cambian PATCH/PUT /api/users/me y PUT /api/auth/update: el interruptor «Perfil privado» de Ajustes en la app)");
}

async function main() {
  const apply = process.argv.includes("--apply");
  const inspectId = argValue("--inspect");
  if (process.argv.includes("--inspect") && !inspectId) throw new Error("--inspect necesita un id: --inspect <id>");
  if (apply && inspectId) throw new Error("usa --inspect o --apply, no los dos a la vez");
  if (!MONGO_URI) throw new Error("Falta MONGO_URI en el entorno (.env)");

  await mongoose.connect(MONGO_URI, require("../utils/mongoOptions"));
  if (inspectId) return inspect(inspectId);

  const found = await listClubs();
  if (!apply) {
    console.log("DRY-RUN: solo lista, no cambia nada. Para arreglarlas: --apply\n");
    printRows(found);
    return;
  }
  console.log(`APPLY: ${found.rows.length} cuenta(s) club\n`);
  const { fixed, accepted } = await applyFix(found.rows);
  console.log(`\nPuestas en público: ${fixed}. Solicitudes convertidas en seguimientos: ${accepted}. Estado actual:\n`);
  printRows(await listClubs());
}

main()
  .catch((e) => {
    console.error("ERROR:", e?.message || e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
    process.exit(process.exitCode || 0); // sin esperar a temporizadores que queden abiertos
  });
