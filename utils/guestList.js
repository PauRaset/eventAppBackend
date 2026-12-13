// utils/guestList.js
// Lista de promotores: comprobar un código, apuntarse, darse de baja y
// estadísticas por promotor. Código propio: NO toca los handlers de /reserve
// ni de /attend; reutiliza sus piezas (stock.js, ticketIssuing.js y la
// sincronización de promociones de eventRoutes).
//
// Contadores que mueve una plaza de lista (y deshace la baja):
//  - Event.guestList.signedUp        (+1 / -1)
//  - GuestListCounter.signedUp       (+1 / -1, por evento y promotor)
//  - Event.ticketsSold               (+1 / -1) SOLO si guestList.consumesEventCapacity
//    y el evento tiene aforo (capacity > 0): sellStockDirect / releaseSoldStock,
//    las mismas funciones que la reserva gratuita. Order.stockCommittedAt dice
//    si esa plaza se contó.
const mongoose = require('mongoose');

const Event = require('../models/Event');
const Order = require('../models/Order');
const Ticket = require('../models/Ticket');
const User = require('../models/User');
const Promoter = require('../models/Promoter');
const GuestListCounter = require('../models/GuestListCounter');
const { PROMOTER_CODE_RE } = require('../models/Promoter');
const { sellStockDirect, releaseSoldStock, capacityRemaining } = require('./stock');
const { issueTicketsForOrder, sendOrderTicketsEmail } = require('./ticketIssuing');
const { publicDisplayName } = require('./publicName');

const HEX24 = /^[a-fA-F0-9]{24}$/;
// Sin endAt, un evento termina 12 h después de empezar (como /reserve y el check-in)
const EVENT_DEFAULT_DURATION_MS = 12 * 60 * 60 * 1000;
const VALID_TICKET = ['issued', 'checked_in'];

// eventRoutes se carga al usarse (no al cargar este módulo) para no crear un
// ciclo de require: de ahí salen la sincronización de promociones de /attend,
// la clave de club de las promociones y el filtro de emails de /reserve.
let eventRoutesMod = null;
function eventHelpers() {
  if (!eventRoutesMod) eventRoutesMod = require('../routes/eventRoutes');
  return eventRoutesMod;
}

const fail = (status, error, message, extra = {}) => ({ status, body: { error, message, ...extra } });
const modified = (r) => Number(r?.nModified ?? r?.modifiedCount ?? 0) > 0;

const ERR = {
  invalidEvent: () => fail(400, 'invalid_event', 'ID de evento inválido'),
  notAvailable: (status = 400) => fail(status, 'list_not_available', 'Este evento no tiene lista disponible'),
  closed: () => fail(409, 'list_closed', 'La lista ya está cerrada'),
  hasTicket: () => fail(409, 'already_has_ticket', 'Ya tienes una entrada para este evento'),
  // Un único error para código inexistente, inactivo, deshabilitado o de otro
  // club: no se revela el motivo (ni si el código existe)
  invalidCode: () => fail(400, 'invalid_code', 'Código no válido para este evento'),
  full: () => fail(409, 'list_full', 'La lista está completa'),
  notInList: () => fail(404, 'not_in_list', 'No estás apuntado en la lista de este evento'),
  used: () => fail(409, 'already_used', 'Esta entrada ya se ha usado en la puerta'),
  started: () => fail(409, 'event_started', 'El evento ya ha empezado: ya no puedes salir de la lista'),
};

/** "  marc " -> "MARC"; '' si no tiene formato de código. */
function normalizeCode(raw) {
  if (typeof raw !== 'string') return '';
  const c = raw.trim().toUpperCase();
  return PROMOTER_CODE_RE.test(c) ? c : '';
}

function eventEnded(ev, now = Date.now()) {
  const start = ev?.startAt || ev?.date || null;
  let end = ev?.endAt ? new Date(ev.endAt).getTime() : null;
  if (end === null && start) end = new Date(start).getTime() + EVENT_DEFAULT_DURATION_MS;
  return Number.isFinite(end) && end < now;
}

function eventStarted(ev, now = Date.now()) {
  const start = ev?.startAt || ev?.date || null;
  const ms = start ? new Date(start).getTime() : NaN;
  return Number.isFinite(ms) && ms <= now;
}

/** Excepción del evento para un promotor: { enabled, capacity } o null. */
function exceptionFor(gl, promoterId) {
  const list = Array.isArray(gl?.promoters) ? gl.promoters : [];
  return list.find((p) => String(p.promoterId) === String(promoterId)) || null;
}

