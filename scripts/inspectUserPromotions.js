// scripts/inspectUserPromotions.js
// SOLO LECTURA. Enseña el progreso de promociones de UNA cuenta, para soporte
// (p. ej. "completé el nivel y no me deja canjear el premio"): por club, cada
// nivel con su estado, misiones, si el premio se canjeó y qué premio se dio, y
// las reglas de menores de su plantilla (minorsAllowed / minorReward).
//
// Uso:
//   node scripts/inspectUserPromotions.js --username <usuario>
//   node scripts/inspectUserPromotions.js --user <_id>
//
// No escribe NADA (solo find/findOne sobre las colecciones, sin modelos que
// guarden). No imprime teléfono, email, nombre ni fecha de nacimiento: solo el
// _id de la cuenta, su rol y si es menor hoy (sí / no / sin fecha).
// Lee MONGO_URI (o MONGODB_URI / DATABASE_URL). Úsalo contra la BD de TEST.
require("dotenv").config();

const mongoose = require("mongoose");
const { isMinorToday } = require("../utils/eventAge");
const { onboardingMode } = require("../utils/onboarding");

const MONGO_URI = process.env.MONGO_URI || process.env.MONGODB_URI || process.env.DATABASE_URL;

function argValue(name) {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

const fmt = (d) => (d ? new Date(d).toISOString().replace(".000Z", "Z") : "-");
const yesNo = (v) => (v === true ? "sí" : v === false ? "no" : "sin fecha de nacimiento");

function missionDone(m) {
  const st = String(m?.status || "").toLowerCase();
  return st === "completed" || st === "approved" || Number(m?.current || 0) >= Number(m?.target || 1);
}

async function main() {
  const username = String(argValue("--username") || "").trim();
  const userId = String(argValue("--user") || "").trim();
  if (!username && !/^[a-fA-F0-9]{24}$/.test(userId)) {
    console.error("Uso: node scripts/inspectUserPromotions.js --username <usuario> | --user <_id>");
    process.exit(1);
  }
  if (!MONGO_URI) throw new Error("Falta MONGO_URI (o MONGODB_URI / DATABASE_URL)");

  await mongoose.connect(MONGO_URI, require("../utils/mongoOptions"));
  const db = mongoose.connection.db;
  console.log(`[inspectUserPromotions] SOLO LECTURA · base de datos: ${db.databaseName}`);
  console.log(`ONBOARDING_ENFORCED (en ESTA máquina; en el servidor puede ser otro): ${onboardingMode()}\n`);

  const projection = { role: 1, birthDate: 1, language: 1 };
  let user = null;
  if (userId) {
    user = await db.collection("users").findOne({ _id: new mongoose.Types.ObjectId(userId) }, { projection });
  } else {
    const re = new RegExp(`^${username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
    const found = await db.collection("users").find({ username: re }, { projection }).limit(3).toArray();
    if (found.length > 1) {
      console.log(`Hay ${found.length} cuentas con ese usuario (sin distinguir mayúsculas): ${found.map((u) => u._id).join(", ")}`);
      console.log("Repite con --user <_id>.");
      return;
    }
    user = found[0] || null;
  }
  if (!user) {
    console.log("No existe esa cuenta.");
    return;
  }

  console.log(`Cuenta _id=${user._id} · rol=${user.role || "-"} · idioma=${user.language || "-"}`);
  console.log(`¿Menor de 18 hoy?: ${yesNo(isMinorToday(user))}\n`);

  const progresses = await db.collection("userclubpromotionprogresses").find({ user: user._id }).toArray();
  if (!progresses.length) {
    console.log("Sin progreso de promociones en ningún club.");
    return;
  }

  for (const p of progresses) {
    const clubId = p.club ? String(p.club) : "";
    // Mismo criterio que utils/promotionTemplates: las del club si tiene activas; si no, las globales
    let templates = clubId
      ? await db.collection("promotionleveltemplates").find({ scope: "club", club: p.club, active: true }).toArray()
      : [];
    let source = "club";
    if (!templates.length) {
      templates = await db.collection("promotionleveltemplates").find({ scope: "global", active: true }).toArray();
      source = "globales";
    }
    const tplByLevel = new Map(templates.map((t) => [Number(t.levelNumber), t]));

    console.log("=".repeat(78));
    console.log(`Club ${clubId} · plantillas: ${source} (${templates.length})`);
    console.log(`currentLevel=${p.currentLevel} · currentProgress=${p.currentProgress} · status=${p.status || "-"} · actualizado=${fmt(p.updatedAt)} · última actividad=${fmt(p.lastActivityAt)}`);

    for (const l of (p.levels || []).slice().sort((a, b) => a.levelNumber - b.levelNumber)) {
      const missions = l.missions || [];
      const done = missions.filter(missionDone).length;
      const t = tplByLevel.get(Number(l.levelNumber));
      const minorRule = !t
        ? "sin plantilla"
        : t.minorReward && t.minorReward.title
          ? `premio para menores: «${t.minorReward.title}»`
          : t.minorsAllowed === true
            ? "premio normal apto para menores (minorsAllowed)"
            : "premio NO apto para menores (sin minorReward ni minorsAllowed)";
      console.log(
        `  Nivel ${l.levelNumber}: ${l.status} · progreso=${l.progress} · misiones ${done}/${missions.length}` +
          ` · completado=${fmt(l.completedAt)}`
      );
      console.log(
        `    premio «${(l.reward && l.reward.title) || ""}» · canjeado=${l.rewardRedeemed === true ? "sí" : "no"}` +
          ` (${fmt(l.rewardRedeemedAt)}) · rewardGiven=${l.rewardGiven || "-"}` +
          (l.rewardGivenTitle ? ` «${l.rewardGivenTitle}»` : "") +
          ` · reservado=${l.rewardReserved === true ? `sí (${l.rewardReservedReason || "-"}, ${fmt(l.rewardReservedAt)})` : "no"}`
      );
      console.log(`    menores: ${minorRule}`);
      for (const m of missions) {
        console.log(`      - ${m.missionKey} [${m.type}] ${m.status} ${m.current}/${m.target}${m.completedAt ? ` · ${fmt(m.completedAt)}` : ""}`);
      }
    }

    // Notificaciones de promociones de esa cuenta en ese club (qué vio el usuario y cuándo)
    const notifs = await db
      .collection("notifications")
      .find({ user: user._id, type: /^promotion_/, "meta.clubId": { $in: [clubId, p.club] } })
      .project({ type: 1, createdAt: 1, "meta.levelNumber": 1, "meta.rewardGiven": 1 })
      .sort({ createdAt: 1 })
      .toArray();
    if (notifs.length) {
      console.log("  Notificaciones de promociones:");
      for (const n of notifs) {
        console.log(`    ${fmt(n.createdAt)} ${n.type} nivel=${n.meta?.levelNumber ?? "-"}${n.meta?.rewardGiven ? ` rewardGiven=${n.meta.rewardGiven}` : ""}`);
      }
    }
  }
}

main()
  .catch((e) => {
    console.error("[inspectUserPromotions] error:", e?.message || e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
    process.exit(process.exitCode || 0); // sin esperar a temporizadores que queden abiertos
  });
