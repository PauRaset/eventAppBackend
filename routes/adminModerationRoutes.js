// routes/adminModerationRoutes.js
// Moderación del ADMIN DE NIGHTVIBE (x-nv-admin-token, middlewares/nvAdmin.js),
// montado en /api/admin. Cada ruta lleva su requireNvAdmin (no se aplica a todo
// /api/admin para no tocar /api/admin/fees ni /api/admin/reports).
//   POST /users/:id/unsuspend       reactivar una cuenta suspendida (también en Firebase)
//   POST /photos/:photoId/unhide    des-ocultar una foto (el archivo vuelve a uploads/)
//   GET  /photos/:photoId/file      ver el archivo de una foto, también ocultada
const express = require('express');
const router = express.Router();

const User = require('../models/User');
const Event = require('../models/Event');
const { requireNvAdmin, logNvAdminChange } = require('../middlewares/nvAdmin');
const { restorePhotoFile, photoFileOnDisk } = require('../utils/photoQuarantine');

const HEX24 = /^[a-fA-F0-9]{24}$/;

const findPhoto = async (photoId) => {
  const ev = await Event.findOne({ 'photos.photoId': photoId }).select('_id photos').lean();
  const photo = ev && (ev.photos || []).find((p) => p && p.photoId === photoId);
  return photo ? { ev, photo } : null;
};

/* ---------- Reactivar cuenta suspendida ---------- */
router.post('/users/:id/unsuspend', requireNvAdmin, async (req, res) => {
  try {
    const id = String(req.params.id || '');
    if (!HEX24.test(id)) return res.status(404).json({ error: 'user_not_found' });
    const user = await User.findById(id).select('_id firebaseUid suspendedAt').lean();
    if (!user) return res.status(404).json({ error: 'user_not_found' });

    // Primero Firebase: si falla, no se cambia nada y se puede repetir
    if (user.firebaseUid) {
      try {
        const admin = require('firebase-admin');
        await admin.auth().updateUser(user.firebaseUid, { disabled: false });
      } catch (e) {
        const code = e?.code || e?.errorInfo?.code;
        if (code !== 'auth/user-not-found') {
          console.error('[admin unsuspend] Firebase:', e?.message || e);
          return res.status(502).json({ error: 'firebase_failed', message: 'No se pudo reactivar en Firebase; repite la petición' });
        }
      }
    }
    const wasSuspended = !!user.suspendedAt;
    if (wasSuspended) await User.updateOne({ _id: user._id }, { $set: { suspendedAt: null } });
    logNvAdminChange(req, 'user.unsuspend', { userId: id, wasSuspended });
    return res.json({ ok: true, userId: id, suspended: false, changed: wasSuspended });
  } catch (e) {
    console.error('[POST /api/admin/users/:id/unsuspend] error:', e?.message || e);
    return res.status(500).json({ error: 'server_error' });
  }
});

/* ---------- Des-ocultar foto ---------- */
router.post('/photos/:photoId/unhide', requireNvAdmin, async (req, res) => {
  try {
    const photoId = String(req.params.photoId || '').slice(0, 100);
    const found = await findPhoto(photoId);
    if (!found) return res.status(404).json({ error: 'photo_not_found' });

    // Primero el archivo (que no vuelva a salir en la API sin su archivo)
    let file;
    try {
      file = await restorePhotoFile(found.photo.url);
    } catch (e) {
      console.error('[admin unhide] archivo:', e?.message || e);
      return res.status(500).json({ error: 'file_restore_failed', message: 'No se pudo devolver el archivo; repite la petición' });
    }
    const wasHidden = !!found.photo.hiddenAt;
    if (wasHidden) {
      await Event.updateOne(
        { _id: found.ev._id, 'photos.photoId': photoId },
        { $set: { 'photos.$.hiddenAt': null, 'photos.$.hiddenReason': null } }
      );
    }
    logNvAdminChange(req, 'photo.unhide', { photoId, eventId: String(found.ev._id), wasHidden, file });
    return res.json({ ok: true, photoId, eventId: String(found.ev._id), hidden: false, changed: wasHidden, photoFile: file });
  } catch (e) {
    console.error('[POST /api/admin/photos/:photoId/unhide] error:', e?.message || e);
    return res.status(500).json({ error: 'server_error' });
  }
});

/* ---------- Ver el archivo (también en cuarentena) ---------- */
router.get('/photos/:photoId/file', requireNvAdmin, async (req, res) => {
  try {
    const photoId = String(req.params.photoId || '').slice(0, 100);
    const found = await findPhoto(photoId);
    if (!found) return res.status(404).json({ error: 'photo_not_found' });
    const abs = await photoFileOnDisk(found.photo.url);
    if (!abs) {
      // URL externa: se devuelve tal cual; local sin archivo: 404
      if (/^https?:\/\//i.test(found.photo.url || '') && !found.photo.url.includes('/uploads/')) {
        return res.json({ ok: true, externalUrl: found.photo.url });
      }
      return res.status(404).json({ error: 'file_not_found' });
    }
    res.set('Cache-Control', 'no-store');
    return res.sendFile(abs);
  } catch (e) {
    console.error('[GET /api/admin/photos/:photoId/file] error:', e?.message || e);
    return res.status(500).json({ error: 'server_error' });
  }
});

module.exports = router;
