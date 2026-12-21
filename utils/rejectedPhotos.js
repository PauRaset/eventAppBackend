// utils/rejectedPhotos.js
// Foto rechazada = borrada del todo. El archivo sale del almacenamiento y la
// entrada de la foto en el evento se queda SOLO con el estado (rejected), el
// motivo (reviewNote / aiReason / aiReasonUser) y la fecha (reviewedAt), sin
// imagen: url '' + fileDeletedAt, sin reacciones ni firmas. Las notificaciones
// de «fotos nuevas» y de reacciones que enseñaban esa foto también se borran.
//
// Cuándo:
//  - rechazo del CLUB: en el acto (lo ha decidido una persona)
//  - bloqueo por moderación de la IA: en el acto (el archivo ya se borraba)
//  - rechazo de la IA por misión no cumplida: se guarda PHOTO_REJECTED_AI_GRACE_DAYS
//    días (7 por defecto) para que el club pueda rectificarla desde el portal
//    (pestaña Rechazadas). Después la borra scripts/purgeRejectedPhotos.js
//  - rechazadas antiguas sin reviewSource (anteriores a ese campo): como el club
// Solo archivos locales de /uploads (y su copia en cuarentena); una URL externa
// no se toca, pero la entrada se queda igualmente sin imagen.
const mongoose = require('mongoose');
const Event = require('../models/Event');
const Notification = require('../models/Notification');
const { unlinkPhotoFiles, localUploadPath, quarantinePath } = require('./photoQuarantine');

const DEFAULT_AI_GRACE_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Días que se guarda una foto rechazada por la IA (misión no cumplida) antes de borrarla. */
function aiGraceDays() {
  const raw = String(process.env.PHOTO_REJECTED_AI_GRACE_DAYS ?? '').trim();
  const n = Number(raw);
  return raw !== '' && Number.isInteger(n) && n >= 0 ? n : DEFAULT_AI_GRACE_DAYS;
}

function rawPhotoValue(p) {
  if (!p || typeof p !== 'object') return '';
  return p.url || p.path || p.href || p.secure_url || p.photo || p.image || '';
}

/** ¿Conserva todavía su archivo (o al menos una ruta a él)? */
function hasStoredFile(p) {
  return !!p && typeof p === 'object' && !p.fileDeletedAt && !!rawPhotoValue(p);
}

/**
 * ¿Toca borrar YA esta foto rechazada? -> motivo o null:
 *  'club' | 'ai_blocked' | 'ai_grace_over' | 'legacy' (rechazada sin reviewSource)
 *  null: no está rechazada, ya no tiene archivo, o es de la IA y sigue dentro del margen.
 */
function purgeReason(p, now = new Date()) {
  if (!p || typeof p !== 'object' || p.status !== 'rejected' || !hasStoredFile(p)) return null;
  if (p.validationResult === 'ai_blocked') return 'ai_blocked';
  if (p.reviewSource === 'ai') {
    const at = new Date(p.reviewedAt || p.aiCheckedAt || 0).getTime();
    return now.getTime() - (Number.isFinite(at) ? at : 0) >= aiGraceDays() * DAY_MS ? 'ai_grace_over' : null;
  }
  return p.reviewSource === 'club' ? 'club' : 'legacy';
}

/** Rutas locales del archivo de esa foto (pública y cuarentena) que existen ahora. */
async function storedFilePaths(raw) {
  const fs = require('fs');
  const out = [];
  for (const p of [localUploadPath(raw), quarantinePath(raw)]) {
    if (p && (await fs.promises.access(p).then(() => true, () => false))) out.push(p);
  }
  return out;
}

/**
 * Borra el archivo de una foto RECHAZADA y deja la entrada sin imagen.
 * Atómico: solo actúa si la foto sigue rechazada y conserva el archivo (dos
 * llamadas a la vez: solo una borra). No mira el margen de la IA: quien llama
 * decide (purgeReason). Nunca lanza.
 * -> { purged: boolean, file: 'deleted' | 'missing' | 'external' | 'error' | null }
 */
async function purgeRejectedPhoto(eventId, photoId, now = new Date()) {
  try {
    if (!eventId || !photoId || !mongoose.isValidObjectId(String(eventId))) return { purged: false, file: null };
    const _id = new mongoose.Types.ObjectId(String(eventId));
    // Con el modelo (no la colección): mongoose traduce las opciones al driver que haya
    const doc = await Event.findOneAndUpdate(
      { _id, photos: { $elemMatch: { photoId: String(photoId), status: 'rejected', fileDeletedAt: null } } },
      {
        $set: {
          'photos.$.url': '',
          'photos.$.fileDeletedAt': now,
          'photos.$.reactions': [],
          'photos.$.signatures': [],
        },
      },
      { new: false, useFindAndModify: false }
    )
      .select({ 'photos.$': 1 })
      .lean();
    const before = doc && Array.isArray(doc.photos) ? doc.photos[0] : null;
    if (!before) return { purged: false, file: null };

    // Lo que enseñaba esta foto a otros: fuera
    try {
      await Notification.deleteMany({ event: _id, photoId: String(photoId), type: { $in: ['new_event_photo', 'photo_reaction'] } });
    } catch (e) {
      console.warn('[rejectedPhotos] no se pudieron borrar sus notificaciones:', e?.message || e);
    }

    const raw = rawPhotoValue(before);
    if (!localUploadPath(raw)) return { purged: true, file: 'external' };
    const existed = (await storedFilePaths(raw)).length > 0;
    try {
      await unlinkPhotoFiles(raw);
    } catch (e) {
      console.warn('[rejectedPhotos] no se pudo borrar el archivo:', { eventId: String(eventId), photoId }, e?.message || e);
      return { purged: true, file: 'error' };
    }
    return { purged: true, file: existed ? 'deleted' : 'missing' };
  } catch (e) {
    console.warn('[rejectedPhotos] purgeRejectedPhoto falló:', { eventId: String(eventId), photoId }, e?.message || e);
    return { purged: false, file: null };
  }
}

module.exports = {
  DEFAULT_AI_GRACE_DAYS,
  aiGraceDays,
  hasStoredFile,
  purgeReason,
  purgeRejectedPhoto,
  storedFilePaths,
};
