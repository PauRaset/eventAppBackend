// utils/eventAge.js
// Edad mínima por EVENTO y por TRAMO (fase M1). Único sitio con estas reglas:
//
//  - Event.minAge: solo EVENT_MIN_AGES (16, 18, 21). Sin el campo (o con un
//    valor que no vale) = 18: los eventos anteriores a M1 son +18. Nunca por
//    debajo de MIN_AGE (edad mínima de registro, utils/age.js).
//  - ticketTiers[].containsAlcohol: el tramo exige además ALCOHOL_MIN_AGE (18),
//    aunque el evento sea +16.
//  - La edad se calcula EN LA FECHA DEL EVENTO (startAt; si no, date), en hora
//    de Madrid: ageOn(user.birthDate, event.startAt).
//  - Las cuentas de club nunca se bloquean.
//
// Este archivo solo decide (funciones puras). Aplicar el modo
// ONBOARDING_ENFORCED (false / log / true) es cosa de middlewares/requireEventAge.js.
const { ageOn, getMinAge } = require("./age");

// Valores permitidos para Event.minAge. Para ampliar (p. ej. 20), añadirlo aquí.
const EVENT_MIN_AGES = Object.freeze([16, 18, 21]);
// Sin Event.minAge: +18 (todos los eventos existentes)
const DEFAULT_EVENT_MIN_AGE = 18;
// Tramo con alcohol y "menor" (check-in, promociones)
const ALCOHOL_MIN_AGE = 18;
const ADULT_AGE = 18;

function isAllowedEventMinAge(n) {
  return EVENT_MIN_AGES.includes(Number(n));
}

/** Valores que puede elegir el club ahora (los permitidos que no bajan de MIN_AGE). */
function allowedEventMinAges() {
  const min = getMinAge();
  return EVENT_MIN_AGES.filter((n) => n >= min);
}

/** Edad mínima del evento: Event.minAge si es válida; si no, 18. Nunca menor que MIN_AGE. */
function eventMinAge(event) {
  const raw = event ? Number(event.minAge) : NaN;
  const base = isAllowedEventMinAge(raw) ? raw : DEFAULT_EVENT_MIN_AGE;
  return Math.max(base, getMinAge());
}

/** ¿El tramo lleva alcohol? (false si no hay tramo o no tiene el campo) */
function tierHasAlcohol(tier) {
  return !!(tier && tier.containsAlcohol === true);
}

/** Edad mínima para un tramo concreto del evento (la del evento, o 18 si lleva alcohol). */
function tierMinAge(event, tier) {
  const base = eventMinAge(event);
  return tierHasAlcohol(tier) ? Math.max(base, ALCOHOL_MIN_AGE) : base;
}

/** Tramo del evento por tierId (o null). */
function findTier(event, tierId) {
  if (!event || !tierId) return null;
  return (event.ticketTiers || []).find((t) => t && t.tierId === String(tierId)) || null;
}

/** Fecha con la que se calcula la edad: inicio del evento (si no tiene, hoy). */
function eventAgeDate(event) {
  const d = event && (event.startAt || event.date);
  const t = d ? new Date(d) : null;
  return t && !Number.isNaN(t.getTime()) ? t : new Date();
}

/** Edad del usuario el día del evento, o null si no se sabe (sin birthDate). */
function ageAtEvent(user, event) {
  if (!user || !user.birthDate) return null;
  return ageOn(user.birthDate, eventAgeDate(event));
}

/**
 * ¿Puede este usuario acceder a este evento (y tramo)?
 *  -> null                                      sí (o es un club, o no hay usuario)
 *  -> { error: 'event_age_restricted', minAge }  no llega a la edad del evento
 *  -> { error: 'tier_age_restricted', minAge: 18 }  llega al evento, pero el tramo lleva alcohol
 *  -> { error: 'age_unknown', minAge }          no tiene fecha de nacimiento (no se puede saber)
 */
function ageCheck(user, event, tier = null) {
  if (!user || user.role === "club") return null;
  const evMin = eventMinAge(event);
  const age = ageAtEvent(user, event);
  if (age === null) return { error: "age_unknown", minAge: tierMinAge(event, tier) };
  if (age < evMin) return { error: "event_age_restricted", minAge: evMin };
  if (tierHasAlcohol(tier) && age < ALCOHOL_MIN_AGE) {
    return { error: "tier_age_restricted", minAge: ALCOHOL_MIN_AGE };
  }
  return null;
}

/** true / false, o null si no se sabe (sin usuario o sin fecha). Clubs: true. */
function ageEligible(user, event, tier = null) {
  if (!user) return null;
  const c = ageCheck(user, event, tier);
  if (!c) return true;
  return c.error === "age_unknown" ? null : false;
}

/** ¿Es menor (de 18) HOY? null si no se sabe. Clubs: false. */
function isMinorToday(user, now = new Date()) {
  if (!user) return null;
  if (user.role === "club") return false;
  if (!user.birthDate) return null;
  const age = ageOn(user.birthDate, now);
  return age === null ? null : age < ADULT_AGE;
}

/** Campo público del evento: { minAge }. Se añade a todas las respuestas de eventos. */
function ageInfo(event) {
  return { minAge: eventMinAge(event) };
}

/**
 * Valida Event.minAge recibido del club.
 *  -> { value: undefined }  no viene (no se toca)
 *  -> { value: n }          válido
 *  -> { problem: {...} }    400
 */
function parseEventMinAgeInput(raw) {
  if (raw === undefined) return { value: undefined };
  const allowed = allowedEventMinAges();
  const s = typeof raw === "string" ? raw.trim() : raw;
  const n = typeof s === "number" ? s : /^\d{1,3}$/.test(String(s)) ? Number(s) : NaN;
  if (!Number.isInteger(n) || !allowed.includes(n)) {
    return {
      problem: {
        error: "invalid_min_age",
        allowed,
        message: `La edad mínima debe ser una de: ${allowed.join(", ")}`,
      },
    };
  }
  return { value: n };
}

module.exports = {
  EVENT_MIN_AGES,
  DEFAULT_EVENT_MIN_AGE,
  ALCOHOL_MIN_AGE,
  ADULT_AGE,
  allowedEventMinAges,
  eventMinAge,
  tierHasAlcohol,
  tierMinAge,
  findTier,
  eventAgeDate,
  ageAtEvent,
  ageCheck,
  ageEligible,
  isMinorToday,
  ageInfo,
  parseEventMinAgeInput,
};
