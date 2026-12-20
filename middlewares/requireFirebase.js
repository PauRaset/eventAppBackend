// middlewares/requireFirebase.js
const { admin } = require('../firebase');
const User = require('../models/User');
const { tokenLogContext } = require('../utils/tokenLog'); // ruta + tipo de token, nunca el token

/**
 * Extrae el ID token de:
 *  - Authorization: Bearer <token>  (o "Firebase <token>")
 *  - x-firebase-id-token: <token>
 *  - body.firebaseIdToken
 */
function extractToken(req) {
  const auth = req.headers.authorization || '';
  if (auth) {
    const [scheme, value] = auth.split(' ');
    if (/^Bearer$/i.test(scheme) || /^Firebase$/i.test(scheme)) return value;
  }
  if (req.headers['x-firebase-id-token']) return req.headers['x-firebase-id-token'];
  if (req.body && req.body.firebaseIdToken) return req.body.firebaseIdToken;
  return null;
}

module.exports = async function requireFirebase(req, res, next) {
  try {
    const token = extractToken(req);
    if (!token) return res.status(401).json({ error: "missing_auth_token", message: 'Falta ID token' });

    let decoded;
    try {
      decoded = await admin.auth().verifyIdToken(token);
    } catch (err) {
      console.error('Firebase verifyIdToken error:', err && err.message, '·', tokenLogContext(req, token));
      return res.status(401).json({ error: "invalid_token", message: 'Token inválido' });
    }

    // 1) Mantén compatibilidad con tu código actual
    req.auth = {
      uid: decoded.uid,
      phone: decoded.phone_number || null,
      email: decoded.email || null,
    };

    // 2) Añade firebaseUser (lo que espera ensureUserFromFirebase)
    req.firebaseUser = {
      uid: decoded.uid,
      phone: decoded.phone_number || null,
      email: decoded.email || null,
      name: decoded.name || decoded.displayName || null,
      picture: decoded.picture || decoded.photoURL || null,
    };

    // 3) Resuelve/crea usuario en Mongo (clave para promos/progreso).
    // Único punto de creación: models/User.js findOrCreateSpectator.
    const user = await User.findOrCreateSpectator(req.firebaseUser.uid, req.firebaseUser.phone);

    req.user = user; // usuario Mongo listo (req.user.id / req.user._id)

    return next();
  } catch (err) {
    // El token ya se ha verificado arriba: esto es un fallo del servidor
    // (Mongo). 503, nunca 401: el cliente no debe cerrar la sesión.
    console.error('[requireFirebase] error resolviendo el usuario:', err && err.message);
    return res.status(503).json({ error: 'service_unavailable', message: 'No se pudo resolver el usuario. Inténtalo de nuevo' });
  }
};


/*const { admin } = require('../firebase');


function extractToken(req) {
  const auth = req.headers.authorization || '';
  if (auth) {
    const [scheme, value] = auth.split(' ');
    if (/^Bearer$/i.test(scheme) || /^Firebase$/i.test(scheme)) return value;
  }
  if (req.headers['x-firebase-id-token']) return req.headers['x-firebase-id-token'];
  if (req.body && req.body.firebaseIdToken) return req.body.firebaseIdToken;
  return null;
}

module.exports = async function requireFirebase(req, res, next) {
  try {
    const token = extractToken(req);
    if (!token) return res.status(401).json({ error: "missing_auth_token", message: 'Falta ID token' });

    const decoded = await admin.auth().verifyIdToken(token);

    // Disponibiliza datos útiles para el controlador
    req.auth = {
      uid: decoded.uid,
      phone: decoded.phone_number || null,
      email: decoded.email || null,
    };

    return next();
  } catch (err) {
    console.error('Firebase verifyIdToken error:', err && err.message);
    return res.status(401).json({ error: "invalid_token", message: 'Token inválido' });
  }
};*/
