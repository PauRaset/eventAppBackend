// scripts/backfillPromoterSlugs.js
// Genera publicSlug (enlace público nightvibe.life/p/<slug>) para los
// promotores que aún no lo tienen. Idempotente: los que ya tienen slug no se
// tocan nunca. El CRUD del panel también lo hace solo (GET y PATCH), así que
// este script es opcional.
//
// Uso:  node scripts/backfillPromoterSlugs.js [--dry-run]
//
//   --dry-run   no escribe nada: solo cuenta cuántos faltan
//
// Solo imprime _id y el slug generado (nunca nombres ni teléfonos).
require("dotenv").config();

const mongoose = require("mongoose");
const Promoter = require("../models/Promoter");
const { ensurePublicSlug } = require("../utils/promoterSlug");

const MONGO_URI =
  process.env.MONGO_URI ||
  process.env.MONGODB_URI ||
  process.env.DATABASE_URL;

async function main() {
  if (!MONGO_URI) throw new Error("Missing MONGO_URI (or MONGODB_URI / DATABASE_URL) in environment.");
  const dryRun = process.argv.includes("--dry-run");

  await mongoose.connect(MONGO_URI, require("../utils/mongoOptions"));
  console.log(`[backfillPromoterSlugs] Conectado${dryRun ? " — MODO DRY-RUN, no se escribirá nada" : ""}\n`);

  // El índice único sparse debe existir antes de escribir (si no, dos slugs
  // iguales no chocarían): se crea aquí si el servidor aún no arrancó con él.
  if (!dryRun) await Promoter.createIndexes(); // solo crea los que falten; no borra ninguno

  const missing = await Promoter.find({ publicSlug: null }).select("_id code publicSlug").lean();
  console.log(`  Promotores sin publicSlug: ${missing.length}`);

  let done = 0;
  for (const p of missing) {
    if (dryRun) {
      console.log(`  _id=${p._id}: se generaría`);
      continue;
    }
    const slug = await ensurePublicSlug(p);
    console.log(`  _id=${p._id}: ${slug ? `publicSlug=${slug}` : "NO se pudo generar"}`);
    if (slug) done++;
  }
  if (!dryRun) console.log(`\n  Generados: ${done}/${missing.length}`);

  await mongoose.disconnect();
  process.exit(0);
}

main().catch(async (e) => {
  console.error("[backfillPromoterSlugs] Error:", e?.message || e);
  try {
    await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
