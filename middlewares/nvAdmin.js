// middlewares/nvAdmin.js
// Acceso del ADMIN DE NIGHTVIBE (Pau) a las rutas internas (/api/admin/fees).
// Solo con la cabecera x-nv-admin-token igual a la variable NV_ADMIN_TOKEN,
// comparada con crypto.timingSafeEqual. Sin sesión de usuario: ningún club,
// manager o promotor puede entrar aunque tenga sesión.
//
//   NV_ADMIN_TOKEN sin definir (o vacía) -> 404: las rutas no existen.
//   Cabecera ausente o incorrecta         -> 401 genérico.
//   Más de 30 peticiones / 15 min por IP  -> 429 (cuenta también las fallidas).
//
// La clave NUNCA se escribe en los logs.
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');

const HEADER = 'x-nv-admin-token';

function configuredToken() {
  const t = process.env.NV_ADMIN_TOKEN;
  return typeof t === 'string' && t.trim() ? t.trim() : null;
}

/**
 * Comparación en tiempo constante. Se comparan los SHA-256 (32 bytes siempre)
 * porque timingSafeEqual exige la misma longitud y así tampoco se filtra la
 * longitud de la clave.
 */
function sameSecret(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

/** 404 idéntico al de una ruta inexistente de Express si no hay clave configurada. */
function disabledIfNoToken(req, res, next) {
  if (!configuredToken()) return res.status(404).send(`Cannot ${req.method} ${req.baseUrl}${req.path}`);
  return next();
}

const nvAdminLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30, // por IP (app.set('trust proxy', 1) en index.js)
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res) => res.status(429).json({ error: 'too_many_requests', message: 'Demasiadas peticiones' }),
});

function checkToken(req, res, next) {
  const expected = configuredToken();
  if (!expected) return res.status(404).send(`Cannot ${req.method} ${req.baseUrl}${req.path}`);
  const given = req.get(HEADER);
  if (typeof given !== 'string' || !given || !sameSecret(given.trim(), expected)) {
    console.warn(`[nv-admin] acceso denegado ${req.method} ${req.baseUrl}${req.path} ip=${req.ip}`);
    return res.status(401).json({ error: 'unauthorized', message: 'No autorizado' });
  }
  return next();
}

/** Cadena de middlewares: 404 si está desactivado, límite por IP y clave. */
const requireNvAdmin = [disabledIfNoToken, nvAdminLimiter, checkToken];

/** Registro de un cambio hecho por el admin (qué, valores, IP). Nunca la clave. */
function logNvAdminChange(req, what, data = {}) {
  console.log(`[nv-admin] ${what} ${JSON.stringify(data)} ip=${req.ip}`);
}

module.exports = { requireNvAdmin, logNvAdminChange, HEADER };
