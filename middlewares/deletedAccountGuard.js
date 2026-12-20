// middlewares/deletedAccountGuard.js
// Global: CUALQUIER petición con el token de una cuenta eliminada (o que se
// está eliminando: POST /api/users/me/delete) responde
//   401 { error: "account_deleted", reason: "account_deleted", message }
// La app cierra la sesión con cualquiera de los dos campos
// (handleAccountDeletedResponse). Antes solo lo hacían las rutas de
// userRoutes; las demás daban 503, 404 o una respuesta vacía.
//
// Qué token se mira (sin cambiar cómo autentica cada ruta):
//   - ID token de Firebase (Authorization: Bearer / Firebase, x-firebase-id-token,
//     x-firebase-token): uid con DeletedAccount.uidHash. Firebase lo sigue
//     dando por válido hasta 1 h después del borrado.
//   - JWT propio (Authorization, x-auth-token, auth-token): _id con
//     DeletedAccount.userIdHash (solo borrados desde que existe el campo).
// Solo se responde 401 si el token es auténtico (Firebase lo verifica, o la
// firma JWT_SECRET vale): un token inventado con el uid de otro no sirve para
// saber si esa cuenta se borró.
//
// Coste: sin token, nada. Con token, una consulta por índice a DeletedAccount
// (y la verificación de Firebase solo si la huella coincide).
// Si algo falla aquí, la petición sigue como antes (nunca corta por error).
const jwt = require('jsonwebtoken');
const DeletedAccount = require('../models/DeletedAccount');
const { uidHash, userIdHash } = require('../utils/accountHash');

const ACCOUNT_DELETED_BODY = Object.freeze({
  error: 'account_deleted',
  reason: 'account_deleted',
  message: 'Esta cuenta se ha eliminado',
});

// Rutas que la cuenta borrada sí puede usar: reanudar un borrado a medias
const EXEMPT = [/^\/api\/users\/me\/delete\/?$/];

function header(req, name) {
  const v = req && req.headers ? req.headers[name] : undefined;
  return typeof v === 'string' ? v.trim() : '';
}

/** Tokens candidatos del request (sin repetir). No mira el body ni la query. */
function candidateTokens(req) {
  const out = [];
  const auth = header(req, 'authorization');
  if (auth) {
    const m = /^(Bearer|Firebase)\s+(.+)$/i.exec(auth);
    out.push(m ? m[2].trim() : auth);
  }
  for (const h of ['x-firebase-id-token', 'x-firebase-token', 'x-auth-token', 'auth-token']) {
    const v = header(req, h);
    if (v) out.push(v.replace(/^Bearer\s+/i, ''));
  }
  return [...new Set(out.filter(Boolean))];
}

const isFirebaseShaped = (full) =>
  full &&
  full.header &&
  full.header.kid &&
  full.payload &&
  typeof full.payload.iss === 'string' &&
  full.payload.iss.startsWith('https://securetoken.google.com/');

/** true si el token es de una cuenta eliminada (y es auténtico). */
async function isDeletedAccountToken(token) {
  const full = jwt.decode(token, { complete: true });

  // JWT propio (firma JWT_SECRET; caducado no cuenta: la ruta ya responde 401/403)
  if (process.env.JWT_SECRET) {
    try {
      const p = jwt.verify(token, process.env.JWT_SECRET);
      if (p && (p.role === 'door' || p.kind === 'pwdreset')) return false;
      const id = p && (p.id ?? p._id ?? p.userId ?? p.sub);
      if (id && (await DeletedAccount.exists({ userIdHash: userIdHash(id) }))) return true;
      return false;
    } catch (_) {
      /* no es un JWT propio válido */
    }
  }

  // ID token de Firebase: se mira la huella del uid y, si coincide, se verifica
  if (full && isFirebaseShaped(full)) {
    const uid = full.payload.user_id || full.payload.sub;
    if (!uid || typeof uid !== 'string') return false;
    if (!(await DeletedAccount.isDeletedUid(uid))) return false;
    try {
      const admin = require('firebase-admin');
      const decoded = await admin.auth().verifyIdToken(token);
      return !!decoded && decoded.uid === uid;
    } catch (_) {
      return false; // caducado o falso: lo decide la ruta, como siempre
    }
  }

  // Tokens que no tienen forma de JWT (p. ej. los de prueba): uid en claro no se acepta
  return false;
}

async function deletedAccountGuard(req, res, next) {
  try {
    if (req.method === 'OPTIONS') return next();
    const path = String(req.path || '');
    if (EXEMPT.some((re) => re.test(path))) return next();
    const tokens = candidateTokens(req);
    for (const t of tokens) {
      if (await isDeletedAccountToken(t)) return res.status(401).json({ ...ACCOUNT_DELETED_BODY });
    }
  } catch (e) {
    console.warn('[deletedAccountGuard] no se pudo comprobar la cuenta:', e?.message || e);
  }
  return next();
}

module.exports = deletedAccountGuard;
module.exports.ACCOUNT_DELETED_BODY = ACCOUNT_DELETED_BODY;
module.exports.isDeletedAccountToken = isDeletedAccountToken;
module.exports.candidateTokens = candidateTokens;
