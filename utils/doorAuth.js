// utils/doorAuth.js
// Sesiones del equipo de puerta (JWT { role:'door', clubId, staffId, tokenVersion }, 14 h).
//
// ⚠️ Aislamiento: el token de puerta se firma con un secreto PROPIO (DOOR_JWT_SECRET o,
// si no existe, uno derivado de JWT_SECRET) y audiencia 'nv-door'. Así ningún
// middleware que verifica JWT_SECRET (anyAuth, authenticateToken…) lo acepta.
// Además doorTokenGuard responde 403 si llega un token de puerta a cualquier ruta
// que no sea las de la puerta (ver DOOR_ALLOWED_PATHS).
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const DoorStaff = require('../models/DoorStaff');
const Club = require('../models/Club');

const DOOR_ROLE = 'door';
const DOOR_AUDIENCE = 'nv-door';
const DOOR_TOKEN_TTL = '14h';
const DOOR_TOKEN_TTL_MS = 14 * 60 * 60 * 1000;

// Únicas rutas en las que un token de puerta vale (más todo /api/door/*)
const DOOR_ALLOWED_PATHS = new Set(['/api/checkin', '/api/checkin/events']);
const DOOR_ALLOWED_PREFIX = '/api/door/';

// Aviso al arrancar (no rompe nada): sin DOOR_JWT_SECRET se deriva de JWT_SECRET
if (!(process.env.DOOR_JWT_SECRET || '').trim()) {
  console.warn(
    '⚠️ [door] DOOR_JWT_SECRET no está definida: los tokens del equipo de puerta se firman con un ' +
      'secreto DERIVADO de JWT_SECRET. Funciona, pero si cambias JWT_SECRET se cierran todas las ' +
      'sesiones de puerta. Define DOOR_JWT_SECRET (cadena aleatoria larga) en el entorno.' +
      (process.env.JWT_SECRET ? '' : ' ⚠️ JWT_SECRET tampoco está definida: el login de puerta no funcionará.')
  );
}

function doorSecret() {
  const own = (process.env.DOOR_JWT_SECRET || '').trim();
  if (own) return own;
  const base = process.env.JWT_SECRET || '';
  if (!base) return '';
  return crypto.createHmac('sha256', base).update('nv-door-token-v1').digest('hex');
}

function signDoorToken(staff) {
  const secret = doorSecret();
  if (!secret) throw new Error('door_secret_missing');
  return jwt.sign(
    {
      role: DOOR_ROLE,
      clubId: String(staff.club),
      staffId: String(staff._id),
      tokenVersion: Number(staff.tokenVersion) || 0,
    },
    secret,
    { expiresIn: DOOR_TOKEN_TTL, audience: DOOR_AUDIENCE }
  );
}

function header(req, name) {
  const v = req && req.headers ? req.headers[name] : undefined;
  return typeof v === 'string' ? v.trim() : '';
}

/** Token de puerta del request: Authorization: Bearer <token> (o sin «Bearer»). */
function extractDoorToken(req) {
  const h = header(req, 'authorization');
  if (!h) return '';
  return h.startsWith('Bearer ') ? h.slice(7).trim() : h;
}

/** Payload verificado (firma, caducidad, audiencia y rol) o null. Sin BD. */
function verifyDoorToken(token) {
  if (!token) return null;
  const secret = doorSecret();
  if (!secret) return null;
  try {
    const p = jwt.verify(token, secret, { audience: DOOR_AUDIENCE });
    if (!p || p.role !== DOOR_ROLE || !p.staffId || !p.clubId) return null;
    if (!mongoose.isValidObjectId(String(p.staffId)) || !mongoose.isValidObjectId(String(p.clubId))) return null;
    return p;
  } catch (_) {
    return null;
  }
}

/**
 * Sesión de puerta válida AHORA: token correcto + staff existente, activo, del
 * mismo club y con el mismo tokenVersion. -> { staff, club, payload } | null
 */
async function resolveDoorSession(req) {
  const payload = verifyDoorToken(extractDoorToken(req));
  if (!payload) return null;
  const staff = await DoorStaff.findOne({ _id: payload.staffId, club: payload.clubId })
    .select('_id club name username active tokenVersion')
    .lean();
  if (!staff || staff.active !== true) return null;
  if ((Number(staff.tokenVersion) || 0) !== (Number(payload.tokenVersion) || 0)) return null;
  const club = await Club.findById(staff.club).select('_id name slug ownerUserId managers').lean();
  if (!club) return null;
  return { staff, club, payload };
}

/** Middleware: exige sesión de puerta válida (401 si no). Deja req.door. */
async function doorAuth(req, res, next) {
  try {
    const door = await resolveDoorSession(req);
    if (!door) return res.status(401).json({ ok: false, reason: 'unauthorized' });
    req.door = door;
    return next();
  } catch (e) {
    console.error('[door] error validando la sesión:', e?.message || e);
    return res.status(500).json({ ok: false, reason: 'server_error' });
  }
}

/** ¿El request trae un token de puerta (aunque esté caducado o mal firmado)? */
function carriesDoorToken(req) {
  const candidates = [
    extractDoorToken(req),
    header(req, 'x-auth-token'),
    header(req, 'auth-token'),
    req.query && typeof req.query.token === 'string' ? req.query.token.trim() : '',
  ];
  for (const t of candidates) {
    if (!t) continue;
    const p = jwt.decode(t); // solo para BLOQUEAR: no hace falta verificar la firma
    if (!p || typeof p !== 'object') continue;
    const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
    if (p.role === DOOR_ROLE || aud.includes(DOOR_AUDIENCE)) return true;
  }
  return false;
}

/** Global: un token de puerta solo sirve para la puerta; cualquier otra ruta -> 403. */
function doorTokenGuard(req, res, next) {
  if (req.method === 'OPTIONS') return next();
  if (!carriesDoorToken(req)) return next();
  const path = String(req.path || '').replace(/\/+$/, '') || '/';
  if (DOOR_ALLOWED_PATHS.has(path) || path.startsWith(DOOR_ALLOWED_PREFIX)) return next();
  return res.status(403).json({ ok: false, reason: 'door_token_forbidden' });
}

module.exports = {
  DOOR_ROLE,
  DOOR_AUDIENCE,
  DOOR_TOKEN_TTL_MS,
  DOOR_ALLOWED_PATHS,
  signDoorToken,
  verifyDoorToken,
  extractDoorToken,
  resolveDoorSession,
  doorAuth,
  carriesDoorToken,
  doorTokenGuard,
};
