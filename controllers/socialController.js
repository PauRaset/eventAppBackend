// controllers/socialController.js
const mongoose = require('mongoose');
const User = require('../models/User');
const Notification = require('../models/Notification');
const { sendPushNotificationToUser } = require('../utils/sendPushNotification');
const { notificationText, languageForUser } = require('../utils/notificationText');
const UserClubPromotionProgress = require('../models/UserClubPromotionProgress');
// Estado de seguimiento calculado (relación completa, solicitudes) sin cargar listas
const { followState, followStatesFor } = require('../utils/followState');
// Bloqueos (las dos direcciones): utils/blocks.js. Se carga al usarse (blocks
// también usa este controlador).
const blocks = () => require('../utils/blocks');
const NOT_FOUND_USER = { message: 'Usuario no encontrado' };
// Nombres públicos: nunca nada derivado del teléfono (utils/publicName.js)
const {
  publicUsername,
  publicDisplayName,
  sanitizePublicUser,
  NOT_PHONE_DERIVED_USERNAME,
} = require('../utils/publicName');

// Helpers
const oid = (v) => {
  try {
    return typeof v === 'string' && mongoose.Types.ObjectId.isValid(v) ? new mongoose.Types.ObjectId(v) : v;
  } catch {
    return v;
  }
};
// _id de Mongo de verdad: 24 hex (o un ObjectId). mongoose.isValid acepta
// cualquier texto de 12 caracteres, y un uid de Firebase así se tomaba por _id.
const isObjectId = (v) =>
  v instanceof mongoose.Types.ObjectId || (typeof v === 'string' && /^[a-fA-F0-9]{24}$/.test(v));
const pickUserId = (req) => req.userId || req.user?.id || req.user?._id;

const syncFollowedUsersPromotionCounter = async (userId) => {
  try {
    if (!userId) return;

    const user = await User.findById(userId).select('_id following');
    if (!user) return;

    const followedUsersCount = Array.isArray(user.following) ? user.following.length : 0;

    await UserClubPromotionProgress.updateMany(
      { user: oid(user._id) },
      {
        $set: {
          'counters.followedUsers': followedUsersCount,
        },
      }
    );

    console.log('[promotions][followedUsers] synced user=', String(user._id), 'count=', followedUsersCount);
  } catch (err) {
    console.error('[promotions][followedUsers] sync error', err);
  }
};

// Nombre en notificaciones ("X empezó a seguirte"): público, nunca del teléfono
const displayNameForUser = (user) => (user ? publicUsername(user) : 'Alguien');

const previewImageForUser = (user) => {
  return (
    user?.profilePicture ||
    user?.profilePic ||
    user?.avatar ||
    user?.photoURL ||
    user?.photoUrl ||
    null
  );
};

const isPrivateProfile = (user) => {
  return !!(
    user?.isPrivate ||
    user?.privateProfile ||
    user?.profilePrivate ||
    user?.privacy === 'private'
  );
};

const createFollowNotification = async ({ actor, target, isRequest = false }) => {
  try {
    if (!actor?._id || !target?._id) return;
    if (String(actor._id) === String(target._id)) return;

    const actorName = displayNameForUser(actor);
    // Texto en el idioma de quien la recibe (sin idioma = es, el de siempre)
    const text = notificationText(await languageForUser(target._id), isRequest ? 'follow_request' : 'follow', {
      actorName: actor ? publicUsername(actor) : null,
    });

    const notification = await Notification.findOneAndUpdate(
      {
        user: target._id,
        actor: actor._id,
        type: isRequest ? 'follow_request' : 'follow',
      },
      {
        $set: {
          title: text.title,
          body: text.body,
          routeTarget: isRequest
            ? `follow_request:${actor._id}`
            : `profile:${actor._id}`,
          previewImage: previewImageForUser(actor),
          read: false,
          readAt: null,
          pushSent: false,
          meta: {
            ...text.meta,
            actorUsername: actorName,
            requestPending: !!isRequest,
          },
        },
        $setOnInsert: {
          user: target._id,
          actor: actor._id,
          type: isRequest ? 'follow_request' : 'follow',
        },
      },
      {
        upsert: true,
        new: true,
        setDefaultsOnInsert: true,
      }
    );

    if (notification?._id) {
      await sendPushNotificationToUser(target._id, notification);
    }
  } catch (err) {
    console.warn('[notifications][follow] create failed:', err?.message || err);
  }
};

