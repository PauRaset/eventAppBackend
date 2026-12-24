// scripts/listUsers.js
// Usuarios de la base (para encontrar y limpiar cuentas de prueba).
//
// Uso:
//   node scripts/listUsers.js [--role club|spectator]
//       Solo lectura: TODOS los usuarios con _id, rol, nombre visible y
//       @usuario (los públicos: nunca derivados del teléfono), fecha de alta,
//       si está suspendido, y cuántos eventos (publicados / borradores),
//       pedidos pagados, entradas, seguidores y fotos tiene.
//
//   node scripts/listUsers.js --suspend <id,id> [--apply]
//       Suspende (suspendedAt + motivo «cuenta de prueba»): su perfil, sus
//       eventos y sus fotos dejan de verse para los demás (búsqueda, perfiles,
//       «Quién va», mapa, Home, listas), igual que una suspensión de
//       moderación. Solo en Mongo: no toca Firebase (la cuenta puede seguir
//       entrando en la app, y Firebase lo comparte el entorno de test).
//       Un club suspendido no puede vender entradas (club_suspended).
//   node scripts/listUsers.js --unsuspend <id,id> [--apply]
//       Lo deshace. Solo las suspendidas con este script (motivo «cuenta de
//       prueba»); las de moderación se reactivan con
//       POST /api/admin/users/:id/unsuspend.
//
//   node scripts/listUsers.js --delete <id,id> [--apply]
//       Borra la cuenta con la MISMA función que «Eliminar cuenta» de la app
//       (utils/accountDeletion.js deleteAccount). Solo espectadores con
//       firebaseUid, sin pedidos pagados con importe, sin entradas válidas y
//       que no sean dueños ni gestores de un club. Si no, se niega y sugiere
//       --suspend. Con --force también los que tienen pedidos pagados o
//       entradas válidas (cuentas de prueba): se borran igual que con
//       «Eliminar cuenta» (pedidos y entradas anonimizados, no borrados; el
//       pedido sigue pagado y Stripe no se toca) y además sus entradas válidas
//       de eventos que no han terminado se ANULAN antes (cancelled: la puerta
//       las rechaza; no se devuelve el dinero ni se liberan plazas). Las de
//       otros asignadas a él no se anulan: vuelven a quien las compró. Nunca
//       clubs, ni dueños o gestores de un club, ni cuentas sin firebaseUid.
//       El DRY-RUN lista qué pedidos y entradas se anonimizan y cuáles se
//       anulan. En Firestore solo toca los documentos de ese uid
//       (attendances con userId == uid y users/{uid}); en Firebase Auth borra
//       ese usuario.
//
// - Sin --apply todo es DRY-RUN: no escribe nada.
// - Nunca imprime teléfonos, emails ni uids de Firebase.
require("dotenv").config();

const mongoose = require("mongoose");
const User = require("../models/User");
const Event = require("../models/Event");
const Order = require("../models/Order");
const Ticket = require("../models/Ticket");
const Club = require("../models/Club");
const { publicUsername, publicDisplayName } = require("../utils/publicName");

const MONGO_URI = process.env.MONGO_URI;
const REASON = "cuenta de prueba";
const HEX24 = /^[a-fA-F0-9]{24}$/;

function arg(name) {
  const i = process.argv.indexOf(name);
  if (i === -1) return undefined;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith("--") ? "" : v;
}
const idsOf = (raw) => [...new Set(String(raw || "").split(",").map((s) => s.trim()).filter(Boolean))];

