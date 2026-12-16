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

module.exports = {
  VISIBILITY_VALUES,
  VISIBILITY_KEYS,
  VISIBILITY_DEFAULTS,
  visibilityOf,
  isAcceptedFollower,
  isBlocked,
  canSee,
};
