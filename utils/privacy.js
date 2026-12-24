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
// Defectos cuando el usuario NO tiene el campo guardado (usuarios antiguos).
// Las cuentas nuevas se crean con attendancesVisibility 'public' guardado
// (models/User.js); a los antiguos sin el campo no se les cambia nada.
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

/**
 * Las cuentas club (role 'club') son SIEMPRE públicas: perfil, asistencias,
 * momentos, ubicación y listas, y seguirlas es directo (nunca solicitud),
 * tengan lo que tengan guardado en isPrivate o en sus visibilidades. Quien
 * llame tiene que cargar `role` del usuario.
 */
const isClubAccount = (u) => !!u && u.role === 'club';

/** isPrivate efectivo para las respuestas: false en cuentas club. */
const effectiveIsPrivate = (u) => !isClubAccount(u) && !!(u && u.isPrivate === true);

/**
 * Para las respuestas con los ajustes de la propia cuenta (/me): en una cuenta
 * club, lo que de verdad aplica (todo público); en las demás, nada (se
 * devuelve lo guardado, como siempre).
 */
function clubPublicPrivacyFields(u) {
  if (!isClubAccount(u)) return {};
  const ps = u.privacySettings && typeof u.privacySettings === 'object' ? u.privacySettings : {};
  return {
    isPrivate: false,
    privacySettings: { ...ps, attendancesVisibility: 'public', momentsVisibility: 'public', locationVisibility: 'public' },
    attendancesVisibility: 'public',
    momentsVisibility: 'public',
    locationVisibility: 'public',
  };
}
const hasId = (list, id) => Array.isArray(list) && list.some((x) => String(x && x._id != null ? x._id : x) === id);

