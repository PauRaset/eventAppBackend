// utils/madridTime.js
// Días en hora de Madrid (Europe/Madrid, con cambio de horario): dónde empieza
// y acaba un día, y su fecha "YYYY-MM-DD". Para agrupar eventos por día.
const TIME_ZONE = "Europe/Madrid";
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAYS = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];

const fmt = new Intl.DateTimeFormat("en-US", {
  timeZone: TIME_ZONE,
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** Partes de la hora de Madrid de un instante: { y, m, d, hh, mm, ss }. */
function madridParts(instant) {
  const p = {};
  for (const { type, value } of fmt.formatToParts(new Date(instant))) p[type] = Number(value);
  return { y: p.year, m: p.month, d: p.day, hh: p.hour % 24, mm: p.minute, ss: p.second };
}

/** Diferencia (ms) entre la hora de Madrid y la UTC en ese instante (+1 h o +2 h). */
function offsetMs(instant) {
  const t = new Date(instant).getTime();
  const p = madridParts(t);
  const asUtc = Date.UTC(p.y, p.m - 1, p.d, p.hh, p.mm, p.ss);
  return asUtc - Math.floor(t / 1000) * 1000;
}

/**
 * Instante (Date) de la hora `hh`:00 en Madrid del día y/m/d (m de 1 a 12; d
 * puede desbordar). hh entre 0 y 23 (por defecto, las 00:00). Las horas que
 * no existen o se repiten con el cambio de hora (02:00-03:00) no se usan aquí.
 */
function madridAt(y, m, d, hh = 0) {
  const t = Date.UTC(y, m - 1, d, hh);
  const off = offsetMs(t);
  let r = t - off;
  const off2 = offsetMs(r); // si el cambio de hora cae entre medias
  if (off2 !== off) r = t - off2;
  return new Date(r);
}

/** Instante (Date) de las 00:00 en Madrid del día y/m/d. */
function madridMidnight(y, m, d) {
  return madridAt(y, m, d, 0);
}

/** "YYYY-MM-DD" del día de Madrid en que cae un instante. */
function madridDateKey(instant) {
  const p = madridParts(instant);
  return `${p.y}-${String(p.m).padStart(2, "0")}-${String(p.d).padStart(2, "0")}`;
}

/**
 * Los n días de Madrid desde hoy (incluido):
 * [{ date: "YYYY-MM-DD", label, start: Date, end: Date }] (end = start del siguiente).
 * label: "Hoy", "Mañana" y luego "Sáb 20".
 * dayStartHour: hora de Madrid a la que empieza cada día (0 = días de
 * calendario). Con 6, el día va de 06:00 a 06:00 y antes de las 06:00 «hoy» es
 * todavía el día anterior (ver nextNights).
 */
function nextMadridDays(n = 7, now = new Date(), dayStartHour = 0) {
  const p = madridParts(now);
  // Antes de la hora de inicio, el día en curso es el anterior
  const back = p.hh < dayStartHour ? 1 : 0;
  const out = [];
  for (let i = 0; i < n; i++) {
    const cal = new Date(Date.UTC(p.y, p.m - 1, p.d - back + i)); // fecha de calendario (sin hora)
    const cy = cal.getUTCFullYear(), cm = cal.getUTCMonth() + 1, cd = cal.getUTCDate();
    out.push({
      date: `${cy}-${String(cm).padStart(2, "0")}-${String(cd).padStart(2, "0")}`,
      label: i === 0 ? "Hoy" : i === 1 ? "Mañana" : `${WEEKDAYS[cal.getUTCDay()]} ${cd}`,
      start: madridAt(cy, cm, cd, dayStartHour),
      end: madridAt(cy, cm, cd + 1, dayStartHour),
    });
  }
  return out;
}

// La «noche»: el día de la home y el buscador va de las 06:00 a las 06:00 de
// Madrid. Un evento que empieza entre las 00:00 y las 05:59 es del día
// anterior, y a esas horas «hoy» todavía es el día anterior.
const NIGHT_START_HOUR = 6;

/** nextMadridDays con días de 06:00 a 06:00 (noches). */
function nextNights(n = 7, now = new Date()) {
  return nextMadridDays(n, now, NIGHT_START_HOUR);
}

module.exports = {
  TIME_ZONE,
  DAY_MS,
  NIGHT_START_HOUR,
  madridParts,
  madridAt,
  madridMidnight,
  madridDateKey,
  nextMadridDays,
  nextNights,
};
