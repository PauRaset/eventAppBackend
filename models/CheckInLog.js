const mongoose = require('mongoose');

const CheckInLogSchema = new mongoose.Schema({
  ticketId: { type: mongoose.Schema.Types.ObjectId, ref: 'Ticket' },
  eventId: { type: String, index: true },
  clubId: { type: String, default: null, index: true }, // club que escanea (null = clave global legacy)
  scannerUserId: { type: String, default: null }, // opcional si luego haces login club
  result: {
    type: String,
    enum: ['ok','duplicate','invalid','bad_signature','refunded','cancelled','wrong_club','wrong_event','event_ended','list_late'],
    required: true,
  },
  ts: { type: Date, default: Date.now },
  note: { type: String, default: null },
  // Quién escaneó: 'door' (portero con usuario+PIN), 'key' (x-scanner-key) o 'club'.
  // Los registros anteriores no lo tienen.
  // (typeKey '$type' porque el subcampo se llama «type»)
  scannedBy: {
    type: new mongoose.Schema({
      type: { $type: String, enum: ['door', 'key', 'club'] },
      staffId: { $type: mongoose.Schema.Types.ObjectId, ref: 'DoorStaff' },
      name: { $type: String },
    }, { _id: false, typeKey: '$type' }),
    default: undefined,
  },
}, { timestamps: true });

// Resumen de check-ins del portal: { clubId, result: 'ok', ts entre fechas }
CheckInLogSchema.index({ clubId: 1, result: 1, ts: -1 });

module.exports = mongoose.model('CheckInLog', CheckInLogSchema);