/** Cupo efectivo del promotor en el evento (0 = sin límite). */
function promoterCapacity(gl, promoterId) {
  const ex = exceptionFor(gl, promoterId);
  if (ex && ex.capacity !== null && ex.capacity !== undefined) return Number(ex.capacity) || 0;
  return Number(gl?.perPromoterCapacity) || 0;
}

/** ¿La plaza de lista ocupa aforo del evento? */
function consumesEventCapacity(event) {
  return event?.guestList?.consumesEventCapacity !== false && Number(event?.capacity) > 0;
}

function userKeys(user) {
  return [String(user._id), user.firebaseUid].filter(Boolean).map(String);
}

/**
 * Todas las comprobaciones de la lista para un usuario y un código (validate y
 * POST las repiten siempre en el servidor).
 * -> { event, promoter, promoterCap, spotsLeft } | { status, body }
 */
async function checkGuestList({ eventId, user, rawCode }) {
  const id = String(eventId || '');
  if (!HEX24.test(id)) return ERR.invalidEvent();

  const event = await Event.findById(id).lean();
  if (!event || event.isPublished === false) return ERR.notAvailable(404);
  const gl = event.guestList;
  if (!gl || gl.enabled !== true || (gl.mode && gl.mode !== 'free') || eventEnded(event)) {
    return ERR.notAvailable();
  }
  if (gl.closesAt && Date.now() >= new Date(gl.closesAt).getTime()) return ERR.closed();

  // Entrada válida para este evento por cualquier canal (compra, reserva,
  // lista o asignada), como /reserve; y la orden de lista aún sin entrada
  const ids = userKeys(user);
  const [hasTicket, hasListOrder] = await Promise.all([
    Ticket.exists({
      eventId: String(event._id),
      status: { $in: VALID_TICKET },
      $or: [{ ownerUserId: { $in: ids } }, { assignedToUserId: { $in: ids } }],
    }),
    Order.exists({ eventId: String(event._id), userId: { $in: ids }, channel: 'list', status: 'paid' }),
  ]);
  if (hasTicket || hasListOrder) return ERR.hasTicket();

  const code = normalizeCode(rawCode);
  if (!code) return ERR.invalidCode();
  const promoter = await Promoter.findOne({ clubUserId: event.createdBy, code })
    .select('_id name code active')
    .lean();
  if (!promoter || promoter.active !== true) return ERR.invalidCode();
  const ex = exceptionFor(gl, promoter._id);
  if (ex && ex.enabled === false) return ERR.invalidCode();

  // Cupos: total de la lista, del promotor y aforo del evento
  const promoterCap = promoterCapacity(gl, promoter._id);
  const counter = promoterCap > 0
    ? await GuestListCounter.findOne({ event: event._id, promoter: promoter._id }).select('signedUp').lean()
    : null;
  const lefts = [];
  if (Number(gl.capacity) > 0) lefts.push(Number(gl.capacity) - (Number(gl.signedUp) || 0));
  if (promoterCap > 0) lefts.push(promoterCap - (Number(counter?.signedUp) || 0));
  if (consumesEventCapacity(event)) lefts.push(capacityRemaining(event));
  const spotsLeft = lefts.length ? Math.min(...lefts) : null;
  if (spotsLeft !== null && spotsLeft <= 0) return ERR.full();

  return { event, promoter, promoterCap, spotsLeft };
}

/** Respuesta de GET .../guest-list/validate. Nunca el teléfono del promotor. */
async function validateCode({ eventId, userId, rawCode }) {
  const user = await User.findById(userId).select('_id firebaseUid').lean();
  if (!user) return fail(401, 'unauthorized', 'Usuario no encontrado');
  const c = await checkGuestList({ eventId, user, rawCode });
  if (c.body) return c;
  const gl = c.event.guestList;
  return {
    status: 200,
    body: {
      promoterName: c.promoter.name,
      code: c.promoter.code,
      mode: gl.mode || 'free',
      priceEUR: Number(gl.priceEUR) || 0,
      closesAt: gl.closesAt || null,
      spotsLeft: c.spotsLeft,
    },
  };
}

/**
 * POST .../guest-list: apuntarse con un código. Pasos (deshaciendo los
 * anteriores si alguno falla):
 *  1. cupos atómicos: total de la lista -> cupo del promotor -> aforo del evento
 *  2. Order de lista (paid, 0 €); el índice único para la segunda petición
 *  3. entrada con QR (issueTicketsForOrder) y email en segundo plano
 */