// follow_accepted: B (requester) recibe "{A} ha aceptado tu solicitud" con push.
// Una por pareja (upsert): aceptar dos veces no la duplica.
const createFollowAcceptedNotification = async ({ owner, requester }) => {
  try {
    if (!owner?._id || !requester?._id) return;
    const ownerName = displayNameForUser(owner);
    const text = notificationText(await languageForUser(requester._id), 'follow_accepted', {
      actorName: publicUsername(owner),
    });
    const notification = await Notification.findOneAndUpdate(
      { user: requester._id, actor: owner._id, type: 'follow_accepted' },
      {
        $set: {
          title: text.title,
          body: text.body,
          routeTarget: `profile:${owner._id}`,
          previewImage: previewImageForUser(owner),
          read: false,
          readAt: null,
          pushSent: false,
          meta: { ...text.meta, actorUsername: ownerName },
        },
        $setOnInsert: { user: requester._id, actor: owner._id, type: 'follow_accepted' },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
    if (notification?._id) await sendPushNotificationToUser(requester._id, notification);
  } catch (err) {
    console.warn('[notifications][follow_accepted] create failed:', err?.message || err);
  }
};

const clearFollowRequestNotification = async ({ actorId, targetId }) => {
  try {
    if (!actorId || !targetId) return;

    await Notification.deleteMany({
      user: targetId,
      actor: actorId,
      type: 'follow_request',
    });
  } catch (err) {
    console.warn('[notifications][follow_request] clear failed:', err?.message || err);
  }
};

// ———————————————————————————————————————————————————————————————————————
// Seguimientos: alta y baja con contadores CORRECTOS
// El $inc va en la MISMA operación que el cambio del array y condicionado a
// que el cambio ocurra de verdad (filtro: ya estaba / no estaba). Antes el
// $inc era incondicional: dejar de seguir a quien no seguías restaba 1, y dos
// "seguir" a la vez sumaban 2. Cada lado se ajusta a su propio array.
// ———————————————————————————————————————————————————————————————————————
const wasModified = (r) => Number(r?.nModified ?? r?.modifiedCount ?? 0) > 0;

/** followerId empieza a seguir a followeeId. Devuelve { added } (false si ya lo seguía). */
const addFollowEdge = async (followerId, followeeId) => {
  const follower = oid(followerId);
  const followee = oid(followeeId);
  const [a, b] = await Promise.all([
    User.updateOne(
      { _id: follower, following: { $ne: followee } },
      { $addToSet: { following: followee }, $inc: { followingCount: 1 } }
    ),
    User.updateOne(
      { _id: followee, followers: { $ne: follower } },
      { $addToSet: { followers: follower }, $inc: { followersCount: 1 } }
    ),
  ]);
  // La solicitud pendiente (si la había) deja de estarlo
  await Promise.all([
    User.updateOne({ _id: follower }, { $pull: { followRequestsSent: followee } }),
    User.updateOne({ _id: followee }, { $pull: { followRequestsReceived: follower } }),
  ]);
  return { added: wasModified(a) || wasModified(b) };
};

/** followerId deja de seguir a followeeId. Devuelve { removed } (false si no lo seguía). */
const removeFollowEdge = async (followerId, followeeId) => {
  const follower = oid(followerId);
  const followee = oid(followeeId);
  const [a, b] = await Promise.all([
    User.updateOne(
      { _id: follower, following: followee },
      { $pull: { following: followee }, $inc: { followingCount: -1 } }
    ),
    User.updateOne(
      { _id: followee, followers: follower },
      { $pull: { followers: follower }, $inc: { followersCount: -1 } }
    ),
  ]);
  await Promise.all([
    User.updateOne({ _id: follower }, { $pull: { followRequestsSent: followee } }),
    User.updateOne({ _id: followee }, { $pull: { followRequestsReceived: follower } }),
  ]);
  return { removed: wasModified(a) || wasModified(b) };
};

// Safe resolve user by key (either ObjectId or firebaseUid)
const resolveUserByKey = async (key) => {
  if (!key) return null;
  if (isObjectId(key)) {
    try {
      return await User.findById(key);
    } catch {
      // ignore cast errors
      return null;
    }
  }
  // fallback to firebaseUid
  return await User.findOne({ firebaseUid: key });
};

// ———————————————————————————————————————————————————————————————————————
// Seguir / solicitar / dejar de seguir / cancelar solicitud
// Siempre con la relación COMPLETA (utils/followState): una relación a medias
// (solo un lado) cuenta como "no le sigo". Antes bastaba con estar en
// target.followers: quien la app veía como "Seguir" pulsaba y DEJABA de seguir.
// Los endpoints explícitos son idempotentes (dos toques seguidos no deshacen
// nada) y todas las respuestas llevan el estado FINAL:
//   { ok, action, isFollowing, requestPending, followersCount, followingCount,
//     isPrivate, target: { id, followers, following } }   (target: compat)
// ———————————————————————————————————————————————————————————————————————

/** Quién pide y a quién. -> { me, target } | { error: [status, body] } */
const resolvePair = async (req, rawTargetId) => {
  const meId = pickUserId(req);
  if (!meId) return { error: [401, { error: "missing_auth_token", message: 'Falta token de autenticación' }] };
  if (!rawTargetId) return { error: [400, { error: "invalid_target_id", message: 'targetId requerido o inválido' }] };
  const me = await resolveUserByKey(meId);
  if (!me) return { error: [401, { error: "unauthorized", message: 'No autorizado' }] };
  const target = await resolveUserByKey(String(rawTargetId));
  if (!target) return { error: [404, { error: "user_not_found", message: 'Usuario objetivo no encontrado' }] };
  if (String(me._id) === String(target._id)) {
    return { error: [400, { error: "cannot_follow_self", message: 'No puedes seguirte a ti mismo' }] };
  }
  // Bloqueo: si me ha bloqueado, para mí no existe (404, como un perfil
  // inexistente); si le he bloqueado yo, 403 para que la app pida desbloquear.
  const iBlocked = (me.blockedUsers || []).some((b) => String(b && b.user) === String(target._id));
  if (iBlocked) return { error: [403, { error: 'blocked', message: 'Has bloqueado a este usuario' }] };
  if ((target.blockedUsers || []).some((b) => String(b && b.user) === String(me._id))) {
    return { error: [404, { error: "user_not_found", message: 'Usuario objetivo no encontrado' }] };
  }
  return { me, target };
};

const addRequestEdges = (me, target) =>
  Promise.all([
    User.updateOne({ _id: oid(me._id) }, { $addToSet: { followRequestsSent: oid(target._id) } }),
    User.updateOne({ _id: oid(target._id) }, { $addToSet: { followRequestsReceived: oid(me._id) } }),
  ]);

// Condición en el filtro: con timestamps, un $pull sin nada que quitar también
// "modifica" (updatedAt) y no se sabría si había solicitud.
const pullRequestEdges = (requesterId, targetId) =>
  Promise.all([
    User.updateOne(
      { _id: oid(requesterId), followRequestsSent: oid(targetId) },
      { $pull: { followRequestsSent: oid(targetId) } }
    ),
    User.updateOne(
      { _id: oid(targetId), followRequestsReceived: oid(requesterId) },
      { $pull: { followRequestsReceived: oid(requesterId) } }
    ),
  ]);

/**
 * Seguir (perfil público: completa el lado que falte) o solicitar (privado).
 * Idempotente: si ya le sigue o ya lo ha solicitado, no cambia nada ni notifica otra vez.
 */
const followOrRequest = async (me, target) => {
  const st = await followState(me._id, target._id);
  if (st.isFollowing) return 'already_following';

  if (st.isPrivate) {
    // Solicitud (si estaba a medias, se completan sus dos lados sin notificar otra vez)
    await addRequestEdges(me, target);
    if (st.rawRequestPending) return 'request_already_sent';
    await createFollowNotification({ actor: me, target, isRequest: true });
    return 'request_sent';
  }

  // Perfil público: seguir. addFollowEdge solo añade (y cuenta) el lado que falta
  // y quita una solicitud colgada si la había.
  const { added } = await addFollowEdge(me._id, target._id);
  await syncFollowedUsersPromotionCounter(me._id);
  if (st.rawRequestPending) await clearFollowRequestNotification({ actorId: me._id, targetId: target._id });
  if (added) await createFollowNotification({ actor: me, target, isRequest: false });
  return 'followed';
};

/** Dejar de seguir (quita los dos lados y cualquier solicitud). Idempotente. */
const unfollow = async (me, target) => {
  const st = await followState(me._id, target._id);
  const { removed } = await removeFollowEdge(me._id, target._id);
  await clearFollowRequestNotification({ actorId: me._id, targetId: target._id });
  await syncFollowedUsersPromotionCounter(me._id);
  if (removed) return 'unfollowed';
  return st.rawRequestPending ? 'request_cancelled' : 'not_following';
};

/** Cancelar mi solicitud pendiente (no toca un seguimiento existente). Idempotente. */
const cancelRequest = async (me, target) => {
  const [a, b] = await pullRequestEdges(me._id, target._id);
  await clearFollowRequestNotification({ actorId: me._id, targetId: target._id });
  return wasModified(a) || wasModified(b) ? 'request_cancelled' : 'no_request';
};

/** Responde con el estado final leído de la BD (lo que la app debe pintar). */
const sendFollowState = async (res, action, me, target) => {
  const st = await followState(me._id, target._id);
  return res.json({
    ok: true,
    action,
    isFollowing: st.isFollowing,
    requestPending: st.requestPending,
    followersCount: st.followersCount,
    followingCount: st.followingCount,
    isPrivate: st.isPrivate,
    target: { id: target._id, followers: st.followersCount, following: st.followingCount },
  });
};

const followAction = (name, pickTargetId, run) => async (req, res) => {
  try {
    const p = await resolvePair(req, pickTargetId(req));
    if (p.error) return res.status(p.error[0]).json(p.error[1]);
    const action = await run(p.me, p.target);
    return sendFollowState(res, action, p.me, p.target);
  } catch (err) {
    console.error(`[${name}] err`, err);
    return res.status(500).json({ error: "server_error", message: 'Error en servidor' });
  }
};

// POST /follow/toggle {targetId} y /follow/toggle/:id — se mantiene por compatibilidad.
// Le sigo (relación completa) -> dejar de seguir; solicitud pendiente en un
// privado -> cancelarla; si no (también a medias) -> seguir o solicitar.
exports.toggleFollow = followAction('toggleFollow', (req) => req.body?.targetId, async (me, target) => {
  const st = await followState(me._id, target._id);
  if (st.isFollowing) return unfollow(me, target);
  if (st.isPrivate && st.rawRequestPending) return cancelRequest(me, target);
  return followOrRequest(me, target);
});

// POST /users/:id/follow — seguir o solicitar (idempotente)
exports.followUser = followAction('followUser', (req) => req.params.id, followOrRequest);

// DELETE /users/:id/follow — dejar de seguir (idempotente)
exports.unfollowUser = followAction('unfollowUser', (req) => req.params.id, unfollow);

// DELETE /users/:id/follow-request — cancelar mi solicitud (idempotente)
exports.cancelFollowRequest = followAction('cancelFollowRequest', (req) => req.params.id, cancelRequest);

// ———————————————————————————————————————————————————————————————————————
// Listas
// ———————————————————————————————————————————————————————————————————————
const PRIVACY_FIELDS = 'isPrivate privateProfile profilePrivate privacy';

/**
 * ¿Puede quien hace la petición ver las listas (seguidores/seguidos) de `target`?
 * Perfil público: sí. Perfil privado: solo él mismo o quien le sigue DE VERDAD:
 * está en los followers del perfil Y el perfil está en su following (la
 * relación completa, la que la app enseña como "Siguiendo"). Si solo está en
 * un lado (relación rota), NO cuenta: antes bastaba con estar en followers y
 * alguien a quien la app mostraba "Seguir" veía las listas de un privado.
 * Una solicitud pendiente tampoco cuenta.
 * `target` debe venir en bruto (lean): con un documento de Mongoose los campos
 * de privacidad fuera del esquema (privacy, privateProfile...) no se leen.
 * `target.followers` puede venir como ids o ya populado (objetos con _id).
 */
const canViewSocialLists = async (req, target) => {
  if (!isPrivateProfile(target)) return true;
  // El token puede traer uid de Firebase o _id de Mongo: resolvemos al _id
  const viewer = await resolveUserByKey(pickUserId(req));
  if (!viewer) return false;
  const viewerId = String(viewer._id);
  const targetId = String(target._id);
  if (viewerId === targetId) return true;
  const inTheirFollowers = (target.followers || []).some((f) => String(f?._id ?? f) === viewerId);
  const inMyFollowing = (viewer.following || []).some((f) => String(f?._id ?? f) === targetId);
  return inTheirFollowers && inMyFollowing;
};

/** Ids ocultos para quien hace la petición: bloqueos (cualquier dirección) y cuentas suspendidas. */
const blockedSetForRequest = async (req) => {
  const viewer = await resolveUserByKey(pickUserId(req));
  return blocks().hiddenIdSet(viewer ? viewer._id : null);
};

// Requiere auth (socialRoutes). Perfil privado: solo lo ve él mismo o quien le sigue.
exports.getFollowers = async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) {
      return res.status(404).json({ error: "user_not_found", message: 'Usuario no encontrado' });
    }

    const u = await User.findById(req.params.id)
      .select(`followers ${PRIVACY_FIELDS}`)
      .populate('followers', '_id username entityName entName phoneNumber profilePicture')
      .lean(); // en bruto: si no, privacy/privateProfile/profilePrivate no se leen
    if (!u) return res.status(404).json({ error: "user_not_found", message: 'Usuario no encontrado' });
    const hide = await blockedSetForRequest(req);
    if (hide.has(String(u._id))) return res.status(404).json(NOT_FOUND_USER);
    u.followers = (u.followers || []).filter((f) => f && !hide.has(String(f._id)));

    if (!(await canViewSocialLists(req, u))) {
      return res.status(403).json({ error: "profile_private", message: 'Este perfil es privado' });
    }

    // Como antes ({ _id, username, profilePicture }) + displayName (nombre visible); sin teléfono
    const followers = u.followers.map((f) => {
      const { phoneNumber, entityName, entName, ...pub } = sanitizePublicUser(f);
      return { ...pub, displayName: publicDisplayName(f) };
    });
    res.json({ count: followers.length, followers });
  } catch (err) {
    console.error('[getFollowers] error', err);
    res.status(500).json({ error: "server_error", message: 'Error en servidor' });
  }
};

