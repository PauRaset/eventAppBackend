// utils/userLanguage.js
// Idioma del usuario (User.language): 'es' | 'ca' | 'en' | 'fr'. Sin valor = 'es'.
// Se guarda desde PATCH /api/users/me { language } o desde la cabecera
// Accept-Language que manda la app, SOLO en /api/auth/firebase, /api/users/me
// y /api/users/me/onboarding, y solo si cambia (una escritura condicional).
// Nunca lanza: un fallo aquí no puede tumbar el login ni el perfil.

const LANGUAGES = ['es', 'ca', 'en', 'fr'];
const DEFAULT_LANGUAGE = 'es';

/** 'ca', 'CA', 'ca-ES', 'ca_ES' -> 'ca'; otro -> null. */
function normalizeLanguage(v) {
  if (typeof v !== 'string') return null;
  const base = v.trim().toLowerCase().split(/[-_]/)[0];
  return LANGUAGES.includes(base) ? base : null;
}

/** Idioma de un usuario (lean o doc), con el respaldo en español. */
function languageOf(user) {
  return normalizeLanguage(user && user.language) || DEFAULT_LANGUAGE;
}

/**
 * Primer idioma admitido de Accept-Language según su q (empates: el orden).
 * "ca-ES,ca;q=0.9,es;q=0.8" -> 'ca'; "de-DE,de" -> null (no se guarda nada).
 */
function parseAcceptLanguage(header) {
  if (typeof header !== 'string' || !header.trim()) return null;
  const items = header.split(',').slice(0, 20).map((part, i) => {
    const [tag, ...params] = part.trim().split(';');
    let q = 1;
    for (const p of params) {
      const m = /^\s*q\s*=\s*([0-9.]+)\s*$/i.exec(p);
      if (m) q = Number(m[1]);
    }
    return { lang: normalizeLanguage(tag), q: Number.isFinite(q) ? q : 0, i };
  });
  const best = items.filter((x) => x.lang && x.q > 0).sort((a, b) => b.q - a.q || a.i - b.i)[0];
  return best ? best.lang : null;
}

/**
 * Guarda el idioma de Accept-Language en el usuario si es uno de los admitidos
 * y distinto del guardado (filtro $ne: sin escritura si ya es el mismo).
 * -> el idioma guardado o null. Nunca lanza.
 */
async function rememberLanguageFromRequest(req, userId) {
  try {
    const lang = parseAcceptLanguage(req && req.headers && req.headers['accept-language']);
    if (!lang || !userId) return null;
    const User = require('../models/User'); // perezoso: utils/i18n usa este módulo sin la BD
    await User.updateOne({ _id: userId, language: { $ne: lang } }, { $set: { language: lang } });
    return lang;
  } catch (e) {
    console.warn('[language] no se pudo guardar el idioma:', e && e.message);
    return null;
  }
}

/**
 * Idioma de una orden (email de entradas, PDF, reintentos y reenvío): el del
 * perfil del comprador; si no tiene, el primero admitido de Accept-Language;
 * si tampoco, undefined (la orden se queda sin idioma = español). Nunca lanza.
 */
function orderLanguage({ user = null, req = null, acceptLanguage } = {}) {
  try {
    const header = acceptLanguage !== undefined ? acceptLanguage : req && req.headers && req.headers['accept-language'];
    return normalizeLanguage(user && user.language) || parseAcceptLanguage(header) || undefined;
  } catch (_) {
    return undefined;
  }
}

module.exports = { LANGUAGES, DEFAULT_LANGUAGE, normalizeLanguage, languageOf, parseAcceptLanguage, rememberLanguageFromRequest, orderLanguage };
