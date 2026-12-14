// routes/adminFeeRoutes.js
// Comisión ESPECIAL por club o por evento. Montado en /api/admin/fees.
// SOLO el admin de NightVibe (middlewares/nvAdmin.js: cabecera x-nv-admin-token).
// Sin interfaz: se usa con curl.
//
//   GET    /                      todas las comisiones especiales
//   PUT    /club/:clubId          { fixedCents, percentBps, note? } crea o actualiza
//   DELETE /club/:clubId          vuelve a la general
//   PUT    /event/:eventId        { fixedCents, percentBps, note? }
//   DELETE /event/:eventId
//   GET    /preview?eventId=X&priceEUR=10  lo que se cobraría ahora
//
// :clubId acepta el _id del documento Club o el del User club (utils/clubOwner.js).
// Prioridad al cobrar (utils/platformFee.js resolveFeeConfig): evento > club > general.
const express = require('express');
const mongoose = require('mongoose');

const PlatformFeeOverride = require('../models/PlatformFeeOverride');
const { MAX_FIXED_CENTS, MAX_PERCENT_BPS, MAX_NOTE } = PlatformFeeOverride;
const Event = require('../models/Event');
const Club = require('../models/Club');
const User = require('../models/User');
const { requireNvAdmin, logNvAdminChange } = require('../middlewares/nvAdmin');
const { resolveClubOwner } = require('../utils/clubOwner');
const { resolveFeeConfig, defaultFeeConfig, feeForPriceEUR, eurToCents, centsToEur } = require('../utils/platformFee');

const router = express.Router();
router.use(requireNvAdmin);

const HISTORY_MAX = 100;
const UPSERT_ATTEMPTS = 8;
const MAX_PREVIEW_PRICE_CENTS = 100000 * 100;
const HEX24 = /^[a-fA-F0-9]{24}$/;

function bad(res, error, message, status = 400) {
  return res.status(status).json({ error, message });
}

/** Entero dentro de [0, max]; solo números JSON (no cadenas, ni decimales, ni NaN). */
function intInRange(v, max) {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max;
}

/** Valida el cuerpo del PUT. Devuelve { value } o { error, message }. */
function parseBody(body) {
  const b = body && typeof body === 'object' ? body : {};
  if (!intInRange(b.fixedCents, MAX_FIXED_CENTS)) {
    return { error: 'invalid_fixed_cents', message: `fixedCents debe ser un entero entre 0 y ${MAX_FIXED_CENTS} (céntimos por entrada)` };
  }
  if (!intInRange(b.percentBps, MAX_PERCENT_BPS)) {
    return { error: 'invalid_percent_bps', message: `percentBps debe ser un entero entre 0 y ${MAX_PERCENT_BPS} (puntos básicos: 400 = 4 %)` };
  }
  if (b.note !== undefined && b.note !== null && typeof b.note !== 'string') {
    return { error: 'invalid_note', message: 'note debe ser texto' };
  }
  const note = (b.note || '').trim();
  if (note.length > MAX_NOTE) return { error: 'invalid_note', message: `note admite como máximo ${MAX_NOTE} caracteres` };
  return { value: { fixedCents: b.fixedCents, percentBps: b.percentBps, note } };
}

function publicOverride(o) {
  if (!o) return null;
  return {
    id: o._id,
    scope: o.scope,
    clubUserId: o.clubUserId || null,
    eventId: o.eventId || null,
    fixedCents: o.fixedCents,
    percentBps: o.percentBps,
    note: o.note || '',
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
    history: (o.history || []).map((h) => ({
      fixedCents: h.fixedCents,
      percentBps: h.percentBps,
      note: h.note || '',
      at: h.at,
      ip: h.ip || null,
    })),
  };
}

