// routes/clubRoutes.js
const express = require('express');
const router = express.Router();
const Stripe = require('stripe');
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

const rateLimit = require('express-rate-limit');
const Club = require('../models/Club');
const Order = require('../models/Order');
const { anyAuthWithId } = require('../middlewares/authMiddleware');
const { applyRefundEffects } = require('../utils/orderRefund');
let User = null;
try { User = require('../models/User'); } catch (_){}
let EventModel = null;
try { EventModel = require('../models/Event'); } catch (_){}

const HEX24 = /^[a-fA-F0-9]{24}$/;

/* ======================= Helpers genéricos ======================= */
function asInt(v, def) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

function csvEscape(v) {
  if (v == null) return '';
  const s = String(v);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * CSV de pedidos. includeEmail: el email del comprador solo si se pide
 * (?includeEmail=1); por defecto la columna buyer_email va VACÍA (las columnas
 * no se mueven). El CSV nunca lleva teléfono.
 */
function ordersToCsv(orders = [], { includeEmail = false } = {}) {
  const headers = [
    'order_id','created_at','status',
    'club_id','event_id',
    'buyer_email',
    'item_name','qty','unit_amount_cents','currency','line_total_cents',
    // Lista de promotores: columnas añadidas AL FINAL (las anteriores no se mueven)
    'channel','promoter_code'
  ];
  const rows = [headers.join(',')];

  for (const o of orders) {
    const created = o.createdAt ? new Date(o.createdAt).toISOString() : '';
    const email = includeEmail ? o.email || '' : '';
    const clubId = o.clubId || '';
    const eventId = o.eventId || '';
    const status = o.status || '';
    const channel = o.channel || 'general';
    const promoterCode = o.promoterCode || '';

    if (Array.isArray(o.items) && o.items.length) {
      for (const it of o.items) {
        const name = it?.name || 'Entrada';
        const qty = asInt(it?.qty, 1);
        const unit = asInt(it?.unitAmount, 0);
        const curr = (it?.currency || 'eur').toLowerCase();
        const lineTotal = qty * unit;

        rows.push([
          csvEscape(o._id),
          csvEscape(created),
          csvEscape(status),
          csvEscape(clubId),
          csvEscape(eventId),
          csvEscape(email),
          csvEscape(name),
          csvEscape(qty),
          csvEscape(unit),
          csvEscape(curr),
          csvEscape(lineTotal),
          csvEscape(channel),
          csvEscape(promoterCode),
        ].join(','));
      }
    } else {
      rows.push([
        csvEscape(o._id),
        csvEscape(created),
        csvEscape(status),
        csvEscape(clubId),
        csvEscape(eventId),
        csvEscape(email),
        '', '', '', '', '',
        csvEscape(channel),
        csvEscape(promoterCode),
      ].join(','));
    }
  }
  return rows.join('\n');
}

/* ======================= Auth mínima JWT ======================== */
function authenticateToken(req, res, next) {
  const hdr = req.header('Authorization') || '';
  const token = hdr.startsWith('Bearer ') ? hdr.slice(7) : null;
  if (!token) return res.status(401).json({ message: 'No autorizado' });
  try {
    const jwt = require('jsonwebtoken');
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    req.user = decoded; // { id, role }
    next();
  } catch (e) {
    return res.status(403).json({ message: 'Token no válido' });
  }
}

/**
 * Acceso a un club concreto (:id = _id del Club): SOLO su dueño o un manager.
 * Mismo criterio que el reembolso (canManageOrderClub): ids verificados, y email
 * solo para cuentas con role 'club' (ver getCallerAccess).
 * Antes este middleware no comprobaba nada: cualquiera podía sacar el enlace al
 * panel de Stripe del club, darle de alta su cuenta, regenerar la clave del
 * escáner o descargar las órdenes con los emails de los compradores.
 */
async function checkClubOwnerOrManager(req, res, next) {
  try {
    const clubId = String(req.params.id || '');
    if (!HEX24.test(clubId)) return res.status(404).json({ error: 'club_not_found' });

    const club = await Club.findById(clubId).lean();
    if (!club) return res.status(404).json({ error: 'club_not_found' });

    const access = await getCallerAccess(req);
    if (!clubHasPerson(club, access)) {
      console.warn('[clubs] acceso DENEGADO', {
        by: req.user?.id || null,
        clubId,
        route: `${req.method} ${req.baseUrl}${req.route?.path || ''}`,
        ip: req.ip,
      });
      return res.status(403).json({ error: 'forbidden', message: 'No tienes permiso sobre este club' });
    }

    req.club = club;
    next();
  } catch (e) {
    console.error('auth club error:', e);
    res.status(500).json({ error: 'auth_error' });
  }
}

// Autenticación (JWT del portal o Firebase) + comprobación de dueño/manager
const requireClubOwnerOrManager = [anyAuthWithId, checkClubOwnerOrManager];

/* ======================= RUTAS BASE ======================= */
/**
 * GET /api/clubs/mine
 */
router.get('/mine', authenticateToken, async (req, res) => {
  try {
    const criteria = [];
    let email = null;
    let firebaseUid = null;

    if (User && req.user?.id) {
      try {
        const u = await User.findById(req.user.id)
          .select('email firebaseUid')
          .lean();
        email = (u?.email || '').toLowerCase().trim() || null;
        firebaseUid = (u?.firebaseUid || '').trim() || null;
      } catch (_) {}
    }
    const userId = req.user?.id?.toString() || null;

    const ids = [userId, firebaseUid].filter(Boolean);
    for (const value of ids) {
      criteria.push({ ownerUserId: value });
      criteria.push({ managers: value });
    }
    // El email del Club se guarda tal cual se escribió: comparación sin
    // distinguir mayúsculas (regex anclada; mismos índices de siempre)
    if (email) {
      const rx = new RegExp(`^\\s*${email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
      criteria.push({ ownerUserId: rx });
      criteria.push({ managers: rx });
    }

    if (!criteria.length) return res.json([]);

    const clubs = await Club.find({ $or: criteria }).sort({ createdAt: -1 }).lean();
    return res.json(clubs);
  } catch (e) {
    console.error('GET /api/clubs/mine error:', e);
    return res.status(500).json({ message: 'Error al obtener tus clubs' });
  }
});

/**
 * GET /api/clubs
 */
// Pública y sin sesión: SOLO datos públicos del club. Antes devolvía los
// documentos enteros (email del dueño y managers, cuenta de Stripe y la clave
// del escáner de la puerta) y permitía buscar clubs por email. Los datos
// completos del propio club están en GET /api/clubs/mine (con sesión).
const PUBLIC_CLUB_FIELDS = '_id name slug status createdAt';
router.get('/', async (req, res) => {
  try {
    const { ownerUserId, email, manager, slug, id } = req.query || {};

    // Buscar por email / dueño / manager ya no se permite aquí (enumeración de
    // cuentas): para "mi club", GET /api/clubs/mine.
    if (ownerUserId || email || manager) return res.json([]);

    const q = {};
    if (id) {
      if (!HEX24.test(String(id))) return res.json([]);
      q._id = id;
    }
    if (slug) q.slug = String(slug);

    const clubs = await Club.find(q).select(PUBLIC_CLUB_FIELDS).sort({ createdAt: -1 }).lean();
    return res.json(clubs);
  } catch (e) {
    console.error('GET /api/clubs error:', e);
    return res.status(500).json({ message: 'Error al listar clubs' });
  }
});

/* ======================= Reporting ======================= */
const { eventBelongsToClub } = require('../utils/clubEvents');

/**
 * ?eventId= opcional: debe ser un ObjectId de un evento de ESTE club (mismo
 * criterio que el check-in). -> { eventId } | { eventId: null } | { error } (404)
 */
async function eventIdFromQuery(req) {
  const raw = req.query.eventId;
  if (raw === undefined || raw === '') return { eventId: null };
  const eventId = String(raw);
  if (!HEX24.test(eventId) || !EventModel) return { error: true };
  const ev = await EventModel.findById(eventId).select('_id club clubId createdBy').lean();
  if (!ev || !(await eventBelongsToClub(ev, req.club))) return { error: true };
  return { eventId };
}
const EVENT_NOT_FOUND = { error: 'event_not_found', message: 'Evento no encontrado en este club' };

router.get('/:id/orders', requireClubOwnerOrManager, async (req, res) => {
  try {
    const clubId = req.params.id;
    const { from, to, status } = req.query;

    const q = { clubId };
    if (status) q.status = status;
    // Solo los pedidos de un evento del club (opcional)
    const ev = await eventIdFromQuery(req);
    if (ev.error) return res.status(404).json(EVENT_NOT_FOUND);
    if (ev.eventId) q.eventId = ev.eventId;

    if (from || to) {
      q.createdAt = {};
      if (from) q.createdAt.$gte = new Date(`${from}T00:00:00.000Z`);
      if (to)   q.createdAt.$lte = new Date(`${to}T23:59:59.999Z`);
    }

    const orders = await Order.find(q).sort({ createdAt: -1 }).lean();

    let totalCents = 0;
    let totalTickets = 0;
    for (const o of orders) {
      for (const it of (o.items || [])) {
        totalCents += (it.unitAmount || 0) * (it.qty || 0);
        totalTickets += (it.qty || 0);
      }
    }

    // channel/promoterCode también en órdenes anteriores a la lista de promotores
    const rows = orders.map((o) => ({ ...o, channel: o.channel || 'general', promoterCode: o.promoterCode || null }));
    res.json({ count: orders.length, totalCents, totalTickets, orders: rows });
  } catch (e) {
    console.error('GET /clubs/:id/orders error:', e);
    res.status(500).json({ error: 'server_error' });
  }
});

router.get('/:id/orders.csv', requireClubOwnerOrManager, async (req, res) => {
  try {
    const clubId = req.params.id;
    const { from, to, status } = req.query;

    const q = { clubId };
    if (status) q.status = status;
    // Solo los pedidos de un evento del club (opcional)
    const ev = await eventIdFromQuery(req);
    if (ev.error) return res.status(404).json(EVENT_NOT_FOUND);
    if (ev.eventId) q.eventId = ev.eventId;

    if (from || to) {
      q.createdAt = {};
      if (from) q.createdAt.$gte = new Date(`${from}T00:00:00.000Z`);
      if (to)   q.createdAt.$lte = new Date(`${to}T23:59:59.999Z`);
    }

    const orders = await Order.find(q).sort({ createdAt: -1 }).lean();
    // Email del comprador solo con ?includeEmail=1 (por defecto, sin email ni teléfono)
    const includeEmail = ['1', 'true'].includes(String(req.query.includeEmail || '').toLowerCase());
    const csv = ordersToCsv(orders, { includeEmail });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="orders_${clubId}.csv"`);
    res.send(csv);
  } catch (e) {
    console.error('GET /clubs/:id/orders.csv error:', e);
    res.status(500).send('server_error');
  }
});

/* =================== Check-ins por evento y portero =================== */
const DAY_RX = /^\d{4}-\d{2}-\d{2}$/;

/**
 * GET /api/clubs/:id/checkins/summary?from=YYYY-MM-DD&to=YYYY-MM-DD
 * -> { total, byEvent: [{ eventId, title, checkins, byStaff: [{ name, type, checkins }] }] }
 * Entradas y apuntados de lista escaneados con éxito (CheckInLog result 'ok'; una
 * entrada solo puede tener uno) en este club. byStaff por scannedBy: nombre del
 * portero o de la sesión del club; type 'key' (clave del escáner) sin nombre;
 * los registros anteriores a scannedBy van con name y type null.
 * Una sola agregación (con $lookup del título), sin N+1.
 */
router.get('/:id/checkins/summary', requireClubOwnerOrManager, async (req, res) => {
  try {
    const { from, to } = req.query;
    if ((from && !DAY_RX.test(String(from))) || (to && !DAY_RX.test(String(to)))) {
      return res.status(400).json({ error: 'invalid_date', message: 'from/to con formato YYYY-MM-DD' });
    }
    const match = { clubId: String(req.club._id), result: 'ok' };
    if (from || to) {
      match.ts = {};
      if (from) match.ts.$gte = new Date(`${from}T00:00:00.000Z`);
      if (to) match.ts.$lte = new Date(`${to}T23:59:59.999Z`);
    }
    const CheckInLog = require('../models/CheckInLog');
    const rows = await CheckInLog.aggregate([
      { $match: match },
      {
        $group: {
          _id: { eventId: '$eventId', name: { $ifNull: ['$scannedBy.name', null] }, type: { $ifNull: ['$scannedBy.type', null] } },
          checkins: { $sum: 1 },
        },
      },
      { $sort: { checkins: -1 } },
      {
        $group: {
          _id: '$_id.eventId',
          checkins: { $sum: '$checkins' },
          byStaff: { $push: { name: '$_id.name', type: '$_id.type', checkins: '$checkins' } },
        },
      },
      // Título: eventId (String en CheckInLog) -> ObjectId para usar el índice _id de events
      { $addFields: { eventOid: { $convert: { input: '$_id', to: 'objectId', onError: null, onNull: null } } } },
      { $lookup: { from: 'events', localField: 'eventOid', foreignField: '_id', as: 'ev' } },
      { $project: { checkins: 1, byStaff: 1, title: { $ifNull: [{ $arrayElemAt: ['$ev.title', 0] }, ''] } } },
      { $sort: { checkins: -1 } },
    ]);
    const byEvent = rows.map((r) => ({
      eventId: r._id,
      title: r.title || '',
      checkins: r.checkins,
      byStaff: r.byStaff,
    }));
    return res.json({ total: byEvent.reduce((n, e) => n + e.checkins, 0), byEvent });
  } catch (e) {
    console.error('GET /clubs/:id/checkins/summary error:', e?.message || e);
    return res.status(500).json({ error: 'server_error' });
  }
});

/* =================== Fotos pendientes de moderar =================== */
/**
 * GET /api/clubs/:id/photos/pending-count -> { pending, byEvent: [{ eventId, pending }] }
 * Fotos con status 'pending' de los eventos del club (mismo criterio que el
 * check-in), sin contar las ocultadas por moderación. Una agregación.
 */
router.get('/:id/photos/pending-count', requireClubOwnerOrManager, async (req, res) => {
  try {
    if (!EventModel) return res.json({ pending: 0, byEvent: [] });
    const { clubEventsFilter } = require('../utils/clubEvents');
    const filter = await clubEventsFilter(req.club);
    const isPending = { $and: [{ $eq: ['$$p.status', 'pending'] }, { $not: [{ $ifNull: ['$$p.hiddenAt', false] }] }] };
    const rows = await EventModel.aggregate([
      { $match: { $and: [filter, { 'photos.status': 'pending' }] } },
      { $project: { pending: { $size: { $filter: { input: '$photos', as: 'p', cond: isPending } } } } },
      { $match: { pending: { $gt: 0 } } },
      { $sort: { pending: -1 } },
    ]);
    const byEvent = rows.map((r) => ({ eventId: String(r._id), pending: r.pending }));
    return res.json({ pending: byEvent.reduce((n, e) => n + e.pending, 0), byEvent });
  } catch (e) {
    console.error('GET /clubs/:id/photos/pending-count error:', e?.message || e);
    return res.status(500).json({ error: 'server_error' });
  }
});

/* =================== Reembolso =================== */

/**
 * Quién llama, para decidir acceso a un club:
 *  - ids: _id de Mongo y uid de Firebase (verificados por el middleware de auth).
 *  - email: SOLO si la cuenta tiene role 'club' (se lee de la BD, no del token).
 *    Los clubs se dan de alta con ownerUserId = email (registrationRoutes), así
 *    que sin el email los dueños reales se quedarían fuera. Pero cualquier
 *    usuario puede cambiarse el email sin verificar (PUT /api/auth/update), y el
 *    rol 'club' solo se obtiene completando el alta verificada: por eso el email
 *    solo cuenta para cuentas de club.
 */
async function getCallerAccess(req) {
  const ids = new Set([req.user?.id, req.userId, req.firebaseUser?.uid].filter(Boolean).map(String));
  let email = null;
  if (User && ids.size) {
    const or = [];
    const mongoIds = [...ids].filter((v) => HEX24.test(v));
    if (mongoIds.length) or.push({ _id: { $in: mongoIds } });
    or.push({ firebaseUid: { $in: [...ids] } });
    const me = await User.findOne({ $or: or }).select('_id firebaseUid email role').lean();
    if (me?._id) ids.add(String(me._id));
    if (me?.firebaseUid) ids.add(String(me.firebaseUid));
    if (me?.role === 'club' && typeof me.email === 'string' && me.email.trim()) {
      email = me.email.trim().toLowerCase();
    }
  }
  return { ids, email };
}

/** ¿Es quien llama el dueño o un manager del club? (por id, o por email si es cuenta de club) */
function clubHasPerson(club, access) {
  return [club?.ownerUserId, ...((club && club.managers) || [])]
    .filter(Boolean)
    .map(String)
    .some((p) => access.ids.has(p) || (access.email && p.trim().toLowerCase() === access.email));
}

/**
 * ¿Puede quien llama gestionar el club de esta orden? Dueño o manager del
 * Club, o la propia cuenta del club (el portal usa su _id de usuario como club).
 * Order.clubId puede ser el _id del Club o el del usuario-club, según el flujo
 * de compra; si no basta, se mira el club del evento.
 */
async function canManageOrderClub(req, order) {
  const access = await getCallerAccess(req);
  const ids = access.ids;
  if (!ids.size) return false;

  const orderClubId = String(order.clubId || '');
  if (orderClubId) {
    if (ids.has(orderClubId)) return true; // cuenta del propio club
    if (HEX24.test(orderClubId)) {
      const club = await Club.findById(orderClubId).select('ownerUserId managers').lean();
      if (club) return clubHasPerson(club, access);
    }
  }

  // Sin club identificable en la orden: el club del evento
  if (EventModel && HEX24.test(String(order.eventId || ''))) {
    const ev = await EventModel.findById(order.eventId).select('createdBy club clubId').lean();
    if (ev?.createdBy && ids.has(String(ev.createdBy))) return true;
    const clubRef = ev?.club || (HEX24.test(String(ev?.clubId || '')) ? ev.clubId : null);
    if (clubRef) {
      const club = await Club.findById(clubRef).select('ownerUserId managers').lean();
      if (club) return clubHasPerson(club, access);
    }
  }
  return false;
}

// 30 reembolsos cada 15 min por usuario (va DESPUÉS de la autenticación)
const refundLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  // Va después de anyAuthWithId: req.user.id siempre existe
  keyGenerator: (req) => `refund:${req.user.id}`,
  handler: (_req, res) =>
    res.status(429).json({ error: 'rate_limited', message: 'Demasiados reembolsos seguidos, espera unos minutos' }),
});

