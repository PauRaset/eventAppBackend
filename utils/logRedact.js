// utils/logRedact.js
// Red de seguridad para los logs: ningún email ni teléfono sale por
// console.log/info/warn/error/debug, venga de donde venga (un error E11000 de
// Mongo trae el valor duplicado, SendGrid repite el destinatario en sus
// errores, un objeto volcado entero…). Los logs propios ya no los escriben
// (identifican la orden por su id); esto tapa lo que se escape.
//
// Se instala UNA vez al arrancar (index.js). Si una línea no tiene nada que
// tapar, se escribe exactamente igual que antes (mismos argumentos); si tiene,
// se escribe ya formateada (util.format, como hace console) con:
//   email    -> [email]
//   teléfono -> [tel]   (+34…, 0034…, o 9 cifras sueltas empezando por 6-9)
// LOG_REDACT=off lo desactiva.
const util = require('util');

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
// Internacional (+ o 00 y 8-15 cifras, con espacios o guiones) o móvil/fijo
// español de 9 cifras suelto (no dentro de ids, serials ni otros números)
const PHONE_RE = /(?<![\w+])(?:\+|00)\d(?:[ -]?\d){7,14}(?![\w])|(?<![\w.+-])[6-9]\d{8}(?!\w|\.\d)/g;

/** Texto con los emails y teléfonos tapados. */
function redact(text) {
  if (typeof text !== 'string' || !text) return text;
  return text.replace(EMAIL_RE, '[email]').replace(PHONE_RE, '[tel]');
}

const METHODS = ['log', 'info', 'warn', 'error', 'debug'];
const INSTALLED = Symbol.for('nv.logRedact.installed');

/** Envuelve los métodos de `target` (console por defecto). Idempotente. */
function installLogRedaction(target = console) {
  if (!target || target[INSTALLED]) return false;
  if (String(process.env.LOG_REDACT || '').toLowerCase() === 'off') return false;
  for (const m of METHODS) {
    const orig = target[m];
    if (typeof orig !== 'function') continue;
    target[m] = function redactedLog(...args) {
      let out;
      try {
        const text = util.format(...args);
        const clean = redact(text);
        out = clean === text ? args : [clean];
      } catch (_) {
        out = args; // nunca romper un log por la red de seguridad
      }
      return orig.apply(target, out);
    };
  }
  Object.defineProperty(target, INSTALLED, { value: true });
  return true;
}

module.exports = { redact, installLogRedaction, EMAIL_RE, PHONE_RE };
