// routes/publicPromoterRoutes.js
// Página pública del promotor: nightvibe.life/p/<publicSlug>. Montado en
// /api/public (index.js).
//   GET /api/public/promoters/:slug   (PÚBLICO, sin autenticación)
// Solo enseña: el promotor (nombre y código), su club y los eventos con lista
// abierta en los que está habilitado (gratis o de precio reducido; el modo y el
// precio van en guestList de cada evento). NO da plazas: apuntarse sigue siendo
// POST /api/events/:id/guest-list (gratis) o /api/payments/checkout con
// listPromoterCode (de pago), con sesión y con el code.
// Nunca devuelve teléfono, notas ni modalidad de pago del promotor.
const express = require('express');
const rateLimit = require('express-rate-limit');

const Event = require('../models/Event');
const User = require('../models/User');
const Club = require('../models/Club');
const Promoter = require('../models/Promoter');
const GuestListCounter = require('../models/GuestListCounter');
const { publicDisplayName } = require('../utils/publicName');
const { normalizeSlug } = require('../utils/promoterSlug');
const { eventEnded, exceptionFor, promoterCapacity, MIN_LIST_PRICE_CENTS } = require('../utils/guestList');
const eventRoutes = require('./eventRoutes');

const router = express.Router();

const MAX_EVENTS = 10;
const EVENT_DEFAULT_DURATION_MS = 12 * 60 * 60 * 1000;

const limiter = rateLimit({
  windowMs: 60 * 1000,
  limit: Number(process.env.PUBLIC_PROMOTER_RATE_LIMIT_IP) || 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `pubpromoter:${rateLimit.ipKeyGenerator ? rateLimit.ipKeyGenerator(req.ip) : req.ip}`,
  handler: (_req, res) =>
    res.status(429).json({ error: 'rate_limited', message: 'Demasiadas peticiones, espera un momento' }),
});

const notFound = (res) => res.status(404).json({ error: 'not_found' });

router.get('/promoters/:slug', limiter, async (req, res) => {
  try {
    const slug = normalizeSlug(req.params.slug);
    if (!slug) return notFound(res);

    const promoter = await Promoter.findOne({ publicSlug: slug, active: true })
      .select('_id name code clubUserId clubDoc')
      .lean();
    if (!promoter) return notFound(res);

    const clubUser = await User.findById(promoter.clubUserId)
      .select('_id role entityName entName displayName username phoneNumber profilePicture')
      .lean();
    if (!clubUser || clubUser.role !== 'club') return notFound(res);
    const clubDoc = promoter.clubDoc ? await Club.findById(promoter.clubDoc).select('name').lean() : null;

    // Eventos del club con lista habilitada, abierta y sin terminar (la
    // consulta acota; el filtro exacto es el mismo que al apuntarse)
    const now = new Date();
    const candidates = await Event.find({
      createdBy: promoter.clubUserId,
      isPublished: { $ne: false },
      'guestList.enabled': true,
      $and: [
        { $or: [{ 'guestList.closesAt': null }, { 'guestList.closesAt': { $gt: now } }] },
        {
          $or: [
            { endAt: { $gte: now } },
            { endAt: null, startAt: { $gte: new Date(now.getTime() - EVENT_DEFAULT_DURATION_MS) } },
            { endAt: null, startAt: null },
          ],
        },
      ],
    })
      .populate('createdBy', 'username phoneNumber profilePicture displayName')
      .lean();

    const startMs = (e) => {
      const d = e.startAt || e.date;
      const ms = d ? new Date(d).getTime() : NaN;
      return Number.isFinite(ms) ? ms : Infinity;
    };
    const events = candidates
      .filter((e) => {
        const gl = e.guestList;
        // Lista gratis o de precio reducido (la de pago, con un precio válido)
        const mode = gl?.mode || 'free';
        if (!gl || gl.enabled !== true || (mode !== 'free' && mode !== 'reduced')) return false;
        if (mode === 'reduced' && !(Math.round(Number(gl.priceEUR) * 100) >= MIN_LIST_PRICE_CENTS)) return false;
        if (gl.closesAt && now.getTime() >= new Date(gl.closesAt).getTime()) return false;
        if (eventEnded(e, now.getTime())) return false;
        const ex = exceptionFor(gl, promoter._id);
        return !(ex && ex.enabled === false); // habilitado en ese evento
      })
      .sort((a, b) => startMs(a) - startMs(b))
      .slice(0, MAX_EVENTS);

    // promoterFull: cupo de ESTE promotor lleno en el evento
    const counters = events.length
      ? await GuestListCounter.find({ event: { $in: events.map((e) => e._id) }, promoter: promoter._id })
          .select('event signedUp')
          .lean()
      : [];
    const signedByEvent = new Map(counters.map((c) => [String(c.event), Number(c.signedUp) || 0]));

    res.set('Cache-Control', 'no-store');
    return res.json({
      promoter: { name: promoter.name, code: promoter.code },
      club: {
        id: String(clubUser._id),
        name: clubDoc?.name || publicDisplayName(clubUser),
        avatarUrl: clubUser.profilePicture ? eventRoutes.absUrlFromUpload(req, clubUser.profilePicture) : null,
      },
      events: events.map((e) => {
        const cap = promoterCapacity(e.guestList, promoter._id);
        return {
          ...eventRoutes.formatEventCard(req, e),
          promoterFull: cap > 0 && (signedByEvent.get(String(e._id)) || 0) >= cap,
        };
      }),
    });
  } catch (err) {
    console.error('[GET /public/promoters/:slug] error:', err?.message || err);
    return res.status(500).json({ error: 'server_error' });
  }
});

module.exports = router;
