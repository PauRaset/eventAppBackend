// scripts/removeAttendancePhones.js
// Quita el campo userPhone de TODOS los documentos de Firestore attendances
// (antes POST /api/events/:id/attend guardaba el teléfono; ya no lo hace).
//
//   node scripts/removeAttendancePhones.js            -> solo cuenta (no escribe)
//   node scripts/removeAttendancePhones.js --apply    -> borra el campo
//
// Usa las credenciales de firebase-admin del servidor (middlewares/firebaseAdmin).
// Nunca imprime teléfonos: solo cuántos documentos lo tienen.
require('dotenv').config();
const admin = require('../middlewares/firebaseAdmin');

const APPLY = process.argv.includes('--apply');
const PAGE = 400;

(async () => {
  const db = admin.firestore();
  let last = null;
  let scanned = 0;
  let withPhone = 0;
  let cleaned = 0;
  for (;;) {
    let q = db.collection('attendances').orderBy(admin.firestore.FieldPath.documentId()).limit(PAGE);
    if (last) q = q.startAfter(last);
    const snap = await q.get();
    if (snap.empty) break;
    const batch = db.batch();
    let pending = 0;
    for (const doc of snap.docs) {
      scanned += 1;
      if (Object.prototype.hasOwnProperty.call(doc.data() || {}, 'userPhone')) {
        withPhone += 1;
        if (APPLY) {
          batch.update(doc.ref, { userPhone: admin.firestore.FieldValue.delete() });
          pending += 1;
        }
      }
    }
    if (pending) {
      await batch.commit();
      cleaned += pending;
    }
    last = snap.docs[snap.docs.length - 1];
  }
  console.log(`attendances revisados: ${scanned}; con userPhone: ${withPhone}; ${APPLY ? `limpiados: ${cleaned}` : 'modo lectura (usa --apply para borrar)'}`);
  process.exit(0);
})().catch((e) => {
  console.error('Error:', e?.message || e);
  process.exit(1);
});
