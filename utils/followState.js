// utils/followState.js
// Estado de seguimiento entre quien consulta (viewer) y un perfil (target), sin
// cargar listas: una agregación por lado que solo responde "¿está este id en
// tu array?" ($in en el servidor). Lo usan el perfil (GET /api/users/:id y
// /api/auth/:userId), las stats y las respuestas de seguir / dejar de seguir.
//
//   isFollowing    viewer sigue a target con la relación COMPLETA (viewer en
//                  target.followers Y target en viewer.following). Mismo
//                  criterio que canSee (utils/privacy.js) y las listas sociales.
//   requestPending viewer tiene una solicitud pendiente a target. Solo en un
//                  perfil privado: en uno público nunca (no hay nada que aceptar).
//   followsMe      target sigue a viewer (relación completa).
//   halfFollow     relación a medias (solo un lado): cuenta como "no le sigue".
const mongoose = require('mongoose');

const toOid = (v) => {
  if (v instanceof mongoose.Types.ObjectId) return v;
  const s = v == null ? '' : String(v._id != null ? v._id : v);
  return /^[a-fA-F0-9]{24}$/.test(s) ? new mongoose.Types.ObjectId(s) : null;
};

/** Perfil privado: los mismos campos que siempre ha mirado el seguimiento. */
const isPrivateProfile = (user) =>
  !!(user?.isPrivate || user?.privateProfile || user?.profilePrivate || user?.privacy === 'private');

const inArray = (field, id) => ({ $in: [id, { $ifNull: [`$${field}`, []] }] });

async function loadSide(User, id, other) {
  const [doc] = await User.aggregate([
    { $match: { _id: id } },
    {
      $project: {
        isPrivate: 1,
        privateProfile: 1,
        profilePrivate: 1,
        privacy: 1,
        followersCount: { $ifNull: ['$followersCount', { $size: { $ifNull: ['$followers', []] } }] },
        followingCount: { $ifNull: ['$followingCount', { $size: { $ifNull: ['$following', []] } }] },
        inFollowers: inArray('followers', other),
        inFollowing: inArray('following', other),
        inRequestsSent: inArray('followRequestsSent', other),
        inRequestsReceived: inArray('followRequestsReceived', other),
      },
    },
  ]);
  return doc || null;
}

/**
 * Estado entre viewer y target (ids de Mongo o documentos con _id).
 * Sin viewer (anónimo) o viewer === target: todo false.
 * -> { exists, isSelf, isPrivate, isFollowing, requestPending, followsMe,
 *      halfFollow, rawRequestPending, followersCount, followingCount }
 */
async function followState(viewerId, targetId) {
  const User = require('../models/User');
  const vid = toOid(viewerId);
  const tid = toOid(targetId);
  const none = { isFollowing: false, requestPending: false, followsMe: false, halfFollow: false, rawRequestPending: false };
  if (!tid) return { exists: false, isSelf: false, isPrivate: false, followersCount: 0, followingCount: 0, ...none };

  const isSelf = !!vid && vid.equals(tid);
  const [v, t] = await Promise.all([
    vid && !isSelf ? loadSide(User, vid, tid) : null,
    loadSide(User, tid, vid || tid),
  ]);
  if (!t) return { exists: false, isSelf, isPrivate: false, followersCount: 0, followingCount: 0, ...none };

  const isPrivate = isPrivateProfile(t);
  const base = { exists: true, isSelf, isPrivate, followersCount: t.followersCount || 0, followingCount: t.followingCount || 0 };
  if (!v) return { ...base, ...none };

  const isFollowing = !!(t.inFollowers && v.inFollowing);
  const rawRequestPending = !!(v.inRequestsSent || t.inRequestsReceived);
  return {
    ...base,
    isFollowing,
    requestPending: isPrivate && !isFollowing && rawRequestPending,
    followsMe: !!(v.inFollowers && t.inFollowing),
    halfFollow: !isFollowing && !!(t.inFollowers || v.inFollowing),
    rawRequestPending,
  };
}

module.exports = { followState, isPrivateProfile, toOid };