/** Nombre legible del club (documento Club o, si no hay, username del User club). */
async function clubLabel(clubUserId) {
  const r = await resolveClubOwner(String(clubUserId));
  if (r.clubDoc) {
    const c = await Club.findById(r.clubDoc).select('name').lean();
    if (c && c.name) return { clubName: c.name, clubId: c._id };
  }
  const u = await User.findById(clubUserId).select('username').lean();
  return { clubName: u ? u.username : null, clubId: null };
}

/**
 * Crea o actualiza la comisión especial de `filter` ({scope, clubUserId} o
 * {scope, eventId}). La versión sustituida pasa a `history`.
 */
async function upsertOverride(filter, value, ip) {
  // Varios PUT a la vez: en cada vuelta gana al menos uno, así que se reintenta
  for (let attempt = 0; attempt < UPSERT_ATTEMPTS; attempt += 1) {
    const prev = await PlatformFeeOverride.findOne(filter).lean();
    if (!prev) {
      try {
        const doc = await PlatformFeeOverride.create({ ...filter, ...value, ip });
        return { doc: doc.toObject(), previous: null, created: true };
      } catch (err) {
        if (err && err.code === 11000) continue; // otro PUT lo creó a la vez: se actualiza
        throw err;
      }
    }
    const entry = { fixedCents: prev.fixedCents, percentBps: prev.percentBps, note: prev.note || '', at: prev.updatedAt, ip: prev.ip || null };
    // Condicionado a updatedAt: si otro PUT lo cambió entre medias, se reintenta
    const doc = await PlatformFeeOverride.findOneAndUpdate(
      { _id: prev._id, updatedAt: prev.updatedAt },
      {
        $set: { ...value, ip },
        $push: { history: { $each: [entry], $slice: -HISTORY_MAX } },
      },
      { new: true, runValidators: true }
    ).lean();
    if (doc) return { doc, previous: entry, created: false };
  }
  const err = new Error('override_conflict');
  err.status = 409;
  throw err;
}

async function handlePut(req, res, filter, label) {
  const parsed = parseBody(req.body);
  if (parsed.error) return bad(res, parsed.error, parsed.message);
  const { doc, previous, created } = await upsertOverride(filter, parsed.value, req.ip || null);
  logNvAdminChange(req, created ? 'fee_override_created' : 'fee_override_updated', {
    ...label,
    fixedCents: doc.fixedCents,
    percentBps: doc.percentBps,
    note: doc.note,
    previous: previous ? { fixedCents: previous.fixedCents, percentBps: previous.percentBps } : null,
  });
  return res.status(created ? 201 : 200).json({ created, override: publicOverride(doc), ...label });
}

async function handleDelete(req, res, filter, label) {
  const prev = await PlatformFeeOverride.findOneAndDelete(filter).lean();
  const general = defaultFeeConfig();
  if (prev) {
    logNvAdminChange(req, 'fee_override_deleted', {
      ...label,
      previous: { fixedCents: prev.fixedCents, percentBps: prev.percentBps, note: prev.note || '' },
    });
  }
  return res.status(200).json({
    deleted: !!prev,
    ...label,
    previous: prev ? { fixedCents: prev.fixedCents, percentBps: prev.percentBps, note: prev.note || '' } : null,
    nowApplies: 'Comisión general (o la del club, si es un evento y su club tiene una)',
    general: { fixedCents: general.fixedCents, percentBps: general.percentBps },
  });
}

/** :clubId -> clubUserId (404 si no es un club). */
async function clubFromParam(req, res) {
  const r = await resolveClubOwner(req.params.clubId);
  if (r.error) {
    bad(res, r.error, r.error === 'club_owner_unresolved' ? 'El club no tiene un usuario dueño' : 'Club no encontrado', 404);
    return null;
  }
  return r.clubUserId;
}

/** :eventId -> evento existente (404 si no). */
async function eventFromParam(req, res) {
  const id = String(req.params.eventId || '');
  const ev = HEX24.test(id) ? await Event.findById(id).select('_id title createdBy').lean() : null;
  if (!ev) {
    bad(res, 'event_not_found', 'Evento no encontrado', 404);
    return null;
  }
  return ev;
}

