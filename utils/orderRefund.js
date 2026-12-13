// utils/orderRefund.js
// Efectos de un reembolso TOTAL sobre una orden ya marcada como 'refunded':
//   1. entradas issued -> refunded (las ya escaneadas no se tocan, se cuentan)
//   2. plazas vendidas de vuelta: qty − escaneadas (tanda o evento)
//   3. cupos de la lista de promotores (órdenes channel 'list')
//   4. asistencia: se quita a quien ya no tenga ninguna entrada válida del evento
//   5. referidos: recálculo de la misión referred_purchases
//
// IDEMPOTENTE: se reclama Order.refundAppliedAt (solo si es null y la orden está
// 'refunded'). La ruta del portal y el webhook charge.refunded pueden llamar a
// la vez y en cualquier orden: los efectos se aplican una sola vez.
// Nunca lanza por un paso concreto: lo registra y sigue con los demás.
const mongoose = require('mongoose');
const Order = require('../models/Order');
const Ticket = require('../models/Ticket');
const Event = require('../models/Event');
const User = require('../models/User');
const GuestListCounter = require('../models/GuestListCounter');
const { releaseSoldStock, releaseTierSoldStock } = require('./stock');

const HEX24 = /^[a-fA-F0-9]{24}$/;
const VALID_TICKET = ['issued', 'checked_in'];

/** Usuario por _id de Mongo o uid de Firebase (las entradas guardan uno u otro). */
async function findUserByKey(key) {
  const k = String(key || '').trim();
  if (!k) return null;
  const or = [{ firebaseUid: k }];
  if (HEX24.test(k)) or.push({ _id: k });
  return User.findOne({ $or: or }).select('_id firebaseUid').lean();
}

/** ¿Le queda a este usuario alguna entrada válida (propia o asignada) del evento? */
async function hasValidTicket(eventId, user) {
  const ids = [String(user._id), user.firebaseUid].filter(Boolean).map(String);
  return !!(await Ticket.exists({
    eventId: String(eventId),
    status: { $in: VALID_TICKET },
    $or: [{ ownerUserId: { $in: ids } }, { assignedToUserId: { $in: ids } }],
  }));
}

async function applyRefundEffects(orderOrId, { source = 'unknown' } = {}) {
  const orderId = orderOrId && orderOrId._id ? orderOrId._id : orderOrId;
  if (!orderId || !mongoose.isValidObjectId(String(orderId))) return { applied: false, reason: 'invalid_order' };

  const now = new Date();
  const order = await Order.findOneAndUpdate(
    { _id: orderId, status: 'refunded', refundAppliedAt: null },
    { $set: { refundAppliedAt: now } },
    { new: true }
  ).lean();
  if (!order) return { applied: false, reason: 'already_applied_or_not_refunded' };

  const eventId = String(order.eventId);
  const summary = { applied: true, ticketsRefunded: 0, checkedIn: 0, released: 0, listReleased: false, attendanceRemoved: 0 };
  const stepFailed = (step, e) =>
    console.error('[refund] ⚠️ efecto del reembolso NO aplicado, revisar a mano', {
      orderId: String(order._id),
      eventId,
      step,
      error: e?.message || String(e),
    });

  // 1) Entradas: issued -> refunded. Las checked_in ya se usaron: no se tocan.
  try {
    const r = await Ticket.updateMany(
      { orderId: order._id, status: 'issued' },
      { $set: { status: 'refunded', refundedAt: now } }
    );
    summary.ticketsRefunded = r.nModified ?? r.modifiedCount ?? 0;
  } catch (e) {
    stepFailed('tickets', e);
  }
  try {
    summary.checkedIn = await Ticket.countDocuments({ orderId: order._id, status: 'checked_in' });
  } catch (e) {
    stepFailed('count_checked_in', e);
  }

  // 2) Plazas: solo si la venta se llegó a contar, y solo las no usadas
  if (order.stockCommittedAt) {
    const toRelease = Math.max(0, (Number(order.qty) || 0) - summary.checkedIn);
    if (toRelease > 0) {
      try {
        if (order.tierId) await releaseTierSoldStock(eventId, order.tierId, toRelease);
        else await releaseSoldStock(eventId, toRelease);
        summary.released = toRelease;
      } catch (e) {
        stepFailed('stock', e);
      }
    }
  }

  // 3) Lista de promotores: los mismos dos decrementos que la baja
  //    (utils/guestList.js leaveGuestList). Si la plaza se usó, no se devuelve.
  if (order.channel === 'list' && summary.checkedIn === 0) {
    try {
      await Event.updateOne(
        { _id: eventId, 'guestList.signedUp': { $gt: 0 } },
        { $inc: { 'guestList.signedUp': -1 } }
      );
      if (order.promoterId) {
        await GuestListCounter.updateOne(
          { event: eventId, promoter: order.promoterId, signedUp: { $gt: 0 } },
          { $inc: { signedUp: -1 } }
        );
      }
      summary.listReleased = true;
    } catch (e) {
      stepFailed('guest_list', e);
    }
  }

  // 4) Asistencia: comprador y quien tenga alguna entrada de la orden asignada
  try {
    const tickets = await Ticket.find({ orderId: order._id })
      .select('ownerUserId assignedToUserId claimedByUserId')
      .lean();
    const keys = new Set(
      [order.userId, ...tickets.flatMap((t) => [t.ownerUserId, t.assignedToUserId, t.claimedByUserId])]
        .filter(Boolean)
        .map(String)
    );
    const seen = new Set();
    const { removeAttendance } = require('./guestList'); // perezoso: guestList carga más módulos
    for (const key of keys) {
      const user = await findUserByKey(key);
      if (!user || seen.has(String(user._id))) continue;
      seen.add(String(user._id));
      if (await hasValidTicket(eventId, user)) continue; // tiene otra entrada válida: sigue yendo
      const attending = await Event.exists({ _id: eventId, attendees: user._id });
      if (!attending) continue; // nunca marcó que iba: nada que quitar
      await removeAttendance({ eventId, userId: String(user._id) });
      summary.attendanceRemoved++;
    }
  } catch (e) {
    stepFailed('attendance', e);
  }

  // 5) Referidos: la compra reembolsada deja de contar (en segundo plano)
  if (order.refUserId) {
    setImmediate(() => {
      Promise.resolve()
        .then(() =>
          require('../routes/eventRoutes').syncReferralForEvent({ userKey: order.refUserId, eventId })
        )
        .catch((e) => console.warn('[refund] referral sync falló:', e?.message || e));
    });
  }

  console.log('[refund] efectos aplicados', { orderId: String(order._id), source, ...summary });
  return summary;
}

module.exports = { applyRefundEffects };
