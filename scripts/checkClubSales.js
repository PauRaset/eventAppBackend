// scripts/checkClubSales.js
// ¿Puede vender entradas este club? Informe de SOLO LECTURA: no cambia nada ni
// en Mongo ni en Stripe (solo stripe.accounts.retrieve).
//
// Uso:
//   node scripts/checkClubSales.js <clubId | slug>
//   node scripts/checkClubSales.js --event <eventId>    (el club que usaría /checkout para ese evento)
//
// Qué comprueba (lo que hace falta para que /api/payments/checkout cobre):
//   1. Clave de Stripe del servidor en modo LIVE (sk_live_/rk_live_).
//   2. Club en Mongo con stripeAccountId (acct_…), estado y su dueño (no suspendido).
//   3. Cuenta conectada en Stripe (LIVE): details_submitted, charges_enabled,
//      payouts_enabled, capacidades card_payments y transfers activas y sin
//      requisitos vencidos. Los cobros son destination charges con
//      on_behalf_of, así que sin card_payments/transfers activas Stripe rechaza
//      la sesión de pago.
//   4. Sus eventos futuros: publicados, de pago con precio, ventana de venta y
//      que /checkout los resuelva a ESTE club.
// Solo imprime ids, nombres de club y de evento, y estados: nunca emails,
// teléfonos ni datos personales del titular de la cuenta de Stripe.
require("dotenv").config();

const mongoose = require("mongoose");
const Stripe = require("stripe");
const Club = require("../models/Club");
const Event = require("../models/Event");
const User = require("../models/User");
const { accessTypeOf, hasPaidPrice } = require("../utils/accessType");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DATABASE_URL;

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const OK = "✔", NO = "✘", WARN = "⚠";
const problems = [];
const warnings = [];
const line = (mark, text) => console.log(`  ${mark} ${text}`);
const bad = (text) => { problems.push(text); line(NO, text); };
const warn = (text) => { warnings.push(text); line(WARN, text); };

function stripeKeyMode() {
  const k = String(process.env.STRIPE_SECRET_KEY || "").trim();
  if (!k) return "missing";
  if (/^(sk|rk)_live_/.test(k)) return "live";
  if (/^(sk|rk)_test_/.test(k)) return "test";
  return "unknown";
}

/**
 * Mismo orden que resolveStripeClub de routes/payments.js, sin escribir nada
 * (/checkout, cuando encuentra el club por el email del creador, además
 * guarda event.club). Si el club encontrado no tiene stripeAccountId,
 * /checkout prueba con User.stripeAccountId del creador (legacy).
 */
async function clubForEvent(event) {
  let club = null, how = null;
  if (event.club) {
    club = await Club.findById(event.club).lean();
    if (club) how = "event.club";
  }
  if (!club && event.clubId && mongoose.isValidObjectId(event.clubId)) {
    club = await Club.findById(event.clubId).lean();
    if (club) how = "event.clubId";
  }
  const ownerUserId = event.createdBy || event.clubId || event.organizerId || null;
  if (!club && ownerUserId) {
    club = await Club.findOne({ ownerUserId }).lean();
    if (club) how = "Club.ownerUserId = creador";
  }
  let owner = null;
  if (ownerUserId && mongoose.isValidObjectId(ownerUserId)) {
    owner = await User.findById(ownerUserId).select("email stripeAccountId").lean();
  }
  if (!club) {
    const raw = String(owner?.email || "").trim();
    if (raw) {
      club = await Club.findOne({ ownerUserId: { $in: [...new Set([raw.toLowerCase(), raw])] } }).lean();
      if (club) how = "Club.ownerUserId = email del creador (/checkout además guarda event.club)";
    }
  }
  if ((!club || !club.stripeAccountId) && owner?.stripeAccountId) {
    return { club: null, legacyUserAccount: owner.stripeAccountId, how: "User.stripeAccountId del creador (legacy)" };
  }
  return { club, how };
}

async function findClub(arg) {
  if (mongoose.isValidObjectId(arg) && /^[a-f0-9]{24}$/i.test(arg)) {
    const c = await Club.findById(arg).lean();
    if (c) return c;
  }
  return Club.findOne({ slug: String(arg).trim().toLowerCase() }).lean();
}

function capabilityState(acc, name) {
  const v = acc?.capabilities?.[name];
  return typeof v === "string" ? v : v?.status || "none";
}

