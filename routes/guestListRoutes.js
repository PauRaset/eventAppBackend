// routes/guestListRoutes.js
// Configuración de la lista de promotores de un evento (panel del club).
// Montado en /api/events ANTES de eventRoutes (index.js); no toca sus handlers.
//   GET /api/events/:id/guest-list-config
//   PUT /api/events/:id/guest-list-config
// Solo el club dueño del evento: misma comprobación que updateEventHandler
// (event.createdBy === usuario de la sesión).
//
// Los promotores del evento son los del club dueño: Promoter.clubUserId ===
// event.createdBy. guestList.promoters guarda solo EXCEPCIONES (deshabilitar
// a alguno o darle otro cupo); los demás activos van con el cupo por defecto.
//
// Lado del usuario de la app (lógica en utils/guestList.js):
//   GET    /api/events/:id/guest-list/public-info   (sesión opcional; sin promotores)
//   GET    /api/events/:id/guest-list/validate?code=XXX
//   POST   /api/events/:id/guest-list   { code }   (solo lista gratis; sin código no hay
//          lista: invalid_code; la de pago,
//          POST /api/payments/checkout { eventId, listPromoterCode })
//   DELETE /api/events/:id/guest-list
// Misma autenticación que /reserve (anyAuth + ensureUserId de eventRoutes, y
// requireOnboarding para comprobar y apuntarse; darse de baja no lo exige,
// como DELETE /reserve).
const express = require('express');
const rateLimit = require('express-rate-limit');

const Event = require('../models/Event');
const Order = require('../models/Order');
const Promoter = require('../models/Promoter');
const GuestListCounter = require('../models/GuestListCounter');
const { anyAuthWithId } = require('../middlewares/authMiddleware');
const requireOnboarding = require('../middlewares/requireOnboarding');
// Edad mínima del evento (M1): validar y apuntarse. Darse de baja (DELETE) no la exige.
const requireEventAge = require('../middlewares/requireEventAge');
const { sessionUser } = requireOnboarding;
const eventRoutes = require('./eventRoutes');
const { validateCode, joinGuestList, leaveGuestList, publicListInfo, MIN_LIST_PRICE_CENTS } = require('../utils/guestList');

const router = express.Router();

const HEX24 = /^[a-fA-F0-9]{24}$/;
// Sin endAt, un evento se da por terminado 12 h después de empezar (como en el check-in)
const DEFAULT_EVENT_DURATION_MS = 12 * 60 * 60 * 1000;

const GUEST_LIST_DEFAULTS = {
  enabled: false,
  mode: 'free',
  priceEUR: 0,
  closesAt: null,
  capacity: 0,
  perPromoterCapacity: 0,
  consumesEventCapacity: true,
  signedUp: 0,
  promoters: [],
};

const fail = (res, status, error, message, extra = {}) => res.status(status).json({ error, message, ...extra });

/** guestList guardada (o ausente) con todos sus campos. */
function normalizedGuestList(gl) {
  const g = gl || {};
  return {
    configured: !!gl,
    enabled: g.enabled === true,
    mode: g.mode || GUEST_LIST_DEFAULTS.mode,
    priceEUR: Number(g.priceEUR || 0),
    closesAt: g.closesAt || null,
    // Hora límite de entrada con lista: solo si está puesta
    ...(g.entryUntil ? { entryUntil: g.entryUntil } : {}),
    capacity: Number(g.capacity || 0),
    perPromoterCapacity: Number(g.perPromoterCapacity || 0),
    consumesEventCapacity: g.consumesEventCapacity !== false,
    signedUp: Number(g.signedUp || 0),
    promoters: (Array.isArray(g.promoters) ? g.promoters : []).map((p) => ({
      promoterId: p.promoterId,
      enabled: p.enabled !== false,
      capacity: p.capacity === null || p.capacity === undefined ? null : Number(p.capacity),
    })),
  };
}

/** Fin del evento: endAt, o inicio + 12 h. null si no hay fechas. */
function eventEnd(ev) {
  if (ev.endAt) return new Date(ev.endAt);
  const start = ev.startAt || ev.date;
  return start ? new Date(new Date(start).getTime() + DEFAULT_EVENT_DURATION_MS) : null;
}