// Requiere auth (socialRoutes). Perfil privado: solo lo ve él mismo o quien le sigue.
exports.getFollowing = async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) {
      return res.status(404).json({ error: "user_not_found", message: 'Usuario no encontrado' });
    }

    const u = await User.findById(req.params.id)
      .select(`following followers ${PRIVACY_FIELDS}`)
      .populate('following', '_id username entityName entName phoneNumber profilePicture')
      .lean(); // en bruto: si no, privacy/privateProfile/profilePrivate no se leen
    if (!u) return res.status(404).json({ error: "user_not_found", message: 'Usuario no encontrado' });
    const hide = await blockedSetForRequest(req);
    if (hide.has(String(u._id))) return res.status(404).json(NOT_FOUND_USER);
    u.following = (u.following || []).filter((f) => f && !hide.has(String(f._id)));

    if (!(await canViewSocialLists(req, u))) {
      return res.status(403).json({ error: "profile_private", message: 'Este perfil es privado' });
    }

    // Como antes ({ _id, username, profilePicture }) + displayName (nombre visible); sin teléfono
    const following = u.following.map((f) => {
      const { phoneNumber, entityName, entName, ...pub } = sanitizePublicUser(f);
      return { ...pub, displayName: publicDisplayName(f) };
    });
    res.json({ count: following.length, following });
  } catch (err) {
    console.error('[getFollowing] error', err);
    res.status(500).json({ error: "server_error", message: 'Error en servidor' });
  }
};


