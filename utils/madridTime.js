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

/** Instante (Date) de las 00:00 en Madrid del día y/m/d (m de 1 a 12; d puede desbordar). */
function madridMidnight(y, m, d) {
  const t = Date.UTC(y, m - 1, d);
  const off = offsetMs(t);
  let r = t - off;
  const off2 = offsetMs(r); // si el cambio de hora cae entre medias
  if (off2 !== off) r = t - off2;
  return new Date(r);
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
 */
function nextMadridDays(n = 7, now = new Date()) {
  const { y, m, d } = madridParts(now);
  const out = [];
  for (let i = 0; i < n; i++) {
    const cal = new Date(Date.UTC(y, m - 1, d + i)); // fecha de calendario (sin hora)
    const cy = cal.getUTCFullYear(), cm = cal.getUTCMonth() + 1, cd = cal.getUTCDate();
    out.push({
      date: `${cy}-${String(cm).padStart(2, "0")}-${String(cd).padStart(2, "0")}`,
      label: i === 0 ? "Hoy" : i === 1 ? "Mañana" : `${WEEKDAYS[cal.getUTCDay()]} ${cd}`,
      start: madridMidnight(cy, cm, cd),
      end: madridMidnight(cy, cm, cd + 1),
    });
  }
  return out;
}

module.exports = { TIME_ZONE, DAY_MS, madridParts, madridMidnight, madridDateKey, nextMadridDays };