// Un reembolso del portal "en curso" caduca a los 2 min (por si el proceso muere a medias)
const REFUND_LOCK_MS = 2 * 60 * 1000;

// Error de Stripe al reembolsar → respuesta clara en español para el portal.
// Nunca se ha marcado nada como reembolsado cuando se llega aquí.
function refundErrorResponse(err) {
  const code = err?.code || err?.raw?.code || null;
  const type = err?.type || err?.rawType || null;
  const msg = String(err?.message || '');
  const out = (status, error, message) => ({ status, body: { error, message, stripeCode: code } });

  if (code === 'charge_already_refunded') {
    return out(409, 'already_refunded', 'Este pago ya estaba reembolsado en Stripe. Recarga en unos segundos para ver el estado actualizado.');
  }
  if (code === 'balance_insufficient' || code === 'insufficient_funds' || /insufficient/i.test(msg)) {
    return out(409, 'insufficient_balance', 'No hay saldo suficiente en la cuenta de Stripe del club para devolver el importe. Cuando entre saldo (nuevas ventas) o se añada desde Stripe, vuelve a intentarlo.');
  }
  if (code === 'charge_disputed') {
    return out(409, 'charge_disputed', 'El comprador ha abierto una disputa (contracargo) con su banco: no se puede reembolsar mientras dure. Se resuelve desde Stripe.');
  }
  if (code === 'payment_intent_unexpected_state' || code === 'charge_not_refundable' || code === 'refund_failed' || code === 'refund_canceled') {
    return out(409, 'payment_not_refundable', 'Stripe no permite reembolsar este pago en su estado actual. Revísalo en el panel de Stripe.');
  }
  if (code === 'resource_missing') {
    return out(409, 'payment_not_found', 'Stripe no encuentra el pago de esta orden. Contacta con soporte de NightVibe.');
  }
  if (type === 'StripeIdempotencyError' || type === 'idempotency_error' || code === 'idempotency_key_in_use') {
    return out(409, 'refund_in_progress', 'Ya hay un reembolso en curso para esta orden. Espera unos segundos y recarga.');
  }
  if (type === 'StripeRateLimitError' || type === 'StripeConnectionError' || type === 'StripeAPIError' || code === 'rate_limit') {
    return out(503, 'stripe_unavailable', 'Stripe no responde ahora mismo. No se ha reembolsado nada: inténtalo de nuevo en unos minutos.');
  }
  return out(502, 'refund_failed', 'Stripe ha rechazado el reembolso y no se ha devuelto nada. Inténtalo de nuevo o contacta con soporte de NightVibe.');
}

