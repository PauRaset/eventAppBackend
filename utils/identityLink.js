// utils/identityLink.js
// Cuentas antiguas que no se encuentran por el uid de Firebase (sin firebaseUid,
// con "" o con un uid de Firebase que ya no existe): con un ID token de
// Firebase VÁLIDO se buscan por el teléfono verificado del token (claim
// phone_number) y, si hay UNA sola cuenta con ese teléfono, se les vincula el
// uid en lugar de crear otra. Lo usan models/User.js (findOrCreateSpectator),
// utils/privacy.js (resolveViewer) y los middlewares que verifican el token
// (ensureFirebaseLinked).
//
// Reglas:
//  - Solo con un teléfono que se pueda normalizar (E.164). El teléfono guardado
//    puede estar en otro formato (sin +34, con 0034, con espacios): se prueban
//    esas variantes.
//  - Varias cuentas con ese teléfono (en distintos formatos): NO se vincula.
//  - La cuenta ya tiene OTRO uid: solo se cambia si ese uid ya no existe en
//    Firebase (auth/user-not-found). Si existe, o Firebase no responde, no.
//  - Nunca a una cuenta eliminada o eliminándose (DeletedAccount: por el uid
//    del token, por el uid antiguo de la cuenta o por su _id).
//  - Cuenta club: se vincula, pero avisando en el log.
//  - Logs con el motivo y los _id de las cuentas: nunca teléfonos, uids ni tokens.
const mongoose = require('mongoose');

/* ------------------------------------------------------------------
   Teléfonos
------------------------------------------------------------------- */
/** Teléfono -> E.164 ("+34612345678") o null. 9 cifras españolas sin prefijo -> +34. */
function normalizePhone(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  let s = String(raw).trim().replace(/[\s\-().]/g, '');
  if (!s) return null;
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  if (!s.startsWith('+')) {
    if (/^[6789]\d{8}$/.test(s)) s = `+34${s}`;
    else if (/^34[6789]\d{8}$/.test(s)) s = `+${s}`;
    else return null;
  }
  return /^\+[1-9]\d{6,14}$/.test(s) ? s : null;
}

/** Formas en que puede estar guardado un teléfono E.164 (para buscar cuentas antiguas). */
function phoneVariants(e164) {
  if (!e164) return [];
  const digits = e164.slice(1);
  const out = new Set([e164, digits, `00${digits}`]);
  if (e164.startsWith('+34') && digits.length === 11) {
    const n = digits.slice(2); // 9 cifras
    out.add(n);
    out.add(`+34 ${n}`);
    out.add(`+34 ${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`);
    out.add(`+34 ${n.slice(0, 3)} ${n.slice(3, 5)} ${n.slice(5, 7)} ${n.slice(7)}`);
    out.add(`${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`);
    out.add(`${n.slice(0, 3)} ${n.slice(3, 5)} ${n.slice(5, 7)} ${n.slice(7)}`);
  }
  return [...out];
}

const hasUid = (u) => typeof (u && u.firebaseUid) === 'string' && u.firebaseUid.trim() !== '';

/* ------------------------------------------------------------------
   Logs (sin datos personales)
------------------------------------------------------------------- */
const ids = (list) => (list || []).map((u) => String(u && u._id != null ? u._id : u)).join(',');

/** Log de «no se pudo resolver/vincular»: motivo + _id de cuentas (nunca teléfono, uid ni token). */
function logIdentity(level, reason, { accounts = [], where = '' } = {}) {
  const msg = `[identity] ${level === 'info' ? 'vinculado' : 'no se pudo resolver el usuario'} · motivo=${reason}` +
    (accounts.length ? ` · cuentas=${ids(accounts)}` : '') + (where ? ` · ${where}` : '');
  if (level === 'info') console.log(msg);
  else console.warn(msg);
}

/* ------------------------------------------------------------------
   Firebase: ¿sigue existiendo un uid?
------------------------------------------------------------------- */
/** true existe · false no existe (auth/user-not-found) · null no se sabe (error) */
async function firebaseUidExists(uid) {
  try {
    const admin = require('../middlewares/firebaseAdmin');
    await admin.auth().getUser(uid);
    return true;
  } catch (err) {
    const code = err && (err.code || (err.errorInfo && err.errorInfo.code));
    if (code === 'auth/user-not-found') return false;
    return null;
  }
}

/* ------------------------------------------------------------------
   Vincular por teléfono
------------------------------------------------------------------- */
/**
 * uid de un ID token VÁLIDO sin cuenta por uid -> intenta vincularlo a la
 * cuenta antigua con su teléfono. No crea cuentas.
 * -> { user, linked, reason }
 *    user:   documento de Mongoose de la cuenta (vinculada, o la que ya tenía el uid), o null
 *    linked: true si esta llamada ha escrito el uid
 *    reason: por qué no (null si hay user):
 *      sin_telefono_en_token, telefono_no_valido, sin_cuenta_con_ese_telefono,
 *      telefono_compartido, cuenta_eliminada, uid_distinto_activo,
 *      firebase_no_disponible, carrera (otra petición la cambió a la vez)
 *    accounts: _id de las cuentas implicadas (para el log)
 */
