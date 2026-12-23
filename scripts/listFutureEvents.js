// scripts/listFutureEvents.js
// Eventos con fecha futura (o en curso): club, si están publicados y cuántas
// entradas tienen. Sirve para ocultar los eventos falsos o de prueba antes de
// la revisión de Apple.
//
// Uso:
//   node scripts/listFutureEvents.js                         (DRY-RUN: solo lista, no toca nada)
//   node scripts/listFutureEvents.js --unpublish <id,id>     (los pasa a borrador)
//   node scripts/listFutureEvents.js --republish <id,id>     (los vuelve a publicar)
//   node scripts/listFutureEvents.js --unpublish <id> --force  (aunque tenga entradas válidas)
//   node scripts/listFutureEvents.js --past                  (también los ya pasados)
//   node scripts/listFutureEvents.js --club <clubId o nombre> (solo los de ese club)
//   (--club y --past se pueden combinar entre sí y con --unpublish / --republish)
//
// - --club: _id del documento Club o del usuario club, o parte de su nombre
//   (Club.name o el nombre de la cuenta club; sin distinguir mayúsculas ni
//   acentos). Sus eventos son los MISMOS que cuenta su perfil (eventsCount,
//   utils/clubEvents: criterio unión), pero aquí también salen los borradores.
//   Solo filtra la tabla: --unpublish / --republish cambian los ids que se den.
// - --past: añade los eventos que ya terminaron (misma tabla). --unpublish y
//   --republish funcionan igual con los pasados (avisan de que ya pasó).
// - "Futuro": termina (endAt) o empieza (startAt / date) a partir de ahora, así
//   que también salen los que están en curso.
// - Borrador = isPublished: false. Es lo que ya usa la app: no salen en el
//   listado, la búsqueda, el mapa, discover ni la página del promotor, y no se
//   pueden comprar, reservar ni apuntarse a la lista. NO se borra nada (ni el
//   evento, ni pedidos, ni entradas) y se deshace con --republish.
// - Solo cambia el campo isPublished (updateOne, sin hooks de guardado).
// - Si un evento tiene entradas válidas (emitidas o ya usadas), --unpublish lo
//   salta salvo con --force: sus compradores dejarían de verlo en el listado.
// - Solo imprime ids, fechas, títulos, nombres de club y recuentos: nunca datos
//   de compradores (ni emails ni teléfonos).
require("dotenv").config();

const mongoose = require("mongoose");
const Event = require("../models/Event");
const Club = require("../models/Club");
const User = require("../models/User");
const Ticket = require("../models/Ticket");
const Order = require("../models/Order");
const { publicDisplayName } = require("../utils/publicName");
const { clubUnionEventsFilter } = require("../utils/clubEvents");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DATABASE_URL;

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

/** "id,id" -> ids válidos y los que no lo son */
function parseIds(raw) {
  const parts = String(raw || "").split(",").map((s) => s.trim()).filter(Boolean);
  const ok = [...new Set(parts.filter((s) => mongoose.isValidObjectId(s) && /^[a-f0-9]{24}$/i.test(s)))];
  const bad = parts.filter((s) => !ok.includes(s));
  return { ok, bad };
}

// Fecha en hora de Madrid: "2027-01-16 00:30"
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
const isHex24 = (s) => /^[a-f0-9]{24}$/i.test(String(s || ""));
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Regex que no distingue mayúsculas ni acentos: "comissio" encuentra «Comissió». */
function looseRegex(text) {
  const groups = { a: "aàáâäã", e: "eèéêë", i: "iìíîï", o: "oòóôöõ", u: "uùúûü", n: "nñ", c: "cç" };
  const src = [...text.normalize("NFD").replace(/[\u0300-\u036f]/g, "")]
    .map((ch) => {
      const g = groups[ch.toLowerCase()];
      return g ? `[${g}${g.toUpperCase()}]` : escapeRe(ch);
    })
    .join("");
  return new RegExp(src, "i");
}