async function checkStripeAccount(stripe, accountId) {
  console.log(`\nCuenta de Stripe ${accountId}`);
  let acc;
  try {
    acc = await stripe.accounts.retrieve(accountId);
  } catch (e) {
    const code = e?.raw?.code || e?.code || e?.type || "error";
    bad(`no se puede leer la cuenta en Stripe (${code}). ¿Se creó en modo TEST y el servidor usa LIVE, o al revés?`);
    return null;
  }
  line(OK, `tipo ${acc.type || "?"} · país ${acc.country || "?"} · moneda ${acc.default_currency || "?"}`);
  if (acc.type === "standard") warn("cuenta Standard: el club no puede entrar con el login link del portal (debe usar stripe.com)");
  acc.details_submitted ? line(OK, "datos del onboarding enviados (details_submitted)") : bad("onboarding sin terminar (details_submitted = false)");
  acc.charges_enabled ? line(OK, "puede cobrar (charges_enabled)") : bad("NO puede cobrar (charges_enabled = false)");
  acc.payouts_enabled ? line(OK, "puede recibir pagos en su banco (payouts_enabled)") : warn("payouts_enabled = false: cobra, pero el dinero no llegará a su banco hasta completar los datos");
  for (const cap of ["card_payments", "transfers"]) {
    const st = capabilityState(acc, cap);
    st === "active" ? line(OK, `capacidad ${cap}: active`) : bad(`capacidad ${cap}: ${st} (tiene que estar active)`);
  }
  const req = acc.requirements || {};
  if (req.disabled_reason) bad(`Stripe la tiene desactivada: ${req.disabled_reason}`);
  const pastDue = Array.isArray(req.past_due) ? req.past_due : [];
  const due = Array.isArray(req.currently_due) ? req.currently_due : [];
  if (pastDue.length) bad(`requisitos VENCIDOS en Stripe (${pastDue.length}): ${pastDue.join(", ")}`);
  else if (due.length) warn(`requisitos pendientes en Stripe (${due.length})${req.current_deadline ? ` antes del ${new Date(req.current_deadline * 1000).toISOString().slice(0, 10)}` : ""}: ${due.join(", ")}`);
  else line(OK, "sin requisitos pendientes");
  if (acc.livemode === false && stripeKeyMode() === "live") bad("la cuenta es de modo TEST");
  return acc;
}

function eventSellable(ev, now) {
  const reasons = [];
  if (ev.isPublished === false) reasons.push("borrador");
  const access = accessTypeOf(ev);
  if (access !== "paid") reasons.push(`acceso ${access} (gratis, no pasa por Stripe)`);
  else {
    const activeTiers = (ev.ticketTiers || []).filter((t) => t && t.active !== false);
    if (!hasPaidPrice({ price: ev.price, ticketTiers: activeTiers.length ? activeTiers : ev.ticketTiers })) reasons.push("de pago pero sin precio válido");
  }
  if (ev.salesStart && now < new Date(ev.salesStart)) reasons.push(`la venta empieza el ${new Date(ev.salesStart).toISOString().slice(0, 16).replace("T", " ")} UTC`);
  if (ev.salesEnd && now > new Date(ev.salesEnd)) reasons.push("venta cerrada (salesEnd)");
  const cap = Number(ev.capacity) || 0;
  if (cap > 0 && (Number(ev.ticketsSold) || 0) + (Number(ev.ticketsReserved) || 0) >= cap) reasons.push("agotado");
  return reasons;
}

