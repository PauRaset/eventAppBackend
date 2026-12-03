// models/Promoter.js
// Promotor de un club: persona que trae gente a las listas de los eventos con
// un código fijo (p. ej. MARC). El club los da de alta desde el panel
// (routes/promoterRoutes.js). No se borran: se desactivan con active: false.
//
// clubUserId es el _id del User con rol club dueño: el MISMO identificador que
// event.createdBy y que usan las promociones. clubDoc (documento Club) es
// opcional e informativo.
const mongoose = require('mongoose');

const { Schema } = mongoose;

const PAYOUT_TYPES = ['per_scan', 'fixed_night', 'percent', 'none'];
const PROMOTER_CODE_RE = /^[A-Z0-9]{3,16}$/;

const PromoterSchema = new Schema(
  {
    clubUserId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    clubDoc: { type: Schema.Types.ObjectId, ref: 'Club', default: null },

    name: { type: String, required: true, trim: true },
    phone: { type: String, trim: true, default: '' },

    // Código que el usuario escribe al apuntarse. Único dentro del club.
    code: {
      type: String,
      required: true,
      trim: true,
      uppercase: true,
      match: PROMOTER_CODE_RE,
    },

    active: { type: Boolean, default: true },

    // Identificador del enlace público nightvibe.life/p/<publicSlug>. Único en
    // TODOS los clubs (el code solo es único dentro del club). Se fija al crear
    // (code, o code + número si ya existe) y NO cambia aunque se edite el code:
    // los enlaces ya compartidos siguen valiendo. Sin default: ausente hasta
    // que se genera (índice sparse).
    publicSlug: { type: String, trim: true, uppercase: true },

    // Cómo se le paga: € por entrada escaneada, € fijos por noche, % o nada.
    payoutType: { type: String, enum: PAYOUT_TYPES, default: 'none' },
    // € en per_scan y fixed_night; % (0-100) en percent
    payoutAmount: { type: Number, default: 0, min: 0 },

    notes: { type: String, default: '', maxlength: 1000 },
  },
  { timestamps: true }
);

PromoterSchema.index({ clubUserId: 1, code: 1 }, { unique: true });
PromoterSchema.index({ publicSlug: 1 }, { unique: true, sparse: true });

// En porcentaje, como mucho 100
PromoterSchema.pre('validate', function (next) {
  if (this.payoutType === 'percent' && Number(this.payoutAmount) > 100) {
    this.invalidate('payoutAmount', 'El porcentaje no puede ser mayor que 100', this.payoutAmount);
  }
  next();
});

module.exports = mongoose.models.Promoter || mongoose.model('Promoter', PromoterSchema);
module.exports.PAYOUT_TYPES = PAYOUT_TYPES;
module.exports.PROMOTER_CODE_RE = PROMOTER_CODE_RE;