/**
 * --club <id o nombre> -> { filter, label }. filter: { $or } con los eventos
 * del club (criterio unión de utils/clubEvents, el del perfil) o de varios si
 * el nombre encaja con más de uno. Error si no encuentra ninguno.
 */
async function resolveClubFilter(raw) {
  const q = String(raw || "").trim();
  if (!q) throw new Error("--club necesita un id o un nombre: --club <clubId o nombre>");
  const USER_FIELDS = "_id role firebaseUid email entityName entName displayName username phoneNumber";
  const CLUB_FIELDS = "_id name status ownerUserId managers";
  let clubs = [];
  let users = [];
  if (isHex24(q)) {
    clubs = await Club.find({ _id: q }).select(CLUB_FIELDS).lean();
    if (!clubs.length) users = await User.find({ _id: q, role: "club" }).select(USER_FIELDS).lean();
    if (!clubs.length && !users.length) {
      const u = await User.findById(q).select("_id role").lean();
      if (u) throw new Error(`--club ${q}: es un usuario, pero no tiene rol club`);
    }
  } else {
    const rx = looseRegex(q);
    [clubs, users] = await Promise.all([
      Club.find({ name: rx }).select(CLUB_FIELDS).lean(),
      User.find({ role: "club", $or: [{ entityName: rx }, { entName: rx }] }).select(USER_FIELDS).lean(),
    ]);
  }
  if (!clubs.length && !users.length) throw new Error(`--club ${q}: no se encuentra ningún club (ni por _id ni por nombre)`);

  const or = [];
  const labels = [];
  for (const c of clubs) {
    const f = await clubUnionEventsFilter({ club: c });
    if (f) or.push(...f.$or);
    labels.push(`Club «${c.name || "(sin nombre)"}» ${c._id} [${c.status || "-"}]`);
  }
  for (const u of users) {
    const f = await clubUnionEventsFilter({ user: u });
    if (f) or.push(...f.$or);
    labels.push(`cuenta club «${publicDisplayName(u) || "(sin nombre)"}» ${u._id}`);
  }
  return { filter: { $or: or }, label: labels.join(" · ") };
}

/** Nombre del club: Club.name, o el nombre público de la cuenta que lo creó. */
async function clubLabel(ev, clubsById, usersById) {
  const clubRef = ev.club || (mongoose.isValidObjectId(ev.clubId) ? ev.clubId : null);
  if (clubRef) {
    const c = clubsById.get(String(clubRef));
    if (c) return { name: c.name || "(club sin nombre)", status: c.status || "-" };
  }
  const u = ev.createdBy ? usersById.get(String(ev.createdBy)) : null;
  if (u) return { name: publicDisplayName(u) || "(sin nombre)", status: u.role === "club" ? "cuenta club" : u.role || "-" };
  return { name: "(sin club)", status: "-" };
}

/** Recuentos por evento: entradas válidas, usadas, y pedidos de pago. */
async function ticketStats(eventIds) {
  const ids = eventIds.map(String);
  const [tickets, orders] = await Promise.all([
    Ticket.aggregate([
      { $match: { eventId: { $in: ids }, status: { $in: ["issued", "checked_in"] } } },
      { $group: { _id: "$eventId", valid: { $sum: 1 }, used: { $sum: { $cond: [{ $eq: ["$status", "checked_in"] }, 1, 0] } } } },
    ]),
    Order.aggregate([
      { $match: { eventId: { $in: ids }, status: "paid", freeReservation: { $ne: true } } },
      { $group: { _id: "$eventId", paidOrders: { $sum: 1 }, paidCents: { $sum: { $ifNull: ["$amountTotalCents", 0] } } } },
    ]),
  ]);
  const out = new Map(ids.map((id) => [id, { valid: 0, used: 0, paidOrders: 0, paidCents: 0 }]));
  for (const t of tickets) Object.assign(out.get(String(t._id)) || {}, { valid: t.valid, used: t.used });
  for (const o of orders) Object.assign(out.get(String(o._id)) || {}, { paidOrders: o.paidOrders, paidCents: o.paidCents });
  return out;
}

