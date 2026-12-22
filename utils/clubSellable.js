// utils/clubSellable.js
// ¿Puede cobrar este club? Lo comprueban TODAS las formas de compra con Stripe
// (/api/payments/checkout de la app, /api/payments/direct de la web y la lista
// de pago) justo después de resolver el club (resolveStripeClub) y ANTES de
// reservar stock o crear el pedido. Si no, la compra se rechaza:
//   club_suspended    el club (Club.status = suspended) o su dueño (User.suspendedAt)
//   club_cannot_sell  su cuenta de Stripe no tiene charges_enabled (o no existe
//                     para esta clave de Stripe)
// Solo LEE (stripe.accounts.retrieve); no cambia nada del flujo de pago.
//
// charges_enabled se guarda 60 s por cuenta (CLUB_SELLABLE_CACHE_MS) para no
// llamar a Stripe en cada compra de un evento lleno. Si Stripe no responde
// (red, 5xx, rate limit) NO se bloquea: se deja seguir como hasta ahora y, si
// de verdad no puede cobrar, fallará la creación de la sesión.
const mongoose = require("mongoose");
const User = require("../models/User");

const CACHE_MS = Number.isFinite(Number(process.env.CLUB_SELLABLE_CACHE_MS))
  ? Number(process.env.CLUB_SELLABLE_CACHE_MS)
  : 60 * 1000;
const cache = new Map(); // acct_… -> { charges: boolean, at: ms }

const BLOCKS = {
  club_suspended: { error: "club_suspended", message: "Este club no puede vender entradas ahora mismo." },
  club_cannot_sell: { error: "club_cannot_sell", message: "Este club todavía no puede cobrar entradas." },
};

/** Usuario dueño de un Club (ownerUserId puede ser _id, email o uid de Firebase). */
async function findOwner(ownerUserId) {
  const raw = String(ownerUserId || "").trim();
  if (!raw) return null;
  const sel = "_id suspendedAt";
  if (/^[a-f0-9]{24}$/i.test(raw) && mongoose.isValidObjectId(raw)) return User.findById(raw).select(sel).lean();
  if (raw.includes("@")) return User.findOne({ email: { $in: [...new Set([raw.toLowerCase(), raw])] } }).select(sel).lean();
  return User.findOne({ firebaseUid: raw }).select(sel).lean();
}

/**
 * true / false según charges_enabled; null si Stripe no ha podido responder
 * (no se bloquea por eso).
 */
async function chargesEnabled(stripe, accountId) {
  const hit = cache.get(accountId);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.charges;
  try {
    const acc = await stripe.accounts.retrieve(accountId);
    const charges = acc && acc.charges_enabled === true;
    cache.set(accountId, { charges, at: Date.now() });
    return charges;
  } catch (e) {
    const code = e && (e.code || (e.raw && e.raw.code));
    // La cuenta no existe para esta clave (p. ej. creada en TEST) o no es nuestra
    if (code === "resource_missing" || code === "account_invalid" || (e && e.type === "StripePermissionError")) {
      cache.set(accountId, { charges: false, at: Date.now() });
      return false;
    }
    console.warn("[clubSellable] no se pudo leer la cuenta de Stripe; se deja seguir:", {
      accountId,
      type: e && e.type,
      code: code || null,
    });
    return null;
  }
}

/**
 * null si puede vender; si no, { error, message } (club_suspended | club_cannot_sell).
 * `club` es lo que devuelve resolveStripeClub: un Club, o { _id: userId,
 * stripeAccountId } en el caso legacy (cuenta de Stripe guardada en el usuario).
 */
async function clubSellBlock({ stripe, club, logTag = "checkout", eventId = null }) {
  if (!club || !club.stripeAccountId) return null; // eso ya lo resuelve club_not_ready
  const legacyUser = club.ownerUserId === undefined && club.name === undefined;
  let reason = null;
  if (club.status === "suspended") reason = "club_suspended";
  if (!reason) {
    const owner = legacyUser ? await User.findById(club._id).select("_id suspendedAt").lean() : await findOwner(club.ownerUserId);
    if (owner && owner.suspendedAt) reason = "club_suspended";
  }
  if (!reason && (await chargesEnabled(stripe, club.stripeAccountId)) === false) reason = "club_cannot_sell";
  if (!reason) return null;
  console.warn(`[${logTag}] compra rechazada: ${reason}`, {
    eventId: eventId ? String(eventId) : null,
    clubId: String(club._id),
  });
  return { ...BLOCKS[reason] };
}

module.exports = { clubSellBlock, _cache: cache };
