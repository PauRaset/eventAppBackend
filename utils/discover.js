// utils/discover.js
// Piezas comunes de la home (GET /api/home/summary) y del buscador
// (GET /api/search/discover): qué eventos se pueden enseñar a quien consulta,
// la ventana de los próximos días y la distancia.
const mongoose = require("mongoose");
const { blockedIdsOf } = require("./privacy");
const { suspendedIdSet } = require("./blocks");

// Igual que routes/eventRoutes.js (eventTimes): sin endAt, un evento acaba
// 12 h después de empezar.
const EVENT_DEFAULT_DURATION_MS = 12 * 60 * 60 * 1000;

/** Inicio y fin (ms) de un evento lean: startAt (o date en los antiguos); fin = endAt o inicio + 12 h. */
function eventSpan(ev) {
  const start = ev && (ev.startAt || ev.date);
  const startMs = start ? new Date(start).getTime() : NaN;
  let endMs = ev && ev.endAt ? new Date(ev.endAt).getTime() : NaN;
  if (!Number.isFinite(endMs) && Number.isFinite(startMs)) endMs = startMs + EVENT_DEFAULT_DURATION_MS;
  return { startMs: Number.isFinite(startMs) ? startMs : null, endMs: Number.isFinite(endMs) ? endMs : null };
}

/**
 * Ids (string) de quienes no deben aparecer para este viewer: cuentas
 * suspendidas y bloqueos en cualquier dirección (viewer de resolveViewer, que
 * trae blockedUsers y blockedBy). Sin sesión: solo las suspendidas. Una consulta.
 */
async function hiddenUserIds(viewer) {
  const out = await suspendedIdSet();
  if (viewer) {
    for (const id of blockedIdsOf(viewer)) out.add(String(id));
    for (const id of viewer.blockedBy || []) out.add(String(id));
  }
  return out;
}

const toOids = (ids) => [...ids].filter((id) => mongoose.isValidObjectId(String(id))).map((id) => new mongoose.Types.ObjectId(String(id)));

/** Eventos que se pueden enseñar: publicados y cuyo creador no está oculto (suspendido o con bloqueo). */
function visibleEventsMatch(hiddenIds) {
  const match = { isPublished: { $ne: false } };
  const oids = toOids(hiddenIds || []);
  if (oids.length) match.createdBy = { $nin: oids };
  return match;
}

/**
 * Prefiltro con índices de los eventos que empiezan en [from, to) o que siguen
 * en curso en `now` habiendo empezado antes de `to`. Es un superconjunto: el
 * reparto exacto se hace con eventSpan. startAt, o date en los antiguos.
 */
function windowPrefilter(from, to, now) {
  const low = new Date(Math.min(from.getTime(), now.getTime() - EVENT_DEFAULT_DURATION_MS));
  return {
    $or: [
      { startAt: { $gte: low, $lt: to } },
      { startAt: { $lt: to }, endAt: { $gt: now } },
      { startAt: null, date: { $gte: low, $lt: to } },
      { startAt: null, date: { $lt: to }, endAt: { $gt: now } },
    ],
  };
}

/** Prefiltro de los eventos no terminados en `now` (superconjunto; el exacto con eventSpan). */
function notFinishedPrefilter(now) {
  const low = new Date(now.getTime() - EVENT_DEFAULT_DURATION_MS);
  return {
    $or: [
      { endAt: { $gt: now } },
      { endAt: null, startAt: { $gt: low } },
      { endAt: null, startAt: null, date: { $gt: low } },
    ],
  };
}

/** Lo mismo que notFinishedPrefilter pero exacto, para un $match con $expr. */
function notFinishedExpr(now) {
  const start = { $ifNull: ["$startAt", "$date"] };
  return {
    $gt: [{ $ifNull: ["$endAt", { $add: [start, EVENT_DEFAULT_DURATION_MS] }] }, now],
  };
}

/**
 * lat/lng de la query: null si no llegan; { lat, lng } si son válidos;
 * { error } si llega alguno y no es válido.
 */
function parseLatLng(query) {
  const rawLat = query && query.lat;
  const rawLng = query && query.lng;
  const empty = (v) => v === undefined || v === null || String(v).trim() === "";
  if (empty(rawLat) && empty(rawLng)) return null;
  const lat = Number(rawLat);
  const lng = Number(rawLng);
  if (empty(rawLat) || empty(rawLng) || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return { error: true };
  }
  return { lat, lng };
}

/** Coordenadas [lng, lat] de un evento (GeoJSON Point) o null. */
function eventLngLat(ev) {
  const c = ev && ev.location && Array.isArray(ev.location.coordinates) ? ev.location.coordinates : null;
  if (!c || c.length < 2) return null;
  const [lng, lat] = c.map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  return [lng, lat];
}

/** Distancia en km (haversine) entre { lat, lng } y [lng, lat]. */
function distanceKm(from, lngLat) {
  const R = 6371.0088;
  const rad = (x) => (x * Math.PI) / 180;
  const dLat = rad(lngLat[1] - from.lat);
  const dLng = rad(lngLat[0] - from.lng);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(from.lat)) * Math.cos(rad(lngLat[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/**
 * ¿Cuenta el evento en el día `i`? Empieza ese día; y hoy (i = 0) también los
 * que empezaron antes y siguen en curso.
 */
function dayIndexOf(span, days, nowMs) {
  if (span.startMs === null) return -1;
  for (let i = 0; i < days.length; i++) {
    if (span.startMs >= days[i].start.getTime() && span.startMs < days[i].end.getTime()) return i;
  }
  if (span.startMs < days[0].start.getTime() && span.endMs > nowMs) return 0;
  return -1;
}

/** ¿Es "de hoy" para la noche? Empieza antes de que acabe hoy y no ha terminado. */
function isTonight(span, today, nowMs) {
  return span.startMs !== null && span.startMs < today.end.getTime() && span.endMs > nowMs;
}

const round1 = (km) => Math.round(km * 10) / 10;

module.exports = {
  EVENT_DEFAULT_DURATION_MS,
  eventSpan,
  hiddenUserIds,
  toOids,
  visibleEventsMatch,
  windowPrefilter,
  notFinishedPrefilter,
  notFinishedExpr,
  parseLatLng,
  eventLngLat,
  distanceKm,
  round1,
  dayIndexOf,
  isTonight,
};