function madrid(d) {
  if (!d) return "-";
  const date = new Date(d);
  if (Number.isNaN(date.getTime())) return "-";
  return new Intl.DateTimeFormat("es-ES", {
    timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(date);
}

const fail = (msg) => {
  console.error(`❌ ${msg}`);
  process.exitCode = 2;
};

/** Identificadores con los que pedidos y entradas guardan al usuario (como accountDeletion.userKeys). */
const keysOf = (u) => [String(u._id), u.firebaseUid].filter(Boolean).map(String);

/**
 * Cuentas por usuario, con pocas consultas (agrupadas, sin una por usuario).
 * users: lean con _id y firebaseUid. -> Map(_id -> stats)
 */
async function statsFor(users) {
  const stats = new Map();
  const ownerOfKey = new Map(); // _id o uid -> _id
  for (const u of users) {
    stats.set(String(u._id), {
      published: 0, drafts: 0, paidOrders: 0, paidWithAmount: 0, freeListOrders: 0,
      tickets: 0, validTickets: 0, followers: Array.isArray(u.followers) ? u.followers.length : Number(u.followersCount) || 0,
      photos: 0,
    });
    for (const k of keysOf(u)) ownerOfKey.set(k, String(u._id));
  }
  const ids = users.map((u) => u._id);
  const keys = [...ownerOfKey.keys()];
  const idStrings = ids.map(String);

  // Eventos: creados por él o de él como club (createdBy / club / clubId), sin contar dos veces
  const evs = await Event.find({ $or: [{ createdBy: { $in: ids } }, { club: { $in: ids } }, { clubId: { $in: idStrings } }] })
    .select("_id createdBy club clubId isPublished")
    .lean();
  for (const ev of evs) {
    const owners = new Set([ev.createdBy, ev.club, ev.clubId].filter(Boolean).map(String).filter((x) => stats.has(x)));
    for (const o of owners) stats.get(o)[ev.isPublished === false ? "drafts" : "published"]++;
  }

  // Pedidos pagados
  const orders = await Order.find({ userId: { $in: keys }, status: "paid" }).select("userId amountEUR channel").lean();
  for (const o of orders) {
    const s = stats.get(ownerOfKey.get(String(o.userId)));
    if (!s) continue;
    s.paidOrders++;
    if (Number(o.amountEUR) > 0) s.paidWithAmount++;
    else if (o.channel === "list") s.freeListOrders++;
  }

  // Entradas (suyas): total y válidas (issued)
  const tickets = await Ticket.find({ ownerUserId: { $in: keys } }).select("ownerUserId status").lean();
  for (const t of tickets) {
    const s = stats.get(ownerOfKey.get(String(t.ownerUserId)));
    if (!s) continue;
    s.tickets++;
    if (t.status === "issued") s.validTickets++;
  }

  // Fotos subidas
  const photos = await Event.aggregate([
    { $match: { "photos.by": { $in: ids } } },
    { $unwind: "$photos" },
    { $match: { "photos.by": { $in: ids } } },
    { $group: { _id: "$photos.by", n: { $sum: 1 } } },
  ]);
  for (const p of photos) if (stats.has(String(p._id))) stats.get(String(p._id)).photos = p.n;
  return stats;
}

const USER_FIELDS = "_id role username displayName entityName entName phoneNumber createdAt suspendedAt +suspendedReason firebaseUid followers followersCount";

function describe(u, s) {
  const name = publicDisplayName(u);
  const at = publicUsername(u);
  const susp = u.suspendedAt ? `SUSPENDIDO ${madrid(u.suspendedAt)}${u.suspendedReason ? ` («${u.suspendedReason}»)` : " (moderación)"}` : "activo";
  return [
    `${u._id}  ${(u.role || "spectator").padEnd(9)}  ${name}${name !== at ? ` (@${at})` : ""}`,
    `    alta ${madrid(u.createdAt)} · ${susp} · ${u.firebaseUid ? "con" : "SIN"} cuenta de Firebase`,
    `    eventos ${s.published} publicados / ${s.drafts} borradores · pedidos pagados ${s.paidOrders}` +
      (s.paidOrders ? ` (con importe ${s.paidWithAmount}, listas gratis ${s.freeListOrders})` : "") +
      ` · entradas ${s.tickets} (válidas ${s.validTickets}) · seguidores ${s.followers} · fotos ${s.photos}`,
  ].join("\n");
}

async function list() {
  const role = arg("--role");
  if (role !== undefined && !["club", "spectator"].includes(role)) return fail("--role tiene que ser club o spectator");
  const filter = role === "club" ? { role: "club" } : role === "spectator" ? { role: { $ne: "club" } } : {};
  const users = await User.find(filter).select(USER_FIELDS).sort({ createdAt: 1, _id: 1 }).lean();
  const stats = await statsFor(users);
  const by = (r) => users.filter((u) => (u.role === "club" ? "club" : "spectator") === r).length;
  console.log(`Usuarios: ${users.length} (clubs ${by("club")}, espectadores ${by("spectator")}; suspendidos ${users.filter((u) => u.suspendedAt).length})\n`);
  for (const u of users) console.log(describe(u, stats.get(String(u._id))) + "\n");
}

/** Carga las cuentas de la lista; si falta alguna o un id no es válido, no se hace nada. */
async function loadTargets(raw, flag) {
  const ids = idsOf(raw);
  if (!ids.length) return fail(`${flag} necesita ids separados por comas`), null;
  const bad = ids.filter((id) => !HEX24.test(id));
  if (bad.length) return fail(`ids no válidos: ${bad.join(", ")}`), null;
  const users = await User.find({ _id: { $in: ids } }).select(USER_FIELDS).lean();
  const missing = ids.filter((id) => !users.some((u) => String(u._id) === id));
  if (missing.length) return fail(`No existen: ${missing.join(", ")}. No se hace nada.`), null;
  const stats = await statsFor(users);
  return ids.map((id) => {
    const u = users.find((x) => String(x._id) === id);
    return { u, s: stats.get(id) };
  });
}

async function suspend(raw, apply) {
  const targets = await loadTargets(raw, "--suspend");
  if (!targets) return;
  const now = new Date();
  for (const { u, s } of targets) {
    console.log(describe(u, s));
    if (u.suspendedAt) {
      console.log("    = ya estaba suspendida: no se cambia\n");
      continue;
    }
    if (u.role === "club" && s.published) console.log(`    ⚠ club: sus ${s.published} eventos publicados dejan de verse y no podrá vender entradas`);
    if (s.validTickets) console.log(`    ⚠ tiene ${s.validTickets} entradas válidas: siguen valiendo en la puerta`);
    if (apply) {
      const r = await User.updateOne({ _id: u._id, suspendedAt: null }, { $set: { suspendedAt: now, suspendedReason: REASON } });
      console.log(Number(r.nModified ?? r.modifiedCount ?? 0) ? `    ✔ suspendida («${REASON}»)\n` : "    = ha cambiado mientras tanto: no se toca\n");
    } else {
      console.log(`    → se suspendería («${REASON}»)\n`);
    }
  }
  console.log(apply ? "Hecho." : "DRY-RUN: no se ha escrito nada. Añade --apply para suspenderlas.");
}

async function unsuspend(raw, apply) {
  const targets = await loadTargets(raw, "--unsuspend");
  if (!targets) return;
  for (const { u, s } of targets) {
    console.log(describe(u, s));
    if (!u.suspendedAt) {
      console.log("    = no está suspendida\n");
      continue;
    }
    if (u.suspendedReason !== REASON) {
      console.log("    ✘ suspendida por moderación, no con este script: se reactiva con POST /api/admin/users/:id/unsuspend\n");
      process.exitCode = 2;
      continue;
    }
    if (apply) {
      await User.updateOne({ _id: u._id, suspendedReason: REASON }, { $set: { suspendedAt: null }, $unset: { suspendedReason: 1 } });
      console.log("    ✔ reactivada\n");
    } else {
      console.log("    → se reactivaría\n");
    }
  }
  console.log(apply ? "Hecho." : "DRY-RUN: no se ha escrito nada. Añade --apply para reactivarlas.");
}

/**
 * Motivos por los que NO se puede borrar. hard: nunca (ni con --force);
 * soft: pedidos pagados con importe o entradas válidas (con --force sí).
 */
async function deleteBlockers(u, s) {
  const hard = [];
  const soft = [];
  if (u.role === "club") hard.push("es una cuenta club (tiene eventos, ventas y Stripe)");
  if (!u.firebaseUid) hard.push("no tiene cuenta de Firebase (el borrado de la app va por el uid)");
  const keys = keysOf(u);
  if (await Club.exists({ $or: [{ ownerUserId: { $in: keys } }, { managers: { $in: keys } }] })) hard.push("es dueño o gestor de un club");
  if (s.paidWithAmount) soft.push(`tiene ${s.paidWithAmount} pedidos pagados con importe`);
  // Mismo criterio que la app: entradas emitidas de eventos que no han
  // terminado, sin contar las plazas gratuitas de lista (el borrado las da de baja)
  const { upcomingTickets } = require("../utils/accountDeletion");
  const upcoming = (await upcomingTickets(u)).length;
  if (upcoming) soft.push(`tiene ${upcoming} entradas válidas para eventos que no han terminado`);
  return { hard, soft };
}

/**
 * Qué les pasará a sus pedidos y entradas (lo mismo que busca deleteAccount):
 *  - orders: todos sus pedidos (por _id o uid): se anonimizan, el estado no cambia;
 *  - own: entradas suyas (dueño o de sus pedidos): se anonimizan;
 *  - cancel: de esas, las válidas de eventos que no han terminado (upcomingTickets,
 *    sin plazas gratuitas de lista): con --force se anulan (cancelled) antes;
 *  - assigned: entradas de OTROS asignadas o reclamadas por él: se le quita la
 *    asignación (vuelven a quien las compró), no se anulan.
 */
async function purchasePlan(u) {
  const keys = keysOf(u);
  const orders = await Order.find({ userId: { $in: keys } }).select("_id eventId status amountEUR channel createdAt").sort({ createdAt: 1 }).lean();
  const orderIds = orders.map((o) => o._id);
  const own = await Ticket.find({ $or: [{ ownerUserId: { $in: keys } }, ...(orderIds.length ? [{ orderId: { $in: orderIds } }] : [])] })
    .select("_id eventId orderId status")
    .lean();
  const ownIds = new Set(own.map((t) => String(t._id)));
  const assigned = await Ticket.find({
    _id: { $nin: own.map((t) => t._id) },
    $or: [{ assignedToUserId: { $in: keys } }, { claimedByUserId: { $in: keys } }],
  })
    .select("_id eventId status")
    .lean();
  const { upcomingTickets } = require("../utils/accountDeletion");
  const cancel = (await upcomingTickets(u)).filter((t) => ownIds.has(String(t._id))).map((t) => String(t._id));
  const evIds = [...new Set([...orders, ...own, ...assigned].map((x) => String(x.eventId)).filter((id) => HEX24.test(id)))];
  const titles = new Map((await Event.find({ _id: { $in: evIds } }).select("_id title").lean()).map((e) => [String(e._id), e.title || ""]));
  return { orders, own, assigned, cancel: new Set(cancel), titles };
}

function printPlan(plan, force) {
  const ev = (id) => `«${plan.titles.get(String(id)) || "evento borrado"}»`;
  const eur = (n) => (Number(n) > 0 ? `${Number(n).toFixed(2)} €` : "gratis");
  if (!plan.orders.length && !plan.own.length && !plan.assigned.length) {
    console.log("      sin pedidos ni entradas");
    return;
  }
  for (const o of plan.orders) {
    console.log(`      pedido  ${o._id}  ${ev(o.eventId)} · ${o.status} · ${eur(o.amountEUR)} · ${o.channel || "-"} → se anonimiza (sigue ${o.status}; Stripe y comisiones igual)`);
  }
  for (const t of plan.own) {
    const anular = plan.cancel.has(String(t._id));
    console.log(`      entrada ${t._id}  ${ev(t.eventId)} · ${t.status} → se anonimiza${anular ? (force ? " y SE ANULA (cancelled: no vale en la puerta)" : " (válida: con --force se anularía)") : ""}`);
  }
  for (const t of plan.assigned) {
    console.log(`      entrada ${t._id}  ${ev(t.eventId)} · ${t.status} · de otra persona, asignada a él → se le quita la asignación (no se anula)`);
  }
}

async function del(raw, apply, force) {
  const targets = await loadTargets(raw, "--delete");
  if (!targets) return;
  // Primero se comprueban TODAS: si alguna no se puede borrar, no se borra ninguna
  const checked = [];
  for (const { u, s } of targets) {
    const { hard, soft } = await deleteBlockers(u, s);
    const why = force ? hard : [...hard, ...soft];
    checked.push({ u, s, hard, why, plan: why.length ? null : await purchasePlan(u) });
  }
  for (const { u, s, hard, why, plan } of checked) {
    console.log(describe(u, s));
    if (why.length) {
      const alt = hard.length ? "" : " (o --force para borrarla igual: pedidos y entradas anonimizados, entradas válidas anuladas)";
      console.log(`    ✘ no se puede borrar: ${why.join("; ")}. Usa --suspend ${u._id}${alt}\n`);
    } else {
      console.log("    → se borraría con la función de «Eliminar cuenta» de la app:");
      console.log("      fuera de seguidores/seguidos/solicitudes/bloqueos de los demás, de «Quién va», sus fotos (y los archivos),");
      console.log("      reacciones, firmas, notificaciones, promociones; sus pedidos y entradas se anonimizan (no se borran);");
      console.log("      Firestore: solo attendances con userId == su uid y users/{su uid}; Firebase Auth: se borra su usuario.");
      printPlan(plan, force);
      if (plan.cancel.size) console.log(`      ${plan.cancel.size} entradas válidas se ANULAN (no se devuelve el dinero ni se liberan las plazas)`);
      console.log("");
    }
  }
  const blocked = checked.filter((c) => c.why.length);
  if (blocked.length) {
    fail(`${blocked.length} de ${checked.length} no se pueden borrar: no se borra ninguna. Quítalas de la lista (o usa --suspend).`);
    return;
  }
  if (!apply) {
    console.log("DRY-RUN: no se ha borrado nada. Añade --apply para borrarlas.");
    console.log("⚠ Firebase (Auth y Firestore) es el mismo para producción y test: si la misma persona usa esa cuenta en test, allí");
    console.log("  perderá el acceso con ese uid (al volver a entrar con su teléfono se le vincula una cuenta nueva) y sus asistencias de Firestore.");
    return;
  }

  require("../middlewares/firebaseAdmin");
  const { deleteAccount } = require("../utils/accountDeletion");
  const { uidHash } = require("../utils/accountHash");
  for (const { u, plan } of checked) {
    // El mismo documento que carga POST /api/users/me/delete
    const user = await User.findOne({ _id: u._id, firebaseUid: u.firebaseUid }).select("_id firebaseUid role").lean();
    if (!user || user.role === "club") {
      console.log(`  ${u._id}: ha cambiado mientras tanto: no se toca`);
      continue;
    }
    try {
      // --force: primero se anulan sus entradas válidas (solo las que siguen
      // issued: una usada en la puerta mientras tanto no se toca), y después
      // el borrado de la app las anonimiza con lo demás
      if (force && plan.cancel.size) {
        const r = await Ticket.updateMany(
          { _id: { $in: [...plan.cancel].map((id) => new mongoose.Types.ObjectId(id)) }, status: "issued" },
          { $set: { status: "cancelled", cancelledAt: new Date() } }
        );
        console.log(`  ${u._id}: ${Number(r.nModified ?? r.modifiedCount ?? 0)} entradas anuladas`);
      }
      await deleteAccount({ user, uid: user.firebaseUid });
      console.log(`  ✔ ${u._id}: borrada`);
      console.log("[account] cuenta eliminada (scripts/listUsers.js)", { uidHash: uidHash(user.firebaseUid).slice(0, 12), force: !!force });
    } catch (e) {
      // Idempotente, como en la app: repetir el comando continúa donde se quedó
      console.log(`  ✘ ${u._id}: falló en el paso ${e.step || "?"}: ${e.message}. Vuelve a lanzar el mismo comando para continuar.`);
      process.exitCode = 1;
    }
  }
}

async function main() {
  const apply = process.argv.includes("--apply");
  const ops = ["--suspend", "--unsuspend", "--delete"].filter((f) => arg(f) !== undefined);
  if (ops.length > 1) return fail("Solo una de --suspend, --unsuspend o --delete a la vez");
  if (apply && !ops.length) return fail("--apply necesita --suspend, --unsuspend o --delete");
  const force = process.argv.includes("--force");
  if (force && ops[0] !== "--delete") return fail("--force solo vale con --delete");

  if (!MONGO_URI) throw new Error("Falta MONGO_URI en el entorno (.env)");
  // Sin crear índices al conectar (el listado es de solo lectura)
  await mongoose.connect(MONGO_URI, { ...require("../utils/mongoOptions"), autoIndex: false });
  console.log(`[listUsers] Base de datos ${mongoose.connection.name}${ops.length && !apply ? " — DRY-RUN, no se escribirá nada" : ""}\n`);

  if (!ops.length) return list();
  if (ops[0] === "--suspend") return suspend(arg("--suspend"), apply);
  if (ops[0] === "--unsuspend") return unsuspend(arg("--unsuspend"), apply);
  return del(arg("--delete"), apply, force);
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
