// utils/blocks.js
// Bloqueos entre usuarios (User.blockedUsers = [{ user, at }] de quien bloquea).
// Las dos direcciones cuentan: si A bloquea a B, ninguno ve al otro.
//   blockedIdSet(userId): ids bloqueados por él + ids que le han bloqueado
//   blockUser / unblockUser: idempotentes
const mongoose = require('mongoose');
const User = require('../models/User');
const Notification = require('../models/Notification');

const oid = (v) => new mongoose.Types.ObjectId(String(v));
const modified = (r) => Number(r?.nModified ?? r?.modifiedCount ?? 0) > 0;

/** Set de ids (string) con bloqueo en cualquier dirección respecto a userId. */
async function blockedIdSet(userId) {
  const out = new Set();
  if (!userId || !mongoose.isValidObjectId(String(userId))) return out;
  const [me, by] = await Promise.all([
    User.findById(userId).select('blockedUsers').lean(),
    User.find({ 'blockedUsers.user': oid(userId) }).select('_id').lean(),
  ]);
  for (const b of (me && me.blockedUsers) || []) if (b && b.user) out.add(String(b.user));
  for (const u of by) out.add(String(u._id));
  return out;
}

/** ¿Bloqueo entre a y b en cualquier dirección? (una consulta) */
async function isBlockedPair(a, b) {
  if (!a || !b || String(a) === String(b)) return false;
  return !!(await User.exists({
    $or: [
      { _id: oid(a), 'blockedUsers.user': oid(b) },
      { _id: oid(b), 'blockedUsers.user': oid(a) },
    ],
  }));
}

/**
 * meId bloquea a targetId: lo apunta (una vez), quita el seguimiento y las
 * solicitudes en los DOS sentidos (contadores correctos) y borra las
 * notificaciones entre ellos. -> { added }
 */
async function blockUser(meId, targetId) {
  const { removeFollowEdge, syncFollowedUsersPromotionCounter } = require('../controllers/socialController');
  const r = await User.updateOne(
    { _id: oid(meId), 'blockedUsers.user': { $ne: oid(targetId) } },
    { $push: { blockedUsers: { user: oid(targetId), at: new Date() } } }
  );
  // Seguimiento y solicitudes, en los dos sentidos (removeFollowEdge quita
  // también las solicitudes y ajusta los contadores solo si había algo)
  await removeFollowEdge(meId, targetId);
  await removeFollowEdge(targetId, meId);
  await Promise.all([
    syncFollowedUsersPromotionCounter(meId),
    syncFollowedUsersPromotionCounter(targetId),
    Notification.deleteMany({
      $or: [
        { user: oid(meId), actor: oid(targetId) },
        { user: oid(targetId), actor: oid(meId) },
      ],
    }),
  ]);
  const counts = await recountFollowCounts(meId, targetId);
  return { added: modified(r), ...counts };
}

async function unblockUser(meId, targetId) {
  const r = await User.updateOne(
    { _id: oid(meId), 'blockedUsers.user': oid(targetId) },
    { $pull: { blockedUsers: { user: oid(targetId) } } }
  );
  const counts = await recountFollowCounts(meId, targetId);
  return { removed: modified(r), ...counts };
}

/**
 * Contadores = tamaño real de las listas de los DOS usuarios (como el borrado
 * de cuenta). El $inc de removeFollowEdge falla con contadores desfasados o
 * ausentes (usuarios antiguos: -1). -> { followersCount, followingCount } de meId
 */
async function recountFollowCounts(meId, targetId) {
  await User.collection.updateMany({ _id: { $in: [oid(meId), oid(targetId)] } }, [
    {
      $set: {
        followersCount: { $size: { $ifNull: ['$followers', []] } },
        followingCount: { $size: { $ifNull: ['$following', []] } },
      },
    },
  ]);
  const me = await User.findById(meId).select('followersCount followingCount').lean();
  return { followersCount: Number(me?.followersCount || 0), followingCount: Number(me?.followingCount || 0) };
}

/** Ids (string) de las cuentas suspendidas por moderación (índice parcial: pocas). */
async function suspendedIdSet() {
  const rows = await User.find({ suspendedAt: { $type: 'date' } }).select('_id').lean();
  return new Set(rows.map((u) => String(u._id)));
}

/**
 * Quién no debe aparecer en las listas sociales para este usuario: bloqueos
 * (cualquier dirección) y cuentas suspendidas. Sin usuario: solo suspendidas.
 */
async function hiddenIdSet(userId) {
  if (!userId || !mongoose.isValidObjectId(String(userId))) return suspendedIdSet();
  const out = new Set();
  // Dos consultas (como blockedIdSet): mis bloqueos, y quien me ha bloqueado o
  // está suspendido (cada rama del $or usa su índice)
  const [me, others] = await Promise.all([
    User.findById(userId).select('blockedUsers').lean(),
    User.find({ $or: [{ 'blockedUsers.user': oid(userId) }, { suspendedAt: { $type: 'date' } }] }).select('_id').lean(),
  ]);
  for (const b of (me && me.blockedUsers) || []) if (b && b.user) out.add(String(b.user));
  for (const u of others) out.add(String(u._id));
  return out;
}

module.exports = { blockedIdSet, isBlockedPair, blockUser, unblockUser, suspendedIdSet, hiddenIdSet };
