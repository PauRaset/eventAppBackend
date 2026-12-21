// utils/i18n
// t(lang, clave, params): texto en 'es' | 'ca' | 'en' | 'fr' con respaldo en
// español (y, si tampoco existe, la propia clave). Parámetros {nombre}.
// formatDate(lang, fecha, estilo): Intl en ese idioma y SIEMPRE en
// Europe/Madrid. Ninguna de las dos lanza nunca.
const { normalizeLanguage, DEFAULT_LANGUAGE } = require('../userLanguage');

const DICTS = {
  es: require('./es'),
  ca: require('./ca'),
  en: require('./en'),
  fr: require('./fr'),
};

const TIME_ZONE = 'Europe/Madrid';
const INTL_LOCALE = { es: 'es-ES', ca: 'ca-ES', en: 'en-GB', fr: 'fr-FR' };

function langOrDefault(lang) {
  return normalizeLanguage(lang) || DEFAULT_LANGUAGE;
}

function lookup(dict, key) {
  if (!dict || typeof key !== 'string') return undefined;
  if (Object.prototype.hasOwnProperty.call(dict, key)) return dict[key];
  return undefined;
}

function interpolate(text, params) {
  if (!params || typeof params !== 'object') return text;
  return text.replace(/\{(\w+)\}/g, (m, name) =>
    Object.prototype.hasOwnProperty.call(params, name) && params[name] !== null && params[name] !== undefined
      ? String(params[name])
      : m
  );
}

/** Texto traducido. Nunca lanza: idioma desconocido -> es; clave sin texto -> es -> la clave. */
function t(lang, key, params) {
  try {
    const l = langOrDefault(lang);
    let text = lookup(DICTS[l], key);
    if (typeof text !== 'string') text = lookup(DICTS[DEFAULT_LANGUAGE], key);
    if (typeof text !== 'string') return String(key);
    return interpolate(text, params);
  } catch (_) {
    // Algo roto en ese idioma (diccionario, parámetros…): el texto en español
    try {
      const es = lookup(DICTS[DEFAULT_LANGUAGE], key);
      return typeof es === 'string' ? interpolate(es, params) : String(key);
    } catch (__) {
      return String(key);
    }
  }
}

const DATE_STYLES = {
  // «20 dic 2026, 23:30»
  datetime: { dateStyle: 'medium', timeStyle: 'short' },
  // «20 dic 2026»
  date: { dateStyle: 'medium' },
  // «sábado, 20 de diciembre, 23:30»
  long: { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' },
  // «23:30»
  time: { hour: '2-digit', minute: '2-digit' },
};

/** Fecha formateada en el idioma y en hora de Madrid. Fecha inválida -> ''. Nunca lanza. */
function formatDate(lang, value, style = 'datetime') {
  try {
    if (value === null || value === undefined || value === '') return '';
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    const opts = { ...(DATE_STYLES[style] || DATE_STYLES.datetime), timeZone: TIME_ZONE };
    try {
      return new Intl.DateTimeFormat(INTL_LOCALE[langOrDefault(lang)], opts).format(d);
    } catch (_) {
      return new Intl.DateTimeFormat(INTL_LOCALE[DEFAULT_LANGUAGE], opts).format(d);
    }
  } catch (_) {
    try { return new Date(value).toISOString().slice(0, 16).replace('T', ' '); } catch (__) { return ''; }
  }
}

module.exports = { t, formatDate, TIME_ZONE, INTL_LOCALE, DICTS };