// ———————————————————————————————————————————————————————————————————————
// Listas paginadas (pantalla Seguidores / Seguidos)
// GET /api/social/users/:id/followers/page   y   /following/page
//   :id = _id o "me". Query: limit (1..50, 30), cursor, q (búsqueda por nombre).
// Orden: primero a quienes sigue quien consulta, después el resto; dentro de
// cada grupo, del seguimiento más reciente al más antiguo (posición en el
// array: los nuevos se añaden al final). El cursor guarda grupo + id (y la
// posición, por si esa persona desaparece de la lista entre páginas).
// Cada fila: { _id, displayName, username, avatarUrl, iFollow, isMe, requested, isPrivate }
// (iFollow / requested con las mismas reglas que el perfil: utils/followState)
// ———————————————————————————————————————————————————————————————————————
const PAGE_DEFAULT = 30;
const PAGE_MAX = 50;

const backendBase = (req) => process.env.BACKEND_URL || `${req.protocol}://${req.get('host')}`;
const absUrlFromUpload = (req, p) => {
  if (!p) return null;
  const str = String(p);
  if (str.startsWith('http')) {
    const idx = str.indexOf('/uploads/');
    return idx !== -1 ? `${backendBase(req)}${str.substring(idx)}` : str;
  }
  return `${backendBase(req)}${str.startsWith('/') ? str : `/${str}`}`;
};

