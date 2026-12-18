// utils/clubOwner.js
// Resuelve el :clubId del panel a UN identificador estable del club:
// clubUserId = _id del User con rol club dueño. Es el mismo que guardan
// event.createdBy y el progreso de promociones (promotionClubKeyForEvent).
//
// :clubId puede ser (igual que en requireClubAccessByParam, routes/clubRoutes.js):
//  a) el _id de un documento Club -> su dueño es Club.ownerUserId, que puede ser
//     _id de User, uid de Firebase o email: se busca el User con rol club que
//     coincida. clubDoc = ese Club.
//  b) el _id del User con rol club -> clubUserId es ese mismo _id. clubDoc =
//     el Club cuyo ownerUserId sea su _id, su uid o su email (el más antiguo
//     si hubiera varios), o null.
// Los managers NO cuentan como dueño: dan acceso (lo comprueba el middleware),
// pero los promotores siempre cuelgan del User club dueño.
//
// Devuelve { clubUserId, clubDoc } | { error: 'club_not_found' | 'club_owner_unresolved' }
const Club = require('../models/Club');
const User = require('../models/User');

const HEX24 = /^[a-fA-F0-9]{24}$/;

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** User con rol club a partir de un ownerUserId (_id, uid de Firebase o email). */
async function findClubUserByKey(key) {
  const k = String(key || '').trim();
  if (!k) return null;
  const or = [];
  if (HEX24.test(k)) or.push({ _id: k });
  or.push({ firebaseUid: k });
  if (k.includes('@')) or.push({ email: new RegExp(`^${escapeRegex(k)}$`, 'i') });
  return User.findOne({ $or: or, role: 'club' }).select('_id').lean();
}

async function resolveClubOwner(rawClubId) {
  const raw = String(rawClubId || '');
  if (!HEX24.test(raw)) return { error: 'club_not_found' };

  // a) documento Club
  const club = await Club.findById(raw).select('_id ownerUserId').lean();
  if (club) {
    const owner = await findClubUserByKey(club.ownerUserId);
    if (!owner) return { error: 'club_owner_unresolved' };
    return { clubUserId: owner._id, clubDoc: club._id };
  }

  // b) User con rol club
  const user = await User.findById(raw).select('_id role firebaseUid email').lean();
  if (!user || user.role !== 'club') return { error: 'club_not_found' };
  const doc = await Club.findOne(ownedClubFilter(user)).sort({ createdAt: 1, _id: 1 }).select('_id').lean();
  return { clubUserId: user._id, clubDoc: doc ? doc._id : null };
}

/** Filtro de los Club cuyo DUEÑO (ownerUserId) es este usuario: _id, uid o email. */
function ownedClubFilter(user) {
  const keys = [String(user._id), user.firebaseUid].filter(Boolean);
  const or = [{ ownerUserId: { $in: keys } }];
  if (user.email && user.email.trim()) {
    or.push({ ownerUserId: new RegExp(`^${escapeRegex(user.email.trim())}$`, 'i') });
  }
  return { $or: or };
}

/**
 * Cuenta club que cambia su nombre visible (entityName): copia el nombre al
 * name de SU documento Club (el que posee; el más antiguo, como
 * resolveClubOwner), para que GET /api/clubs/mine lo devuelva. Solo el name:
 * el slug y lo demás no se tocan (updateOne, sin el pre-save). Los clubs que
 * solo gestiona como manager tampoco. Nunca lanza: el perfil ya está guardado.
 * `user`: { _id, role, firebaseUid?, email? }. -> true si cambió algo.
 */
async function syncOwnedClubName(user, name) {
  try {
    const n = typeof name === 'string' ? name.trim() : '';
    if (!user || user.role !== 'club' || !user._id || !n) return false;
    const doc = await Club.findOne(ownedClubFilter(user)).sort({ createdAt: 1, _id: 1 }).select('_id name').lean();
    if (!doc || doc.name === n) return false;
    await Club.updateOne({ _id: doc._id }, { $set: { name: n } });
    return true;
  } catch (e) {
    console.error('[syncOwnedClubName] error:', e && e.message);
    return false;
  }
}

module.exports = { resolveClubOwner, findClubUserByKey, ownedClubFilter, syncOwnedClubName };