// POST /api/clubs/orders/:orderId/refund — solo el dueño/manager del club de la orden
router.post('/orders/:orderId/refund', anyAuthWithId, refundLimiter, async (req, res) => {
  const orderId = String(req.params.orderId || '');
  try {
    if (!HEX24.test(orderId)) return res.status(404).json({ error: 'order_not_found' });

    const order = await Order.findById(orderId);
    if (!order) return res.status(404).json({ error: 'order_not_found' });

    if (!(await canManageOrderClub(req, order))) {
      console.warn('[refund] DENEGADO', { by: req.user?.id || null, orderId, clubId: order.clubId || null, ip: req.ip });
      return res.status(403).json({ error: 'forbidden', message: 'No puedes reembolsar órdenes de este club' });
    }

    // Plaza de lista de promotores gratuita: no hay pago (la baja es desde la app)
    if (order.channel === 'list' && Number(order.amountEUR || 0) === 0) {
      return res.status(400).json({
        error: 'guest_list_not_refundable',
        message: 'Es una plaza de lista gratuita: no hay pago que reembolsar',
      });
    }

    if (order.status !== 'paid') {
      return res.status(409).json({ error: 'not_refundable', status: order.status });
    }
    // Reserva gratuita: no hay nada que devolver por Stripe (se cancela desde la app)
    if (order.freeReservation) {
      return res.status(409).json({ error: 'free_reservation', message: 'Es una reserva gratuita: no hay pago que reembolsar' });
    }
    if (!order.paymentIntentId) {
      return res.status(400).json({ error: 'missing_payment_intent' });
    }

    // Un solo reembolso en curso por orden (dos clics a la vez, o dos managers):
    // el segundo recibe 409. Si el proceso muere a medias, el bloqueo caduca.
    const lockedAt = new Date();
    const locked = await Order.findOneAndUpdate(
      {
        _id: order._id,
        status: 'paid',
        $or: [
          { refundInProgressAt: null },
          { refundInProgressAt: { $lt: new Date(lockedAt.getTime() - REFUND_LOCK_MS) } },
        ],
      },
      { $set: { refundInProgressAt: lockedAt }, $inc: { refundAttempts: 1 } },
      { new: true }
    ).lean();
    if (!locked) {
      const fresh = await Order.findById(order._id).select('status').lean();
      if (fresh && fresh.status !== 'paid') {
        return res.status(409).json({ error: 'not_refundable', status: fresh.status });
      }
      return res.status(409).json({
        error: 'refund_in_progress',
        message: 'Ya hay un reembolso en curso para esta orden. Espera unos segundos y recarga.',
      });
    }

    // Reembolso TOTAL: el club devuelve el precio de las entradas (reverse_transfer)
    // y NightVibe su comisión (refund_application_fee). El comprador recupera todo.
    // idempotencyKey por intento: dentro de un intento, un reintento de red no
    // duplica el reembolso; un intento nuevo (tras un error, p. ej. saldo
    // insuficiente) no recibe la respuesta de error guardada por Stripe 24 h.
    let refund;
    try {
      refund = await stripe.refunds.create(
        {
          payment_intent: order.paymentIntentId,
          reverse_transfer: true,
          refund_application_fee: true,
        },
        { idempotencyKey: `refund_order_${order._id}_${locked.refundAttempts}` }
      );
      if (refund && (refund.status === 'failed' || refund.status === 'canceled')) {
        const err = new Error(`refund ${refund.status}`);
        err.code = `refund_${refund.status}`;
        throw err;
      }
    } catch (stripeErr) {
      // Nada se marca como reembolsado: se suelta el bloqueo y se explica el motivo
      await Order.updateOne(
        { _id: order._id, refundInProgressAt: lockedAt },
        { $set: { refundInProgressAt: null } }
      ).catch(() => {});
      const mapped = refundErrorResponse(stripeErr);
      console.error('[refund] Stripe NO ha hecho el reembolso', {
        by: req.user?.id || null,
        orderId: String(order._id),
        paymentIntentId: order.paymentIntentId,
        stripeType: stripeErr?.type || null,
        stripeCode: stripeErr?.code || stripeErr?.raw?.code || null,
        stripeMessage: stripeErr?.message || null,
        answered: mapped.body.error,
      });
      return res.status(mapped.status).json(mapped.body);
    }

    // Condicionado a 'paid': si el webhook charge.refunded llegó antes, ya la marcó él
    const now = new Date();
    const refundedCents = Number.isFinite(refund?.amount) ? refund.amount : null;
    const marked = await Order.updateOne(
      { _id: order._id, status: 'paid' },
      {
        $set: {
          status: 'refunded',
          stripeRefundId: refund?.id || null,
          refundedCents,
          refundedAt: now,
          refundInProgressAt: null,
        },
      }
    );
    const firstToMark = (marked.n ?? marked.matchedCount) === 1;
    if (!firstToMark) {
      await Order.updateOne(
        { _id: order._id, stripeRefundId: null },
        { $set: { stripeRefundId: refund?.id || null } }
      ).catch(() => {});
      await Order.updateOne(
        { _id: order._id, refundInProgressAt: lockedAt },
        { $set: { refundInProgressAt: null } }
      ).catch(() => {});
    }

    // Entradas anuladas, plazas devueltas, asistencia... (una sola vez, aunque
    // el webhook también lo intente)
    try {
      await applyRefundEffects(order._id, { source: 'portal' });
    } catch (effErr) {
      console.error('[refund] ⚠️ reembolso hecho pero fallaron sus efectos, revisar a mano', {
        orderId: String(order._id),
        error: effErr?.message || effErr,
      });
    }

    if (!firstToMark) {
      return res.json({ ok: true, refund, duplicate: true });
    }

    console.warn('[refund] REEMBOLSO', {
      by: req.user?.id || null,
      orderId: String(order._id),
      clubId: order.clubId || null,
      eventId: order.eventId || null,
      amountEUR: order.amountEUR ?? null,
      refundedCents,
      paymentIntentId: order.paymentIntentId,
      refundId: refund?.id || null,
      ip: req.ip,
    });

    res.json({ ok: true, refund });
  } catch (e) {
    console.error('POST /orders/:id/refund error:', { orderId, by: req.user?.id || null, error: e?.message || e });
    res.status(500).json({ error: 'refund_error', message: e?.message || 'refund_failed' });
  }
});