async function joinGuestList({ eventId, userId, rawCode }) {
  const user = await User.findById(userId)
    .select('_id email firebaseUid username displayName entityName entName phoneNumber')
    .lean();
  if (!user) return fail(401, 'unauthorized', 'Usuario no encontrado');

  const c = await checkGuestList({ eventId, user, rawCode });
  if (c.body) return c;
  const { event, promoter, promoterCap } = c;
  const evId = event._id;

  const undo = [];
  const rollback = async () => {
    for (const fn of undo.reverse()) {
      try {
        await fn();
      } catch (e) {
        console.error('[guest-list] fallo deshaciendo un cupo', { eventId: String(evId), error: e?.message || e });
      }
    }
  };

  // 1a) Total de la lista: +1 solo si cabe (con el cupo guardado AHORA en el evento)
  const total = await Event.updateOne(
    {
      _id: evId,
      'guestList.enabled': true,
      $or: [
        { 'guestList.capacity': { $not: { $gt: 0 } } },
        { $expr: { $lt: [{ $ifNull: ['$guestList.signedUp', 0] }, '$guestList.capacity'] } },
      ],
    },
    { $inc: { 'guestList.signedUp': 1 } }
  );
  if (!modified(total)) return ERR.full();
  undo.push(() =>
    Event.updateOne({ _id: evId, 'guestList.signedUp': { $gt: 0 } }, { $inc: { 'guestList.signedUp': -1 } })
  );

  // 1b) Cupo del promotor: fila del contador (si no existe) y +1 condicionado
  try {
    await GuestListCounter.updateOne(
      { event: evId, promoter: promoter._id },
      { $setOnInsert: { signedUp: 0 } },
      { upsert: true }
    );
  } catch (e) {
    if (e?.code !== 11000) {
      await rollback();
      throw e;
    } // otra alta simultánea creó la fila: vale igual
  }
  const counterFilter = { event: evId, promoter: promoter._id };
  if (promoterCap > 0) counterFilter.signedUp = { $lt: promoterCap };
  const counted = await GuestListCounter.updateOne(counterFilter, { $inc: { signedUp: 1 } });
  if (!modified(counted)) {
    await rollback();
    return ERR.full();
  }
  undo.push(() =>
    GuestListCounter.updateOne(
      { event: evId, promoter: promoter._id, signedUp: { $gt: 0 } },
      { $inc: { signedUp: -1 } }
    )
  );

  // 1c) Aforo del evento: misma venta atómica que la reserva gratuita (ticketsSold +1)
  let consumed = false;
  if (consumesEventCapacity(event)) {
    if (!(await sellStockDirect(evId, 1))) {
      await rollback();
      return ERR.full();
    }
    consumed = true;
    undo.push(() => releaseSoldStock(evId, 1));
  }

  // 2) Orden (como /reserve: userId, email y clubId; sin refCode ni refUserId)
  const email = eventHelpers().usableEmailForTickets(user.email);
  let order;
  try {
    order = await Order.create({
      channel: 'list',
      promoterId: promoter._id,
      promoterCode: promoter.code,
      freeReservation: false,
      userId: String(user._id),
      // Nombre para el portero en el check-in: nombre visible o @usuario,
      // nunca uno sacado del teléfono (publicDisplayName)
      buyerName: publicDisplayName(user),
      eventId: String(evId),
      clubId: event.club ? String(event.club) : event.clubId || null,
      qty: 1,
      amountEUR: 0,
      currency: 'eur',
      email,
      status: 'paid',
      paymentMethod: 'guest_list',
      reservedQty: 0,
      reservationActive: false,
      stockCommittedAt: consumed ? new Date() : null,
    });
  } catch (e) {
    await rollback();
    if (e?.code === 11000) return ERR.hasTicket();
    throw e;
  }

  // 3) Entrada con su QR (misma función que el pago y la reserva)
  let issued;
  try {
    issued = await issueTicketsForOrder({ order, eventId: String(evId), qty: 1, ownerUserId: String(user._id), email });
  } catch (issueErr) {
    console.error('[guest-list] fallo emitiendo la entrada; se deshace la plaza', {
      eventId: String(evId),
      orderId: String(order._id),
      error: issueErr?.message || issueErr,
    });
    await Ticket.deleteMany({ orderId: order._id }).catch(() => {});
    await Order.updateOne({ _id: order._id }, { $set: { status: 'failed' } }).catch(() => {});
    await rollback();
    return fail(500, 'guest_list_failed', 'No se pudo emitir la entrada, inténtalo de nuevo');
  }

  console.log('[guest-list] apuntado', {
    eventId: String(evId),
    userId: String(user._id),
    orderId: String(order._id),
    promoterId: String(promoter._id),
  });

  if (email) {
    setImmediate(() => {
      sendOrderTicketsEmail({
        order,
        event,
        eventId: String(evId),
        toEmail: email,
        ticketTheme: (typeof event.ticketTheme === 'string' && event.ticketTheme.trim()) || 'default',
        tickets: issued.tickets,
        seatLabel: `Lista · ${promoter.code}`,
        logTag: 'guest-list',
      }).catch(() => {});
    });
  }

  return {
    status: 201,
    body: {
      ok: true,
      orderId: String(order._id),
      ticketIds: issued.tickets.map((t) => String(t.doc._id)),
    },
  };
}