/** Evento + comprobación de dueño. -> { event } | { status, error, message } */
async function loadOwnedEvent(req) {
  const id = String(req.params.id || '');
  if (!HEX24.test(id)) return { status: 400, error: 'invalid_event', message: 'ID de evento inválido' };
  const event = await Event.findById(id).select('_id createdBy startAt endAt date guestList').lean();
  if (!event) return { status: 404, error: 'event_not_found', message: 'Evento no encontrado' };
  const me = await sessionUser(req);
  if (!me || String(event.createdBy) !== String(me._id)) {
    return { status: 403, error: 'forbidden', message: 'No tienes permiso para gestionar este evento' };
  }
  return { event };
}

/** Checkouts de lista de pago aún pendientes en el evento. */
function hasPendingListCheckout(eventId) {
  return Order.exists({ eventId: String(eventId), channel: 'list', reservationActive: true, status: 'pending' });
}

/**
 * ¿Se puede cambiar entre gratis y de pago? No si ya hay alguien apuntado
 * (guestList.signedUp > 0) o un checkout de lista pendiente.
 */
async function isModeLocked(event) {
  if (Number(event.guestList?.signedUp || 0) > 0) return true;
  return !!(await hasPendingListCheckout(event._id));
}

const MODE_LOCKED_MESSAGE = 'Ya hay gente apuntada a esta lista: no se puede cambiar entre gratis y de pago';

/** Respuesta común de GET y PUT: la lista + los promotores ACTIVOS con sus valores efectivos. */
async function configResponse(event) {
  const gl = normalizedGuestList(event.guestList);
  const [promoters, counters, modeLocked] = await Promise.all([
    Promoter.find({ clubUserId: event.createdBy, active: true })
      .sort({ name: 1, _id: 1 })
      .collation({ locale: 'es', strength: 1 })
      .select('_id name code payoutType payoutAmount')
      .lean(),
    GuestListCounter.find({ event: event._id }).select('promoter signedUp').lean(),
    isModeLocked(event),
  ]);
  const exceptions = new Map(gl.promoters.map((p) => [String(p.promoterId), p]));
  const signed = new Map(counters.map((c) => [String(c.promoter), Number(c.signedUp || 0)]));

  return {
    eventId: String(event._id),
    guestList: gl,
    // true: el portal debe deshabilitar el selector gratis / de pago
    modeLocked,
    promoters: promoters.map((p) => {
      const ex = exceptions.get(String(p._id));
      const override = ex && ex.capacity !== null ? ex.capacity : null;
      return {
        promoterId: String(p._id),
        name: p.name,
        code: p.code,
        payoutType: p.payoutType || 'none',
        payoutAmount: Number(p.payoutAmount || 0),
        enabled: ex ? ex.enabled : true,
        capacity: override !== null ? override : gl.perPromoterCapacity, // 0 = sin límite
        capacityOverride: override,                                     // null = usa el de la lista
        signedUp: signed.get(String(p._id)) || 0,
      };
    }),
  };
}

const isNonNegInt = (n) => typeof n === 'number' && Number.isInteger(n) && n >= 0;
const toNumber = (v) => (typeof v === 'string' && v.trim() !== '' ? Number(v) : v);

/**
 * Valida el body del PUT. Solo los campos presentes; signedUp y desconocidos
 * se ignoran. -> { set } (valores a guardar) | { status, error, message }
 */