const encodeCursor = (c) => Buffer.from(JSON.stringify(c)).toString('base64url');
const decodeCursor = (raw) => {
  try {
    const c = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    if (c && (c.g === 0 || c.g === 1) && typeof c.id === 'string' && Number.isInteger(c.i)) return c;
  } catch (_) {}
  return null;
};
const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const listSocialPage = (kind) => async (req, res) => {
  try {
    const viewer = await resolveUserByKey(pickUserId(req));
    if (!viewer) return res.status(401).json({ error: 'unauthorized', message: 'No autorizado' });
    const viewerId = String(viewer._id);

    const rawId = String(req.params.id || '');
    const targetId = rawId === 'me' ? viewerId : rawId;
    if (!isObjectId(targetId)) return res.status(404).json({ error: 'user_not_found', message: 'Usuario no encontrado' });

    // followers: siempre, para saber si quien consulta puede ver un perfil privado
    const fields = kind === 'followers' ? 'followers' : 'following followers';
    const target = await User.findById(targetId).select(`${fields} ${PRIVACY_FIELDS}`).lean();
    if (!target) return res.status(404).json({ error: 'user_not_found', message: 'Usuario no encontrado' });
    // Bloqueo en cualquier dirección o cuenta suspendida: ni su perfil ni sus
    // listas, y no aparecen en las listas de otros
    const hide = await blocks().hiddenIdSet(viewer._id);
    if (hide.has(targetId) && targetId !== viewerId) return res.status(404).json({ error: 'user_not_found', message: 'Usuario no encontrado' });

    if (!(await canViewSocialLists(req, target))) {
      return res.status(403).json({ error: 'private_profile', message: 'Este perfil es privado' });
    }

    const limitRaw = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), PAGE_MAX) : PAGE_DEFAULT;

    // Lista completa con su posición (posición mayor = seguimiento más reciente)
    let entries = (target[kind] || []).map((id, i) => ({ id: String(id), i })).filter((e) => !hide.has(e.id));

    // Búsqueda por nombre (sin distinguir mayúsculas, por el principio), dentro de esta lista
    const q = String(req.query.q || '').trim().replace(/^@/, '').slice(0, 50);
    if (q && entries.length) {
      const rx = new RegExp(`^${escapeRegExp(q)}`, 'i');
      const hits = await User.find({
        _id: { $in: entries.map((e) => oid(e.id)) },
        $or: [
          // un username sacado del teléfono no se puede buscar
          { $and: [{ username: rx }, NOT_PHONE_DERIVED_USERNAME] },
          { entityName: rx },
          { entName: rx },
        ],
      })
        .select('_id')
        .lean();
      const hitSet = new Set(hits.map((h) => String(h._id)));
      entries = entries.filter((e) => hitSet.has(e.id));
    }

    // Orden: grupo (0 = lo sigo según mi following, 1 = el resto) y, dentro, más
    // reciente primero. El grupo se decide con mi lista (sin consultar a todos);
    // iFollow de cada fila sí usa la relación completa (abajo).
    const iFollowSet = new Set((viewer.following || []).map(String));
    const ordered = entries
      .map((e) => ({ ...e, g: iFollowSet.has(e.id) ? 0 : 1 }))
      .sort((a, b) => a.g - b.g || b.i - a.i);

    // Cursor: continuar justo después del último de la página anterior
    let start = 0;
    if (req.query.cursor) {
      const c = decodeCursor(req.query.cursor);
      if (!c) return res.status(400).json({ error: 'invalid_cursor', message: 'Cursor inválido' });
      const pos = ordered.findIndex((e) => e.id === c.id && e.g === c.g);
      start = pos !== -1
        ? pos + 1
        // Ya no está en ese grupo (dejó de seguir, etc.): por su posición guardada
        : ordered.findIndex((e) => e.g > c.g || (e.g === c.g && e.i < c.i));
      if (start === -1) start = ordered.length;
    }

    const page = ordered.slice(start, start + limit);
    // UNA consulta para toda la página: datos públicos + estado de seguimiento
    // con las mismas reglas que GET /api/users/:id (utils/followState):
    //   iFollow   = relación completa (en su followers Y en mi following)
    //   requested = solo si su perfil es privado y tengo una solicitud pendiente
    const states = await followStatesFor(
      viewer,
      page.map((e) => e.id),
      // phoneNumber: solo para detectar nombres sacados del teléfono; nunca sale
      ['username', 'entityName', 'entName', 'phoneNumber', 'profilePicture']
    );

    const items = page
      .filter((e) => states.has(e.id)) // cuentas borradas que aún figuran en el array
      .map((e) => {
        const { doc: u, isPrivate, isFollowing, requestPending } = states.get(e.id);
        return {
          _id: e.id,
          displayName: publicDisplayName(u),
          username: publicUsername(u),
          avatarUrl: absUrlFromUpload(req, u.profilePicture),
          iFollow: isFollowing,
          isMe: e.id === viewerId,
          requested: requestPending,
          isPrivate,
        };
      });

    const last = page[page.length - 1];
    const hasMore = start + limit < ordered.length;
    return res.json({
      items,
      nextCursor: hasMore && last ? encodeCursor({ g: last.g, i: last.i, id: last.id }) : null,
      total: ordered.length,
    });
  } catch (err) {
    console.error(`[listSocialPage:${kind}] error`, err);
    return res.status(500).json({ error: "server_error", message: 'Error en servidor' });
  }
};

