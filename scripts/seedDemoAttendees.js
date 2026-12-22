// scripts/seedDemoAttendees.js
// DATOS DE EJEMPLO PARA LAS CAPTURAS DE LA APP STORE. SOLO EN TEST.
//
// Crea ~250 usuarios espectadores de ejemplo (nombres catalanes y españoles,
// sin foto: la app enseña la inicial; ~15 % con perfil privado, que en «Quién
// va» salen como «Perfil oculto»), los apunta como asistentes a los eventos de
// Nébula Events y hace que unos 12 sigan a la cuenta demo y que la cuenta demo
// siga a unos 8 (que van a los eventos: «amigos que salen» en la home).
//
// Uso (en el servidor de TEST, desde la carpeta del backend):
//   node scripts/seedDemoAttendees.js                    DRY-RUN: enseña lo que haría, no escribe
//   node scripts/seedDemoAttendees.js --apply            lo crea
//   node scripts/seedDemoAttendees.js --remove           DRY-RUN del borrado
//   node scripts/seedDemoAttendees.js --remove --apply   borra todo lo de ejemplo
// Opciones: --club <id | slug | nombre>    (por defecto «Nébula Events»)
//           --demo-user <id | username>    (por defecto nightvibe_demo o la cuenta del teléfono de demo)
//
// SEGURIDAD
//  - Solo funciona si la base de datos de MONGO_URI es exactamente
//    «eventApp-test2026». Se comprueba en el texto de la URI ANTES de conectar
//    (con cualquier otra, «test» incluida, que es PRODUCCIÓN, se para sin
//    conectar) y otra vez con la conexión abierta, antes de escribir nada.
//  - Solo MongoDB: no carga Firebase (ni Firestore ni Auth), ni Stripe, ni
//    envía emails ni push. Sin entradas ni pedidos: solo Event.attendees.
//  - Todo lo creado lleva isDemo: true y demoSeed: "appstore-demo" (campos que
//    la app no usa ni devuelve). --remove borra esos usuarios y los quita de
//    attendees y de seguidores/seguidos de los demás, restando de sus
//    contadores solo lo que quita: los contadores quedan como estaban.
//  - Los username son realistas (sin prefijo demo_) porque la app los enseña
//    («@username» bajo el nombre en «Quién va»); la marca es isDemo.
//  - Nunca imprime teléfonos ni emails.
//
// CONTADORES: lo que ve la app (asistentes del evento, pins del mapa, «Quién
// va», discover y la home) se calcula del array Event.attendees en cada
// petición; no hay contador de asistentes guardado aparte. Sí se guardan
// User.followersCount / followingCount: se ajustan con $inc en la cuenta demo.
// «Amigos que salen» (home/summary, friendsTonight) solo cuenta los eventos de
// ESA noche (de 06:00 a 06:00, hora de Madrid).
require("dotenv").config();

const REQUIRED_DB = "eventApp-test2026";
const DEMO_TAG = "appstore-demo";
const DEFAULT_CLUB = "Nébula Events";
const DEMO_USERNAME = "nightvibe_demo";
const DEMO_PHONE = "+34600111222"; // solo para buscar la cuenta; nunca se imprime
const USERS = 250;
const PRIVATE_SHARE = 0.15;
const FOLLOWERS_OF_DEMO = 12; // siguen a la cuenta demo
const FOLLOWED_BY_DEMO = 8; // la cuenta demo los sigue (5 de ellos se siguen mutuamente)
const MUTUALS = 5;
const TARGETS = [
  ["Nochevieja Gold Night", 186],
  ["Neon Nights", 64],
  ["Nit de Reis", 42],
  ["Boxing Day Rave", 31],
  ["Tardeo de Sant Esteve", 23],
  ["Back to the 2000s", 17],
];

/* ----------------------------- Seguridad ----------------------------- */

