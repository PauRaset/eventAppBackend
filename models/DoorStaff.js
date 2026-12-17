// models/DoorStaff.js
// Equipo de puerta: acceso individual al escáner con usuario + PIN de 6 cifras.
// El PIN solo se guarda hasheado (bcrypt). tokenVersion invalida las sesiones
// abiertas: se sube al desactivar o al cambiar el PIN (y al borrar, el documento
// desaparece y su token deja de valer).
const mongoose = require('mongoose');

const DoorStaffSchema = new mongoose.Schema(
  {
    club: { type: mongoose.Schema.Types.ObjectId, ref: 'Club', required: true, index: true },
    name: { type: String, required: true, trim: true },
    username: { type: String, required: true, trim: true, lowercase: true },
    pinHash: { type: String, required: true },
    active: { type: Boolean, default: true },
    tokenVersion: { type: Number, default: 0 },
    failedAttempts: { type: Number, default: 0 },
    lockedUntil: { type: Date, default: null },
    lastLoginAt: { type: Date, default: null },
  },
  { timestamps: true }
);

// Usuario único dentro de cada club (dos clubs pueden tener un «ana»)
DoorStaffSchema.index({ club: 1, username: 1 }, { unique: true });

module.exports = mongoose.model('DoorStaff', DoorStaffSchema);
