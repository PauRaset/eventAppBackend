// models/DeletedAccount.js
// Cuentas eliminadas (POST /api/users/me/delete). Sin datos personales: solo
// la huella del uid de Firebase (utils/accountHash.js).
//   startedAt: empieza el borrado (desde aquí ese uid no puede crear cuenta)
//   deletedAt: borrado terminado (datos fuera de Mongo y usuario de Firebase borrado)
const mongoose = require('mongoose');
const { uidHash } = require('../utils/accountHash');

const DeletedAccountSchema = new mongoose.Schema({
  uidHash: { type: String, required: true, unique: true },
  startedAt: { type: Date, default: Date.now },
  deletedAt: { type: Date, default: null },
});

DeletedAccountSchema.statics.isDeletedUid = async function (uid) {
  if (!uid) return false;
  return !!(await this.exists({ uidHash: uidHash(uid) }));
};

module.exports = mongoose.model('DeletedAccount', DeletedAccountSchema);
