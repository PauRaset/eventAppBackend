// models/Report.js
// Denuncias (POST /api/reports). Revisión: /api/admin/reports (x-nv-admin-token).
const mongoose = require('mongoose');

const REPORT_TARGET_TYPES = ['user', 'photo', 'event'];
const REPORT_REASONS = ['spam', 'ofensivo', 'sexual', 'violencia', 'suplantacion', 'menor_de_edad', 'otro'];
const REPORT_ACTIONS = ['dismiss', 'hide_photo', 'suspend_user'];

const ReportSchema = new mongoose.Schema(
  {
    reporter: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    targetType: { type: String, enum: REPORT_TARGET_TYPES, required: true },
    targetId: { type: String, required: true }, // _id de User/Event o photoId
    eventId: { type: String, default: null },   // fotos: evento que la contiene
    reason: { type: String, enum: REPORT_REASONS, required: true },
    details: { type: String, default: '' },
    status: { type: String, enum: ['open', 'resolved'], default: 'open', index: true },
    action: { type: String, enum: [...REPORT_ACTIONS, null], default: null },
    resolvedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

ReportSchema.index({ targetType: 1, targetId: 1, status: 1 });
ReportSchema.index({ reporter: 1, targetType: 1, targetId: 1, status: 1 });

module.exports = mongoose.model('Report', ReportSchema);
module.exports.REPORT_TARGET_TYPES = REPORT_TARGET_TYPES;
module.exports.REPORT_REASONS = REPORT_REASONS;
module.exports.REPORT_ACTIONS = REPORT_ACTIONS;
