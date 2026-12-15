// middlewares/requireOnboarding.js
// Exige el alta completa (y la edad mínima de registro) a un ESPECTADOR antes de
// ciertas acciones de la app: comprar (/checkout), reservar, marcar asistencia,
// lista, subir fotos, canjear premios y asignar entradas. Va DESPUÉS del
// middleware de sesión de cada ruta.
//
// ONBOARDING_ENFORCED (se lee en cada petición, utils/onboarding.js):
//   false (por defecto)  deja pasar todo
//   log                  deja pasar, pero escribe un console.warn por cada
//                        petición que habría bloqueado (usuario, ruta y motivo)
//   true                 bloquea:
//     403 { error: 'underage', minAge }                 su birthDate no llega al MIN_AGE ACTUAL
//                                                       (o tiene un intento de menor registrado)
//     403 { error: 'onboarding_required', missingOnboarding }   le falta algo del alta
// Las cuentas de club nunca se bloquean.
const User = require("../models/User");
const { getMinAge } = require("../utils/age");
const { onboardingMode, missingOnboarding, isUnderage } = require("../utils/onboarding");

const FIELDS = "role username phoneNumber entityName entName birthDate termsAcceptedAt termsVersion onboardingCompletedAt ageGateFailedAt";
const isObjectIdString = (v) => typeof v === "string" && /^[a-fA-F0-9]{24}$/.test(v);

/** Usuario de Mongo de la sesión, sea cual sea el middleware de la ruta. */
async function sessionUser(req) {
  const u = req.user || {};
  const mongoId = u._id ? String(u._id) : u.id ? String(u.id) : "";
  if (isObjectIdString(mongoId)) {
    const found = await User.findById(mongoId).select(FIELDS).lean();
    if (found) return found;
  }
  const uid = req.firebaseUser?.uid || (!isObjectIdString(mongoId) && mongoId) || null;
  if (uid) return User.findOne({ firebaseUid: String(uid) }).select(FIELDS).lean();
  return null;
}

/** Usuario por _id con los campos del alta (p. ej. el destinatario de una entrada). */
async function onboardingUserById(userId) {
  if (!isObjectIdString(String(userId || ""))) return null;
  return User.findById(String(userId)).select(FIELDS).lean();
}

/** Motivo por el que este usuario NO puede hacer la acción, o null. Clubs: nunca. */
function blockReason(user) {
  if (!user || user.role === "club") return null;
  if (isUnderage(user)) return { error: "underage", minAge: getMinAge() };
  const missing = missingOnboarding(user);
  if (missing.length) return { error: "onboarding_required", missingOnboarding: missing };
  return null;
}

/** "POST /api/events/:id/reserve" (patrón de la ruta, sin ids ni query) */
function routeLabel(req) {
  const pattern = req.route && req.route.path ? `${req.baseUrl || ""}${req.route.path}` : String(req.originalUrl || "").split("?")[0];
  return `${req.method} ${pattern}`;
}

/**
 * Aplica el modo a un motivo de bloqueo:
 *  - false: null (no bloquea)
 *  - log:   console.warn y null (no bloquea)
 *  - true:  devuelve el motivo (bloquea)
 * `who`: 'self' (quien hace la petición) o 'recipient' (destinatario de una entrada).
 */
function applyMode(req, user, reason, who = "self") {
  if (!reason) return null;
  const mode = onboardingMode();
  if (mode === "false") return null;
  if (mode === "log") {
    console.warn(
      `[onboarding] habría bloqueado ${routeLabel(req)} ` +
        JSON.stringify({
          userId: user && user._id ? String(user._id) : null,
          who,
          reason: reason.error,
          ...(reason.missingOnboarding ? { missing: reason.missingOnboarding } : {}),
          // Edad mínima que no cumple (alta, evento o tramo con alcohol)
          ...(reason.minAge ? { minAge: reason.minAge } : {}),
        })
    );
    return null;
  }
  return reason;
}

/**
 * Comprueba un usuario ya cargado (con los campos de FIELDS) según el modo.
 * -> null si puede seguir; { error, ... } si hay que bloquear (solo en modo true).
 */
function checkOnboarding(req, user, who = "self") {
  if (onboardingMode() === "false") return null;
  return applyMode(req, user, blockReason(user), who);
}

async function requireOnboarding(req, res, next) {
  if (onboardingMode() === "false") return next();
  try {
    const user = await sessionUser(req);
    // Sin usuario la propia ruta responde (401/404) como siempre
    if (!user || user.role === "club") return next();

    const block = checkOnboarding(req, user, "self");
    if (block) return res.status(403).json(block);
    return next();
  } catch (err) {
    console.error("[requireOnboarding] error:", err?.message || err);
    // Bloqueando, ante la duda no se deja pasar. En modo log no se corta nada.
    if (onboardingMode() === "log") return next();
    return res.status(500).json({ error: "server_error" });
  }
}

module.exports = requireOnboarding;
module.exports.sessionUser = sessionUser;
module.exports.onboardingUserById = onboardingUserById;
module.exports.blockReason = blockReason;
module.exports.checkOnboarding = checkOnboarding;
module.exports.applyMode = applyMode;
module.exports.routeLabel = routeLabel;
