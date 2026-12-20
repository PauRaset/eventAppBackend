const mongoose = require('mongoose');

const TicketSchema = new mongoose.Schema({
  eventId: { type: String, index: true, required: true },
  orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'Order' },
  ownerUserId: { type: String, default: null },
  email: { type: String, default: null },
  // Cuenta eliminada: sin propietario en la app ni email; el QR sigue valiendo
  buyerRef:     { type: String, default: null },
  anonymizedAt: { type: Date, default: null },
  ticketTypeId: { type: String, default: null },
  serial: { type: String, unique: true, index: true }, // ej. NV-7F3K-92
  tokenHash: { type: String, unique: true, index: true }, // hash del token
  // cancelled: reserva gratuita anulada por su dueño (no vale en la puerta)
  status: { type: String, enum: ['issued','checked_in','refunded','cancelled'], default: 'issued' },
  cancelledAt: { type: Date, default: null },
  // refunded: su orden se ha reembolsado (utils/orderRefund.js)
  refundedAt: { type: Date, default: null },
  issuedAt: { type: Date, default: Date.now },
  checkedInAt: { type: Date, default: null },
  checkedInBy: { type: String, default: null },

  // Asignación a un acompañante (el comprador conserva la custodia)
  assignedToName:  { type: String, default: '' },
  assignedToPhone: { type: String, default: '' },
  assignedAt:      { type: Date, default: null },

  // Usuario de la app al que se ha asignado la entrada (_id de Mongo).
  // Puede verla y mostrar su QR, pero NO reasignarla: eso solo el comprador.
  assignedToUserId: { type: String, default: null, index: true },

  // Token de reclamación: va en el enlace que se comparte.
  // Impredecible, único, y lo único que necesita el acompañante para ver
  // su entrada.
  claimToken:      { type: String, default: null, index: true, sparse: true },

  // Cuando el acompañante abre el enlace / instala la app
  claimedAt:       { type: Date, default: null },
  claimedByUserId: { type: String, default: null },

  // Lista de promotores (models/Promoter.js). 'general' = entrada normal.
  channel:      { type: String, enum: ['general', 'list'], default: 'general' },
  promoterId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Promoter', default: null, index: true },
  promoterCode: { type: String, default: null },
  // Entrada de lista admitida después de guestList.entryUntil (check-in con
  // allowLate): quién la dejó pasar y cuándo. Sin default: solo lo tienen esas.
  lateAdmitted:   { type: Boolean },
  lateAdmittedAt: { type: Date },
  lateAdmittedBy: {
    type: new mongoose.Schema({
      type: { $type: String, enum: ['door', 'key', 'club'] },
      staffId: { $type: mongoose.Schema.Types.ObjectId, ref: 'DoorStaff' },
      name: { $type: String },
    }, { _id: false, typeKey: '$type' }),
    default: undefined,
  },
}, { timestamps: true });

// "Mis entradas": búsquedas por propietario y por email del comprador
TicketSchema.index({ ownerUserId: 1, createdAt: -1 });
TicketSchema.index({ email: 1, createdAt: -1 });
// Entradas de un pedido (emisión, check-in «1 de 2», reembolsos, borrado de cuenta)
TicketSchema.index({ orderId: 1 });

module.exports = mongoose.model('Ticket', TicketSchema);
