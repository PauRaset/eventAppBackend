// routes/promoterRoutes.js
// Promotores de un club (panel). Montado en /api/clubs (index.js).
//   GET   /api/clubs/:clubId/promoters[?active=true|false]
//   POST  /api/clubs/:clubId/promoters
//   PATCH /api/clubs/:clubId/promoters/:promoterId
//   GET   /api/clubs/:clubId/promoters/stats?eventId=XXX      (JSON)
//   GET   /api/clubs/:clubId/promoters/stats.csv?eventId=XXX  (";" + BOM UTF-8)
// No hay DELETE: se desactivan con active: false.
//
// Acceso: requireClubAccessByParam (el mismo del resto del panel): dueño o
// manager del Club, o la propia cuenta de club. :clubId se resuelve SIEMPRE al
// User club dueño (utils/clubOwner.js), que es lo que se guarda en clubUserId.
const express = require('express');

const Promoter = require('../models/Promoter');
const Ticket = require('../models/Ticket');
const Event = require('../models/Event');
const { PAYOUT_TYPES, PROMOTER_CODE_RE } = require('../models/Promoter');
const { promoterStats } = require('../utils/guestList');
const { ensurePublicSlug, ensureClubPublicSlugs, promoterPublicUrl } = require('../utils/promoterSlug');
const { requireClubAccessByParam } = require('./clubRoutes');
const { resolveClubOwner } = require('../utils/clubOwner');

const router = express.Router();

const HEX24 = /^[a-fA-F0-9]{24}$/;
const NAME_MAX = 100;
const PHONE_MAX = 30;
const NOTES_MAX = 1000;

const fail = (res, status, error, message) => res.status(status).json({ error, message });

/** Tras el control de acceso: req.clubOwner = { clubUserId, clubDoc } */
async function attachClubOwner(req, res, next) {
  try {
    const owner = await resolveClubOwner(req.params.clubId);
    if (owner.error === 'club_owner_unresolved') {
      console.warn('[promoters] club sin dueño resoluble', { clubId: req.params.clubId });
      return fail(res, 409, 'club_owner_unresolved', 'No se encuentra la cuenta de club dueña de este club');
    }
    if (owner.error) return fail(res, 404, 'club_not_found', 'Club no encontrado');
    req.clubOwner = owner;
    return next();
  } catch (err) {
    console.error('[promoters] error resolviendo el club:', err?.message || err);
    return fail(res, 500, 'server_error', 'Error del servidor');
  }
}

const clubAccess = [...requireClubAccessByParam('clubId'), attachClubOwner];