async function validateConfig(body, event) {
  const b = body && typeof body === 'object' ? body : {};
  const set = {};
  const bad = (error, message) => ({ status: 400, error, message });

  if (b.enabled !== undefined) {
    if (typeof b.enabled !== 'boolean') return bad('invalid_enabled', 'enabled debe ser true o false');
    set.enabled = b.enabled;
  }
  if (b.mode !== undefined) {
    if (b.mode !== 'free' && b.mode !== 'reduced') return bad('invalid_mode', "mode debe ser 'free' o 'reduced'");
    set.mode = b.mode;
  }
  if (b.priceEUR !== undefined) {
    const n = toNumber(b.priceEUR);
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return bad('invalid_price', 'priceEUR debe ser un número mayor o igual que 0');
    set.priceEUR = Math.round(n * 100) / 100;
  }
  if (b.closesAt !== undefined) {
    if (b.closesAt === null || b.closesAt === '') {
      set.closesAt = null;
    } else {
      const d = new Date(b.closesAt);
      if (typeof b.closesAt === 'boolean' || Number.isNaN(d.getTime())) return bad('invalid_closes_at', 'closesAt debe ser una fecha válida o null');
      const end = eventEnd(event);
      if (end && d.getTime() > end.getTime()) {
        return bad('closes_after_event_end', 'La lista no puede cerrar después de que acabe el evento');
      }
      set.closesAt = d;
    }
  }
  if (b.entryUntil !== undefined) {
    // Hora límite de entrada con lista: fecha o null/'' (quitarla)
    if (b.entryUntil === null || b.entryUntil === '') {
      set.entryUntil = null;
    } else {
      const d = new Date(b.entryUntil);
      if (typeof b.entryUntil === 'boolean' || typeof b.entryUntil === 'number' || Number.isNaN(d.getTime())) {
        return bad('invalid_entry_until', 'entryUntil debe ser una fecha válida o null');
      }
      set.entryUntil = d;
    }
  }
  if (b.capacity !== undefined) {
    const n = toNumber(b.capacity);
    if (!isNonNegInt(n)) return bad('invalid_capacity', 'capacity debe ser un entero mayor o igual que 0 (0 = sin límite)');
    const signedUp = Number(event.guestList?.signedUp || 0);
    if (n > 0 && n < signedUp) {
      return { status: 400, error: 'capacity_below_signed_up', message: `El cupo no puede ser menor que los ya apuntados (${signedUp})`, signedUp };
    }
    set.capacity = n;
  }
  if (b.perPromoterCapacity !== undefined) {
    const n = toNumber(b.perPromoterCapacity);
    if (!isNonNegInt(n)) return bad('invalid_per_promoter_capacity', 'perPromoterCapacity debe ser un entero mayor o igual que 0 (0 = sin límite)');
    set.perPromoterCapacity = n;
  }
  if (b.consumesEventCapacity !== undefined) {
    if (typeof b.consumesEventCapacity !== 'boolean') return bad('invalid_consumes_event_capacity', 'consumesEventCapacity debe ser true o false');
    set.consumesEventCapacity = b.consumesEventCapacity;
  }
  if (b.promoters !== undefined) {
    if (!Array.isArray(b.promoters) || b.promoters.length > 500) return bad('invalid_promoters', 'promoters debe ser una lista');
    const out = [];
    const seen = new Set();
    for (const p of b.promoters) {
      const id = p && typeof p === 'object' ? String(p.promoterId || '') : '';
      if (!HEX24.test(id)) return bad('invalid_promoters', 'Cada promotor necesita un promoterId válido');
      if (seen.has(id)) return bad('duplicate_promoter', 'Un promotor aparece dos veces');
      seen.add(id);
      if (p.enabled !== undefined && typeof p.enabled !== 'boolean') return bad('invalid_promoters', 'enabled debe ser true o false');
      let capacity = null;
      if (p.capacity !== undefined && p.capacity !== null) {
        const n = toNumber(p.capacity);
        if (!isNonNegInt(n)) return bad('invalid_promoters', 'capacity de un promotor debe ser null o un entero mayor o igual que 0');
        capacity = n;
      }
      out.push({ promoterId: id, enabled: p.enabled !== false, capacity });
    }
    if (out.length) {
      // Todos del club dueño del evento (activos o no)
      const found = await Promoter.countDocuments({ _id: { $in: out.map((p) => p.promoterId) }, clubUserId: event.createdBy });
      if (found !== out.length) {
        return { status: 400, error: 'promoter_not_in_club', message: 'Algún promotor no pertenece al club de este evento' };
      }
    }
    // El GET solo enseña los promotores ACTIVOS, así que el portal solo puede
    // mandar sus excepciones. Las de los demás (inactivos o de otros) que ya
    // estaban guardadas se conservan: antes se perdían al guardar, y al
    // reactivar al promotor volvía con el cupo por defecto y habilitado.
    const saved = Array.isArray(event.guestList?.promoters) ? event.guestList.promoters : [];
    if (saved.length) {
      const active = await Promoter.find({ clubUserId: event.createdBy, active: true }).select('_id').lean();
      const activeIds = new Set(active.map((p) => String(p._id)));
      for (const p of saved) {
        const id = String(p.promoterId || '');
        if (!HEX24.test(id) || seen.has(id) || activeIds.has(id)) continue;
        seen.add(id);
        out.push({
          promoterId: id,
          enabled: p.enabled !== false,
          capacity: p.capacity === null || p.capacity === undefined ? null : Number(p.capacity),
        });
      }
    }
    set.promoters = out;
  }

  // Modo y precio, sobre cómo quedará la lista (lo guardado + lo que llega)
  const cur = event.guestList || {};
  const mode = set.mode !== undefined ? set.mode : cur.mode || 'free';
  // Cambiar entre gratis y de pago solo sin nadie apuntado ni pagando
  // (el precio de una lista de pago sí se puede cambiar: vale para compras nuevas)
  const modeChange = !!event.guestList && set.mode !== undefined && set.mode !== (cur.mode || 'free');
  if (modeChange && (await isModeLocked(event))) {
    return { status: 409, error: 'list_mode_locked', message: MODE_LOCKED_MESSAGE };
  }
  if (mode === 'free') {
    // Lista gratis: el precio es siempre 0
    if (set.mode !== undefined || set.priceEUR !== undefined || Number(cur.priceEUR || 0) !== 0) set.priceEUR = 0;
  } else {
    // Precio reducido: mínimo 0,50 € (lo mínimo que cobra Stripe)
    const price = set.priceEUR !== undefined ? set.priceEUR : Number(cur.priceEUR || 0);
    if (!(Math.round(price * 100) >= MIN_LIST_PRICE_CENTS)) {
      return bad('invalid_list_price', 'Una lista de precio reducido necesita un precio de al menos 0,50 €');
    }
    // La plaza pagada se vende como una entrada (cuenta en el aforo del evento)
    const consumes = set.consumesEventCapacity !== undefined ? set.consumesEventCapacity : cur.consumesEventCapacity !== false;
    if (!consumes) {
      return bad('reduced_requires_event_capacity', 'Una lista de precio reducido siempre ocupa aforo del evento (consumesEventCapacity debe ser true)');
    }
  }
  return { set, modeChange };
}

