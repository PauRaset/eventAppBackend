// middlewares/requireEventAge.js
// Edad mínima del EVENTO (fase M1) en las acciones del espectador: reservar,
// marcar asistencia y la lista gratis (validar / apuntarse). Comprar y la lista
// de pago lo comprueban dentro de /checkout (allí se sabe el tramo).
// Va DESPUÉS de requireOnboarding. Reglas en utils/eventAge.js.
//
// ONBOARDING_ENFORCED (el mismo interruptor que el alta):
//   false  no hace nada
//   log    deja pasar y registra lo que habría bloqueado (console.warn
//          "[onboarding] habría bloqueado ...", con reason event_age_restricted,
//          tier_age_restricted o age_unknown)
//   true   403 { error: 'event_age_restricted', minAge }
//          (o tier_age_restricted, minAge 18, si el tramo lleva alcohol)
// Sin fecha de nacimiento: con true ya lo para el alta antes de llegar aquí; con
// log se registra (age_unknown) y con false no pasa nada.
// Las cuentas de club nunca se bloquean.
const mongoose = require("mongoose");
const Event = require("../models/Event");
const { onboardingMode } = require("../utils/onboarding");
const { sessionUser, onboardingUserById, applyMode } = require("./requireOnboarding");
const { ageCheck } = require("../utils/eventAge");

// Lo que hace falta del evento para decidir
const EVENT_AGE_FIELDS = "minAge startAt date ticketTiers.tierId ticketTiers.containsAlcohol";

/**
 * Aplica el modo a un resultado de ageCheck.
 * -> null (puede seguir) | { error, minAge } (bloquear; solo en modo true)
 * `who`: 'self' (quien hace la petición) o 'recipient' (destinatario de una entrada).
 */
function enforceAge(req, user, check, who = "self") {
  if (!check || onboardingMode() === "false") return null;
  const r = applyMode(req, user, check, who);
  if (!r) return null;
  // Sin fecha con el control activo: no se puede demostrar la edad del evento
  if (r.error === "age_unknown") return { error: "event_age_restricted", minAge: r.minAge };
  return { error: r.error, minAge: r.minAge };
}

/**
 * Comprueba la edad de un usuario para un evento (y tramo) según el modo.
 * `user`: documento lean con role y birthDate (o `userId` para cargarlo).
 * -> null | { error, minAge }
 */
async function eventAgeBlock(req, { user = null, userId = null, event, tier = null, who = "self" }) {
  if (onboardingMode() === "false" || !event) return null;
  const u = user || (userId ? await onboardingUserById(userId) : await sessionUser(req));
  if (!u) return null;
  return enforceAge(req, u, ageCheck(u, event, tier), who);
}

/**
 * Middleware para rutas /:id del evento.
 * Si el evento no existe o el id no vale, deja pasar: la ruta responde como siempre.
 */
function requireEventAge({ eventIdFrom = (req) => req.params.id } = {}) {
  return async function requireEventAgeMw(req, res, next) {
    if (onboardingMode() === "false") return next();
    try {
      const id = String(eventIdFrom(req) || "");
      if (!mongoose.isValidObjectId(id)) return next();
      const event = await Event.findById(id).select(EVENT_AGE_FIELDS).lean();
      if (!event) return next();
      const block = await eventAgeBlock(req, { event });
      if (block) return res.status(403).json(block);
      return next();
    } catch (err) {
      console.error("[requireEventAge] error:", err?.message || err);
      // Bloqueando, ante la duda no se deja pasar. En modo log no se corta nada.
      if (onboardingMode() === "log") return next();
      return res.status(500).json({ error: "server_error" });
    }
  };
}

module.exports = requireEventAge;
module.exports.enforceAge = enforceAge;
module.exports.eventAgeBlock = eventAgeBlock;
module.exports.EVENT_AGE_FIELDS = EVENT_AGE_FIELDS;
