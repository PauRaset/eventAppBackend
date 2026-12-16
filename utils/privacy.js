// utils/privacy.js
// Privacidad de perfiles: quién puede ver qué de quién. Punto ÚNICO de decisión.
//
// Valores reales del modelo User (models/User.js):
//   isPrivate: Boolean (por defecto false)
//   attendancesVisibility / momentsVisibility / locationVisibility:
//     'public'    -> cualquier usuario CON SESIÓN
//     'followers' -> solo seguidores aceptados
//     'private'   -> solo el propio usuario
//   (repetidos en privacySettings.*; se lee primero el campo de la raíz)
//
// Seguidor aceptado: el viewer está en target.followers Y target está en
// viewer.following (la relación completa; mismo criterio que las listas de
// seguidores en controllers/socialController.js). Una solicitud pendiente
// (followRequests*) no cuenta.

const VISIBILITY_VALUES = ['public', 'followers', 'private'];
const VISIBILITY_KEYS = ['attendancesVisibility', 'momentsVisibility', 'locationVisibility'];
const VISIBILITY_DEFAULTS = {
  attendancesVisibility: 'followers',
  momentsVisibility: 'followers',
  locationVisibility: 'private',
};
const KIND_TO_KEY = {
  attendances: 'attendancesVisibility',
  moments: 'momentsVisibility',
};
const KINDS = ['attendances', 'moments', 'profile'];

const idOf = (u) => (u && u._id != null ? String(u._id) : '');
const hasId = (list, id) => Array.isArray(list) && list.some((x) => String(x && x._id != null ? x._id : x) === id);

/** Visibilidad efectiva de target para una clave (raíz, luego privacySettings, luego el defecto). */
function visibilityOf(target, key) {
  const nested = target && target.privacySettings && typeof target.privacySettings === 'object'
    ? target.privacySettings[key]
    : null;
  const raw = String((target && target[key]) || nested || '').toLowerCase().trim();
  return VISIBILITY_VALUES.includes(raw) ? raw : VISIBILITY_DEFAULTS[key];
}

/** ¿viewer sigue a target con el seguimiento aceptado? (relación completa) */
function isAcceptedFollower(viewer, target) {
  const vid = idOf(viewer);
  const tid = idOf(target);
  if (!vid || !tid || vid === tid) return false;
  return hasId(target.followers, vid) && hasId(viewer.following, tid);
}

/**
 * Usuarios bloqueados (parte 2). Punto de enganche: de momento nadie está
 * bloqueado. Cuando exista, true si cualquiera de los dos bloqueó al otro.
 */
// eslint-disable-next-line no-unused-vars
function isBlocked(viewer, target) {
  return false;
}

/**
 * ¿Puede `viewer` ver `kind` de `target`?
 *   viewer: User (lean) con _id y following, o null/undefined sin sesión
 *   target: User (lean) con _id, followers, isPrivate y las visibilidades
 *   kind:   'attendances' | 'moments' | 'profile'
 * 'profile' = el contenido del perfil en general (perfil privado: solo
 * seguidores aceptados). Sin sesión nunca se ve nada.
 */
function canSee(viewer, target, kind) {
  if (!KINDS.includes(kind)) throw new Error(`canSee: kind desconocido "${kind}"`);
  if (!target || !idOf(target)) return false;
  if (!viewer || !idOf(viewer)) return false;
  if (idOf(viewer) === idOf(target)) return true; // uno mismo, siempre
  if (isBlocked(viewer, target)) return false;

  const follower = isAcceptedFollower(viewer, target);
  // Perfil privado: quien no es seguidor aceptado no ve nada, diga lo que diga la visibilidad
  if (target.isPrivate === true && !follower) return false;
  if (kind === 'profile') return true;

  const visibility = visibilityOf(target, KIND_TO_KEY[kind]);
  if (visibility === 'public') return true;
  if (visibility === 'followers') return follower;
  return false; // 'private'
}

/* ------------------------------------------------------------------
   Quién consulta (viewer), SIEMPRE como User de Mongo.
   Las rutas llegan con identidades distintas según el middleware:
     - req.user.id: _id de Mongo (JWT propio, ensureUserId) o el uid de
       Firebase (middlewares/authMiddleware.js con token de Firebase)
     - req.firebaseUser.uid: uid de Firebase (anyAuth/optionalAnyAuth de
       userRoutes, que no rellenan req.user)
   NO crea usuarios: sin cuenta -> null (anónimo).
------------------------------------------------------------------- */
const VIEWER_FIELDS = '_id firebaseUid following role';

function viewerKeys(req) {
  const keys = [];
  const add = (v) => {
    const s = v == null ? '' : String(v).trim();
    if (s && !keys.includes(s)) keys.push(s);
  };
  add(req && req.user && (req.user.id || req.user._id));
  add(req && req.firebaseUser && req.firebaseUser.uid);
  return keys;
}

/** User (lean) de quien consulta, o null. Cachea en req.viewer (una consulta por petición). */
async function resolveViewer(req) {
  if (req && req.viewer !== undefined) return req.viewer;
  const User = require('../models/User');
  const keys = viewerKeys(req);
  let viewer = null;
  if (keys.length) {
    const or = [];
    for (const k of keys) {
      if (/^[a-fA-F0-9]{24}$/.test(k)) or.push({ _id: k });
      or.push({ firebaseUid: k });
    }
    viewer = await User.findOne({ $or: or }).select(VIEWER_FIELDS).lean();
  }
  if (req) req.viewer = viewer;
  return viewer;
}

/** _id de Mongo (string) de quien consulta, o '' sin sesión. */
async function resolveViewerId(req) {
  const v = await resolveViewer(req);
  return v ? String(v._id) : '';
}

/** Middleware: deja req.viewer resuelto (null si anónimo). Nunca corta la petición. */
async function attachViewer(req, _res, next) {
  try {
    await resolveViewer(req);
  } catch (e) {
    console.warn('[privacy] no se pudo resolver el viewer:', e?.message || e);
    req.viewer = null;
  }
  next();
}

/* ------------------------------------------------------------------
   Asistencia en los listados de eventos (FASE A): el número total y si
   asiste quien consulta, sin enseñar quién más va. Usa el array attendees
   ya cargado (sin consultas extra). viewerId: _id de Mongo o '' sin sesión.
------------------------------------------------------------------- */
function attendanceInfo(event, viewerId) {
  const list = event && Array.isArray(event.attendees) ? event.attendees : [];
  const vid = viewerId ? String(viewerId) : '';
  return {
    attendeesCount: list.length,
    iAttend: !!vid && list.some((a) => String(a && a._id != null ? a._id : a) === vid),
  };
}

module.exports = {
  attendanceInfo,
  VISIBILITY_VALUES,
  VISIBILITY_KEYS,
  VISIBILITY_DEFAULTS,
  visibilityOf,
  isAcceptedFollower,
  isBlocked,
  canSee,
  resolveViewer,
  resolveViewerId,
  attachViewer,
};
