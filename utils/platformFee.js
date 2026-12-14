// utils/platformFee.js
// Comisión de NightVibe por entrada ("Gastos de gestión", la paga el comprador).
//
//   comisión por entrada = fijo + porcentaje del precio unitario de la entrada
//   (por defecto 0,30 € + 5 %), redondeada al céntimo con 0,5 hacia arriba.
//   Precio 0 (o menor) -> comisión 0.
//   Total de la compra: comisión por entrada × qty (nunca se calcula sobre el
//   total: así application_fee_amount es siempre igual a la línea de gastos).
//
// ÚNICA fuente de la comisión: payments.js (/direct y /checkout) y
// eventRoutes.js (/tiers) la sacan de aquí. Event.platformFeeEUR ya NO se usa.
//
// Variables de entorno (opcionales):
//   PLATFORM_FEE_FIXED_CENTS   fijo por entrada en céntimos (30 por defecto)
//   PLATFORM_FEE_PERCENT_BPS   porcentaje en puntos básicos: 500 = 5 % (500 por defecto)
//
// Comisión ESPECIAL (models/PlatformFeeOverride.js, solo la fija el admin de
// NightVibe): evento > club > general. resolveFeeConfig es async por eso.
const mongoose = require('mongoose');
const PlatformFeeOverride = require('../models/PlatformFeeOverride');

const DEFAULT_FIXED_CENTS = 30;
const DEFAULT_PERCENT_BPS = 500;
const MAX_PERCENT_BPS = 10000; // 100 %

/** Entero >= 0 desde una variable de entorno; si falta o no vale, el valor por defecto. */
function envInt(name, def, max = Number.MAX_SAFE_INTEGER) {
  const raw = (process.env[name] ?? '').toString().trim();
  if (raw === '' || !/^\d+$/.test(raw)) return def;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n <= max ? n : def;
}

/** Comisión general (variables de entorno): { fixedCents, percentBps, source: 'default' }. */
function defaultFeeConfig() {
  return {
    fixedCents: envInt('PLATFORM_FEE_FIXED_CENTS', DEFAULT_FIXED_CENTS),
    percentBps: envInt('PLATFORM_FEE_PERCENT_BPS', DEFAULT_PERCENT_BPS, MAX_PERCENT_BPS),
    source: 'default',
  };
}

/** ObjectId de un valor (_id, ObjectId o documento poblado); null si no es válido. */
function asObjectId(v) {
  const raw = v && typeof v === 'object' && v._id ? v._id : v;
  const s = raw ? String(raw) : '';
  return mongoose.isValidObjectId(s) && /^[a-fA-F0-9]{24}$/.test(s) ? s : null;
}

/**
 * Configuración de comisión que aplica a una venta de este evento:
 * { fixedCents, percentBps, source: 'event' | 'club' | 'default' }.
 * Prioridad: comisión especial del EVENTO > la del CLUB (clubUserId =
 * event.createdBy) > general. `club` se acepta por compatibilidad: el club se
 * identifica siempre por event.createdBy (también si no hay documento Club).
 * Si el evento no trae createdBy (selects parciales), se lee de la BD.
 */
// eslint-disable-next-line no-unused-vars
async function resolveFeeConfig({ event = null, club = null } = {}) {
  const eventId = asObjectId(event?._id);
  let clubUserId = asObjectId(event?.createdBy);
  if (eventId && !clubUserId) {
    const Event = mongoose.model('Event');
    const ev = await Event.findById(eventId).select('createdBy').lean();
    clubUserId = asObjectId(ev?.createdBy);
  }
  const or = [];
  if (eventId) or.push({ scope: 'event', eventId });
  if (clubUserId) or.push({ scope: 'club', clubUserId });
  if (!or.length) return defaultFeeConfig();

  const rows = await PlatformFeeOverride.find({ $or: or }).select('scope fixedCents percentBps').lean();
  const pick = rows.find((r) => r.scope === 'event') || rows.find((r) => r.scope === 'club');
  if (!pick) return defaultFeeConfig();
  return { fixedCents: pick.fixedCents, percentBps: pick.percentBps, source: pick.scope };
}

/**
 * Comisión de UNA entrada en céntimos (entero).
 * 0 si el precio es <= 0 o no es un número. Solo aritmética entera:
 * round_half_up(precio × bps / 10000) = floor((precio × bps + 5000) / 10000).
 */
function computeFeeCents(unitPriceCents, cfg) {
  const price = Math.round(Number(unitPriceCents));
  if (!Number.isFinite(price) || price <= 0) return 0;
  const fixed = Math.max(0, Math.round(Number(cfg?.fixedCents) || 0));
  const bps = Math.min(MAX_PERCENT_BPS, Math.max(0, Math.round(Number(cfg?.percentBps) || 0)));
  const percentPart = Math.floor((price * bps + 5000) / 10000);
  return fixed + percentPart;
}

/** Euros (número o "12,50") -> céntimos enteros; NaN si no es un precio. */
function eurToCents(eur) {
  if (eur === null || eur === undefined || eur === '') return NaN;
  const n = typeof eur === 'number' ? eur : Number(String(eur).replace(/[€\s]/g, '').replace(',', '.'));
  return Number.isFinite(n) ? Math.round(n * 100) : NaN;
}

/** Céntimos -> euros para las respuestas (2 decimales exactos). */
function centsToEur(cents) {
  const c = Math.round(Number(cents) || 0);
  return c / 100;
}

/** Comisión de una entrada a partir del precio en euros: { feeCents, feeEUR }. */
function feeForPriceEUR(priceEUR, cfg) {
  const cents = eurToCents(priceEUR);
  const feeCents = Number.isFinite(cents) ? computeFeeCents(cents, cfg) : 0;
  return { feeCents, feeEUR: centsToEur(feeCents) };
}

/** Lo que se guarda en la orden: los números usados y de dónde salen (source). */
function feeConfigSnapshot(cfg) {
  return { fixedCents: cfg.fixedCents, percentBps: cfg.percentBps, source: cfg.source || 'default' };
}

module.exports = {
  DEFAULT_FIXED_CENTS,
  DEFAULT_PERCENT_BPS,
  resolveFeeConfig,
  defaultFeeConfig,
  computeFeeCents,
  eurToCents,
  centsToEur,
  feeForPriceEUR,
  feeConfigSnapshot,
};
