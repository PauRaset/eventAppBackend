// utils/ticketEmailRetry.js
// Email de entradas: reintento automático y reenvío, SIN volver a emitir
// entradas (se reenvían las ya emitidas de la orden, con su QR regenerado por
// serial, como /api/debug/resend-ticket e issueTicketsForOrder).
//
// Reintento automático: si el email del webhook de Stripe falla del todo
// (sus 3 intentos seguidos), sendOrderTicketsEmail deja order.emailRetryAt.
// Aquí se reintenta hasta 3 veces más (emailAutoRetries), a los 2 min, 10 min
// y 30 min, cada vez con un solo envío. Se para si el email sale (emailSentAt),
// si la orden deja de estar pagada o si ya no tiene entradas válidas.
// Cada orden se reclama de forma atómica (findOneAndUpdate): con varias
// instancias o barridos a la vez, cada reintento se envía una sola vez.
//
// Disparo: un temporizador ligero (startTicketEmailRetryTimer, unref: no
// retiene el proceso) cada 2 min. Si el servidor se reinicia, lo pendiente
// sigue en la orden y se recoge en el siguiente barrido.
const Order = require('../models/Order');
const Event = require('../models/Event');
const Ticket = require('../models/Ticket');
const { qrPngForSerial, sendOrderTicketsEmail, isRetryableEmailError } = require('./ticketIssuing');

const MAX_AUTO_RETRIES = 3;
// Espera ANTES del reintento n+1 (el primero lo programa el webhook: 2 min)
const NEXT_RETRY_DELAY_MS = [10 * 60 * 1000, 30 * 60 * 1000];
const SWEEP_EVERY_MS = 2 * 60 * 1000;
const SWEEP_BATCH = 20;

const VALID_TICKET = { $in: ['issued', 'checked_in'] };

/** "Lista · CODE" en las plazas de lista de pago, como el webhook. */
function seatLabelFor(order) {
  return order.channel === 'list' && order.promoterCode ? `Lista · ${order.promoterCode}` : '';
}

/**
 * Envía de nuevo el email de una orden con sus entradas ya emitidas.
 * order: documento de Mongoose (sendOrderTicketsEmail guarda en él el resultado).
 * -> { sent, error?, tickets }
 */
async function resendOrderTicketsEmail(order, { attempts = 3, logTag = 'ticket email resend' } = {}) {
  const ticketDocs = await Ticket.find({ orderId: order._id, status: VALID_TICKET }).select('_id serial').lean();
  if (!ticketDocs.length) return { sent: false, error: 'no_tickets', tickets: 0 };
  const tickets = [];
  for (const t of ticketDocs) {
    const { qrPngBuffer } = await qrPngForSerial(t.serial);
    tickets.push({ doc: t, serial: t.serial, qrPngBuffer });
  }
  const evt = await Event.findById(order.eventId).lean();
  const themeMeta = order.sessionMetadata && typeof order.sessionMetadata.ticketTheme === 'string' ? order.sessionMetadata.ticketTheme.trim() : '';
  const themeEvt = typeof evt?.ticketTheme === 'string' ? evt.ticketTheme.trim() : '';
  const r = await sendOrderTicketsEmail({
    order,
    event: evt,
    eventId: order.eventId,
    toEmail: typeof order.email === 'string' ? order.email.trim() : '',
    ticketTheme: themeMeta || themeEvt || 'default',
    tickets,
    seatLabel: seatLabelFor(order),
    logTag,
    logContext: {},
    attempts,
  });
  return { ...r, tickets: tickets.length };
}

/**
 * Un reintento automático de una orden, si le toca. -> 'sent' | 'failed' | 'skipped'
 */
async function retryTicketEmailForOrder(orderId, now = new Date()) {
  const order = await Order.findOneAndUpdate(
    {
      _id: orderId,
      status: 'paid',
      emailSentAt: null,
      emailRetryAt: { $ne: null, $lte: now },
      emailAutoRetries: { $not: { $gte: MAX_AUTO_RETRIES } },
    },
    { $set: { emailRetryAt: null }, $inc: { emailAutoRetries: 1 } },
    { new: true }
  );
  if (!order) return 'skipped';
  const r = await resendOrderTicketsEmail(order, { attempts: 1, logTag: 'ticket email retry' });
  if (r.sent) return 'sent';
  const done = Number(order.emailAutoRetries) || 0;
  if (r.error !== 'no_tickets' && isRetryableEmailError(r.error) && done < MAX_AUTO_RETRIES) {
    const delay = NEXT_RETRY_DELAY_MS[Math.min(done - 1, NEXT_RETRY_DELAY_MS.length - 1)];
    await Order.updateOne(
      { _id: order._id, emailSentAt: null },
      { $set: { emailRetryAt: new Date(Date.now() + delay) } }
    );
  }
  console.warn('[ticket email retry] reintento sin éxito', { orderId: String(order._id), retry: done, of: MAX_AUTO_RETRIES });
  return 'failed';
}

/** Barrido: los reintentos que ya tocan (máx. SWEEP_BATCH por pasada). */
async function runDueTicketEmailRetries({ now = new Date(), limit = SWEEP_BATCH } = {}) {
  const due = await Order.find({
    status: 'paid',
    emailSentAt: null,
    emailRetryAt: { $ne: null, $lte: now },
  })
    .select('_id')
    .sort({ emailRetryAt: 1 })
    .limit(limit)
    .lean();
  const out = { sent: 0, failed: 0, skipped: 0 };
  for (const o of due) {
    try {
      out[await retryTicketEmailForOrder(o._id, now)]++;
    } catch (e) {
      out.failed++;
      console.error('[ticket email retry] error', String(o._id), e?.message || e);
    }
  }
  return out;
}

let timer = null;
let running = false;
/** Arranca el barrido periódico (una vez por proceso). TICKET_EMAIL_RETRY=off lo desactiva. */
function startTicketEmailRetryTimer() {
  if (timer || String(process.env.TICKET_EMAIL_RETRY || '').toLowerCase() === 'off') return;
  timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await runDueTicketEmailRetries();
    } catch (e) {
      console.error('[ticket email retry] barrido fallido:', e?.message || e);
    } finally {
      running = false;
    }
  }, SWEEP_EVERY_MS);
  if (timer.unref) timer.unref();
}

module.exports = {
  MAX_AUTO_RETRIES,
  resendOrderTicketsEmail,
  retryTicketEmailForOrder,
  runDueTicketEmailRetries,
  startTicketEmailRetryTimer,
};