function view(p) {
  return {
    _id: p._id,
    id: String(p._id),
    clubUserId: p.clubUserId,
    clubDoc: p.clubDoc || null,
    name: p.name,
    phone: p.phone || '',
    code: p.code,
    // Enlace público (nightvibe.life/p/<publicSlug>): no cambia al editar el code
    publicSlug: p.publicSlug || null,
    publicUrl: promoterPublicUrl(p.publicSlug),
    active: p.active !== false,
    payoutType: p.payoutType || 'none',
    payoutAmount: Number(p.payoutAmount || 0),
    notes: p.notes || '',
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

/** "  marc " -> "MARC"; null si no cumple /^[A-Z0-9]{3,16}$/ */
function normalizeCode(raw) {
  if (typeof raw !== 'string') return null;
  const c = raw.trim().toUpperCase();
  return PROMOTER_CODE_RE.test(c) ? c : null;
}

/** Base de código desde el nombre: mayúsculas, sin acentos ni espacios, recortado. */
function codeBaseFromName(name) {
  let base = String(name || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 12);
  if (base.length < 3) base = `${base}PROMO`.slice(0, 12);
  return base;
}

/** Candidatos: BASE, BASE2, BASE3... (máx. 16 caracteres) */
function codeCandidates(base, from, count) {
  const out = [];
  for (let n = from; n < from + count; n++) {
    if (n === 1) out.push(base);
    else out.push(`${base.slice(0, 16 - String(n).length)}${n}`);
  }
  return out;
}

/** Primer código libre del club a partir de la base. */
async function generateFreeCode(clubUserId, base, skip = new Set()) {
  for (let from = 1; from < 1000; from += 50) {
    const candidates = codeCandidates(base, from, 50).filter((c) => !skip.has(c));
    const taken = await Promoter.find({ clubUserId, code: { $in: candidates } }).select('code').lean();
    const takenSet = new Set(taken.map((t) => t.code));
    const free = candidates.find((c) => !takenSet.has(c));
    if (free) return free;
  }
  return null;
}

/**
 * Valida los campos editables presentes en el body.
 * -> { fields } | { error, message }
 */
function readFields(body, { requireName }) {
  const b = body && typeof body === 'object' ? body : {};
  const fields = {};

  if (b.name !== undefined || requireName) {
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!name || name.length > NAME_MAX) {
      return { error: 'invalid_name', message: `El nombre es obligatorio (máx. ${NAME_MAX} caracteres)` };
    }
    fields.name = name;
  }
  if (b.phone !== undefined) {
    if (b.phone !== null && typeof b.phone !== 'string') return { error: 'invalid_phone', message: 'Teléfono no válido' };
    const phone = (b.phone || '').trim();
    if (phone.length > PHONE_MAX || (phone && !/^[+\d\s().-]+$/.test(phone))) {
      return { error: 'invalid_phone', message: 'Teléfono no válido' };
    }
    fields.phone = phone;
  }
  if (b.active !== undefined) {
    if (typeof b.active !== 'boolean') return { error: 'invalid_active', message: 'active debe ser true o false' };
    fields.active = b.active;
  }
  if (b.payoutType !== undefined) {
    if (!PAYOUT_TYPES.includes(b.payoutType)) {
      return { error: 'invalid_payout_type', message: `payoutType debe ser uno de: ${PAYOUT_TYPES.join(', ')}` };
    }
    fields.payoutType = b.payoutType;
  }
  if (b.payoutAmount !== undefined) {
    const n = typeof b.payoutAmount === 'string' && b.payoutAmount.trim() !== '' ? Number(b.payoutAmount) : b.payoutAmount;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) {
      return { error: 'invalid_payout_amount', message: 'payoutAmount debe ser un número mayor o igual que 0' };
    }
    fields.payoutAmount = Math.round(n * 100) / 100;
  }
  if (b.notes !== undefined) {
    if (b.notes !== null && typeof b.notes !== 'string') return { error: 'invalid_notes', message: 'Notas no válidas' };
    const notes = b.notes || '';
    if (notes.length > NOTES_MAX) return { error: 'invalid_notes', message: `Las notas no pueden superar ${NOTES_MAX} caracteres` };
    fields.notes = notes;
  }
  return { fields };
}

/** En porcentaje, máximo 100 (con el tipo y el importe como quedarán). */
function percentProblem(payoutType, payoutAmount) {
  return payoutType === 'percent' && Number(payoutAmount) > 100
    ? { error: 'invalid_payout_amount', message: 'En porcentaje, payoutAmount va de 0 a 100' }
    : null;
}

/* ------------------------------------------------------------------ */

/* --------------------------- Estadísticas --------------------------- */

/** Evento de ?eventId que pertenece al club resuelto (createdBy = clubUserId). */
async function loadClubEvent(req) {
  const eventId = String(req.query.eventId || '');
  if (!HEX24.test(eventId)) return { status: 400, error: 'invalid_event', message: 'Falta un eventId válido' };
  const event = await Event.findOne({ _id: eventId, createdBy: req.clubOwner.clubUserId })
    .select('_id title startAt date guestList')
    .lean();
  if (!event) return { status: 404, error: 'event_not_found', message: 'Evento no encontrado en este club' };
  return { event };
}

const PAYOUT_LABEL = { per_scan: 'Por escaneo', fixed_night: 'Fijo por noche', percent: 'Porcentaje', none: 'Sin pago' };