/* ============ Stripe Connect onboarding ============ */
router.post('/:id/stripe/onboarding', requireClubOwnerOrManager, async (req, res) => {
  try {
    const club = await Club.findById(req.params.id);
    if (!club) return res.status(404).json({ error: 'club_not_found' });

    if (!club.stripeAccountId) {
      const account = await stripe.accounts.create({
        type: 'express',
        business_type: 'company',
        capabilities: {
          card_payments: { requested: true },
          transfers:     { requested: true },
        },
        metadata: { clubId: String(club._id), clubName: club.name },
      });
      club.stripeAccountId = account.id;
      await club.save();
    }

    const portalBase = (process.env.CLUBS_PORTAL_URL || process.env.FRONTEND_URL || 'https://clubs.nightvibe.life').replace(/\/+$/, '');
    const accountLink = await stripe.accountLinks.create({
      account: club.stripeAccountId,
      refresh_url: `${portalBase}/dashboard?club=${club._id}&onboarding=refresh`,
      return_url:  `${portalBase}/dashboard?club=${club._id}&onboarding=return`,
      type: 'account_onboarding',
    });

    res.json({ url: accountLink.url, accountId: club.stripeAccountId });
  } catch (e) {
    console.error('POST /clubs/:id/stripe/onboarding error:', e);
    const code = e?.raw?.code || e?.code || 'onboarding_error';
    const msg  = e?.raw?.message || e?.message || 'onboarding_failed';
    res.status(500).json({ error: code, message: msg });
  }
});