async function linkByVerifiedPhone(uid, rawPhone, { where = '' } = {}) {
  const User = mongoose.model('User');
  const DeletedAccount = require('../models/DeletedAccount');
  const { userIdHash, uidHash } = require('./accountHash');
  const firebaseUid = typeof uid === 'string' ? uid.trim() : '';
  if (!firebaseUid) return { user: null, linked: false, reason: 'sin_uid' };

  const already = await User.findOne({ firebaseUid });
  if (already) return { user: already, linked: false, reason: null };

  if (!rawPhone) return { user: null, linked: false, reason: 'sin_telefono_en_token' };
  const e164 = normalizePhone(rawPhone);
  if (!e164) return { user: null, linked: false, reason: 'telefono_no_valido' };

  const candidates = await User.find({ phoneNumber: { $in: phoneVariants(e164) } })
    .select('_id role firebaseUid')
    .limit(5)
    .lean();
  if (!candidates.length) return { user: null, linked: false, reason: 'sin_cuenta_con_ese_telefono' };
  if (candidates.length > 1) {
    logIdentity('warn', 'telefono_compartido', { accounts: candidates, where });
    return { user: null, linked: false, reason: 'telefono_compartido', accounts: candidates };
  }
  const c = candidates[0];

  // Nunca a una cuenta eliminada (o eliminándose): por el uid del token, por el
  // uid antiguo de la cuenta o por su _id
  const deleted = await DeletedAccount.exists({
    $or: [
      { uidHash: uidHash(firebaseUid) },
      ...(hasUid(c) ? [{ uidHash: uidHash(c.firebaseUid) }] : []),
      { userIdHash: userIdHash(String(c._id)) },
    ],
  });
  if (deleted) {
    logIdentity('warn', 'cuenta_eliminada', { accounts: [c], where });
    return { user: null, linked: false, reason: 'cuenta_eliminada', accounts: [c] };
  }

  let why = 'sin_uid';
  if (hasUid(c)) {
    const exists = await firebaseUidExists(c.firebaseUid);
    if (exists === true) {
      logIdentity('warn', 'uid_distinto_activo', { accounts: [c], where });
      return { user: null, linked: false, reason: 'uid_distinto_activo', accounts: [c], other: c };
    }
    if (exists === null) {
      logIdentity('warn', 'firebase_no_disponible', { accounts: [c], where });
      return { user: null, linked: false, reason: 'firebase_no_disponible', accounts: [c] };
    }
    why = 'uid_distinto_inexistente';
  }

  if (c.role === 'club') {
    console.warn(`[identity] ⚠️ se vincula una CUENTA CLUB por teléfono (motivo=${why}) · cuentas=${c._id}${where ? ` · ${where}` : ''}`);
  }

  // Solo si sigue como se leyó (sin uid / con el mismo uid antiguo)
  const filter = hasUid(c)
    ? { _id: c._id, firebaseUid: c.firebaseUid }
    : { _id: c._id, firebaseUid: { $in: [null, ''] } };
  try {
    const linked = await User.findOneAndUpdate(filter, { $set: { firebaseUid } }, { new: true });
    if (linked) {
      logIdentity('info', why, { accounts: [linked], where });
      return { user: linked, linked: true, reason: null };
    }
  } catch (err) {
    if (!err || err.code !== 11000) throw err;
  }
  // Otra petición la vinculó (o creó el uid) a la vez
  const again = await User.findOne({ firebaseUid });
  if (again) return { user: again, linked: false, reason: null };
  return { user: null, linked: false, reason: 'carrera', accounts: [c] };
}

/* ------------------------------------------------------------------
   Para los middlewares: que el uid quede vinculado antes de seguir
------------------------------------------------------------------- */
// uids ya vistos con cuenta: para no consultar en cada petición
const KNOWN = new Set();
const KNOWN_MAX = 50000;

/**
 * Con un ID token válido: si no hay cuenta con ese uid, intenta vincularla por
 * teléfono (linkByVerifiedPhone). No crea cuentas y NUNCA lanza: si falla,
 * la petición sigue igual que antes. -> Promise<void>
 */
async function ensureFirebaseLinked(uid, phone, where = '') {
  const firebaseUid = typeof uid === 'string' ? uid.trim() : '';
  if (!firebaseUid || KNOWN.has(firebaseUid)) return;
  try {
    const User = mongoose.model('User');
    if (await User.exists({ firebaseUid })) {
      if (KNOWN.size >= KNOWN_MAX) KNOWN.clear();
      KNOWN.add(firebaseUid);
      return;
    }
    const r = await linkByVerifiedPhone(firebaseUid, phone, { where });
    if (r.user) {
      if (KNOWN.size >= KNOWN_MAX) KNOWN.clear();
      KNOWN.add(firebaseUid);
    }
  } catch (err) {
    console.warn(`[identity] error vinculando por teléfono: ${err && err.message}${where ? ` · ${where}` : ''}`);
  }
}

/** Solo para los tests: olvidar los uids vistos. */
function _resetKnown() {
  KNOWN.clear();
}

module.exports = {
  normalizePhone,
  phoneVariants,
  linkByVerifiedPhone,
  ensureFirebaseLinked,
  firebaseUidExists,
  logIdentity,
  _resetKnown,
};
