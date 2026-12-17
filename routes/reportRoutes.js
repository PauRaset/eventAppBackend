// routes/reportRoutes.js
// Denuncias de usuarios.
//   POST /api/reports { targetType: user|photo|event, targetId, reason, details? }
//     reason: spam | ofensivo | sexual | violencia | suplantacion | menor_de_edad | otro
//     (también se aceptan con tilde/espacios: «suplantación», «menor de edad»)
//   Avisa por email a REPORTS_EMAIL_TO (por defecto tickets@nightvibe.life) con
//   el mailer de siempre. Del denunciante solo va su id.
// Administración (x-nv-admin-token, middlewares/nvAdmin.js), montado en /api/admin/reports:
//   GET  /                     ?status=open|resolved|all&limit&before
//   POST /:id/resolve          { action: dismiss | hide_photo | suspend_user }
const express = require('express');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');

const Report = require('../models/Report');
const { REPORT_TARGET_TYPES, REPORT_REASONS, REPORT_ACTIONS } = Report;
const User = require('../models/User');
const Event = require('../models/Event');
const Notification = require('../models/Notification');
const { anyAuth, ensureUserId } = require('./userRoutes');
const { requireNvAdmin, logNvAdminChange } = require('../middlewares/nvAdmin');
const { quarantinePhotoFile } = require('../utils/photoQuarantine');

const HEX24 = /^[a-fA-F0-9]{24}$/;
const DETAILS_MAX = 1000;
const DEFAULT_TO = 'tickets@nightvibe.life';

/** «Menor de edad» -> menor_de_edad, «suplantación» -> suplantacion */
function normalizeReason(raw) {
  if (typeof raw !== 'string') return null;
  const r = raw
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[\s-]+/g, '_');
  return REPORT_REASONS.includes(r) ? r : null;
}

const escapeHtml = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Lo denunciado existe? -> { eventId? } | null */
async function findTarget(targetType, targetId) {
  if (targetType === 'user') {
    return HEX24.test(targetId) && (await User.exists({ _id: targetId })) ? {} : null;
  }
  if (targetType === 'event') {
    return HEX24.test(targetId) && (await Event.exists({ _id: targetId })) ? {} : null;
  }
  // photo: por su photoId (único dentro de los eventos); una foto ya ocultada no existe para nadie
  const ev = await Event.findOne({ photos: { $elemMatch: { photoId: targetId, hiddenAt: null } } }).select('_id').lean();
  return ev ? { eventId: String(ev._id) } : null;
}

// 10 denuncias por hora y usuario
const reportLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: () => Number(process.env.REPORTS_RATE_LIMIT_USER) || 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) =>
    req.user?.id ? 'report:' + String(req.user.id) : 'report-ip:' + (rateLimit.ipKeyGenerator ? rateLimit.ipKeyGenerator(req.ip) : req.ip),
  handler: (_req, res) =>
    res.status(429).json({ ok: false, reason: 'rate_limited', message: 'Has enviado demasiadas denuncias. Prueba más tarde.' }),
});

async function notifyByEmail(report) {
  try {
    const sendSimpleEmail = require('../utils/sendSimpleEmail'); // al usarse (permite sustituirlo en tests)
    const to = (process.env.REPORTS_EMAIL_TO || DEFAULT_TO).trim();
    const rows = [
      ['Denuncia', String(report._id)],
      ['Tipo', report.targetType],
      ['Id denunciado', report.targetId],
      ...(report.eventId ? [['Evento de la foto', report.eventId]] : []),
      ['Motivo', report.reason],
      ['Detalles', report.details || '—'],
      ['Denunciante (id)', String(report.reporter)],
      ['Fecha', new Date(report.createdAt || Date.now()).toISOString()],
    ];
    const html =
      '<h3>Nueva denuncia en NightVibe</h3><table>' +
      rows.map(([k, v]) => `<tr><td><b>${escapeHtml(k)}</b></td><td>${escapeHtml(v)}</td></tr>`).join('') +
      '</table><p>Resolver: POST /api/admin/reports/' + escapeHtml(String(report._id)) + '/resolve</p>';
    await sendSimpleEmail({ to, subject: `[Denuncia] ${report.targetType} · ${report.reason}`, html });
  } catch (e) {
    // La denuncia ya está guardada: el email no puede tumbar la petición
    console.warn('[reports] no se pudo enviar el email:', e?.message || e);
  }
}