/**
 * Quita la asistencia marcada, sin pasar por el handler de /attend: $pull en
 * attendees, documento de Firestore attendances/{uid}_{eventId} y la misma
 * sincronización de promociones que /attend al desmarcar.
 */
async function removeAttendance({ eventId, userId }) {
  const ev = await Event.findById(eventId).select('_id createdBy clubId club').lean();
  if (!ev) return;
  if (mongoose.isValidObjectId(String(userId))) {
    await Event.updateOne(
      { _id: ev._id },
      { $pull: { attendees: new mongoose.Types.ObjectId(String(userId)) } }
    );
  }

  // Firestore con el uid del User (la petición puede venir con el JWT del portal)
  try {
    const user = await User.findById(userId).select('firebaseUid').lean();
    if (user?.firebaseUid) {
      const admin = require('firebase-admin');
      await admin.firestore().collection('attendances').doc(`${user.firebaseUid}_${String(ev._id)}`).delete();
    }
  } catch (e) {
    console.warn('[guest-list] No se pudo borrar la asistencia en Firestore:', e?.message || e);
  }

  try {
    const { promotionClubKeyForEvent, syncPromotionAfterAttend } = eventHelpers();
    const clubId = promotionClubKeyForEvent(ev);
    if (clubId) await syncPromotionAfterAttend({ userId: String(userId), clubId, eventId: String(ev._id) });
  } catch (e) {
    console.warn('[guest-list] No se pudo sincronizar promociones tras la baja:', e?.message || e);
  }
}

/** DELETE .../guest-list: baja de la lista (idempotente: la 2ª vez, 404 not_in_list). */
async function leaveGuestList({ eventId, userId }) {
  const id = String(eventId || '');
  if (!HEX24.test(id)) return ERR.invalidEvent();

  const order = await Order.findOne({ eventId: id, userId: String(userId), channel: 'list', status: 'paid' }).lean();
  if (!order) return ERR.notInList();

  // Con el evento empezado ya no hay baja (la plaza cuenta para la noche)
  const evDates = await Event.findById(id).select('startAt date').lean();
  if (eventStarted(evDates)) return ERR.started();

  // Entrada issued -> cancelled de forma atómica (si ya se escaneó, no se toca)
  const now = new Date();
  await Ticket.updateMany({ orderId: order._id, status: 'issued' }, { $set: { status: 'cancelled', cancelledAt: now } });
  if (await Ticket.exists({ orderId: order._id, status: 'checked_in' })) return ERR.used();

  // Orden paid -> cancelled UNA vez: quien la reclama devuelve los cupos
  const claimed = await Order.findOneAndUpdate(
    { _id: order._id, status: 'paid' },
    { $set: { status: 'cancelled', cancelledAt: now } }
  );
  if (!claimed) return ERR.notInList(); // otra baja simultánea se adelantó

  await Event.updateOne({ _id: id, 'guestList.signedUp': { $gt: 0 } }, { $inc: { 'guestList.signedUp': -1 } });
  if (claimed.promoterId) {
    await GuestListCounter.updateOne(
      { event: id, promoter: claimed.promoterId, signedUp: { $gt: 0 } },
      { $inc: { signedUp: -1 } }
    );
  }
  if (claimed.stockCommittedAt) await releaseSoldStock(id, claimed.qty || 1);

  await removeAttendance({ eventId: id, userId });

  console.log('[guest-list] baja', { eventId: id, userId: String(userId), orderId: String(order._id) });
  return { status: 200, body: { ok: true } };
}

/* ------------------------------ Estadísticas ------------------------------ */

const round2 = (n) => Math.round(n * 100) / 100;