exports.getFollowersPage = listSocialPage('followers');
exports.getFollowingPage = listSocialPage('following');

// ———————————————————————————————————————————————————————————————————————
// Eliminar a alguien de MIS seguidores
// DELETE /api/social/users/me/followers/:id
// Para el seguidor eliminado es como si hubiera dejado de seguirme: deja de
// seguirme (contadores de los dos), y se sincroniza su contador de follow_users
// (la misión se recalcula al abrir promociones: los niveles canjeados no se tocan).
// Sin notificación, igual que al dejar de seguir.
// ———————————————————————————————————————————————————————————————————————
exports.removeFollower = async (req, res) => {
  try {
    const me = await resolveUserByKey(pickUserId(req));
    if (!me) return res.status(401).json({ error: 'unauthorized', message: 'No autorizado' });

    const followerId = String(req.params.id || '');
    if (!isObjectId(followerId)) {
      return res.status(404).json({ error: 'not_a_follower', message: 'Esta persona no te sigue' });
    }
    if (followerId === String(me._id)) {
      return res.status(400).json({ error: 'cannot_remove_self', message: 'No puedes eliminarte a ti mismo' });
    }

    const { removed } = await removeFollowEdge(followerId, me._id);
    if (!removed) {
      return res.status(404).json({ error: 'not_a_follower', message: 'Esta persona no te sigue' });
    }

    await syncFollowedUsersPromotionCounter(followerId);

    const refreshed = await User.findById(me._id).select('followersCount').lean();
    return res.json({ ok: true, removed: true, followersCount: refreshed?.followersCount ?? 0 });
  } catch (err) {
    console.error('[removeFollower] err', err);
    return res.status(500).json({ error: "server_error", message: 'Error en servidor' });
  }
};

// ———————————————————————————————————————————————————————————————————————
// Stats
// ———————————————————————————————————————————————————————————————————————
exports.getUserStats = async (req, res) => {
  try {
    if (!isObjectId(req.params.id)) return res.status(404).json({ error: "user_not_found", message: 'Usuario no encontrado' });

    // Quién consulta, por _id de Mongo (el token puede traer el uid de Firebase).
    // Estado con utils/followState: relación COMPLETA para isFollowing y
    // requestPending solo en un perfil privado (en uno público no hay nada que aceptar).
    const viewer = await resolveUserByKey(pickUserId(req));
    const st = await followState(viewer && viewer._id, req.params.id);
    if (!st.exists) return res.status(404).json({ error: "user_not_found", message: 'Usuario no encontrado' });
    if (
      (viewer && (await blocks().isBlockedPair(viewer._id, req.params.id))) ||
      (isObjectId(req.params.id) && (await User.exists({ _id: req.params.id, suspendedAt: { $type: 'date' } })))
    ) {
      return res.status(404).json({ error: "user_not_found", message: 'Usuario no encontrado' });
    }

    res.json({
      followers: st.followersCount,
      following: st.followingCount,
      followersCount: st.followersCount,
      followingCount: st.followingCount,
      attending: 0, // el front calcula el grid y puede ajustar esto
      isFollowing: st.isFollowing,
      requestPending: st.requestPending,
      followsMe: st.followsMe,
    });
  } catch (err) {
    console.error('[getUserStats] err', err);
    res.status(500).json({ error: "server_error", message: 'Error en servidor' });
  }
};

// ———————————————————————————————————————————————————————————————————————
// Follow Requests: aceptar / rechazar
// ———————————————————————————————————————————————————————————————————————
/**
 * requester pasa a seguir a owner porque owner acepta su solicitud (o porque
 * owner pasa a perfil público). Contadores condicionados (addFollowEdge solo
 * cuenta el lado que falta), quita la solicitud y su notificación, y avisa a
 * owner ("X empezó a seguirte", como antes). -> { added }
 */
const acceptRequestEdge = async (requester, owner, { notifyOwner = true } = {}) => {
  const { added } = await addFollowEdge(requester._id, owner._id);
  await Promise.all([
    syncFollowedUsersPromotionCounter(requester._id),
    clearFollowRequestNotification({ actorId: requester._id, targetId: owner._id }),
    added && notifyOwner ? createFollowNotification({ actor: requester, target: owner, isRequest: false }) : null,
  ]);
  return { added };
};