/* ===================== POST /api/reports ===================== */
const router = express.Router();

router.post('/', anyAuth, ensureUserId, reportLimiter, async (req, res) => {
  try {
    const body = req.body || {};
    const targetType = typeof body.targetType === 'string' ? body.targetType.trim().toLowerCase() : '';
    const targetId = typeof body.targetId === 'string' ? body.targetId.trim().slice(0, 100) : '';
    const reason = normalizeReason(body.reason);
    if (!REPORT_TARGET_TYPES.includes(targetType)) {
      return res.status(400).json({ ok: false, reason: 'invalid_target_type', allowed: REPORT_TARGET_TYPES });
    }
    if (!targetId) return res.status(400).json({ ok: false, reason: 'invalid_target_id' });
    if (!reason) return res.status(400).json({ ok: false, reason: 'invalid_reason', allowed: REPORT_REASONS });
    if (body.details !== undefined && body.details !== null && typeof body.details !== 'string') {
      return res.status(400).json({ ok: false, reason: 'invalid_details' });
    }
    const details = String(body.details || '').replace(/<[^>]*>/g, '').trim().slice(0, DETAILS_MAX);
    if (targetType === 'user' && targetId === String(req.user.id)) {
      return res.status(400).json({ ok: false, reason: 'cannot_report_self' });
    }

    const target = await findTarget(targetType, targetId);
    if (!target) return res.status(404).json({ ok: false, reason: 'target_not_found' });

    // La misma persona denunciando lo mismo mientras sigue abierta: no se duplica
    const reporter = new mongoose.Types.ObjectId(String(req.user.id));
    const existing = await Report.findOne({ reporter, targetType, targetId, status: 'open' }).select('_id').lean();
    if (existing) return res.status(200).json({ ok: true, reportId: String(existing._id), duplicate: true });

    const report = await Report.create({
      reporter,
      targetType,
      targetId,
      eventId: target.eventId || null,
      reason,
      details,
    });
    await notifyByEmail(report);
    return res.status(201).json({ ok: true, reportId: String(report._id), duplicate: false });
  } catch (e) {
    console.error('[POST /api/reports] error:', e?.message || e);
    return res.status(500).json({ ok: false, reason: 'server_error' });
  }
});

/* ===================== Administración ===================== */
const adminRouter = express.Router();
adminRouter.use(requireNvAdmin);

function reportView(r) {
  return {
    id: String(r._id),
    targetType: r.targetType,
    targetId: r.targetId,
    eventId: r.eventId || null,
    reason: r.reason,
    details: r.details || '',
    reporterId: String(r.reporter),
    status: r.status,
    action: r.action || null,
    createdAt: r.createdAt,
    resolvedAt: r.resolvedAt || null,
    // Foto (también si ya está ocultada): el archivo solo lo sirve la administración
    ...(r.targetType === 'photo' ? { photoFileUrl: `/api/admin/photos/${encodeURIComponent(r.targetId)}/file` } : {}),
  };
}

adminRouter.get('/', async (req, res) => {
  try {
    const status = String(req.query.status || 'open');
    const q = {};
    if (status === 'open' || status === 'resolved') q.status = status;
    else if (status !== 'all') return res.status(400).json({ error: 'invalid_status' });
    if (req.query.before) {
      const d = new Date(String(req.query.before));
      if (Number.isNaN(d.getTime())) return res.status(400).json({ error: 'invalid_before' });
      q.createdAt = { $lt: d };
    }
    const limitRaw = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 50;
    const list = await Report.find(q).sort({ createdAt: -1, _id: -1 }).limit(limit).lean();
    return res.json({
      reports: list.map(reportView),
      nextBefore: list.length === limit ? list[list.length - 1].createdAt : null,
    });
  } catch (e) {
    console.error('[GET /api/admin/reports] error:', e?.message || e);
    return res.status(500).json({ error: 'server_error' });
  }
});

