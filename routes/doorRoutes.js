// routes/doorRoutes.js
// Login del equipo de puerta (montado en /api/door).
//   POST /api/door/login { doorSlug, username, pin } -> { ok, token, expiresAt, staff:{ name }, club:{ name, logo } }
//   GET  /api/door/me (Authorization: Bearer <token de puerta>)
// Seguridad: 5 fallos seguidos bloquean a ESE usuario 15 min; además rate limit por IP.
// El error es siempre el mismo («Usuario o PIN incorrectos»): no revela si existe
// la puerta, el usuario, si está desactivado o bloqueado.
const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const router = express.Router();

const Club = require('../models/Club');
const DoorStaff = require('../models/DoorStaff');
const { findClubUserByKey } = require('../utils/clubOwner');
const { signDoorToken, doorAuth, DOOR_TOKEN_TTL_MS } = require('../utils/doorAuth');

let User = null;
try { User = require('../models/User'); } catch (_) {}

const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MS = 15 * 60 * 1000;
const GENERIC_ERROR = { ok: false, error: 'invalid_credentials', message: 'Usuario o PIN incorrectos' };
// Hash de relleno: si el usuario no existe se compara igual (mismo tiempo de respuesta)
const DUMMY_HASH = bcrypt.hashSync('000000-no-user', 10);

// 30 peticiones cada 15 min por IP (DOOR_LOGIN_RATE_LIMIT_IP para ajustarlo).
// Misma configuración para el login y para la ficha pública del club, cada uno
// con su contador (abrir la página no gasta intentos de login).
function doorIpLimiter(prefix) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: () => Number(process.env.DOOR_LOGIN_RATE_LIMIT_IP) || 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => prefix + (rateLimit.ipKeyGenerator ? rateLimit.ipKeyGenerator(req.ip) : req.ip),
    handler: (_req, res) =>
      res.status(429).json({ ok: false, error: 'rate_limited', message: 'Demasiados intentos. Prueba más tarde.' }),
  });
}
const doorLoginLimiter = doorIpLimiter('door-login:');
const doorClubLimiter = doorIpLimiter('door-club:');

function str(v, max = 100) {
  return typeof v === 'string' ? v.trim().slice(0, max) : typeof v === 'number' ? String(v) : '';
}

function absUrl(req, p) {
  if (!p) return null;
  const s = String(p);
  if (/^https?:\/\//i.test(s)) return s;
  return `${req.protocol}://${req.get('host')}/${s.replace(/^\/+/, '')}`;
}

/** Logo del club: foto de perfil de la cuenta club dueña (el Club no tiene logo propio). */
async function clubLogo(req, club) {
  try {
    if (!User) return null;
    const owner = await findClubUserByKey(club.ownerUserId);
    if (!owner) return null;
    const u = await User.findById(owner._id).select('profilePicture').lean();
    return absUrl(req, u?.profilePicture);
  } catch (_) {
    return null;
  }
}

router.post('/login', doorLoginLimiter, async (req, res) => {
  try {
    const body = req.body || {};
    const doorSlug = str(body.doorSlug).toLowerCase();
    const username = str(body.username, 64).toLowerCase();
    const pin = str(body.pin, 16);
    // ⚠️ Nunca loguear el PIN

    let club = null;
    let staff = null;
    if (doorSlug && username) {
      club = await Club.findOne({ slug: doorSlug }).select('_id name slug ownerUserId').lean();
      if (club) {
        staff = await DoorStaff.findOne({ club: club._id, username })
          .select('_id club name pinHash active tokenVersion lockedUntil failedAttempts')
          .lean();
      }
    }

    const now = new Date();
    const locked = !!(staff && staff.lockedUntil && new Date(staff.lockedUntil) > now);
    const pinOk = await bcrypt.compare(pin || '-', staff && !locked ? staff.pinHash : DUMMY_HASH);

    if (!staff || locked || staff.active !== true || !pinOk) {
      // Contar el fallo solo si hay usuario, está activo y no estaba ya bloqueado
      if (staff && !locked && staff.active === true && !pinOk) {
        const upd = await DoorStaff.findOneAndUpdate(
          { _id: staff._id },
          { $inc: { failedAttempts: 1 } },
          { new: true }
        )
          .select('failedAttempts')
          .lean();
        if (upd && upd.failedAttempts >= MAX_FAILED_ATTEMPTS) {
          await DoorStaff.updateOne(
            { _id: staff._id },
            { $set: { lockedUntil: new Date(now.getTime() + LOCK_MS), failedAttempts: 0 } }
          );
          console.warn('[door] usuario bloqueado 15 min por fallos de PIN', {
            staffId: String(staff._id),
            clubId: String(staff.club),
            ip: req.ip,
          });
        }
      }
      return res.status(401).json(GENERIC_ERROR);
    }

    await DoorStaff.updateOne(
      { _id: staff._id },
      { $set: { failedAttempts: 0, lockedUntil: null, lastLoginAt: now } }
    );

    const token = signDoorToken(staff);
    return res.json({
      ok: true,
      token,
      expiresAt: new Date(now.getTime() + DOOR_TOKEN_TTL_MS),
      staff: { name: staff.name },
      club: { name: club.name, logo: await clubLogo(req, club) },
    });
  } catch (e) {
    console.error('[door] login error:', e?.message || e);
    return res.status(500).json({ ok: false, error: 'server_error' });
  }
});

// GET /api/door/club/:slug (público): solo { name, logo } para la pantalla de login
router.get('/club/:slug', doorClubLimiter, async (req, res) => {
  try {
    const slug = str(req.params.slug).toLowerCase();
    const club = slug ? await Club.findOne({ slug }).select('_id name ownerUserId').lean() : null;
    if (!club) return res.status(404).json({ ok: false, error: 'not_found' });
    return res.json({ name: club.name, logo: await clubLogo(req, club) });
  } catch (e) {
    console.error('[door] club error:', e?.message || e);
    return res.status(500).json({ ok: false, error: 'server_error' });
  }
});

router.get('/me', doorAuth, async (req, res) => {
  const { staff, club, payload } = req.door;
  return res.json({
    ok: true,
    staff: { name: staff.name, username: staff.username },
    club: { name: club.name, logo: await clubLogo(req, club) },
    doorSlug: club.slug || null,
    expiresAt: payload.exp ? new Date(payload.exp * 1000) : null,
  });
});

module.exports = router;
