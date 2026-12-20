// utils/accountHash.js
// Huellas irreversibles (HMAC-SHA256) para lo que debe sobrevivir a un borrado
// de cuenta sin datos personales:
//   uidHash(uid)       -> DeletedAccount.uidHash (el uid de Firebase ya no puede
//                         recrear la cuenta)
//   userIdHash(userId) -> DeletedAccount.userIdHash (un JWT propio de la cuenta
//                         borrada, que solo lleva el _id, se reconoce)
//   buyerRef(userId)   -> Order/Ticket.buyerRef (contabilidad: las compras de la
//                         misma persona siguen agrupadas, sin saber quién era)
// Secreto: ACCOUNT_HASH_SECRET o, si no existe, uno derivado de JWT_SECRET.
const crypto = require('crypto');

// Aviso al arrancar (no rompe nada): sin ACCOUNT_HASH_SECRET se deriva de JWT_SECRET
if (!(process.env.ACCOUNT_HASH_SECRET || '').trim()) {
  console.warn(
    '⚠️ [account] ACCOUNT_HASH_SECRET no está definida: las huellas de cuentas eliminadas (DeletedAccount) ' +
      'y de compras anonimizadas (buyerRef) usan un secreto DERIVADO de JWT_SECRET. Funciona, pero si cambias ' +
      'JWT_SECRET las cuentas ya eliminadas dejan de reconocerse y los buyerRef nuevos no coincidirán con los ' +
      'antiguos. Define ACCOUNT_HASH_SECRET (cadena aleatoria larga) en el entorno y no la cambies.' +
      (process.env.JWT_SECRET ? '' : ' ⚠️ JWT_SECRET tampoco está definida.')
  );
}

function secret() {
  const own = (process.env.ACCOUNT_HASH_SECRET || '').trim();
  if (own) return own;
  return crypto.createHmac('sha256', process.env.JWT_SECRET || 'nv').update('nv-account-hash-v1').digest('hex');
}

const hmac = (s) => crypto.createHmac('sha256', secret()).update(s).digest('hex');

const uidHash = (uid) => hmac(`uid:${String(uid || '')}`);
const userIdHash = (userId) => hmac(`user:${String(userId || '')}`);
const buyerRef = (userId) => `anon_${hmac(`buyer:${String(userId || '')}`).slice(0, 24)}`;

module.exports = { uidHash, userIdHash, buyerRef };