/**
 * Oculta la foto para todos y borra sus notificaciones. El archivo se mueve a
 * uploads_quarantine/ (no servida: la URL /uploads/... da 404); se conserva
 * para la administración y por si se des-oculta. Idempotente: repetirlo vuelve
 * a intentar mover el archivo si la otra vez falló.
 * -> { photoHidden, file: 'moved'|'already'|'missing'|'external'|'error' }
 */
async function hidePhoto(photoId) {
  const now = new Date();
  // Primero se oculta (deja de salir en la API aunque falle lo del archivo)
  const r = await Event.updateOne(
    { photos: { $elemMatch: { photoId, hiddenAt: null } } },
    { $set: { 'photos.$.hiddenAt': now, 'photos.$.hiddenReason': 'report' } }
  );
  await Notification.deleteMany({ photoId });
  let file = 'missing';
  const ev = await Event.findOne({ 'photos.photoId': photoId }).select('photos.photoId photos.url').lean();
  const p = ev && (ev.photos || []).find((x) => x && x.photoId === photoId);
  if (p) {
    try {
      file = await quarantinePhotoFile(p.url);
    } catch (e) {
      file = 'error';
      console.warn('[reports] no se pudo mover la foto a cuarentena:', e?.message || e);
    }
  }
  return { photoHidden: Number(r?.nModified ?? r?.modifiedCount ?? 0) > 0, file };
}

/**
 * Suspende la cuenta: suspendedAt (su perfil deja de existir para los demás y
 * sale de búsquedas y «Quién va»), y en Firebase se deshabilita y se revocan
 * sus sesiones (no puede volver a entrar).
 */
async function suspendUser(userId) {
  const user = await User.findByIdAndUpdate(
    userId,
    { $set: { suspendedAt: new Date() } },
    { new: true }
  )
    .select('_id firebaseUid role')
    .lean();
  if (!user) return false;
  if (user.firebaseUid) {
    try {
      const admin = require('firebase-admin');
      await admin.auth().updateUser(user.firebaseUid, { disabled: true });
      await admin.auth().revokeRefreshTokens(user.firebaseUid);
    } catch (e) {
      console.warn('[reports] no se pudo deshabilitar en Firebase:', e?.message || e);
    }
  }
  return true;
}

adminRouter.post('/:id/resolve', async (req, res) => {
  try {
    const id = String(req.params.id || '');
    if (!HEX24.test(id)) return res.status(404).json({ error: 'report_not_found' });
    const report = await Report.findById(id).lean();
    if (!report) return res.status(404).json({ error: 'report_not_found' });

    const action = String((req.body && req.body.action) || '');
    if (!REPORT_ACTIONS.includes(action)) return res.status(400).json({ error: 'invalid_action', allowed: REPORT_ACTIONS });

    let effect = null;
    if (action === 'hide_photo') {
      if (report.targetType !== 'photo') return res.status(400).json({ error: 'not_a_photo' });
      const h = await hidePhoto(report.targetId);
      effect = { photoHidden: h.photoHidden, photoFile: h.file };
    } else if (action === 'suspend_user') {
      // Denuncia de un usuario, o de una foto: se suspende a su autor
      let userId = report.targetType === 'user' ? report.targetId : null;
      if (report.targetType === 'photo') {
        const ev = await Event.findOne({ 'photos.photoId': report.targetId }).select('photos.photoId photos.by').lean();
        const p = ev && (ev.photos || []).find((x) => x && x.photoId === report.targetId);
        userId = p && p.by ? String(p.by) : null;
      }
      if (!userId) return res.status(400).json({ error: 'no_user_to_suspend' });
      effect = { userSuspended: await suspendUser(userId) };
    }

    const updated = await Report.findByIdAndUpdate(
      id,
      { $set: { status: 'resolved', action, resolvedAt: new Date() } },
      { new: true }
    ).lean();
    logNvAdminChange(req, 'report.resolve', { reportId: id, action });
    return res.json({ ok: true, report: reportView(updated), ...(effect || {}) });
  } catch (e) {
    console.error('[POST /api/admin/reports/:id/resolve] error:', e?.message || e);
    return res.status(500).json({ error: 'server_error' });
  }
});

module.exports = router;
module.exports.adminRouter = adminRouter;
module.exports.normalizeReason = normalizeReason;