/** Nombre de la base de datos escrito en la URI ('' si no hay; Mongo usaría «test»). */
function dbNameFromUri(uri) {
  const m = /^mongodb(?:\+srv)?:\/\/([^?#]*)/i.exec(String(uri || "").trim());
  if (!m) return null;
  const rest = m[1].slice(m[1].lastIndexOf("@") + 1); // sin usuario:contraseña
  const slash = rest.indexOf("/");
  if (slash === -1) return "";
  try {
    return decodeURIComponent(rest.slice(slash + 1));
  } catch {
    return null;
  }
}

function assertTestUri(uri) {
  if (!uri) throw new SafetyError("Falta MONGO_URI en el entorno (.env).");
  const db = dbNameFromUri(uri);
  if (db !== REQUIRED_DB) {
    const shown = db === null ? "(URI no válida)" : db === "" ? "(ninguna: Mongo usaría «test»)" : `«${db}»`;
    throw new SafetyError(
      `La base de datos de MONGO_URI es ${shown}. Este script solo funciona con «${REQUIRED_DB}». ` +
        "No se ha conectado a nada."
    );
  }
}

class SafetyError extends Error {}

/* ------------------------------ Datos ------------------------------ */

// Generador con semilla: el dry-run enseña exactamente lo que crearía --apply
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FEMALE = [
  "Marta", "Laia", "Júlia", "Núria", "Montse", "Anna", "Mireia", "Berta", "Clara", "Aina", "Paula", "Lucía",
  "María", "Carla", "Sara", "Alba", "Irene", "Marina", "Elena", "Cristina", "Raquel", "Noelia", "Ariadna",
  "Gemma", "Roser", "Meritxell", "Ona", "Neus", "Carmen", "Andrea", "Claudia", "Nerea", "Lorena", "Silvia",
  "Judit", "Èlia", "Txell", "Mar", "Bruna", "Martina", "Sofía", "Inés", "Patricia", "Beatriz", "Rocío",
];
const MALE = [
  "Jordi", "Pau", "Marc", "Oriol", "Pol", "Arnau", "Joan", "Xavier", "Sergi", "Albert", "Ferran", "Roger",
  "Àlex", "Gerard", "Biel", "Jan", "Nil", "Guillem", "Quim", "Eric", "David", "Javier", "Pablo", "Daniel",
  "Adrián", "Álvaro", "Carlos", "Miguel", "Hugo", "Iván", "Rubén", "Sergio", "Víctor", "Raúl", "Óscar",
  "Lluís", "Martí", "Bernat", "Aleix", "Jaume", "Toni", "Dani", "Manel", "Iker", "Diego",
];
const SURNAMES = [
  "Puig", "Vila", "Soler", "Ferrer", "Serra", "Vidal", "Roca", "Font", "Casals", "Riera", "Pujol", "Mas",
  "Camps", "Bosch", "Sala", "Badia", "Costa", "Prat", "Martí", "Ribas", "Sabaté", "Torrent", "Coll", "Planas",
  "Batlle", "Duran", "Comas", "Vives", "Rovira", "Valls", "Garriga", "Bonet", "Esteve", "Cases", "Llopis",
  "García", "Martínez", "López", "Sánchez", "Pérez", "Gómez", "Fernández", "Ruiz", "Díaz", "Moreno",
  "Muñoz", "Romero", "Navarro", "Torres", "Domínguez", "Gil", "Serrano", "Molina", "Ortega", "Castro",
  "Rubio", "Marín", "Iglesias", "Medina", "Cortés", "Herrera", "Vega", "Ramos", "Morales", "Jiménez",
];

const ascii = (s) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

function buildPeople(rand, count) {
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const names = new Set();
  const people = [];
  while (people.length < count) {
    const first = rand() < 0.5 ? pick(FEMALE) : pick(MALE);
    const s1 = pick(SURNAMES);
    let s2 = pick(SURNAMES);
    if (s2 === s1) s2 = pick(SURNAMES);
    const full = rand() < 0.3 ? `${first} ${s1} ${s2}` : `${first} ${s1}`;
    if (names.has(full)) continue;
    names.add(full);
    const f = ascii(first).replace(/[^a-z]/g, "");
    const a = ascii(s1).replace(/[^a-z]/g, "");
    const b = ascii(s2).replace(/[^a-z]/g, "");
    const yy = String(90 + Math.floor(rand() * 15)).slice(-2);
    const forms = [`${f}.${a}`, `${f}${a}`, `${f}_${a}`, `${f}${a}${yy}`, `${f}.${a}.${b[0]}`, `${f[0]}${a}${b}`, `${a}.${f}`, `${f}${a[0]}${b}`];
    people.push({ full, base: pick(forms), private: false });
  }
  // ~15 % privados, repartidos al azar
  const order = shuffle(rand, people.map((_, i) => i));
  for (const i of order.slice(0, Math.round(count * PRIVATE_SHARE))) people[i].private = true;
  return people;
}

function shuffle(rand, arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* ------------------------------ Mongo ------------------------------ */

const norm = (s) => ascii(String(s || "")).replace(/[^a-z0-9]+/g, " ").trim();
const HEX24 = /^[a-f0-9]{24}$/i;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

async function findDemoAccount(User) {
  const arg = argValue("--demo-user");
  if (arg) {
    const q = HEX24.test(arg) ? { _id: arg } : { username: String(arg).replace(/^@/, "") };
    const u = await User.findOne(q).collation({ locale: "en", strength: 2 }).lean();
    if (!u) throw new Error(`No existe la cuenta demo «${arg}».`);
    return { user: u, how: "--demo-user" };
  }
  const byName = await User.findOne({ username: DEMO_USERNAME }).collation({ locale: "en", strength: 2 }).lean();
  const byPhone = await User.findOne({ phoneNumber: DEMO_PHONE }).lean();
  if (byName && byPhone && String(byName._id) !== String(byPhone._id)) {
    throw new Error(
      `Hay dos cuentas demo: @${byName.username} (${byName._id}) y la del teléfono de demo (${byPhone._id}). ` +
        "Elige una con --demo-user <id>."
    );
  }
  if (byName) return { user: byName, how: `username ${DEMO_USERNAME}` };
  if (byPhone) return { user: byPhone, how: "teléfono de demo" };
  throw new Error(`No encuentro la cuenta demo (${DEMO_USERNAME} ni el teléfono de demo). Usa --demo-user <id>.`);
}

/** Eventos del club (criterio unión de utils/clubEvents) buscando el club por id, slug o nombre. */
async function findClubEvents({ User, Club, Event, clubEvents }) {
  const arg = argValue("--club") || DEFAULT_CLUB;
  const clubs = [];
  const clubUsers = [];
  if (HEX24.test(arg)) {
    const c = await Club.findById(arg).lean();
    if (c) clubs.push(c);
    const u = await User.findOne({ _id: arg, role: "club" }).lean();
    if (u) clubUsers.push(u);
  } else {
    const wanted = norm(arg);
    for (const c of await Club.find({}).select("_id name slug ownerUserId managers status").lean()) {
      if (norm(c.name) === wanted || String(c.slug || "") === arg.trim().toLowerCase()) clubs.push(c);
    }
    for (const u of await User.find({ role: "club" }).select("_id username entityName entName firebaseUid email role").lean()) {
      if ([u.entityName, u.entName, u.username].some((n) => n && norm(n) === wanted)) clubUsers.push(u);
    }
  }
  if (!clubs.length && !clubUsers.length) throw new Error(`No encuentro el club «${arg}» (ni Club ni cuenta club). Usa --club <id>.`);
  const or = [];
  for (const club of clubs) or.push(...((await clubEvents.clubUnionEventsFilter({ club }))?.$or || []));
  for (const user of clubUsers) or.push(...((await clubEvents.clubUnionEventsFilter({ user }))?.$or || []));
  const events = or.length
    ? await Event.find({ $or: or }).select("_id title startAt endAt date isPublished attendees minAge").lean()
    : [];
  return { arg, clubs, clubUsers, events };
}

const whenOf = (ev) => new Date(ev.startAt || ev.date || ev.endAt || 0).getTime();
const endOf = (ev) => new Date(ev.endAt || ev.startAt || ev.date || 0).getTime();

/** Para cada título buscado, el evento del club (exacto sin acentos; si no, que lo contenga). */
function matchTargets(events, now) {
  const out = [];
  for (const [title, count] of TARGETS) {
    const t = norm(title);
    let cands = events.filter((e) => norm(e.title) === t);
    if (!cands.length) cands = events.filter((e) => norm(e.title).includes(t) || (norm(e.title) && t.includes(norm(e.title))));
    // Varios: el próximo que no ha terminado; si todos pasaron, el más reciente
    const upcoming = cands.filter((e) => endOf(e) >= now).sort((a, b) => whenOf(a) - whenOf(b));
    const past = cands.filter((e) => endOf(e) < now).sort((a, b) => whenOf(b) - whenOf(a));
    out.push({ title, count, event: upcoming[0] || past[0] || null, candidates: cands.length });
  }
  return out;
}

/* ------------------------------ Seed ------------------------------ */

async function seed({ mongoose, User, Event, apply, demo, targets }) {
  const existing = await User.collection.countDocuments({ isDemo: true, demoSeed: DEMO_TAG });
  if (existing) {
    throw new Error(`Ya hay ${existing} usuarios de ejemplo. Bórralos antes con --remove --apply.`);
  }
  const rand = rng(20261231);
  const people = buildPeople(rand, USERS);

  // username únicos (también frente a los que ya existen, sin distinguir mayúsculas)
  const { usernameProblem } = require("../utils/onboarding");
  const taken = new Set();
  const bases = people.map((p) => p.base.slice(0, 26));
  const clash = await User.find({ username: { $in: bases } }).collation({ locale: "en", strength: 2 }).select("username").lean();
  for (const u of clash) taken.add(String(u.username).toLowerCase());
  for (const p of people) {
    let name = p.base.slice(0, 26);
    for (let n = 2; taken.has(name) || usernameProblem(name); n++) name = `${p.base.slice(0, 26)}${n}`;
    taken.add(name);
    p.username = name;
  }
  // los nuevos con sufijo tampoco pueden existir ya
  const clash2 = await User.find({ username: { $in: people.map((p) => p.username) } }).collation({ locale: "en", strength: 2 }).countDocuments();
  if (clash2) throw new Error("Algún username de ejemplo ya existe; vuelve a lanzar el dry-run.");

  const now = Date.now();
  const ids = people.map(() => new mongoose.Types.ObjectId());
  const demoId = demo._id;

  // Seguidores: 12 siguen a la demo; la demo sigue a 8 (5 mutuos), 2 de ellos privados
  const publicIdx = shuffle(rand, people.map((_, i) => i).filter((i) => !people[i].private));
  const privateIdx = shuffle(rand, people.map((_, i) => i).filter((i) => people[i].private));
  const followedByDemo = [...publicIdx.slice(0, FOLLOWED_BY_DEMO - 2), ...privateIdx.slice(0, 2)];
  const followersOfDemo = [...followedByDemo.slice(0, MUTUALS), ...publicIdx.slice(FOLLOWED_BY_DEMO, FOLLOWED_BY_DEMO + FOLLOWERS_OF_DEMO - MUTUALS)];

  // Asistencias: hasta el número pedido (contando los que ya van); los 8 que
  // sigue la demo van a los dos eventos más grandes; primero quien aún no va a nada
  const attendance = people.map(() => []);
  const plan = [];
  const ordered = targets.filter((t) => t.event).sort((a, b) => b.count - a.count);
  for (const [k, t] of ordered.entries()) {
    const already = (t.event.attendees || []).length;
    const add = Math.max(0, t.count - already);
    const forced = k < 2 ? followedByDemo : [];
    const rest = shuffle(rand, people.map((_, i) => i).filter((i) => !forced.includes(i)));
    const order = [...forced, ...rest.filter((i) => !attendance[i].length), ...rest.filter((i) => attendance[i].length)];
    const chosen = order.slice(0, Math.min(add, people.length));
    for (const i of chosen) attendance[i].push(t.event._id);
    plan.push({ ...t, already, add: chosen.length, chosen });
  }

  const { currentTermsVersion } = require("../utils/onboarding");
  const docs = people.map((p, i) => {
    const followers = followedByDemo.includes(i) ? [demoId] : [];
    const following = followersOfDemo.includes(i) ? [demoId] : [];
    const age = 21 + Math.floor(rand() * 13); // 21-33: vale para cualquier edad mínima
    const birth = new Date(Date.UTC(new Date().getUTCFullYear() - age - 1, Math.floor(rand() * 12), 1 + Math.floor(rand() * 28)));
    const created = new Date(now - (20 + Math.floor(rand() * 300)) * 86400e3);
    const visibility = { attendancesVisibility: "public", momentsVisibility: "followers", locationVisibility: "private" };
    const doc = new User({
      _id: ids[i],
      username: p.username,
      entityName: p.full,
      entName: p.full,
      role: "spectator",
      isPrivate: p.private,
      ...visibility,
      privacySettings: visibility,
      language: rand() < 0.4 ? "ca" : "es",
      birthDate: birth,
      termsAcceptedAt: created,
      termsVersion: currentTermsVersion(),
      onboardingCompletedAt: created,
      followers,
      following,
      followersCount: followers.length,
      followingCount: following.length,
    });
    const err = doc.validateSync();
    if (err) throw new Error(`Usuario de ejemplo no válido (${p.username}): ${err.message}`);
    return { ...doc.toObject({ virtuals: false }), isDemo: true, demoSeed: DEMO_TAG, createdAt: created, updatedAt: created };
  });

  // --- Informe ---
  console.log(`\nUsuarios de ejemplo: ${docs.length} (privados: ${people.filter((p) => p.private).length})`);
  console.log(`  ejemplos: ${people.slice(0, 6).map((p) => `${p.full} (@${p.username}${p.private ? ", privado" : ""})`).join(", ")}`);
  console.log(`Cuenta demo: ${FOLLOWERS_OF_DEMO} nuevos seguidores, sigue a ${FOLLOWED_BY_DEMO} más (${MUTUALS} mutuos)`);
  console.log(`  seguidores ${demo.followersCount ?? 0} -> ${(demo.followersCount ?? 0) + followersOfDemo.length} · seguidos ${demo.followingCount ?? 0} -> ${(demo.followingCount ?? 0) + followedByDemo.length}`);
  console.log(`  la demo sigue a: ${followedByDemo.map((i) => `@${people[i].username}${people[i].private ? " (privado)" : ""}`).join(", ")}`);
  console.log("\nAsistentes por evento (total = los que ya iban + los de ejemplo):");
  for (const t of plan) {
    console.log(`  ${t.event._id}  ${t.title.padEnd(24)} ${String(t.already).padStart(3)} + ${String(t.add).padStart(3)} = ${t.already + t.add} (pedido ${t.count})${t.event.isPublished === false ? "  ⚠️ en borrador" : ""}${endOf(t.event) < now ? "  ⚠️ ya pasó" : ""}`);
  }
  const none = attendance.filter((a) => !a.length).length;
  if (none) console.log(`  (${none} usuarios de ejemplo no van a ninguno)`);

  if (!apply) {
    console.log("\nDRY-RUN: no se ha escrito nada. Para crearlo: --apply");
    return;
  }

  // --- Escritura (solo colecciones de Mongo; sin hooks, sin Firebase) ---
  await User.collection.insertMany(docs, { ordered: true });
  await User.collection.updateOne(
    { _id: demoId },
    {
      $addToSet: { followers: { $each: followersOfDemo.map((i) => ids[i]) }, following: { $each: followedByDemo.map((i) => ids[i]) } },
      $inc: { followersCount: followersOfDemo.length, followingCount: followedByDemo.length },
    }
  );
  for (const t of plan) {
    if (!t.chosen.length) continue;
    await Event.collection.updateOne({ _id: t.event._id }, { $addToSet: { attendees: { $each: t.chosen.map((i) => ids[i]) } } });
  }

  // Comprobación con lo que ve la app (el array attendees)
  console.log("\nHecho. Asistentes ahora (attendeesCount de la app):");
  for (const t of plan) {
    const ev = await Event.collection.findOne({ _id: t.event._id }, { projection: { attendees: 1 } });
    console.log(`  ${t.title.padEnd(24)} ${(ev.attendees || []).length}`);
  }
  console.log("Para borrarlo todo: node scripts/seedDemoAttendees.js --remove --apply");
}

/* ------------------------------ Remove ------------------------------ */

async function remove({ User, Event, Notification, apply }) {
  const demoUsers = await User.collection.find({ isDemo: true, demoSeed: DEMO_TAG }, { projection: { _id: 1 } }).toArray();
  const ids = demoUsers.map((u) => u._id);
  const idSet = new Set(ids.map(String));
  console.log(`\nUsuarios de ejemplo: ${ids.length}`);
  if (!ids.length) {
    console.log("No hay nada que borrar.");
    return;
  }
  const events = await Event.collection.find({ attendees: { $in: ids } }, { projection: { _id: 1, title: 1, attendees: 1 } }).toArray();
  for (const ev of events) {
    const n = (ev.attendees || []).filter((a) => idSet.has(String(a))).length;
    console.log(`  ${ev._id}  ${String(ev.title || "").padEnd(24)} ${(ev.attendees || []).length} -> ${(ev.attendees || []).length - n}`);
  }
  // Cuentas reales que los tienen como seguidores, seguidos, solicitudes o bloqueos
  const others = await User.collection
    .find(
      {
        isDemo: { $ne: true },
        $or: [
          { followers: { $in: ids } },
          { following: { $in: ids } },
          { followRequestsReceived: { $in: ids } },
          { followRequestsSent: { $in: ids } },
          { "blockedUsers.user": { $in: ids } },
        ],
      },
      { projection: { _id: 1, username: 1, followers: 1, following: 1 } }
    )
    .toArray();
  const countIn = (arr) => (Array.isArray(arr) ? arr.filter((x) => idSet.has(String(x))).length : 0);
  for (const u of others) {
    console.log(`  cuenta ${u._id} (@${u.username || "?"}): seguidores -${countIn(u.followers)}, seguidos -${countIn(u.following)}`);
  }
  const notifQuery = { $or: [{ user: { $in: ids } }, { actor: { $in: ids } }] };
  const notifs = await Notification.collection.countDocuments(notifQuery);
  if (notifs) console.log(`  notificaciones de o para usuarios de ejemplo: ${notifs}`);

  if (!apply) {
    console.log("\nDRY-RUN: no se ha borrado nada. Para borrarlo: --remove --apply");
    return;
  }
  for (const ev of events) {
    await Event.collection.updateOne({ _id: ev._id }, { $pull: { attendees: { $in: ids } } });
  }
  for (const u of others) {
    // Se resta exactamente lo que se quita: el contador queda como antes del seed
    await User.collection.updateOne(
      { _id: u._id },
      {
        $pull: { followers: { $in: ids }, following: { $in: ids }, followRequestsReceived: { $in: ids }, followRequestsSent: { $in: ids }, blockedUsers: { user: { $in: ids } } },
        $inc: { followersCount: -countIn(u.followers), followingCount: -countIn(u.following) },
      }
    );
  }
  if (notifs) await Notification.collection.deleteMany(notifQuery);
  const del = await User.collection.deleteMany({ isDemo: true, demoSeed: DEMO_TAG });
  console.log(`\nHecho: ${del.deletedCount} usuarios de ejemplo borrados, quitados de ${events.length} eventos y de ${others.length} cuentas.`);
}

/* ------------------------------ Main ------------------------------ */

async function main() {
  const apply = process.argv.includes("--apply");
  const removing = process.argv.includes("--remove");
  const uri = process.env.MONGO_URI;
  assertTestUri(uri); // ANTES de cargar nada que conecte

  const mongoose = require("mongoose");
  await mongoose.connect(uri, require("../utils/mongoOptions"));
  if (mongoose.connection.name !== REQUIRED_DB) {
    throw new SafetyError(`Conectado a «${mongoose.connection.name}», no a «${REQUIRED_DB}». No se escribe nada.`);
  }
  console.log(`[seedDemoAttendees] Base de datos ${REQUIRED_DB}${apply ? "" : " — DRY-RUN, no se escribirá nada"}`);

  const User = require("../models/User");
  const Event = require("../models/Event");
  const Club = require("../models/Club");
  const Notification = require("../models/Notification");
  const clubEvents = require("../utils/clubEvents");

  if (removing) return remove({ User, Event, Notification, apply });

  const { user: demo, how } = await findDemoAccount(User);
  console.log(`Cuenta demo: ${demo._id} (@${demo.username || "?"}, por ${how})`);
  const { arg, clubs, clubUsers, events } = await findClubEvents({ User, Club, Event, clubEvents });
  console.log(`Club «${arg}»: ${clubs.map((c) => `Club ${c._id}`).concat(clubUsers.map((u) => `cuenta ${u._id}`)).join(", ")} · ${events.length} eventos`);
  const targets = matchTargets(events, Date.now());
  const missing = targets.filter((t) => !t.event);
  for (const t of targets) {
    if (t.candidates > 1) console.log(`  «${t.title}»: ${t.candidates} eventos con ese título; uso ${t.event._id} (el próximo)`);
  }
  if (missing.length) {
    console.log(`\n⚠️ No encuentro: ${missing.map((t) => `«${t.title}»`).join(", ")}. Eventos del club:`);
    for (const e of events.sort((a, b) => whenOf(a) - whenOf(b))) console.log(`  ${e._id}  ${e.title}`);
    if (missing.length === targets.length) throw new Error("Ningún evento encontrado; no se crea nada.");
    console.log("(los demás sí se rellenan)");
  }
  return seed({ mongoose, User, Event, apply, demo, targets });
}

main()
  .catch((e) => {
    console.error(`\n❌ ${e.message}`);
    process.exitCode = e instanceof SafetyError ? 2 : 1;
  })
  .finally(async () => {
    try {
      await require("mongoose").disconnect();
    } catch {}
    process.exit(process.exitCode || 0);
  });
