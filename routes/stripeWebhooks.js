// routes/stripeWebhooks.js
const express2 = require('express');
const Stripe2 = require('stripe');
const Order2 = require('../models/Order');
const UnmatchedPayment = require('../models/UnmatchedPayment');
let ShareLink;
try {
  ShareLink = require('../models/ShareLink');
} catch (_) {
  ShareLink = null;
}
const Event2 = require('../models/Event');
const Ticket = require('../models/Ticket');
const { applyRefundEffects } = require('../utils/orderRefund');
const { restoreListQuotaIfReleased } = require('../utils/guestList');
const {
  commitOrderStock,
  issueTicketsForOrder,
  sendOrderTicketsEmail,
} = require('../utils/ticketIssuing');

const router2 = express2.Router();

// Metadata de Stripe para los logs, sin datos personales (las sesiones antiguas
// de /create-checkout-session llevaban phone)
function metaForLog(meta) {
  const out = {};
  for (const [k, v] of Object.entries(meta || {})) {
    if (!/phone|email|mail|tel|name/i.test(k)) out[k] = v;
  }
  return out;
}
const stripe2 = new Stripe2(process.env.STRIPE_SECRET_KEY, {
  apiVersion: '2024-06-20',
});


/**
 * Recalcula la misión referred_purchases de quien compartió el enlace de esta
 * orden. En segundo plano y sin lanzar nunca: un fallo aquí no debe afectar al
 * pago, a la emisión de tickets ni a la respuesta a Stripe.
 * (Carga perezosa de eventRoutes para no depender del orden de carga.)
 */
function syncReferralForOrder(order, motivo) {
  setImmediate(() => {
    Promise.resolve()
      .then(() =>
        require('./eventRoutes').syncReferralForEvent({
          userKey: order.refUserId,
          eventId: String(order.eventId),
        })
      )
      .catch((e) =>
        console.warn(`[stripe webhook] referral sync (${motivo}) falló:`, e?.message || e)
      );
  });
}

