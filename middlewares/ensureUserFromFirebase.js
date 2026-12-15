// middlewares/ensureUserFromFirebase.js
const User = require('../models/User');

async function ensureUserFromFirebase(req, res, next) {
  try {
    const f = req.firebaseUser;
    if (!f || !f.uid) {
      return res.status(401).json({ message: 'No hay usuario Firebase verificado' });
    }

    // Único punto de creación de usuarios (models/User.js)
    const user = await User.findOrCreateSpectator(f.uid, f.phone);

    req.user = user; // usuario de Mongo
    return next();
  } catch (err) {
    console.error('[ensureUserFromFirebase] error:', err);
    return res.status(503).json({ error: 'service_unavailable', message: 'No se pudo resolver el usuario. Inténtalo de nuevo' });
  }
}

module.exports = { ensureUserFromFirebase };