// models/GuestListCounter.js
// Apuntados a la lista de un evento por promotor (cupo por promotor).
// Una fila por evento y promotor. Lo escribe SOLO el servidor al apuntarse o
// darse de baja (fase 1B); de momento solo se lee en guest-list-config.
const mongoose = require('mongoose');

const { Schema } = mongoose;

const GuestListCounterSchema = new Schema(
  {
    event: { type: Schema.Types.ObjectId, ref: 'Event', required: true },
    promoter: { type: Schema.Types.ObjectId, ref: 'Promoter', required: true },
    signedUp: { type: Number, default: 0, min: 0 },
  },
  { timestamps: false }
);

GuestListCounterSchema.index({ event: 1, promoter: 1 }, { unique: true });

module.exports =
  mongoose.models.GuestListCounter || mongoose.model('GuestListCounter', GuestListCounterSchema);
