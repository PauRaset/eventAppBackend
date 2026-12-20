// scripts/purgeRejectedPhotos.js
// Fotos de eventos YA RECHAZADAS que siguen guardadas (con archivo): las lista y,
// con --apply, las borra igual que al rechazarlas (utils/rejectedPhotos): el
// archivo sale del almacenamiento y la entrada queda solo con estado, motivo y
// fecha, sin imagen.
//
// Uso:
//   node scripts/purgeRejectedPhotos.js                 (DRY-RUN: solo lista, no toca nada)
//   node scripts/purgeRejectedPhotos.js --apply         (borra las que toca)
//   node scripts/purgeRejectedPhotos.js --event <_id>   (solo ese evento; combinable con --apply)
//
// Qué se borra:
//   - rechazadas por el club (o antiguas sin reviewSource)
//   - bloqueadas por moderación de la IA (el archivo ya no estaba; se limpia la entrada)
//   - rechazadas por la IA por misión no cumplida hace más de
//     PHOTO_REJECTED_AI_GRACE_DAYS días (7 por defecto)
// Las rechazadas por la IA dentro de ese margen se listan pero NO se borran: el
// club aún puede rectificarlas desde el portal.
//
// Hay que lanzarlo en la máquina que guarda la carpeta uploads/ (los archivos
// se borran del disco local). Solo imprime ids de evento y foto, el motivo y la
// fecha de la decisión: nunca quién la subió ni datos personales.
require("dotenv").config();

const mongoose = require("mongoose");
const Event = require("../models/Event");
const { purgeReason, purgeRejectedPhoto, hasStoredFile, storedFilePaths, aiGraceDays } = require("../utils/rejectedPhotos");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DATABASE_URL;

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const fmt = (d) => (d ? new Date(d).toISOString().replace(".000Z", "Z") : "-");

async function main() {
  const apply = process.argv.includes("--apply");
  const eventId = argValue("--event");
  if (eventId !== undefined && !/^[a-fA-F0-9]{24}$/.test(String(eventId))) {
    console.error("Uso: node scripts/purgeRejectedPhotos.js [--apply] [--event <_id de 24 hex>]");
    process.exit(1);
  }
  if (!MONGO_URI) throw new Error("Falta MONGO_URI (o MONGODB_URI / DATABASE_URL)");

  await mongoose.connect(MONGO_URI, require("../utils/mongoOptions"));
  const days = aiGraceDays();
  console.log(`[purgeRejectedPhotos] ${apply ? "APLICANDO: se borrarán archivos" : "DRY-RUN: no se toca nada (añade --apply para borrar)"}`);
  console.log(`Margen de las rechazadas por la IA: ${days} días\n`);

  const filter = { photos: { $elemMatch: { status: "rejected", fileDeletedAt: null } } };
  if (eventId) filter._id = new mongoose.Types.ObjectId(eventId);

  const now = new Date();
  const totals = { due: 0, grace: 0, purged: 0, deleted: 0, missing: 0, external: 0, errors: 0, notPurged: 0 };
  const cursor = Event.find(filter).select("_id photos").lean().cursor();

  for (let ev = await cursor.next(); ev; ev = await cursor.next()) {
    for (const p of ev.photos || []) {
      if (!p || p.status !== "rejected" || !hasStoredFile(p)) continue;
      const reason = purgeReason(p, now);
      const raw = p.url || p.path || p.image || "";
      const onDisk = (await storedFilePaths(raw)).length > 0 ? "en disco" : "no está en disco";
      const decided = `${p.reviewSource || "sin reviewSource"} · ${p.validationResult || "-"} · ${fmt(p.reviewedAt)}`;

      if (!reason) {
        totals.grace++;
        const until = new Date(new Date(p.reviewedAt || p.aiCheckedAt || 0).getTime() + days * 24 * 3600 * 1000);
        console.log(`  [margen] evento ${ev._id} foto ${p.photoId} · ${decided} · ${onDisk} · se podrá borrar desde ${fmt(until)}`);
        continue;
      }

      totals.due++;
      if (!apply) {
        console.log(`  [se borraría] evento ${ev._id} foto ${p.photoId} · ${reason} · ${decided} · ${onDisk}`);
        continue;
      }
      const r = await purgeRejectedPhoto(ev._id, p.photoId, now);
      if (r.purged) {
        totals.purged++;
        if (r.file === "deleted") totals.deleted++;
        else if (r.file === "missing") totals.missing++;
        else if (r.file === "external") totals.external++;
        else if (r.file === "error") totals.errors++;
      } else {
        totals.notPurged++;
      }
      console.log(`  [${r.purged ? "borrada" : "NO borrada (cambió a la vez o error)"}] evento ${ev._id} foto ${p.photoId} · ${reason} · archivo: ${r.file || "-"}`);
    }
  }

  console.log("\nResumen:");
  console.log(`  rechazadas con archivo que toca borrar: ${totals.due}`);
  console.log(`  rechazadas por la IA dentro del margen (no se tocan): ${totals.grace}`);
  if (apply) {
    console.log(`  borradas: ${totals.purged} (archivo borrado ${totals.deleted}, ya no estaba ${totals.missing}, URL externa ${totals.external}, error al borrar el archivo ${totals.errors})`);
    if (totals.notPurged) console.log(`  NO borradas (cambiaron a la vez o error; relanzar): ${totals.notPurged}`);
  }
}

main()
  .catch((e) => {
    console.error("[purgeRejectedPhotos] error:", e?.message || e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
    process.exit(process.exitCode || 0); // sin esperar a temporizadores que queden abiertos
  });
