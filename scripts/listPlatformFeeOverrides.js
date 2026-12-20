// scripts/listPlatformFeeOverrides.js
// SOLO LECTURA. Lista los eventos que tienen Event.platformFeeEUR guardado.
// Ese campo ya NO se usa para cobrar (manda utils/platformFee.js) y los clubs
// ya no pueden escribirlo; este listado sirve para saber qué había.
//
// Uso:  node scripts/listPlatformFeeOverrides.js [--dry-run]
//
// No escribe nada nunca (--dry-run es el comportamiento por defecto y el único).
// Imprime: _id del evento, título, club (Event.club / clubId) y el valor.
require("dotenv").config();

const mongoose = require("mongoose");
const Event = require("../models/Event");

const MONGO_URI =
  process.env.MONGO_URI ||
  process.env.MONGODB_URI ||
  process.env.DATABASE_URL;

async function main() {
  if (!MONGO_URI) throw new Error("Missing MONGO_URI (or MONGODB_URI / DATABASE_URL) in environment.");

  await mongoose.connect(MONGO_URI, require("../utils/mongoOptions"));
  console.log("[listPlatformFeeOverrides] Conectado — SOLO LECTURA, no se escribirá nada\n");

  const events = await Event.find({ platformFeeEUR: { $ne: null } })
    .select("_id title club clubId createdBy platformFeeEUR startAt")
    .sort({ startAt: -1 })
    .lean();

  console.log(`  Eventos con platformFeeEUR guardado: ${events.length}\n`);
  for (const e of events) {
    const club = e.club ? String(e.club) : e.clubId ? String(e.clubId) : e.createdBy ? String(e.createdBy) : "-";
    const title = String(e.title || "").replace(/\s+/g, " ").slice(0, 60);
    console.log(`  _id=${e._id}  club=${club}  platformFeeEUR=${e.platformFeeEUR}  "${title}"`);
  }

  await mongoose.disconnect();
  process.exit(0);
}

main().catch(async (e) => {
  console.error("[listPlatformFeeOverrides] Error:", e?.message || e);
  try {
    await mongoose.disconnect();
  } catch (_) {}
  process.exit(1);
});