const futureFilter = (now) => ({
  $or: [{ endAt: { $gte: now } }, { startAt: { $gte: now } }, { startAt: null, date: { $gte: now } }],
});

/** ¿Ya terminó? (lo contrario de futureFilter) */
function isPast(ev, now) {
  const t = (d) => (d ? new Date(d).getTime() : NaN);
  const nowMs = now.getTime();
  if (t(ev.endAt) >= nowMs || t(ev.startAt) >= nowMs) return false;
  if (!ev.startAt && t(ev.date) >= nowMs) return false;
  return true;
}

async function listEvents({ past = false, clubFilter = null } = {}) {
  const now = new Date();
  const parts = [];
  if (!past) parts.push(futureFilter(now));
  if (clubFilter) parts.push(clubFilter);
  const events = await Event.find(parts.length ? { $and: parts } : {})
    .select("_id title startAt endAt date isPublished club clubId createdBy ticketsSold capacity accessType")
    .sort({ startAt: 1, date: 1 })
    .lean();

  const clubIds = [...new Set(events.map((e) => e.club || (mongoose.isValidObjectId(e.clubId) ? e.clubId : null)).filter(Boolean).map(String))];
  const userIds = [...new Set(events.map((e) => e.createdBy).filter(Boolean).map(String))];
  const [clubs, users, stats] = await Promise.all([
    Club.find({ _id: { $in: clubIds } }).select("_id name status").lean(),
    // phoneNumber solo para que publicDisplayName no devuelva un nombre que sea el teléfono
    User.find({ _id: { $in: userIds } }).select("_id role entityName entName displayName username phoneNumber").lean(),
    ticketStats(events.map((e) => e._id)),
  ]);
  const clubsById = new Map(clubs.map((c) => [String(c._id), c]));
  const usersById = new Map(users.map((u) => [String(u._id), u]));

  const rows = [];
  for (const ev of events) {
    const club = await clubLabel(ev, clubsById, usersById);
    rows.push({ ev, club, past: isPast(ev, now), st: stats.get(String(ev._id)) || { valid: 0, used: 0, paidOrders: 0, paidCents: 0 } });
  }
  return rows;
}

function printRows(rows, { past = false, clubLabel: which = "" } = {}) {
  if (which) console.log(`Filtro --club: ${which}`);
  const totals = `publicados: ${rows.filter((r) => r.ev.isPublished !== false).length}, borradores: ${rows.filter((r) => r.ev.isPublished === false).length}`;
  if (past) {
    const nPast = rows.filter((r) => r.past).length;
    console.log(`Eventos (pasados, en curso y futuros): ${rows.length} (pasados: ${nPast}, futuros o en curso: ${rows.length - nPast}; ${totals})\n`);
  } else {
    console.log(`Eventos futuros o en curso: ${rows.length} (${totals})\n`);
  }
  console.log(
    pad("id", 25) + pad("empieza (Madrid)", 18) + pad("publicado", 10) + pad("entradas", 9) + pad("usadas", 7) +
    pad("pedidos€", 9) + pad("vendidas*", 10) + pad("club", 28) + "título"
  );
  for (const { ev, club, st } of rows) {
    console.log(
      pad(String(ev._id), 25) +
      pad(madrid(ev.startAt || ev.date), 18) +
      pad(ev.isPublished === false ? "no" : "SÍ", 10) +
      pad(st.valid, 9) +
      pad(st.used, 7) +
      pad(st.paidOrders, 9) +
      pad(Number(ev.ticketsSold) || 0, 10) +
      pad(cut(`${club.name} [${club.status}]`, 27), 28) +
      cut(ev.title || "(sin título)", 60)
    );
  }
  console.log("\nentradas = válidas (emitidas + usadas) · usadas = con check-in · pedidos€ = pedidos de pago cobrados");
  console.log("vendidas* = contador ticketsSold del evento (incluye reservas gratuitas)");
}