/* === NUEVO: Login Link al Dashboard de Stripe (Express) === */
router.post('/:id/stripe/login-link', requireClubOwnerOrManager, async (req, res) => {
  try {
    const club = await Club.findById(req.params.id);
    if (!club) return res.status(404).json({ error: 'club_not_found' });

    const portalBase = (process.env.CLUBS_PORTAL_URL || process.env.FRONTEND_URL || 'https://clubs.nightvibe.life').replace(/\/+$/, '');

    // 1) Si no hay cuenta conectada, la creamos (Express) y devolvemos onboarding
    if (!club.stripeAccountId) {
      const account = await stripe.accounts.create({
        type: 'express',
        business_type: 'company',
        capabilities: {
          card_payments: { requested: true },
          transfers:     { requested: true },
        },
        metadata: { clubId: String(club._id), clubName: club.name },
      });
      club.stripeAccountId = account.id;
      await club.save();

      const link = await stripe.accountLinks.create({
        account: account.id,
        refresh_url: `${portalBase}/dashboard?club=${club._id}&onboarding=refresh`,
        return_url:  `${portalBase}/dashboard?club=${club._id}&onboarding=return`,
        type: 'account_onboarding',
      });
      return res.json({ status: 'onboarding', url: link.url, accountId: account.id });
    }

    // 2) Hay cuenta: comprobamos estado
    const acc = await stripe.accounts.retrieve(club.stripeAccountId);

    if (acc.type === 'standard') {
      // Standard no soporta login link; deben entrar por stripe.com
      return res.status(400).json({
        error: 'standard_account',
        message: 'La cuenta es Standard. Accede desde stripe.com con tu usuario y contraseña.',
      });
    }

    if (!acc.details_submitted || !acc.charges_enabled || !acc.payouts_enabled) {
      // Falta completar datos: enviamos de nuevo al onboarding
      const link = await stripe.accountLinks.create({
        account: club.stripeAccountId,
        refresh_url: `${portalBase}/dashboard?club=${club._id}&onboarding=refresh`,
        return_url:  `${portalBase}/dashboard?club=${club._id}&onboarding=return`,
        type: 'account_onboarding',
      });
      return res.json({ status: 'onboarding', url: link.url, accountId: club.stripeAccountId });
    }

    // 3) Todo ok: devolvemos login link del Dashboard
    const login = await stripe.accounts.createLoginLink(club.stripeAccountId, {
      redirect_url: `${portalBase}/dashboard?club=${club._id}&from=stripe`,
    });
    return res.json({ status: 'dashboard', url: login.url, accountId: club.stripeAccountId });
  } catch (e) {
    console.error('POST /clubs/:id/stripe/login-link error:', e);
    const code = e?.raw?.code || e?.code || 'login_link_error';
    const msg  = e?.raw?.message || e?.message || 'failed';
    return res.status(500).json({ error: code, message: msg });
  }
});