/* ------------------------------------------------------------------ */

router.get('/:id/guest-list-config', anyAuthWithId, async (req, res) => {
  try {
    const r = await loadOwnedEvent(req);
    if (r.error) return fail(res, r.status, r.error, r.message);
    return res.json(await configResponse(r.event));
  } catch (err) {
    console.error('[GET guest-list-config] error:', err?.message || err);
    return fail(res, 500, 'server_error', 'Error obteniendo la lista');
  }
});

router.put('/:id/guest-list-config', anyAuthWithId, async (req, res) => {
  try {
    const r = await loadOwnedEvent(req);
    if (r.error) return fail(res, r.status, r.error, r.message);
    const event = r.event;

    const v = await validateConfig(req.body, event);
    if (v.error) {
      const { status, error, message, ...extra } = v;
      return fail(res, status, error, message, extra);
    }

    // $set sobre los subcampos de guestList (nunca event.save()): no pisa el
    // resto del evento ni el contador signedUp, que solo escribe el servidor.
    const filter = { _id: event._id, createdBy: event.createdBy };
    let update;
    if (!event.guestList) {
      // Primera configuración: se crea el subdocumento completo (signedUp 0),
      // solo si sigue sin existir.
      filter.guestList = { $exists: false };
      update = { $set: { guestList: { ...GUEST_LIST_DEFAULTS, ...v.set, signedUp: 0 } } };
    } else {
      const $set = {};
      for (const [k, val] of Object.entries(v.set)) $set[`guestList.${k}`] = val;
      if (!Object.keys($set).length) return res.json(await configResponse(event));
      // El cupo no puede quedar por debajo de los apuntados de ESE momento
      if (v.set.capacity > 0) filter['guestList.signedUp'] = { $lte: v.set.capacity };
      // Cambio de modo: nadie apuntado en ESE momento (cubre también los
      // checkouts pendientes, que reservan guestList.signedUp)
      if (v.modeChange) filter['guestList.signedUp'] = { $not: { $gt: 0 } };
      update = { $set };
    }

    const updated = await Event.findOneAndUpdate(filter, update, { new: true })
      .select('_id createdBy startAt endAt date guestList')
      .lean();

    if (!updated) {
      const fresh = await Event.findById(event._id).select('guestList').lean();
      const signedUp = Number(fresh?.guestList?.signedUp || 0);
      if (v.modeChange && signedUp > 0) return fail(res, 409, 'list_mode_locked', MODE_LOCKED_MESSAGE);
      if (v.set.capacity > 0 && v.set.capacity < signedUp) {
        return fail(res, 400, 'capacity_below_signed_up', `El cupo no puede ser menor que los ya apuntados (${signedUp})`, { signedUp });
      }
      return fail(res, 409, 'conflict', 'La lista ha cambiado mientras guardabas. Recarga y vuelve a intentarlo.');
    }
    return res.json(await configResponse(updated));
  } catch (err) {
    console.error('[PUT guest-list-config] error:', err?.message || err);
    return fail(res, 500, 'server_error', 'Error guardando la lista');
  }
});