/** Celda CSV con ";": entrecomillada si hace falta y sin fórmulas (=, +, -, @). */
function csvCell(v) {
  if (v === null || v === undefined) return '';
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
const csvNum = (n) => (n === null || n === undefined ? '' : String(n).replace('.', ',')); // Excel en español

function fileSlug(s) {
  return String(s || 'evento')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toLowerCase()
    .slice(0, 60) || 'evento';
}

function statsToCsv(stats) {
  const lines = [
    ['Promotor', 'Código', 'Activo', 'Tipo de pago', 'Importe', 'Apuntados', 'Escaneados', '% escaneados', 'A pagar (EUR)'],
  ];
  for (const r of stats.rows) {
    lines.push([
      csvCell(r.name),
      csvCell(r.code),
      r.active ? 'Sí' : 'No',
      PAYOUT_LABEL[r.payoutType] || r.payoutType,
      csvNum(r.payoutAmount),
      r.signedUp,
      r.scanned,
      csvNum(r.pct),
      csvNum(r.payoutEUR),
    ]);
  }
  const t = stats.totals;
  lines.push([]);
  // Lista general (sin promotor): solo si hay alguien apuntado así
  const np = t.listNoPromoter;
  if (np && np.signedUp > 0) lines.push(['Lista general (sin promotor)', '', '', '', '', np.signedUp, np.scanned, csvNum(np.pct), '']);
  lines.push(['Total lista', '', '', '', '', t.list.signedUp, t.list.scanned, csvNum(t.list.pct), csvNum(t.list.payoutEUR)]);
  lines.push(['Entradas generales', '', '', '', '', t.general.issued, t.general.scanned, '', '']);
  return '﻿' + lines.map((l) => l.join(';')).join('\r\n') + '\r\n';
}

router.get('/:clubId/promoters/stats', ...clubAccess, async (req, res) => {
  try {
    const r = await loadClubEvent(req);
    if (r.error) return fail(res, r.status, r.error, r.message);
    return res.json(await promoterStats({ event: r.event, clubUserId: req.clubOwner.clubUserId }));
  } catch (err) {
    console.error('[GET promoters/stats] error:', err?.message || err);
    return fail(res, 500, 'server_error', 'Error obteniendo las estadísticas');
  }
});

router.get('/:clubId/promoters/stats.csv', ...clubAccess, async (req, res) => {
  try {
    const r = await loadClubEvent(req);
    if (r.error) return fail(res, r.status, r.error, r.message);
    const stats = await promoterStats({ event: r.event, clubUserId: req.clubOwner.clubUserId });
    const start = stats.event.startAt ? new Date(stats.event.startAt) : null;
    const day = start && !Number.isNaN(start.getTime()) ? start.toISOString().slice(0, 10) : 'sin-fecha';
    const filename = `lista-promotores_${fileSlug(stats.event.title)}_${day}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"; filename*=UTF-8''${encodeURIComponent(filename)}`);
    return res.send(statsToCsv(stats));
  } catch (err) {
    console.error('[GET promoters/stats.csv] error:', err?.message || err);
    return fail(res, 500, 'server_error', 'Error generando el CSV');
  }
});

/* ------------------------------- CRUD ------------------------------- */

router.get('/:clubId/promoters', ...clubAccess, async (req, res) => {
  try {
    // Promotores creados antes del enlace público: se les genera aquí
    await ensureClubPublicSlugs(req.clubOwner.clubUserId);
    const filter = { clubUserId: req.clubOwner.clubUserId };
    if (req.query.active === 'true') filter.active = true;
    else if (req.query.active === 'false') filter.active = false;
    const list = await Promoter.find(filter).sort({ name: 1, _id: 1 }).collation({ locale: 'es', strength: 1 }).lean();
    return res.json({ promoters: list.map(view) });
  } catch (err) {
    console.error('[GET promoters] error:', err?.message || err);
    return fail(res, 500, 'server_error', 'Error obteniendo los promotores');
  }
});