/* === Estado Stripe para diagnóstico === */
router.get('/:id/stripe/status', requireClubOwnerOrManager, async (req, res) => {
  try {
    const club = await Club.findById(req.params.id).lean();
    if (!club) return res.status(404).json({ error: 'club_not_found' });

    if (!club.stripeAccountId) {
      return res.json({
        connected: false,
        reason: 'no_account',
        accountId: null,
      });
    }

    const acc = await stripe.accounts.retrieve(club.stripeAccountId);
    return res.json({
      connected: true,
      accountId: acc.id,
      type: acc.type,
      details_submitted: !!acc.details_submitted,
      charges_enabled: !!acc.charges_enabled,
      payouts_enabled: !!acc.payouts_enabled,
      capabilities: acc.capabilities || {},
    });
  } catch (e) {
    console.error('GET /clubs/:id/stripe/status error:', e);
    const code = e?.raw?.code || e?.code || 'status_error';
    const msg  = e?.raw?.message || e?.message || 'failed';
    res.status(500).json({ error: code, message: msg });
  }
});

/* ======== Resumen de Stripe para el dashboard ======== */
router.get('/:id/stripe/summary', requireClubOwnerOrManager, async (req, res) => {
  try {
    const club = await Club.findById(req.params.id).lean();
    if (!club) return res.status(404).json({ error: 'club_not_found' });
    if (!club.stripeAccountId) {
      return res.json({ connected: false, totals: null });
    }

    const days = Math.max(1, parseInt(req.query.days || '30', 10));
    const since = Math.floor((Date.now() - days * 24 * 60 * 60 * 1000) / 1000);

    const txns = await stripe.balanceTransactions.list(
      { limit: 100, created: { gte: since }, type: 'charge' },
      { stripeAccount: club.stripeAccountId }
    );

    let gross = 0, fees = 0, net = 0, count = 0;
    for (const t of txns.data) {
      gross += t.amount || 0;
      fees  += Math.abs(t.fee || 0);
      net   += t.net || 0;
      count++;
    }

    res.json({
      connected: true,
      days,
      currency: (txns.data[0]?.currency || 'eur').toLowerCase(),
      totals: { gross, fees, net, count }
    });
  } catch (e) {
    console.error('GET /clubs/:id/stripe/summary error:', e);
    res.status(500).json({ error: 'summary_error', message: e?.message || 'failed' });
  }
});