/* -------------------- Lado de la app: apuntarse / baja -------------------- */

const rateLimited = (_req, res) =>
  res.status(429).json({ error: 'rate_limited', message: 'Demasiados intentos seguidos, espera un momento' });

// Compartidos por validate, POST y DELETE (van DESPUÉS de la autenticación).
// Por usuario: probar códigos a ciegas. Por IP: muchas cuentas desde el mismo
// sitio; más alto porque en la puerta de un local mucha gente comparte la wifi.
const userLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.GUEST_LIST_RATE_LIMIT_USER) || 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `guestlist:u:${req.user.id}`,
  handler: rateLimited,
});
const ipLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.GUEST_LIST_RATE_LIMIT_IP) || 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `guestlist:ip:${rateLimit.ipKeyGenerator ? rateLimit.ipKeyGenerator(req.ip) : req.ip}`,
  handler: rateLimited,
});

const userAuth = [eventRoutes.anyAuth, eventRoutes.ensureUserId];
const send = (res, r) => res.status(r.status).json(r.body);

// Pública (como el detalle del evento): sin auth; límite por IP propio (no
// gasta el de apuntarse, que comparte la wifi de un local)
const publicInfoLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.GUEST_LIST_PUBLIC_RATE_LIMIT_IP) || 120,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `guestlist:info:ip:${rateLimit.ipKeyGenerator ? rateLimit.ipKeyGenerator(req.ip) : req.ip}`,
  handler: rateLimited,
});
router.get('/:id/guest-list/public-info', publicInfoLimiter, async (req, res) => {
  try {
    return send(res, await publicListInfo({ eventId: req.params.id }));
  } catch (err) {
    console.error('[GET guest-list/public-info] error:', err?.message || err);
    return fail(res, 500, 'server_error', 'Error obteniendo la lista');
  }
});

router.get('/:id/guest-list/validate', ...userAuth, requireOnboarding, requireEventAge(), userLimiter, ipLimiter, async (req, res) => {
  try {
    return send(res, await validateCode({ eventId: req.params.id, userId: req.user.id, rawCode: req.query.code }));
  } catch (err) {
    console.error('[GET guest-list/validate] error:', err?.message || err);
    return fail(res, 500, 'server_error', 'Error comprobando el código');
  }
});

router.post('/:id/guest-list', ...userAuth, requireOnboarding, requireEventAge(), userLimiter, ipLimiter, async (req, res) => {
  try {
    const rawCode = req.body && typeof req.body === 'object' ? req.body.code : undefined;
    return send(res, await joinGuestList({ eventId: req.params.id, userId: req.user.id, rawCode, acceptLanguage: req.headers['accept-language'] }));
  } catch (err) {
    console.error('[POST guest-list] error:', err?.message || err);
    return fail(res, 500, 'server_error', 'Error apuntándote a la lista');
  }
});

router.delete('/:id/guest-list', ...userAuth, userLimiter, ipLimiter, async (req, res) => {
  try {
    return send(res, await leaveGuestList({ eventId: req.params.id, userId: req.user.id }));
  } catch (err) {
    console.error('[DELETE guest-list] error:', err?.message || err);
    return fail(res, 500, 'server_error', 'Error saliendo de la lista');
  }
});

module.exports = router;