async function main() {
  const eventArg = argValue("--event");
  const clubArg = eventArg ? null : process.argv.slice(2).find((a) => !a.startsWith("--"));
  if (!eventArg && !clubArg) throw new Error("Uso: node scripts/checkClubSales.js <clubId | slug>  |  --event <eventId>");
  if (!MONGO_URI) throw new Error("Falta MONGO_URI en el entorno (.env)");

  const mode = stripeKeyMode();
  console.log("Servidor");
  if (mode === "live") line(OK, "STRIPE_SECRET_KEY en modo LIVE");
  else if (mode === "test") bad("STRIPE_SECRET_KEY en modo TEST: en producción no se cobra de verdad");
  else bad(mode === "missing" ? "falta STRIPE_SECRET_KEY" : "STRIPE_SECRET_KEY con formato desconocido");
  if (!process.env.STRIPE_WEBHOOK_SECRET) bad("falta STRIPE_WEBHOOK_SECRET: sin webhook no se emiten las entradas");
  else line(OK, "STRIPE_WEBHOOK_SECRET definido");

  await mongoose.connect(MONGO_URI, require("../utils/mongoOptions"));

  let club = null;
  let accountId = null;
  if (eventArg) {
    if (!mongoose.isValidObjectId(eventArg)) throw new Error("eventId no válido");
    const ev = await Event.findById(eventArg).lean();
    if (!ev) throw new Error("evento no encontrado");
    console.log(`\nEvento ${ev._id} «${ev.title || ""}»`);
    const r = await clubForEvent(ev);
    if (r.club) { club = r.club; line(OK, `/checkout usa el club ${club._id} (por ${r.how})`); }
    else if (r.legacyUserAccount) { accountId = r.legacyUserAccount; warn(`sin Club: /checkout usaría la cuenta ${accountId} del usuario (${r.how})`); }
    else bad("/checkout no encuentra club para este evento: «El club no tiene cuenta conectada en Stripe»");
  } else {
    club = await findClub(clubArg);
    if (!club) throw new Error("club no encontrado (ni por _id ni por slug)");
  }

  if (club) {
    console.log(`\nClub ${club._id} «${club.name || ""}»`);
    club.status === "active" ? line(OK, "estado active") : warn(`estado ${club.status || "?"} (el cobro no lo comprueba, pero revisa si debería vender)`);
    const owner = mongoose.isValidObjectId(club.ownerUserId)
      ? await User.findById(club.ownerUserId).select("role suspendedAt").lean()
      : null;
    if (!owner) warn("dueño (ownerUserId) no es un _id de usuario: el portal y /checkout lo resuelven por email/uid");
    else if (owner.suspendedAt) bad("la cuenta del dueño está SUSPENDIDA: sus eventos no salen en la app");
    else line(OK, `dueño: cuenta ${owner.role || "?"} activa`);
    accountId = club.stripeAccountId || null;
    if (!accountId) bad("sin stripeAccountId: el club no ha empezado el onboarding de Stripe Connect (portal → Cobros)");
  }

  if (accountId && mode !== "missing") {
    const stripe = new Stripe(process.env.STRIPE_SECRET_KEY, { apiVersion: "2024-06-20" });
    await checkStripeAccount(stripe, accountId);
  }

  if (club) {
    const now = new Date();
    const or = [{ club: club._id }, { clubId: String(club._id) }];
    if (mongoose.isValidObjectId(club.ownerUserId)) or.push({ createdBy: club.ownerUserId });
    const events = await Event.find({
      $and: [
        { $or: or },
        { $or: [{ endAt: { $gte: now } }, { startAt: { $gte: now } }, { startAt: null, date: { $gte: now } }] },
      ],
    }).select("_id title isPublished accessType price priceEUR ticketTiers salesStart salesEnd capacity ticketsSold ticketsReserved club clubId createdBy organizerId startAt date").sort({ startAt: 1 }).lean();
    console.log(`\nEventos futuros: ${events.length}`);
    for (const ev of events) {
      const reasons = eventSellable(ev, now);
      const r = await clubForEvent(ev);
      if (!r.club || String(r.club._id) !== String(club._id)) reasons.push(r.club ? `/checkout cobraría con OTRO club (${r.club._id})` : r.legacyUserAccount ? `/checkout cobraría con la cuenta legacy del usuario (${r.legacyUserAccount})` : "/checkout no lo asocia a este club");
      const when = ev.startAt || ev.date ? new Date(ev.startAt || ev.date).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "sin fecha";
      line(reasons.length ? WARN : OK, `${ev._id} ${when} «${String(ev.title || "").slice(0, 50)}»${reasons.length ? ": " + reasons.join("; ") : ": a la venta"}`);
    }
  }

  console.log("");
  if (problems.length) {
    console.log(`RESULTADO: NO PUEDE VENDER (${problems.length} problema(s)${warnings.length ? `, ${warnings.length} aviso(s)` : ""})`);
    process.exitCode = 2;
  } else {
    console.log(`RESULTADO: PUEDE VENDER${warnings.length ? ` (con ${warnings.length} aviso(s))` : ""}`);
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