const wrap = (fn) => (req, res) =>
  fn(req, res).catch((err) => {
    if (err && err.status === 409) return bad(res, 'override_conflict', 'Se ha cambiado a la vez; vuelve a intentarlo', 409);
    console.error('[nv-admin] error', req.method, req.originalUrl, err && err.message);
    return res.status(500).json({ error: 'server_error', message: 'Error interno' });
  });

// GET /api/admin/fees
router.get('/', wrap(async (req, res) => {
  const rows = await PlatformFeeOverride.find({}).sort({ scope: 1, updatedAt: -1 }).lean();
  const general = defaultFeeConfig();
  const overrides = [];
  for (const o of rows) {
    const item = publicOverride(o);
    if (o.scope === 'event') {
      const ev = await Event.findById(o.eventId).select('title createdBy').lean();
      item.eventTitle = ev ? ev.title || null : null;
      item.eventMissing = !ev;
      if (ev && ev.createdBy) Object.assign(item, await clubLabel(ev.createdBy));
    } else {
      Object.assign(item, await clubLabel(o.clubUserId));
    }
    overrides.push(item);
  }
  res.json({ general: { fixedCents: general.fixedCents, percentBps: general.percentBps }, count: overrides.length, overrides });
}));

// GET /api/admin/fees/preview?eventId=X&priceEUR=10
router.get('/preview', wrap(async (req, res) => {
  const eventId = String(req.query.eventId || '');
  if (!HEX24.test(eventId)) return bad(res, 'invalid_event_id', 'eventId no válido');
  const priceCents = eurToCents(req.query.priceEUR);
  if (!Number.isFinite(priceCents) || priceCents < 0 || priceCents > MAX_PREVIEW_PRICE_CENTS) {
    return bad(res, 'invalid_price', 'priceEUR debe ser un número >= 0');
  }
  const event = await Event.findById(eventId).select('_id createdBy title').lean();
  if (!event) return bad(res, 'event_not_found', 'Evento no encontrado', 404);
  const cfg = await resolveFeeConfig({ event });
  const priceEUR = centsToEur(priceCents);
  const { feeCents, feeEUR } = feeForPriceEUR(priceEUR, cfg);
  res.json({
    eventId: event._id,
    eventTitle: event.title || null,
    priceEUR,
    source: cfg.source,
    fixedCents: cfg.fixedCents,
    percentBps: cfg.percentBps,
    feeEUR,
    totalEUR: centsToEur(priceCents + feeCents),
  });
}));

// PUT / DELETE /api/admin/fees/club/:clubId
router.put('/club/:clubId', wrap(async (req, res) => {
  const clubUserId = await clubFromParam(req, res);
  if (!clubUserId) return undefined;
  return handlePut(req, res, { scope: 'club', clubUserId }, { scope: 'club', clubUserId: String(clubUserId) });
}));
router.delete('/club/:clubId', wrap(async (req, res) => {
  const clubUserId = await clubFromParam(req, res);
  if (!clubUserId) return undefined;
  return handleDelete(req, res, { scope: 'club', clubUserId }, { scope: 'club', clubUserId: String(clubUserId) });
}));

// PUT / DELETE /api/admin/fees/event/:eventId
router.put('/event/:eventId', wrap(async (req, res) => {
  const ev = await eventFromParam(req, res);
  if (!ev) return undefined;
  return handlePut(req, res, { scope: 'event', eventId: ev._id }, { scope: 'event', eventId: String(ev._id) });
}));
router.delete('/event/:eventId', wrap(async (req, res) => {
  // Se permite borrar aunque el evento ya no exista (limpieza)
  const id = String(req.params.eventId || '');
  if (!HEX24.test(id)) return bad(res, 'event_not_found', 'Evento no encontrado', 404);
  return handleDelete(req, res, { scope: 'event', eventId: mongoose.Types.ObjectId(id) }, { scope: 'event', eventId: id });
}));

module.exports = router;