/* ============ Scanner key: regenerar ============ */
router.post('/:id/scanner-key/regenerate', requireClubOwnerOrManager, async (req, res) => {
  try {
    const club = await Club.findById(req.params.id);
    if (!club) return res.status(404).json({ error: 'club_not_found' });

    if (!club.regenerateScannerApiKey) {
      club.scannerApiKey = require('crypto').randomBytes(32).toString('base64url');
      await club.save();
      return res.json({ ok: true, scannerApiKey: club.scannerApiKey });
    }

    const key = await club.regenerateScannerApiKey();
    res.json({ ok: true, scannerApiKey: key });
  } catch (e) {
    console.error('POST /clubs/:id/scanner-key/regenerate error:', e);
    res.status(500).json({ error: 'scanner_key_error', message: e?.message || 'regenerate_failed' });
  }
});

/**
 * Control de acceso para rutas de un club cuyo id llega en `req.params[param]`
 * como _id del documento Club O como _id del usuario con rol club (el portal
 * manda uno u otro según la pantalla). Ambos se resuelven al mismo club y se
 * exige que quien consulta sea su dueño o manager (mismo criterio que
 * requireClubOwnerOrManager). Si no: 403. Id que no es ni lo uno ni lo otro: 404.
 * Uso: router.get('/club/:clubId/...', ...requireClubAccessByParam('clubId'), handler)
 */