function payoutFor(p, scanned, percentBaseEUR) {
  const amount = Number(p.payoutAmount) || 0;
  switch (p.payoutType) {
    case 'per_scan':
      return round2(scanned * amount);
    case 'fixed_night':
      return scanned > 0 ? round2(amount) : 0;
    case 'percent':
      return round2((percentBaseEUR * amount) / 100);
    default:
      return null; // 'none'
  }
}

/**
 * Estadísticas de la lista de un evento por promotor. Una fila por promotor
 * habilitado en el evento o con entradas en él.
 *  - signedUp: entradas de lista issued + checked_in; scanned: checked_in
 *  - percent: % sobre amountEUR de sus órdenes de lista con alguna entrada escaneada
 */
async function promoterStats({ event, clubUserId }) {
  const eventId = String(event._id);
  const gl = event.guestList || null;

  const [byPromoter, scannedTickets, general] = await Promise.all([
    Ticket.aggregate([
      { $match: { eventId, channel: 'list', status: { $in: VALID_TICKET } } },
      {
        $group: {
          _id: '$promoterId',
          signedUp: { $sum: 1 },
          scanned: { $sum: { $cond: [{ $eq: ['$status', 'checked_in'] }, 1, 0] } },
        },
      },
    ]),
    Ticket.find({ eventId, channel: 'list', status: 'checked_in' }).select('orderId').lean(),
    Ticket.aggregate([
      { $match: { eventId, channel: { $ne: 'list' }, status: { $in: VALID_TICKET } } },
      {
        $group: {
          _id: null,
          issued: { $sum: 1 },
          scanned: { $sum: { $cond: [{ $eq: ['$status', 'checked_in'] }, 1, 0] } },
        },
      },
    ]),
  ]);

  const countsById = new Map(byPromoter.filter((r) => r._id).map((r) => [String(r._id), r]));

  // Base del porcentaje: importe de las órdenes de lista con alguna entrada escaneada
  const scannedOrderIds = [...new Set(scannedTickets.map((t) => t.orderId && String(t.orderId)).filter(Boolean))];
  const scannedOrders = scannedOrderIds.length
    ? await Order.find({ _id: { $in: scannedOrderIds }, channel: 'list' }).select('promoterId amountEUR').lean()
    : [];
  const percentBase = new Map();
  for (const o of scannedOrders) {
    const k = String(o.promoterId);
    percentBase.set(k, (percentBase.get(k) || 0) + (Number(o.amountEUR) || 0));
  }

  const promoters = await Promoter.find({
    clubUserId,
    $or: [{ active: true }, { _id: { $in: [...countsById.keys()] } }],
  })
    .select('_id name code active payoutType payoutAmount')
    .lean();

  const rows = [];
  for (const p of promoters) {
    const k = String(p._id);
    const ex = exceptionFor(gl, p._id);
    const enabledInEvent = !!gl && p.active === true && !(ex && ex.enabled === false);
    const counts = countsById.get(k);
    if (!enabledInEvent && !counts) continue;
    const signedUp = counts?.signedUp || 0;
    const scanned = counts?.scanned || 0;
    rows.push({
      promoterId: k,
      name: p.name,
      code: p.code,
      active: p.active === true,
      payoutType: p.payoutType || 'none',
      payoutAmount: Number(p.payoutAmount) || 0,
      signedUp,
      scanned,
      pct: signedUp ? Math.round((scanned / signedUp) * 1000) / 10 : 0,
      payoutEUR: payoutFor(p, scanned, percentBase.get(k) || 0),
    });
  }
  rows.sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }) || a.code.localeCompare(b.code));

  const listSignedUp = rows.reduce((s, r) => s + r.signedUp, 0);
  const listScanned = rows.reduce((s, r) => s + r.scanned, 0);
  const g = general[0] || { issued: 0, scanned: 0 };

  return {
    event: {
      eventId,
      title: event.title || '',
      startAt: event.startAt || event.date || null,
    },
    rows,
    totals: {
      list: {
        signedUp: listSignedUp,
        scanned: listScanned,
        pct: listSignedUp ? Math.round((listScanned / listSignedUp) * 1000) / 10 : 0,
        payoutEUR: round2(rows.reduce((s, r) => s + (r.payoutEUR || 0), 0)),
      },
      general: { issued: g.issued || 0, scanned: g.scanned || 0 },
    },
  };
}

module.exports = {
  normalizeCode,
  eventStarted,
  eventEnded,
  exceptionFor,
  promoterCapacity,
  checkGuestList,
  validateCode,
  joinGuestList,
  leaveGuestList,
  promoterStats,
  // Reembolsos (utils/orderRefund.js): quitar la asistencia sin pasar por /attend
  removeAttendance,
};
