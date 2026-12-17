// utils/accountHash.js
// Huellas irreversibles (HMAC-SHA256) para lo que debe sobrevivir a un borrado
// de cuenta sin datos personales:
//   uidHash(uid)       -> DeletedAccount.uidHash (el uid de Firebase ya no puede
//                         recrear la cuenta)
//   buyerRef(userId)   -> Order/Ticket.buyerRef (contabilidad: las compras de la
//                         misma persona siguen agrupadas, sin saber quién era)
// Secreto: ACCOUNT_HASH_SECRET o, si no existe, uno derivado de JWT_SECRET.
const crypto = require('crypto');

function secret() {
  const own = (process.env.ACCOUNT_HASH_SECRET || '').trim();
  if (own) return own;
  return crypto.createHmac('sha256', process.env.JWT_SECRET || 'nv').update('nv-account-hash-v1').digest('hex');
}

const hmac = (s) => crypto.createHmac('sha256', secret()).update(s).digest('hex');

const uidHash = (uid) => hmac(`uid:${String(uid || '')}`);
const buyerRef = (userId) => `anon_${hmac(`buyer:${String(userId || '')}`).slice(0, 24)}`;

module.exports = { uidHash, buyerRef };
