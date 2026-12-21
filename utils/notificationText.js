// utils/notificationText
// Título y cuerpo de una notificación (bandeja + push) en el idioma del
// DESTINATARIO, al crearla. Los datos con los que se ha escrito van también en
// meta para que la app pueda redactarla de nuevo en su idioma:
//   meta.textKey   tipo de texto (photo_reaction, follow, promotion_level_up…)
//   meta.language  idioma en el que se ha escrito (es | ca | en | fr)
//   meta.<dato>    actorName, buyerName, eventTitle, clubName, missionTitle, levelNumber
// Sin idioma guardado = es (exactamente el texto de siempre). Nunca lanza.
const { t } = require('./i18n');
const { languageOf, DEFAULT_LANGUAGE } = require('./userLanguage');

// Dato que falta -> texto de respaldo en el idioma ("Alguien", "un evento", "Tu club")
const FALLBACKS = {
  actorName: 'notif.someone',
  buyerName: 'notif.someone',
  eventTitle: 'notif.an_event',
  clubName: 'notif.your_club',
};

const blank = (v) => v === null || v === undefined || String(v).trim() === '';

/** Idioma de un usuario por id (sin usuario o fallo -> es). */
async function languageForUser(userId) {
  try {
    if (!userId) return DEFAULT_LANGUAGE;
    const User = require('../models/User');
    const u = await User.findById(userId).select('language').lean();
    return languageOf(u);
  } catch (_) {
    return DEFAULT_LANGUAGE;
  }
}

/** Idiomas de varios usuarios: Map(idString -> idioma). Los que falten, es. */
async function languagesForUsers(userIds = []) {
  const map = new Map();
  try {
    const ids = Array.from(new Set((userIds || []).map(String).filter(Boolean)));
    if (!ids.length) return map;
    const User = require('../models/User');
    const users = await User.find({ _id: { $in: ids } }).select('language').lean();
    for (const u of users) map.set(String(u._id), languageOf(u));
  } catch (_) { /* todos es */ }
  return map;
}

/**
 * { title, body, meta } de la notificación `key` en `lang`.
 * opts.generic: usa notif.<key>.body_generic (p. ej. misión sin título).
 * opts.variant: añade _<variant> a la clave del cuerpo (p. ej. body_no_reason,
 *               body_generic_no_reason).
 */
function notificationText(lang, key, params = {}, opts = {}) {
  const language = languageOf({ language: lang });
  const data = {};
  for (const [k, v] of Object.entries(params || {})) {
    data[k] = blank(v) && FALLBACKS[k] ? t(language, FALLBACKS[k]) : v;
  }
  const bodyKey = `notif.${key}.body${opts.generic ? '_generic' : ''}${opts.variant ? `_${opts.variant}` : ''}`;
  return {
    title: t(language, `notif.${key}.title`, data),
    body: t(language, bodyKey, data),
    meta: { textKey: key, language, ...data },
  };
}

module.exports = { notificationText, languageForUser, languagesForUsers };