router2.post('/', express2.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;

  try {
    event = stripe2.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (e) {
    console.error('Webhook signature failed:', e.message);
    return res.status(400).send(`Webhook Error: ${e.message}`);
  }

  try {
    console.log('[stripe webhook] type =', event.type);

    if (event.type === 'checkout.session.completed') {
      const session = event.data.object;
      const meta = session.metadata || {};

      // === Share attribution (optional) ===
      const refCodeFromMetaRaw = typeof meta.refCode === 'string' ? meta.refCode : '';
      const shareChannelFromMetaRaw = typeof meta.shareChannel === 'string' ? meta.shareChannel : '';
      const refCode = refCodeFromMetaRaw.trim().slice(0, 64);
      const shareChannel = shareChannelFromMetaRaw.trim().slice(0, 64);

      // Resolve refUserId from refCode (if ShareLink model is available)
      let refUserId = null;
      if (ShareLink && refCode) {
        try {
          const sl = await ShareLink.findOne({ refCode }).lean();
          if (sl && sl.createdByUserId) refUserId = String(sl.createdByUserId);
        } catch (e) {
          console.warn('[stripe webhook] ShareLink lookup failed:', e?.message || e);
        }
      }

      // Tema/plantilla para Email + PDF (idealmente viene desde Checkout metadata)
      const ticketThemeFromMeta = typeof meta.ticketTheme === 'string' ? meta.ticketTheme.trim() : '';

      console.log('[stripe webhook] metadata =', metaForLog(meta));

      const sessionId = session.id;
      const eventId = meta.eventId || null;
      const userId = meta.userId || null;
      const qtyMeta = meta.qty ? Number(meta.qty) : 1;

      // Email fiable desde Stripe
      const stripeEmail =
        session.customer_details?.email ||
        session.customer_email ||
        null;

      let order = null;
      if (meta.orderId) {
        order = await Order2.findById(meta.orderId);
        if (!order) {
          console.warn(
            '[stripe webhook] orderId en metadata pero no existe en Mongo:',
            meta.orderId
          );
        }
      }

      if (!order) {
        order = await Order2.findOne({ stripeSessionId: sessionId });
      }

      if (!order) {
        // Pago que no sale de /checkout ni de /direct (esas crean la orden antes
        // y mandan su orderId): enlace de pago del panel, otra integración, o el
        // antiguo POST /api/orders. El importe no está verificado contra ningún
        // precio, así que NO se emiten entradas: se registra para revisión manual
        // y se responde 200 para que Stripe no reintente.
        const reason = meta.orderId ? 'order_id_not_found' : 'no_order_id';
        const amountTotal = typeof session.amount_total === 'number' ? session.amount_total : null;
        console.error('[stripe webhook] ⚠️ PAGO SIN ORDEN: NO se emiten entradas, revisar a mano', {
          reason,
          sessionId,
          paymentIntentId: session.payment_intent || null,
          amountTotalCents: amountTotal,
          currency: session.currency || null,
          // sin el email del pagador: queda en UnmatchedPayment (sessionId)
          livemode: session.livemode,
          stripeEventId: event.id,
          metadata: metaForLog(meta),
        });
        try {
          await UnmatchedPayment.updateOne(
            { stripeSessionId: sessionId },
            {
              $setOnInsert: {
                stripeSessionId: sessionId,
                paymentIntentId: session.payment_intent || null,
                amountTotalCents: amountTotal,
                currency: session.currency || null,
                email: stripeEmail,
                livemode: typeof session.livemode === 'boolean' ? session.livemode : null,
                stripeEventId: event.id || null,
                metadata: meta,
                reason,
              },
            },
            { upsert: true }
          );
        } catch (e) {
          // Reintento simultáneo de Stripe (E11000): ya está registrado
          if (!(e && e.code === 11000)) {
            console.error('[stripe webhook] no se pudo registrar el pago sin orden:', sessionId, e?.message || e);
          }
        }
        return res.json({ ok: true, unmatched: true, ticketsIssued: false });
      } else {
        // Order existente: idempotencia
        if (order.status === 'paid' && order.ticketsIssuedAt) {
          console.log('[stripe webhook] order already paid and issued:', order._id);
          return res.json({ ok: true });
        }
        if (order.status === 'paid' && !order.ticketsIssuedAt) {
          console.warn('[stripe webhook] orden pagada SIN tickets emitidos, reintentando emisión:', String(order._id));
          // seguimos adelante: la idempotencia de tickets nos protege
        }
        order.status = 'paid';
        order.paymentIntentId = session.payment_intent || order.paymentIntentId;
        order.email = order.email || stripeEmail || order.email;

        // Persist latest Stripe metadata (including optional share attribution)
        order.sessionMetadata = {
          ...(order.sessionMetadata || {}),
          ...(meta || {}),
          ...(refCode ? { refCode } : {}),
          ...(shareChannel ? { shareChannel } : {}),
        };

        // Persist attribution fields (non-breaking)
        order.refCode = refCode || order.refCode || null;
        order.shareChannel = shareChannel || order.shareChannel || null;
        order.refUserId = refUserId || order.refUserId || null;

        // Importe cobrado por Stripe y descuento (cupones desactivados: 0)
        if (typeof session.amount_total === 'number') order.amountTotalCents = session.amount_total;
        order.discountCents =
          typeof session.total_details?.amount_discount === 'number' ? session.total_details.amount_discount : 0;

        await order.save();
      }

      // Misión referred_purchases de quien compartió el enlace (recalcula desde
      // los datos: idempotente si Stripe reintenta). No bloquea la emisión de tickets.
      if (order.refUserId) {
        syncReferralForOrder(order, 'pago');
      }

      const usedQty = order.qty || qtyMeta || 1;

      // --- Actualizar contador ticketsSold ---
      const evt = await Event2.findById(eventId).lean();

      // Fallback: si Stripe metadata no trae ticketTheme, lo leemos del evento
      const ticketThemeFromEvent = typeof evt?.ticketTheme === 'string' ? evt.ticketTheme.trim() : '';
      const ticketThemeResolved = ticketThemeFromMeta || ticketThemeFromEvent || 'default';
      console.log('[stripe webhook] ticketTheme resolved =', {
        fromMeta: ticketThemeFromMeta,
        fromEvent: ticketThemeFromEvent,
        final: ticketThemeResolved,
      });

      // --- Idempotencia: salir antes de emitir si ya están todos los tickets ---
      const yaEmitidos = await Ticket.countDocuments({ orderId: order._id });
      if (yaEmitidos >= usedQty) {
        console.log('[stripe webhook] tickets ya emitidos para la orden', String(order._id));
        return res.json({ ok: true, alreadyIssued: true });
      }

      // Lista de precio reducido pagada DESPUÉS de caducar (sus cupos ya se
      // liberaron): se acepta y se vuelven a sumar (una sola vez). Órdenes
      // normales: no hace nada.
      if (order.channel === 'list') {
        await restoreListQuotaIfReleased(order);
      }

      // --- Venta, entradas y email: utils/ticketIssuing.js (común con la reserva gratuita) ---
      // Venta contada UNA vez aunque Stripe reintente (Order.stockCommittedAt)
      await commitOrderStock(order, { eventId, qty: usedQty });

      // Solo las entradas que faltan (un intento anterior pudo quedarse a medias)
      const toEmail = order.email || stripeEmail;
      const issued = await issueTicketsForOrder({
        order,
        eventId,
        qty: usedQty,
        ownerUserId: userId,
        email: toEmail,
      });

      // --- Enviar email (1 SOLO correo con N entradas) ---
      await sendOrderTicketsEmail({
        order,
        event: evt,
        eventId,
        toEmail,
        ticketTheme: ticketThemeResolved,
        tickets: issued.tickets,
        // Lista de precio reducido: "Lista · CODE" en el email y el PDF (como la lista gratis)
        seatLabel: order.channel === 'list' && order.promoterCode ? `Lista · ${order.promoterCode}` : '',
        logTag: 'stripe webhook',
        logContext: { sessionId },
        // Si falla, se reintenta en segundo plano (máx. 3, sin volver a emitir)
        scheduleRetry: true,
      });
    }

    if (event.type === 'checkout.session.expired') {
      const session = event.data.object;
      // Reclamación atómica: si el sweep ya la liberó, no liberamos dos veces.
      const order = await Order2.findOneAndUpdate(
        { stripeSessionId: session.id, reservationActive: true },
        { $set: { reservationActive: false, status: 'expired' } }
      );
      if (order) {
        // Tanda o evento, y solo si la reserva sumó de verdad (Order.reservationCounted)
        const { releaseOrderStock } = require('../utils/stock');
        await releaseOrderStock(order);
        console.log('[stripe webhook] reserva liberada por expiración:', String(order._id));
      }
    }

    // ---- Reembolsos ----
    if (event.type === 'charge.refunded') {
      // Trae un Charge (id ch_…); el pago está en charge.payment_intent.
      // Puede llegar antes, después o a la vez que la respuesta de la ruta del
      // portal: todo va condicionado y applyRefundEffects es idempotente.
      const obj = event.data.object || {};
      const paymentIntentId =
        (typeof obj.payment_intent === 'string' ? obj.payment_intent : obj.payment_intent?.id) || null;
      const amount = Number(obj.amount) || 0;
      const amountRefunded = Number(obj.amount_refunded) || 0;
      const full = obj.refunded === true || (amount > 0 && amountRefunded >= amount);

      const order = paymentIntentId
        ? await Order2.findOne({ paymentIntentId })
            .select('_id status stripeRefundId refundInProgressAt')
            .lean()
        : null;

      if (!paymentIntentId) {
        console.warn('[stripe webhook] charge.refunded sin payment_intent:', obj.id);
      } else if (!order) {
        console.warn('[stripe webhook] charge.refunded sin orden para el pago:', paymentIntentId);
      } else if (!full) {
        // PARCIAL: no anula la orden ni las entradas; solo se apunta lo devuelto
        // $max: los eventos pueden llegar desordenados; nunca se baja lo devuelto
        await Order2.updateOne({ _id: order._id }, { $max: { refundedCents: amountRefunded } });
        console.warn('[stripe webhook] reembolso PARCIAL (la orden y sus entradas siguen válidas):', {
          orderId: String(order._id),
          refundedCents: amountRefunded,
          amountCents: amount,
        });
      } else {
        // TOTAL. Si no lo pidió el portal (sin stripeRefundId ni bloqueo en curso)
        // viene del Dashboard de Stripe: allí reverse_transfer y
        // refund_application_fee van desmarcados por defecto, así que el dinero
        // pudo salir del saldo de NightVibe. Se anulan las entradas igualmente.
        const viaPortal = !!(order.stripeRefundId || order.refundInProgressAt);
        if (!viaPortal) {
          console.warn(
            '[stripe webhook] ⚠️ reembolso TOTAL no pedido desde el portal (probablemente Dashboard de Stripe): ' +
            'si se hizo sin "revertir transferencia" el dinero ha salido del saldo de NightVibe. Revisar en Stripe.',
            { orderId: String(order._id), paymentIntentId, chargeId: obj.id || null, refundedCents: amountRefunded }
          );
        }

        await Order2.updateOne(
          { _id: order._id, status: 'paid' },
          { $set: { status: 'refunded', refundedAt: new Date(), refundedCents: amountRefunded } }
        );
        const after = await Order2.findOneAndUpdate(
          { _id: order._id },
          { $max: { refundedCents: amountRefunded } },
          { new: true }
        ).select('_id status').lean();

        if (after?.status === 'refunded') {
          // Entradas, plazas, asistencia y referidos (una sola vez entre ruta y webhook)
          await applyRefundEffects(after._id, { source: 'webhook' });
        } else {
          console.warn('[stripe webhook] reembolso total sobre una orden que no estaba pagada:', {
            orderId: String(order._id),
            status: after?.status || null,
          });
        }
      }
    }

    // ---- PaymentIntent cancelado ----
    // Antes marcaba 'refunded' la orden de ese pago fuera cual fuera su estado,
    // también una ya pagada. Un PaymentIntent cancelado no devuelve dinero y las
    // órdenes sin pagar no tienen paymentIntentId (se guarda al completar el
    // checkout); sus reservas las liberan checkout.session.expired y el barrido.
    if (event.type === 'payment_intent.canceled') {
      const obj = event.data.object || {};
      console.log('[stripe webhook] payment_intent.canceled (sin cambios en órdenes):', obj.id || null);
    }

    res.json({ received: true });
  } catch (err) {
    console.error('Webhook handler error:', err);
    res.status(500).send('Webhook handler failed');
  }
});

module.exports = router2;
