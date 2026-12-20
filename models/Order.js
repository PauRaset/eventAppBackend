// models/Order.js
const mongoose = require('mongoose');

const OrderSchema = new mongoose.Schema(
  {
    /* -------- Stripe refs -------- */
    stripeSessionId:   { type: String, index: true }, // cs_...
    paymentIntentId:   { type: String, index: true }, // pi_...
    chargeId:          { type: String, default: null }, // ch_... (opcional)
    balanceTxId:       { type: String, default: null }, // txn_... (opcional)

    /* -------- Comprador -------- */
    userId:    { type: String, default: null, index: true },
    phone:     { type: String, default: null },
    email:     { type: String, default: null, index: true },
    buyerName: { type: String, default: '' },
    // Cuenta eliminada (POST /api/users/me/delete): sin nombre, email ni teléfono;
    // buyerRef agrupa las compras de la misma persona sin saber quién era.
    buyerRef:     { type: String, default: null },
    anonymizedAt: { type: Date, default: null },
    // Compra web sin cuenta (/direct): el comprador marcó "Declaro tener <N>
    // años o más". Cuándo y qué edad declaró (la del evento, o 18 si el tramo
    // lleva alcohol). null en compras desde la app (allí se comprueba la edad).
    ageDeclaredAt:  { type: Date, default: null },
    ageDeclaredMin: { type: Number, default: null },

    /* -------- Negocio / evento -------- */
    clubId:   { type: String, default: null, index: true },
    eventId:  { type: String, required: true, index: true },
    // Redundante a propósito: facilita consultas sin depender del array items[]
    tierId:   { type: String, default: null, index: true },
    tierName: { type: String, default: '' },

    /* -------- Ítems comprados -------- */
    qty:        { type: Number, default: 1 },        // 👈 nº de entradas
    amountEUR:  { type: Number, default: 0 },        // 👈 total en euros (para tu uso)
    items: [
      {
        ticketTypeId: { type: String, default: null },
        name:         { type: String, default: 'Entrada' },
        unitAmount:   { type: Number, default: 0 },   // céntimos
        qty:          { type: Number, default: 1 },
        currency:     { type: String, default: 'eur' },
      },
    ],

    /* -------- Totales / Fees -------- */
    currency:            { type: String, default: 'eur' },
    subtotalCents:       { type: Number, default: 0 },
    applicationFeeCents: { type: Number, default: 0 },
    destinationAccount:  { type: String, default: null },
    // Comisión usada al crear la orden (utils/platformFee.js): fijo y % por entrada.
    // null en órdenes anteriores al modelo de comisiones y en las gratuitas.
    feeConfig: {
      type: new mongoose.Schema(
        // source: 'default' | 'club' | 'event' (comisión especial, models/PlatformFeeOverride.js)
        { fixedCents: { type: Number }, percentBps: { type: Number }, source: { type: String } },
        { _id: false }
      ),
      default: null,
    },
    // Lo que Stripe cobró de verdad (webhook checkout.session.completed)
    amountTotalCents: { type: Number, default: null },
    discountCents:    { type: Number, default: null },

    /* -------- Reembolso (utils/orderRefund.js) -------- */
    stripeRefundId: { type: String, default: null }, // re_... (reembolso pedido desde el portal)
    refundedCents:  { type: Number, default: null }, // total devuelto al comprador (Stripe)
    refundedAt:     { type: Date,   default: null },
    // Efectos del reembolso (entradas, plazas, asistencia) ya aplicados: se
    // reclama de forma atómica para que la ruta y el webhook no los repitan.
    refundAppliedAt: { type: Date, default: null },
    // Reembolso en curso desde el portal: impide dos llamadas a Stripe a la vez
    // y distingue estos reembolsos de los hechos desde el Dashboard de Stripe.
    refundInProgressAt: { type: Date,   default: null },
    refundAttempts:     { type: Number, default: 0 },

    /* -------- Estados -------- */
    status: {
      type: String,
      // cancelled: reserva gratuita anulada por su dueño (plaza devuelta)
      enum: ['created', 'pending', 'paid', 'refunded', 'failed', 'expired', 'cancelled'],
      default: 'pending',
      index: true,
    },

    /* -------- Reserva gratuita (eventos free_limited) -------- */
    // Orden de importe 0 creada por POST /api/events/:id/reserve, sin Stripe.
    freeReservation: { type: Boolean, default: false },
    cancelledAt:     { type: Date, default: null },

    // Cuándo se contó la venta en el evento (ticketsSold). Se reclama de forma
    // atómica: si la emisión falla y se reintenta, la venta no se cuenta dos veces.
    stockCommittedAt: { type: Date, default: null },

    /* -------- Metadatos auxiliares -------- */
    emailSentAt:   { type: Date,   default: null },
    emailAttempts: { type: Number, default: 0 },
    emailError:    { type: String, default: null },
    emailLastTo:   { type: String, default: null },
    // Reintento automático del email de entradas si falla en el webhook
    // (utils/ticketEmailRetry.js): cuándo toca el siguiente y cuántos se han
    // hecho (máx. 3). Sin volver a emitir entradas.
    emailRetryAt:      { type: Date,   default: null, index: { sparse: true } },
    emailAutoRetries:  { type: Number, default: 0 },
    // Reenvío pedido por el comprador (POST /api/events/my-tickets/:orderId/resend-email)
    emailResentAt:     { type: Date,   default: null },
    emailResendCount:  { type: Number, default: 0 },

    /* -------- Reserva de stock -------- */
    reservedQty:       { type: Number,  default: 0 },
    reservationActive: { type: Boolean, default: false },
    // ¿Sumó de verdad la reserva a Event.ticketsReserved? Con aforo ilimitado
    // (capacity 0) reserveStock no suma nada; si luego el club pone aforo,
    // liberar esa orden restaría reservas de OTROS. Solo se resta si es true.
    // null (órdenes anteriores al campo) = como antes: se trata como true.
    // Las órdenes de tanda siempre suman (reserveTierStock).
    reservationCounted: { type: Boolean, default: null },
    expiresAt:         { type: Date,    default: null, index: true },
    // IP de quien inició la compra web (/direct, sin login): tope de entradas
    // reservadas a la vez por IP y evento.
    clientIp:          { type: String,  default: null },
    // Marca de emisión de tickets, para idempotencia del webhook
    ticketsIssuedAt:   { type: Date,    default: null },

    /* -------- Idioma (i18n) -------- */
    // Idioma del comprador al crear la orden (utils/userLanguage.orderLanguage):
    // email de entradas, PDF, reintentos y reenvío. Sin valor = español.
    language:     { type: String, enum: ['es', 'ca', 'en', 'fr'] },

    /* -------- Atribución (shares) -------- */
    refCode:      { type: String, default: null, index: true },
    refUserId:    { type: String, default: null, index: true },
    shareChannel: { type: String, default: null, index: true },

    /* -------- Lista de promotores (models/Promoter.js) -------- */
    // 'general' = compra o reserva normal (todas las órdenes existentes)
    channel:      { type: String, enum: ['general', 'list'], default: 'general' },
    promoterId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Promoter', default: null, index: true },
    promoterCode: { type: String, default: null }, // copia del código al apuntarse
    // Lista de PAGO (utils/guestList.js reserveListQuota): ¿tiene la orden
    // reservados sus cupos de lista (guestList.signedUp y GuestListCounter)?
    //   true  = reservados (al crear el checkout)
    //   false = liberados al caducar (utils/stock.js releaseOrderStock); si aun
    //           así se paga, el webhook los vuelve a sumar (restoreListQuotaIfReleased)
    //   null  = no aplica (órdenes normales y plazas de lista gratis)
    listQuotaHeld: { type: Boolean, default: null },
    // Checkout de lista de pago: URL y caducidad de su sesión de Stripe, para
    // RETOMARLA si el usuario vuelve a pulsar comprar (routes/payments.js)
    stripeSessionUrl:       { type: String, default: null },
    stripeSessionExpiresAt: { type: Date,   default: null },

    sessionMetadata:  { type: Object, default: {} },
    paymentMethod:    { type: String, default: null },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      transform: (_doc, ret) => {
        delete ret.__v;
        return ret;
      },
    },
  }
);