/**
 * owner ha pasado de privado a público: sus solicitudes pendientes se aceptan
 * (como en Instagram) y se borran sus notificaciones follow_request. También
 * las que solo constan en quien la envió. Sin avisos uno a uno a owner.
 * Solo actúa si owner es público AHORA. -> { accepted }
 */
exports.acceptAllPendingFollowRequests = async (ownerId) => {
  const owner = await User.findById(oid(ownerId))
    .select('_id username entityName entName phoneNumber profilePicture followRequestsReceived isPrivate')
    .lean();
  if (!owner || isPrivateProfile(owner)) return { accepted: 0 };

  const halfSent = await User.find({ followRequestsSent: owner._id }).select('_id').lean();
  const ids = [...new Set([...(owner.followRequestsReceived || []), ...halfSent.map((u) => u._id)].map(String))]
    .filter((id) => id !== String(owner._id));
  if (!ids.length) return { accepted: 0 };

  const requesters = await User.find({ _id: { $in: ids.map(oid) } }).select('_id').lean();
  let accepted = 0;
  for (const requester of requesters) {
    const { added } = await acceptRequestEdge(requester, owner, { notifyOwner: false });
    if (added) accepted += 1;
  }
  // Restos: cuentas borradas que seguían en el array y sus notificaciones
  await Promise.all([
    User.updateOne({ _id: owner._id }, { $pullAll: { followRequestsReceived: ids.map(oid) } }),
    Notification.deleteMany({ user: owner._id, type: 'follow_request', actor: { $in: ids.map(oid) } }),
  ]);
  return { accepted };
};

const sendRequestAnswer = async (res, accepted, me, requester, extra = {}) => {
  const refreshed = await User.findById(me._id).select('_id followersCount followingCount followers followRequestsReceived');
  return res.json({
    ok: true,
    accepted,
    ...extra,
    requesterId: requester._id,
    target: {
      id: refreshed._id,
      followers: refreshed.followersCount ?? (refreshed.followers?.length ?? 0),
      following: refreshed.followingCount ?? 0,
      pendingRequests: refreshed.followRequestsReceived?.length ?? 0,
    },
  });
};

// POST /follow/requests/:id/accept — idempotente: si ya me sigue (aceptada antes,
// doble toque), 200 con alreadyFollowing y no cambia nada. Sin solicitud: 404.
exports.acceptFollowRequest = async (req, res) => {
  try {
    const meId = pickUserId(req);
    const requesterId = req.params.id || req.body?.requesterId;

    if (!meId) return res.status(401).json({ error: "missing_auth_token", message: 'Falta token de autenticación' });
    if (!requesterId) return res.status(400).json({ error: "invalid_requester_id", message: 'requesterId inválido' });

    const me = await resolveUserByKey(meId);
    const requester = await resolveUserByKey(requesterId);

    if (!me) return res.status(401).json({ error: "unauthorized", message: 'No autorizado' });
    if (!requester) return res.status(404).json({ error: "user_not_found", message: 'Usuario solicitante no encontrado' });
    if (String(me._id) === String(requester._id)) return res.status(400).json({ error: "invalid_requester_id", message: 'requesterId inválido' });
    if (await blocks().isBlockedPair(me._id, requester._id)) {
      return res.status(404).json({ error: "request_not_found", message: 'Solicitud no encontrada' });
    }

    const st = await followState(requester._id, me._id);
    if (st.isFollowing) {
      // Ya me sigue: solo se limpian restos de la solicitud, si quedaba alguno
      if (st.rawRequestPending) {
        await pullRequestEdges(requester._id, me._id);
        await clearFollowRequestNotification({ actorId: requester._id, targetId: me._id });
      }
      return sendRequestAnswer(res, true, me, requester, { alreadyFollowing: true });
    }
    if (!st.rawRequestPending) {
      return res.status(404).json({ error: "request_not_found", message: 'Solicitud no encontrada' });
    }

    const { added } = await acceptRequestEdge(requester, me);
    // B se entera de que puede ver mi perfil (solo si esta petición lo ha añadido)
    if (added) await createFollowAcceptedNotification({ owner: me, requester });
    return sendRequestAnswer(res, true, me, requester, { alreadyFollowing: false });
  } catch (err) {
    console.error('[acceptFollowRequest] err', err);
    return res.status(500).json({ error: "server_error", message: 'Error en servidor' });
  }
};

