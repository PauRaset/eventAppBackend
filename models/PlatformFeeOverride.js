// models/PlatformFeeOverride.js
// Comisión ESPECIAL de NightVibe para un club o para un evento. Solo la escribe
// el admin de NightVibe (routes/adminFeeRoutes.js, con x-nv-admin-token).
// La lee utils/platformFee.js resolveFeeConfig con esta prioridad:
//   evento > club > general (variables de entorno).
//
// Colección aparte (y no un campo en Club o Event) para que ninguna ruta del
// club pueda escribirla por error (PUT del evento, etc.) y para que funcione
// también con clubs sin documento Club: el club se identifica por clubUserId,
// el User con rol club dueño (el mismo que event.createdBy).
const mongoose = require('mongoose');

const MAX_FIXED_CENTS = 500;  // 5,00 € por entrada
const MAX_PERCENT_BPS = 2000; // 20 %
const MAX_NOTE = 500;

const historySchema = new mongoose.Schema(
  {
    fixedCents: { type: Number },
    percentBps: { type: Number },
    note: { type: String, default: '' },
    at: { type: Date },  // cuándo se puso esa versión
    ip: { type: String, default: null }, // desde qué IP se puso
  },
  { _id: false }
);

const platformFeeOverrideSchema = new mongoose.Schema(
  {
    scope: { type: String, enum: ['club', 'event'], required: true },
    clubUserId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
    eventId: { type: mongoose.Schema.Types.ObjectId, ref: 'Event', default: null },
    fixedCents: { type: Number, required: true, min: 0, max: MAX_FIXED_CENTS },
    percentBps: { type: Number, required: true, min: 0, max: MAX_PERCENT_BPS },
    note: { type: String, default: '', maxlength: MAX_NOTE },
    ip: { type: String, default: null }, // IP del último cambio
    // Versiones anteriores (cada PUT añade la que sustituye; las 100 últimas)
    history: { type: [historySchema], default: [] },
  },
  { timestamps: true }
);

// Una sola comisión especial por club y por evento
platformFeeOverrideSchema.index(
  { scope: 1, clubUserId: 1 },
  { unique: true, name: 'scope_1_clubUserId_1_club', partialFilterExpression: { scope: 'club' } }
);
platformFeeOverrideSchema.index(
  { scope: 1, eventId: 1 },
  { unique: true, name: 'scope_1_eventId_1_event', partialFilterExpression: { scope: 'event' } }
);

module.exports = mongoose.model('PlatformFeeOverride', platformFeeOverrideSchema);
module.exports.MAX_FIXED_CENTS = MAX_FIXED_CENTS;
module.exports.MAX_PERCENT_BPS = MAX_PERCENT_BPS;
module.exports.MAX_NOTE = MAX_NOTE;