/* ------------------- Virtuales útiles ------------------- */
OrderSchema.virtual('totalTickets').get(function () {
  if (!Array.isArray(this.items)) return this.qty || 0;
  return this.items.reduce((acc, it) => acc + (it?.qty || 0), 0);
});

OrderSchema.virtual('grossCents').get(function () {
  return this.subtotalCents || 0;
});

/* ------------------- Índices compuestos ------------------ */
OrderSchema.index({ clubId: 1, createdAt: -1 });
OrderSchema.index({ eventId: 1, status: 1, createdAt: -1 });
// Reservas activas de un comprador en un evento (topes de /direct y /checkout)
OrderSchema.index({ eventId: 1, reservationActive: 1, clientIp: 1 });
OrderSchema.index({ eventId: 1, reservationActive: 1, userId: 1 });
// Una sola reserva gratuita ACTIVA por persona y evento (dos peticiones a la
// vez: la segunda choca aquí). Al cancelarla (status 'cancelled') deja de contar.
OrderSchema.index(
  { eventId: 1, userId: 1 },
  { unique: true, partialFilterExpression: { freeReservation: true, status: 'paid' } }
);
// Una sola plaza de lista de promotores ACTIVA por persona y evento (dos
// peticiones a la vez: la segunda choca aquí). Al darse de baja (status
// 'cancelled') deja de contar y puede volver a apuntarse.
OrderSchema.index(
  { eventId: 1, userId: 1 },
  {
    unique: true,
    name: 'eventId_1_userId_1_guest_list',
    partialFilterExpression: { channel: 'list', status: 'paid' },
  }
);
// Un solo checkout de lista de pago PENDIENTE por persona y evento (dos a la
// vez: el segundo choca aquí -> 409 list_checkout_pending). Al pagarse,
// caducar o fallar, reservationActive pasa a false y deja de contar.
OrderSchema.index(
  { eventId: 1, userId: 1 },
  {
    unique: true,
    name: 'eventId_1_userId_1_list_checkout',
    partialFilterExpression: { channel: 'list', reservationActive: true },
  }
);
OrderSchema.index({ clubId: 1, eventId: 1, status: 1, refUserId: 1, createdAt: -1 });

module.exports = mongoose.model('Order', OrderSchema);