/** Visibilidad efectiva de target para una clave (raíz, luego privacySettings, luego el defecto). */
function visibilityOf(target, key) {
  if (isClubAccount(target)) return 'public';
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

/** Ids (string) de User.blockedUsers ([{ user, at }]; admite también ids sueltos). */
function blockedIdsOf(u) {
  const list = u && Array.isArray(u.blockedUsers) ? u.blockedUsers : [];
  return list.map((b) => String(b && b.user != null ? b.user : b)).filter(Boolean);
}

/**
 * ¿Hay un bloqueo entre los dos, en cualquier dirección?
 *  - viewer bloqueó a target: viewer.blockedUsers
 *  - target bloqueó a viewer: target.blockedUsers (si viene cargado) o
 *    viewer.blockedBy (lo rellena resolveViewer: quién ha bloqueado al viewer)
 */
function isBlocked(viewer, target) {
  const vid = idOf(viewer);
  const tid = idOf(target);
  if (!vid || !tid || vid === tid) return false;
  if (blockedIdsOf(viewer).includes(tid)) return true;
  if (blockedIdsOf(target).includes(vid)) return true;
  return Array.isArray(viewer.blockedBy) && viewer.blockedBy.some((x) => String(x) === tid);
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
  if (target.suspendedAt) return false; // cuenta suspendida por moderación
  if (isClubAccount(target)) return true; // club: siempre público (con sesión)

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
const VIEWER_FIELDS = '_id firebaseUid following role blockedUsers';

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
    // Token de Firebase válido sin cuenta por uid: cuenta antigua sin
    // firebaseUid (o con otro) -> se vincula por el teléfono del token, sin crear
    const fb = req && req.firebaseUser;
    if (!viewer && fb && fb.uid) {
      const { ensureFirebaseLinked } = require('./identityLink');
      await ensureFirebaseLinked(String(fb.uid), fb.phone || fb.phone_number || fb.phoneNumber || null, 'resolveViewer');
      viewer = await User.findOne({ firebaseUid: String(fb.uid) }).select(VIEWER_FIELDS).lean();
    }
    if (viewer) {
      // Quién ha bloqueado al viewer (índice blockedUsers.user): para isBlocked
      const by = await User.find({ 'blockedUsers.user': viewer._id }).select('_id').lean();
      viewer.blockedBy = by.map((u) => String(u._id));
    }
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

/**
 * El evento SIN el array attendees (ids de todos los asistentes): las respuestas
 * públicas y de usuario solo llevan attendeesCount + iAttend (attendanceInfo).
 * Quién va, con sus reglas de privacidad: GET /api/events/:id/attendees.
 */
function withoutAttendees(event) {
  if (!event || typeof event !== 'object') return event;
  const { attendees, ...rest } = event; // eslint-disable-line no-unused-vars
  return rest;
}

/**
 * ¿Un $set de privacidad (el de privacyUpdateFromBody) haría menos pública la
 * cuenta? isPrivate true o alguna visibilidad distinta de 'public'. Las
 * cuentas club no pueden: 400 club_always_public (CLUB_ALWAYS_PUBLIC).
 */
function restrictsPrivacy(set = {}) {
  return Object.entries(set).some(([k, v]) => {
    if (k === 'isPrivate') return v === true;
    if (VISIBILITY_KEYS.includes(k) || k.startsWith('privacySettings.')) return v !== 'public';
    return false;
  });
}
const isPrivacyKey = (k) => k === 'isPrivate' || VISIBILITY_KEYS.includes(k) || k.startsWith('privacySettings.');
const CLUB_ALWAYS_PUBLIC = {
  error: 'club_always_public',
  message: 'Las cuentas de club son siempre públicas: no tienen ajustes de privacidad',
};

/* ------------------------------------------------------------------
   Ajustes de privacidad que llegan en un body
------------------------------------------------------------------- */
/** true/"true" -> true, false/"false" -> false; cualquier otra cosa -> undefined (inválido). */
function parseBooleanInput(value) {
  if (value === true || value === 'true') return true;
  if (value === false || value === 'false') return false;
  return undefined;
}

/**
 * Cambios de privacidad del body, SOLO los que llegan (para un $set parcial):
 *   isPrivate (booleano estricto) y las tres visibilidades, en la raíz o
 *   dentro de privacySettings (la raíz manda si llegan las dos).
 * -> { set: { campo: valor, 'privacySettings.x': valor, ... } }  (vacío si no llega nada)
 *  | { error: { status: 400, body } } con el primer valor inválido (no se toca nada)
 */
function privacyUpdateFromBody(body = {}) {
  const set = {};
  const bad = (error, field, message) => ({ error: { status: 400, body: { error, field, message } } });

  if (body.isPrivate !== undefined) {
    const v = parseBooleanInput(body.isPrivate);
    if (v === undefined) return bad('invalid_boolean', 'isPrivate', 'isPrivate debe ser true o false');
    set.isPrivate = v;
  }

  const ps = body.privacySettings;
  if (ps !== undefined && (ps === null || typeof ps !== 'object' || Array.isArray(ps))) {
    return bad('invalid_privacy_settings', 'privacySettings', 'privacySettings debe ser un objeto');
  }
  for (const key of VISIBILITY_KEYS) {
    const fromRoot = body[key] !== undefined;
    const fromNested = !fromRoot && ps && ps[key] !== undefined;
    if (!fromRoot && !fromNested) continue;
    const raw = fromRoot ? body[key] : ps[key];
    const value = typeof raw === 'string' ? raw.toLowerCase().trim() : raw;
    if (!VISIBILITY_VALUES.includes(value)) {
      return bad(
        'invalid_visibility',
        fromRoot ? key : `privacySettings.${key}`,
        `${key} debe ser uno de: ${VISIBILITY_VALUES.join(', ')}`
      );
    }
    set[key] = value;
    set[`privacySettings.${key}`] = value; // los dos sitios del modelo, sincronizados
  }
  return { set };
}

module.exports = {
  isClubAccount,
  effectiveIsPrivate,
  clubPublicPrivacyFields,
  restrictsPrivacy,
  isPrivacyKey,
  CLUB_ALWAYS_PUBLIC,
  withoutAttendees,
  parseBooleanInput,
  privacyUpdateFromBody,
  attendanceInfo,
  VISIBILITY_VALUES,
  VISIBILITY_KEYS,
  VISIBILITY_DEFAULTS,
  visibilityOf,
  isAcceptedFollower,
  isBlocked,
  blockedIdsOf,
  canSee,
  resolveViewer,
  resolveViewerId,
  attachViewer,
};