router.post('/:clubId/promoters', ...clubAccess, async (req, res) => {
  try {
    const { clubUserId, clubDoc } = req.clubOwner;
    const body = req.body || {};
    const r = readFields(body, { requireName: true });
    if (r.error) return fail(res, 400, r.error, r.message);
    const fields = r.fields;
    const pp = percentProblem(fields.payoutType || 'none', fields.payoutAmount || 0);
    if (pp) return fail(res, 400, pp.error, pp.message);

    // Código: el enviado (validado) o uno generado desde el nombre
    const givenCode = body.code !== undefined && body.code !== null && body.code !== '';
    let code;
    if (givenCode) {
      code = normalizeCode(body.code);
      if (!code) return fail(res, 400, 'invalid_code', 'El código debe tener de 3 a 16 letras (A-Z) o números, sin espacios');
    }

    const base = givenCode ? null : codeBaseFromName(fields.name);
    const tried = new Set();
    for (let attempt = 0; attempt < 5; attempt++) {
      if (!givenCode) {
        code = await generateFreeCode(clubUserId, base, tried);
        if (!code) return fail(res, 409, 'code_taken', 'No se ha podido generar un código libre: indícalo tú');
      }
      try {
        const doc = await Promoter.create({ clubUserId, clubDoc: clubDoc || null, ...fields, code });
        const created = doc.toObject();
        await ensurePublicSlug(created); // code si está libre en todos los clubs; si no, code + número
        return res.status(201).json({ promoter: view(created) });
      } catch (e) {
        if (e?.code !== 11000) throw e;
        if (givenCode) return fail(res, 409, 'code_taken', 'Ese código ya lo usa otro promotor del club');
        tried.add(code); // otro alta simultánea se lo quedó: siguiente
      }
    }
    return fail(res, 409, 'code_taken', 'No se ha podido generar un código libre: indícalo tú');
  } catch (err) {
    if (err?.name === 'ValidationError') return fail(res, 400, 'invalid_promoter', err.message);
    console.error('[POST promoters] error:', err?.message || err);
    return fail(res, 500, 'server_error', 'Error creando el promotor');
  }
});

router.patch('/:clubId/promoters/:promoterId', ...clubAccess, async (req, res) => {
  try {
    const { clubUserId } = req.clubOwner;
    const promoterId = String(req.params.promoterId || '');
    if (!HEX24.test(promoterId)) return fail(res, 404, 'promoter_not_found', 'Promotor no encontrado');

    // Siempre del club resuelto: uno de otro club es 404 (no se revela que existe)
    const current = await Promoter.findOne({ _id: promoterId, clubUserId }).lean();
    if (!current) return fail(res, 404, 'promoter_not_found', 'Promotor no encontrado');
    await ensurePublicSlug(current); // backfill; nunca se cambia uno ya fijado

    const body = req.body || {};
    const r = readFields(body, { requireName: false });
    if (r.error) return fail(res, 400, r.error, r.message);
    const $set = { ...r.fields };

    const pp = percentProblem($set.payoutType ?? current.payoutType, $set.payoutAmount ?? current.payoutAmount);
    if (pp) return fail(res, 400, pp.error, pp.message);

    if (body.code !== undefined) {
      const code = normalizeCode(body.code);
      if (!code) return fail(res, 400, 'invalid_code', 'El código debe tener de 3 a 16 letras (A-Z) o números, sin espacios');
      if (code !== current.code) {
        // Con entradas emitidas, el código ya está en circulación: no se cambia
        const used = await Ticket.exists({ promoterId: current._id });
        if (used) return fail(res, 409, 'code_locked', 'Este promotor ya tiene entradas: su código no se puede cambiar');
        $set.code = code;
      }
    }

    if (!Object.keys($set).length) return res.json({ promoter: view(current) });

    try {
      const updated = await Promoter.findOneAndUpdate({ _id: current._id, clubUserId }, { $set }, { new: true }).lean();
      if (!updated) return fail(res, 404, 'promoter_not_found', 'Promotor no encontrado');
      return res.json({ promoter: view(updated) });
    } catch (e) {
      if (e?.code === 11000) return fail(res, 409, 'code_taken', 'Ese código ya lo usa otro promotor del club');
      throw e;
    }
  } catch (err) {
    console.error('[PATCH promoters] error:', err?.message || err);
    return fail(res, 500, 'server_error', 'Error editando el promotor');
  }
});

module.exports = router;
module.exports.attachClubOwner = attachClubOwner;
