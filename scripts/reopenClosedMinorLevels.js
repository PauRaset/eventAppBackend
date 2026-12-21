// scripts/reopenClosedMinorLevels.js
// Reabre los niveles que se CERRARON SIN PREMIO a menores (rewardGiven 'none',
// la regla anterior: menor que completaba un nivel sin premio para menores).
// Ahora un nivel nunca se cierra sin premio: el premio queda RESERVADO. Este
// script pasa esos niveles a reservados:
//   rewardRedeemed false, rewardRedeemedAt null, rewardGiven null,
//   rewardGivenTitle '', rewardReserved true, rewardReservedAt = cuando se
//   cerró, rewardReservedReason 'minor_no_reward'.
// No cambia el nivel actual del usuario (un nivel reservado no le bloquea), ni
// sus misiones. Si el usuario ya es mayor de edad o el club ha añadido un
// premio para menores en ese nivel, el premio pasa a poder canjearse en cuanto
// abra promociones. En el portal, esos «sin premio» dejan de salir en los
// canjes (no se canjeó nada) y saldrán con el premio real cuando lo canjee.
//
// Uso:
//   node scripts/reopenClosedMinorLevels.js            (DRY-RUN: solo lista)
//   node scripts/reopenClosedMinorLevels.js --apply    (los reabre)
//
// Idempotente. Solo imprime ids (progreso, club, usuario) y el número de nivel:
// nunca nombres, teléfonos ni fechas de nacimiento.
require("dotenv").config();

const mongoose = require("mongoose");
const UserClubPromotionProgress = require("../models/UserClubPromotionProgress");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DATABASE_URL;
const fmt = (d) => (d ? new Date(d).toISOString().replace(".000Z", "Z") : "-");

async function main() {
  const apply = process.argv.includes("--apply");
  if (!MONGO_URI) throw new Error("Falta MONGO_URI (o MONGODB_URI / DATABASE_URL)");
  await mongoose.connect(MONGO_URI, require("../utils/mongoOptions"));
  console.log(`[reopenClosedMinorLevels] ${apply ? "APLICANDO" : "DRY-RUN: no se toca nada (añade --apply para reabrir)"}\n`);

  const closedMatch = { rewardRedeemed: true, rewardGiven: "none" };
  const docs = await UserClubPromotionProgress.find({ levels: { $elemMatch: closedMatch } })
    .select("_id user club currentLevel levels.levelNumber levels.rewardRedeemed levels.rewardGiven levels.rewardRedeemedAt")
    .lean();

  let found = 0, reopened = 0, failed = 0;
  for (const d of docs) {
    for (const l of d.levels || []) {
      if (l.rewardRedeemed !== true || l.rewardGiven !== "none") continue;
      found++;
      const where = `progreso ${d._id} · club ${d.club} · usuario ${d.user} · nivel ${l.levelNumber} (cerrado ${fmt(l.rewardRedeemedAt)}) · nivel actual ${d.currentLevel}`;
      if (!apply) {
        console.log(`  [se reabriría] ${where}`);
        continue;
      }
      const r = await UserClubPromotionProgress.updateOne(
        { _id: d._id, levels: { $elemMatch: { levelNumber: l.levelNumber, ...closedMatch } } },
        {
          $set: {
            "levels.$.rewardRedeemed": false,
            "levels.$.rewardRedeemedAt": null,
            "levels.$.rewardGiven": null,
            "levels.$.rewardGivenTitle": "",
            "levels.$.rewardReserved": true,
            "levels.$.rewardReservedAt": l.rewardRedeemedAt || new Date(),
            "levels.$.rewardReservedReason": "minor_no_reward",
          },
        }
      );
      const ok = (r.nModified ?? r.modifiedCount) === 1;
      ok ? reopened++ : failed++;
      console.log(`  [${ok ? "reabierto: premio reservado" : "NO reabierto (cambió a la vez), relanzar"}] ${where}`);
    }
  }

  console.log(`\nResumen: niveles cerrados sin premio: ${found}${apply ? ` · reabiertos: ${reopened}${failed ? ` · sin reabrir: ${failed}` : ""}` : ""}`);
}

main()
  .catch((e) => {
    console.error("[reopenClosedMinorLevels] error:", e?.message || e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
    process.exit(process.exitCode || 0);
  });