async function setPublished(ids, publish, force) {
  const now = new Date();
  const events = await Event.find({ _id: { $in: ids } }).select("_id title isPublished startAt endAt date").lean();
  const found = new Set(events.map((e) => String(e._id)));
  const stats = await ticketStats(ids);
  let changed = 0;
  for (const id of ids) {
    if (!found.has(id)) { console.log(`  · ${id}: no existe, se ignora`); continue; }
    const ev = events.find((e) => String(e._id) === id);
    const st = stats.get(id);
    const label = `${id} «${cut(ev.title, 50)}»`;
    const end = ev.endAt || ev.startAt || ev.date;
    if (end && new Date(end) < now) console.log(`  · ${label}: ya pasó (se cambia igualmente)`);
    if (publish) {
      if (ev.isPublished !== false) { console.log(`  · ${label}: ya estaba publicado`); continue; }
    } else {
      if (ev.isPublished === false) { console.log(`  · ${label}: ya estaba en borrador`); continue; }
      if (st.valid > 0 && !force) {
        console.log(`  ✋ ${label}: tiene ${st.valid} entradas válidas (${st.paidOrders} pedidos de pago); NO se toca. Repite con --force si de verdad es falso.`);
        continue;
      }
    }
    const r = await Event.updateOne(
      { _id: id, isPublished: publish ? false : { $ne: false } },
      { $set: { isPublished: publish } }
    );
    if (r.modifiedCount || r.nModified) {
      changed++;
      console.log(`  ✔ ${label}: ${publish ? "publicado" : "pasado a borrador"}${!publish && st.valid ? ` (con ${st.valid} entradas válidas, --force)` : ""}`);
    } else {
      console.log(`  · ${label}: sin cambios (otro proceso lo cambió a la vez)`);
    }
  }
  return changed;
}

async function main() {
  const unpublishRaw = argValue("--unpublish");
  const republishRaw = argValue("--republish");
  const force = process.argv.includes("--force");
  const past = process.argv.includes("--past");
  const clubRaw = argValue("--club");

  if (process.argv.includes("--unpublish") && !unpublishRaw) throw new Error("--unpublish necesita ids: --unpublish <id,id>");
  if (process.argv.includes("--republish") && !republishRaw) throw new Error("--republish necesita ids: --republish <id,id>");
  if (unpublishRaw && republishRaw) throw new Error("usa --unpublish o --republish, no los dos a la vez");
  if (process.argv.includes("--club") && (!clubRaw || clubRaw.startsWith("--"))) throw new Error("--club necesita un id o un nombre: --club <clubId o nombre>");
  if (!MONGO_URI) throw new Error("Falta MONGO_URI en el entorno (.env)");

  await mongoose.connect(MONGO_URI, require("../utils/mongoOptions"));
  {
    const club = clubRaw ? await resolveClubFilter(clubRaw) : null;
    const raw = unpublishRaw || republishRaw;
    if (raw) {
      const { ok, bad } = parseIds(raw);
      if (bad.length) console.log(`Ids no válidos (se ignoran): ${bad.join(", ")}`);
      if (!ok.length) throw new Error("ningún id válido");
      console.log(`${unpublishRaw ? "Pasar a borrador" : "Volver a publicar"}: ${ok.length} evento(s)`);
      const n = await setPublished(ok, !!republishRaw, force);
      console.log(`\nCambiados: ${n}. Estado actual:\n`);
    } else {
      console.log("DRY-RUN: solo lista, no cambia nada. Para ocultar: --unpublish <id,id>\n");
    }
    printRows(await listEvents({ past, clubFilter: club && club.filter }), { past, clubLabel: club && club.label });
  }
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