exports.rejectFollowRequest = async (req, res) => {
  try {
    const meId = pickUserId(req);
    const requesterId = req.params.id || req.body?.requesterId;

    if (!meId) return res.status(401).json({ error: "missing_auth_token", message: 'Falta token de autenticación' });
    if (!requesterId) return res.status(400).json({ error: "invalid_requester_id", message: 'requesterId inválido' });

    const me = await resolveUserByKey(meId);
    const requester = await resolveUserByKey(requesterId);

    if (!me) return res.status(401).json({ error: "unauthorized", message: 'No autorizado' });
    if (!requester) return res.status(404).json({ error: "user_not_found", message: 'Usuario solicitante no encontrado' });

    await Promise.all([
      User.updateOne({ _id: oid(requester._id) }, { $pull: { followRequestsSent: oid(me._id) } }),
      User.updateOne({ _id: oid(me._id) }, { $pull: { followRequestsReceived: oid(requester._id) } }),
    ]);

    await clearFollowRequestNotification({ actorId: requester._id, targetId: me._id });

    const refreshed = await User.findById(me._id).select('_id followersCount followingCount followers followRequestsReceived');

    return res.json({
      ok: true,
      accepted: false,
      requesterId: requester._id,
      target: {
        id: refreshed._id,
        followers: refreshed.followersCount ?? (refreshed.followers?.length ?? 0),
        following: refreshed.followingCount ?? 0,
        pendingRequests: refreshed.followRequestsReceived?.length ?? 0,
      },
    });
  } catch (err) {
    console.error('[rejectFollowRequest] err', err);
    return res.status(500).json({ error: "server_error", message: 'Error en servidor' });
  }
};

// ———————————————————————————————————————————————————————————————————————
// GET /api/social/follow/requests — solicitudes RECIBIDAS pendientes de quien
// consulta (también las que solo constan en quien la envió). Query: limit
// (1..50, 30) y cursor. Más reciente primero (fecha de su notificación
// follow_request; si no la hay, orden de llegada). Cada fila:
//   { id, _id, username, displayName, profilePicture, avatarUrl, requestedAt }
// Nunca teléfono, email ni uid. -> { items, nextCursor, total }
// ———————————————————————————————————————————————————————————————————————
const REQUESTS_PAGE_DEFAULT = 30;
const REQUESTS_PAGE_MAX = 50;

const decodeRequestsCursor = (raw) => {
  try {
    const c = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    if (c && Number.isFinite(c.t) && Number.isInteger(c.i) && typeof c.id === 'string') return c;
  } catch (_) {}
  return null;
};
// Orden: fecha desc, luego posición de llegada desc, luego id (total y estable)
const cmpRequests = (a, b) => b.t - a.t || b.i - a.i || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

exports.listFollowRequests = async (req, res) => {
  try {
    const me = await resolveUserByKey(pickUserId(req));
    if (!me) return res.status(401).json({ error: 'unauthorized', message: 'No autorizado' });

    const limitRaw = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), REQUESTS_PAGE_MAX) : REQUESTS_PAGE_DEFAULT;
    let cursor = null;
    if (req.query.cursor) {
      cursor = decodeRequestsCursor(req.query.cursor);
      if (!cursor) return res.status(400).json({ error: 'invalid_cursor', message: 'Cursor inválido' });
    }

    // Posición de llegada (los nuevos se añaden al final del array)
    const pos = new Map();
    (me.followRequestsReceived || []).forEach((id, i) => pos.set(String(id), i));
    const halfSent = await User.find({ followRequestsSent: me._id }).select('_id').lean();
    for (const u of halfSent) if (!pos.has(String(u._id))) pos.set(String(u._id), -1);
    pos.delete(String(me._id));
    for (const id of await blocks().hiddenIdSet(me._id)) pos.delete(id); // bloqueos y suspendidas: fuera
    if (!pos.size) return res.json({ items: [], nextCursor: null, total: 0 });

    const ids = [...pos.keys()].map(oid);
    const [users, notifs] = await Promise.all([
      // phoneNumber: solo para detectar nombres sacados del teléfono; nunca sale
      User.find({ _id: { $in: ids } }).select('_id username entityName entName phoneNumber profilePicture').lean(),
      Notification.find({ user: me._id, type: 'follow_request', actor: { $in: ids } }).select('actor createdAt').lean(),
    ]);
    const when = new Map(notifs.map((n) => [String(n.actor), n.createdAt]));

    // Cuentas borradas que aún figuran en el array: fuera
    const ordered = users
      .map((u) => {
        const id = String(u._id);
        const at = when.get(id) || null;
        return { id, u, at, t: at ? new Date(at).getTime() : 0, i: pos.get(id) };
      })
      .sort(cmpRequests);

    const start = cursor ? ordered.findIndex((e) => cmpRequests(cursor, e) < 0) : 0;
    const from = start === -1 ? ordered.length : start;
    const page = ordered.slice(from, from + limit);
    const hasMore = from + limit < ordered.length;
    const last = page[page.length - 1];

    return res.json({
      items: page.map((e) => ({
        id: e.id,
        _id: e.id,
        username: publicUsername(e.u),
        displayName: publicDisplayName(e.u),
        profilePicture: e.u.profilePicture || null,
        avatarUrl: absUrlFromUpload(req, e.u.profilePicture),
        requestedAt: e.at ? new Date(e.at).toISOString() : null,
      })),
      nextCursor: hasMore && last ? encodeCursor({ t: last.t, i: last.i, id: last.id }) : null,
      total: ordered.length,
    });
  } catch (err) {
    console.error('[listFollowRequests] err', err);
    return res.status(500).json({ error: "server_error", message: 'Error en servidor' });
  }
};

// Para utils/blocks.js y el borrado de cuenta (mismas reglas de contadores)
exports.removeFollowEdge = removeFollowEdge;
exports.syncFollowedUsersPromotionCounter = syncFollowedUsersPromotionCounter;
