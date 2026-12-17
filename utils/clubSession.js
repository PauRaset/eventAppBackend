// utils/clubSession.js
// Sesión del PANEL del club (JWT del portal o Firebase) para el check-in.
// Mismo criterio de acceso que /api/clubs/:id/orders: dueño o manager del Club
// (getCallerAccess + clubHasPerson de routes/clubRoutes.js).
//
// ¿Qué club? La sesión no lo dice: si llega clubId (query o body) se usa ese y se
// comprueba el acceso; si no, el ÚNICO club del usuario. Con varios clubs y sin
// clubId -> club_required.
//
// -> null (no hay sesión válida) | { error: 400|403|404, reason } | { club, user }
const mongoose = require('mongoose');
const { optionalAnyAuth } = require('../middlewares/authMiddleware');
const { getCallerAccess, clubHasPerson } = require('../routes/clubRoutes');
const { publicDisplayName } = require('./publicName');
const Club = require('../models/Club');
let User = null;
try { User = require('../models/User'); } catch (_) {}

const CLUB_FIELDS = '_id name slug ownerUserId managers';

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** ¿Trae el request alguna credencial de sesión? (si no, ni lo intentamos) */
function hasCredentials(req) {
  const h = req.headers || {};
  return !!(h.authorization || h['x-auth-token'] || h['auth-token'] || (req.query && req.query.token));
}

async function authenticate(req) {
  await new Promise((resolve) => {
    // optionalAnyAuth nunca responde: valida JWT propio o Firebase y deja req.user.id
    Promise.resolve(optionalAnyAuth(req, null, resolve)).catch(() => resolve());
  });
  return req.user && req.user.id ? String(req.user.id) : null;
}

function requestedClubId(req) {
  const q = req.query && typeof req.query.clubId === 'string' ? req.query.clubId.trim() : '';
  const b = req.body && typeof req.body.clubId === 'string' ? req.body.clubId.trim() : '';
  return q || b || '';
}

async function resolveClubSession(req) {
  if (!hasCredentials(req)) return null;
  const uid = await authenticate(req);
  if (!uid) return null;

  const access = await getCallerAccess(req);
  if (!access.ids.size) return null;

  let club = null;
  const wanted = requestedClubId(req);
  if (wanted) {
    if (!mongoose.isValidObjectId(wanted)) return { error: 404, reason: 'club_not_found' };
    club = await Club.findById(wanted).select(CLUB_FIELDS).lean();
    if (!club) return { error: 404, reason: 'club_not_found' };
    if (!clubHasPerson(club, access)) return { error: 403, reason: 'forbidden' };
  } else {
    const keys = [...access.ids];
    const or = [{ ownerUserId: { $in: keys } }, { managers: { $in: keys } }];
    if (access.email) {
      const rx = new RegExp(`^\\s*${escapeRegex(access.email)}\\s*$`, 'i');
      or.push({ ownerUserId: rx }, { managers: rx });
    }
    const clubs = (await Club.find({ $or: or }).select(CLUB_FIELDS).limit(20).lean()).filter((c) =>
      clubHasPerson(c, access)
    );
    if (!clubs.length) return null; // sesión válida pero sin club: como sin credenciales
    if (clubs.length > 1) return { error: 400, reason: 'club_required' };
    club = clubs[0];
  }

  let name = '';
  if (User) {
    const mongoIds = [...access.ids].filter((v) => mongoose.isValidObjectId(v) && /^[a-f0-9]{24}$/i.test(v));
    const or = [{ firebaseUid: { $in: [...access.ids] } }];
    if (mongoIds.length) or.push({ _id: { $in: mongoIds } });
    const u = await User.findOne({ $or: or }).select('_id username entityName entName phoneNumber').lean();
    if (u) name = publicDisplayName(u) || '';
  }
  return { club, user: { name } };
}

module.exports = { resolveClubSession };