function requireClubAccessByParam(param = 'id') {
  const check = async (req, res, next) => {
    try {
      const raw = String(req.params[param] || '');
      if (!HEX24.test(raw)) return res.status(404).json({ error: 'club_not_found' });
      const access = await getCallerAccess(req);

      // a) _id del documento Club
      const club = await Club.findById(raw).lean();
      if (club) {
        if (clubHasPerson(club, access)) return next();
        console.warn('[clubs] acceso DENEGADO', { by: req.user?.id || null, clubId: raw, path: req.originalUrl, ip: req.ip });
        return res.status(403).json({ error: 'forbidden', message: 'No tienes permiso sobre este club' });
      }

      // b) _id del usuario con rol club
      const owner = User ? await User.findById(raw).select('_id firebaseUid email role').lean() : null;
      if (!owner || owner.role !== 'club') return res.status(404).json({ error: 'club_not_found' });
      if (access.ids.has(String(owner._id))) return next(); // su propia cuenta de club

      // Clubs de esa cuenta: por _id, uid o email (el email se guarda tal cual
      // se registró: comparación sin distinguir mayúsculas)
      const keys = [String(owner._id), owner.firebaseUid].filter(Boolean);
      const or = [{ ownerUserId: { $in: keys } }, { managers: { $in: keys } }];
      const ownerEmail = owner.email && owner.email.trim();
      if (ownerEmail) {
        const rx = new RegExp(`^${ownerEmail.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
        or.push({ ownerUserId: rx }, { managers: rx });
      }
      const clubs = await Club.find({ $or: or }).lean();
      if (clubs.some((c) => clubHasPerson(c, access))) return next();

      console.warn('[clubs] acceso DENEGADO', { by: req.user?.id || null, clubUserId: raw, path: req.originalUrl, ip: req.ip });
      return res.status(403).json({ error: 'forbidden', message: 'No tienes permiso sobre este club' });
    } catch (err) {
      console.error('[clubs] error comprobando acceso:', err?.message || err);
      return res.status(500).json({ error: 'server_error' });
    }
  };
  return [anyAuthWithId, check].flat();
}

module.exports = router;
module.exports.requireClubAccessByParam = requireClubAccessByParam;
module.exports.requireClubOwnerOrManager = requireClubOwnerOrManager; // equipo de puerta (doorStaffRoutes)
module.exports.getCallerAccess = getCallerAccess; // check-in con sesión del club (utils/clubSession)
module.exports.clubHasPerson = clubHasPerson;
