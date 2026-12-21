// routes/discoverRoutes.js  (montado en /api/search; /search es routes/searchRoutes.js)
// GET /api/search/discover?lat=&lng= (sesión opcional): datos del buscador.
//  - tonight: eventos de hoy no terminados (máx. 10): por cercanía si llegan
//    lat/lng (los que no tienen ubicación, al final); si no, por asistentes.
//  - genresThisWeek: géneros (categories) de los eventos de los próximos 7
//    días, por número de eventos (máx. 8).
//  - clubsNearby: clubs (máx. 10) por la distancia a su evento próximo más
//    cercano si llegan lat/lng (luego, los demás por seguidores); si no, por
//    seguidores.
// Privacidad: eventos publicados; fuera los creadores y clubs suspendidos o con
// bloqueo con quien consulta. Sin datos personales. Consultas fijas, sin N+1.
// Fechas en hora de Madrid, por noches: cada día va de las 06:00 a las 06:00
// (un evento de 00:00-05:59 es del día anterior; antes de las 06:00, «hoy» es
// todavía el día anterior).
const express = require("express");
const Event = require("../models/Event");
const User = require("../models/User");
const Club = require("../models/Club");
const { optionalAnyAuth } = require("../middlewares/authMiddleware");
const { resolveViewer } = require("../utils/privacy");
const { publicDisplayName } = require("../utils/publicName");
const { followStatesFor } = require("../utils/followState");
const { clubUsersPublishedEventsCounts } = require("../utils/clubEvents");
const { nextNights } = require("../utils/madridTime");
const {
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
} = require("../utils/discover");
const eventRoutes = require("./eventRoutes");

const router = express.Router();

const DAYS = 7;
const TONIGHT_MAX = 10;
const GENRES_MAX = 8;
const CLUBS_MAX = 10;
const HEX24 = /^[a-fA-F0-9]{24}$/;
const CREATOR_FIELDS = "username phoneNumber profilePicture displayName"; // como GET /api/events
// phoneNumber: solo para que el nombre público nunca salga del teléfono;
// firebaseUid/email: solo para encontrar su Club (eventsCount). Nunca se devuelven.
const CLUB_FIELDS = "_id role username entityName entName displayName phoneNumber profilePicture followersCount firebaseUid email";
const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Géneros: categories de cada evento (sin repetir en un evento), agrupados sin distinguir mayúsculas. */
function topGenres(events, max) {
  const byKey = new Map(); // key -> { count, spellings: Map(texto -> veces) }
  for (const ev of events) {
    const seen = new Set();
    for (const raw of eventRoutes.parseCategoriesMaybe(ev.categories)) {
      const text = String(raw || "").replace(/\s+/g, " ").trim();
      const key = text.toLocaleLowerCase("es");
      if (!text || seen.has(key)) continue;
      seen.add(key);
      if (!byKey.has(key)) byKey.set(key, { count: 0, spellings: new Map() });
      const g = byKey.get(key);
      g.count += 1;
      g.spellings.set(text, (g.spellings.get(text) || 0) + 1);
    }
  }
  return [...byKey.values()]
    .map((g) => ({
      // La forma más usada (empate: orden alfabético)
      genre: [...g.spellings.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "es"))[0][0],
      count: g.count,
    }))
    .sort((a, b) => b.count - a.count || a.genre.localeCompare(b.genre, "es"))
    .slice(0, max);
}

/**
 * Distancia (metros) de cada club a su evento próximo (no terminado) más
 * cercano: Map(clave -> metros), clave = _id del User club, su uid o su email.
 * Un evento es de un club si lo creó (createdBy), si su club/clubId es el _id
 * del club o si es un documento Club del que es dueño. Consultas: $geoNear
 * agrupado (una) + esos Club (una). Los usuarios se filtran después.
 */
async function clubDistances(loc, visible, now) {
  const groups = await Event.aggregate([
    {
      $geoNear: {
        near: { type: "Point", coordinates: [loc.lng, loc.lat] },
        distanceField: "dist",
        spherical: true,
        key: "location",
        query: { $and: [visible, notFinishedPrefilter(now)] },
      },
    },
    { $match: { $expr: notFinishedExpr(now) } },
    { $group: { _id: { c: "$createdBy", k: "$club", ki: "$clubId" }, dist: { $min: "$dist" } } },
  ]);
  const ids = new Set();
  for (const g of groups) for (const v of [g._id.c, g._id.k, g._id.ki]) if (v && HEX24.test(String(v))) ids.add(String(v));
  const docs = ids.size ? await Club.find({ _id: { $in: toOids(ids) } }).select("_id ownerUserId").lean() : [];
  const ownerOfDoc = new Map(docs.map((d) => [String(d._id), String(d.ownerUserId || "")]));
  const keyDist = new Map();
  const put = (k, m) => {
    if (!k) return;
    const key = k.includes("@") ? k.toLowerCase().trim() : k;
    if (!keyDist.has(key) || m < keyDist.get(key)) keyDist.set(key, m);
  };
  for (const g of groups) {
    for (const v of [g._id.c, g._id.k, g._id.ki]) {
      if (!v) continue;
      const s = String(v);
      put(s, g.dist); // createdBy / club / clubId = _id del User club
      if (ownerOfDoc.has(s)) put(ownerOfDoc.get(s), g.dist); // documento Club -> su dueño
    }
  }
  return keyDist;
}

router.get("/discover", optionalAnyAuth, async (req, res) => {
  try {
    const loc = parseLatLng(req.query);
    if (loc && loc.error) {
      return res.status(400).json({ error: "invalid_location", message: "lat y lng deben ser números válidos (los dos)." });
    }
    const now = new Date();
    const nowMs = now.getTime();
    const days = nextNights(DAYS, now); // noches: de 06:00 a 06:00 de Madrid
    const today = days[0];
    const viewer = await resolveViewer(req);
    const viewerId = viewer ? String(viewer._id) : "";
    const hidden = await hiddenUserIds(viewer);
    const visible = visibleEventsMatch(hidden);

    // 1) Eventos de la semana: solo lo necesario para repartir (sin attendees)
    const week = await Event.aggregate([
      { $match: { $and: [visible, windowPrefilter(today.start, days[days.length - 1].end, now)] } },
      {
        $project: {
          startAt: 1,
          date: 1,
          endAt: 1,
          categories: 1,
          location: 1,
          attendeesCount: { $size: { $ifNull: ["$attendees", []] } },
        },
      },
    ]);
    const withSpan = week.map((ev) => ({ ev, span: eventSpan(ev) }));

    // 2) tonight
    let tonight = withSpan
      .filter((x) => isTonight(x.span, today, nowMs))
      .map((x) => {
        const ll = loc ? eventLngLat(x.ev) : null;
        return { ...x, km: ll ? distanceKm(loc, ll) : null };
      });
    tonight.sort((a, b) => {
      if (loc) {
        if (a.km === null && b.km !== null) return 1;
        if (b.km === null && a.km !== null) return -1;
        if (a.km !== null && b.km !== null && a.km !== b.km) return a.km - b.km;
      }
      return (
        b.ev.attendeesCount - a.ev.attendeesCount ||
        a.span.startMs - b.span.startMs ||
        String(a.ev._id).localeCompare(String(b.ev._id))
      );
    });
    tonight = tonight.slice(0, TONIGHT_MAX);
    const fullEvents = tonight.length
      ? await Event.find({ _id: { $in: tonight.map((x) => x.ev._id) } }).populate("createdBy", CREATOR_FIELDS).lean()
      : [];
    const fullById = new Map(fullEvents.map((e) => [String(e._id), e]));
    const tonightOut = tonight
      .map((x) => {
        const full = fullById.get(String(x.ev._id));
        if (!full) return null;
        const card = eventRoutes.formatEventCard(req, full, viewerId);
        return loc ? { ...card, distanceKm: x.km === null ? null : round1(x.km) } : card;
      })
      .filter(Boolean);

    // 3) genresThisWeek: eventos de los 7 días (los que empiezan cada día y los en curso hoy)
    const genresThisWeek = topGenres(
      withSpan.filter((x) => dayIndexOf(x.span, days, nowMs) >= 0).map((x) => x.ev),
      GENRES_MAX
    );

    // 4) clubsNearby: role club, ni suspendidos, ni con bloqueo, ni uno mismo
    const excluded = [...hidden, ...(viewerId ? [viewerId] : [])];
    const baseClub = { role: "club", suspendedAt: { $not: { $type: "date" } } };
    let ranked = []; // [{ u, km }]
    if (loc) {
      const keyDist = await clubDistances(loc, visible, now);
      if (keyDist.size) {
        const keys = [...keyDist.keys()];
        const emails = keys.filter((k) => k.includes("@"));
        const near = await User.find({
          ...baseClub,
          _id: { $nin: toOids(excluded) },
          $or: [
            { _id: { $in: toOids(keys.filter((k) => HEX24.test(k))) } },
            { firebaseUid: { $in: keys } },
            ...(emails.length ? [{ email: { $in: emails.map((e) => new RegExp(`^${escapeRe(e)}$`, "i")) } }] : []),
          ],
        })
          .select(CLUB_FIELDS)
          .lean();
        ranked = near
          .map((u) => {
            const ms = [String(u._id), u.firebaseUid, u.email && u.email.toLowerCase().trim()]
              .filter(Boolean)
              .map((k) => keyDist.get(k))
              .filter((m) => m !== undefined);
            return { u, km: ms.length ? Math.min(...ms) / 1000 : null };
          })
          .filter((x) => x.km !== null)
          .sort(
            (a, b) =>
              a.km - b.km ||
              (b.u.followersCount || 0) - (a.u.followersCount || 0) ||
              String(a.u._id).localeCompare(String(b.u._id))
          )
          .slice(0, CLUBS_MAX);
      }
    }
    if (ranked.length < CLUBS_MAX) {
      // Sin lat/lng, o para completar la lista: por seguidores
      const rest = await User.find({ ...baseClub, _id: { $nin: toOids([...excluded, ...ranked.map((x) => String(x.u._id))]) } })
        .sort({ followersCount: -1, _id: 1 })
        .limit(CLUBS_MAX - ranked.length)
        .select(CLUB_FIELDS)
        .lean();
      ranked = ranked.concat(rest.map((u) => ({ u, km: null })));
    }
    const clubUsers = ranked.map((x) => x.u);
    const [eventCounts, follow] = await Promise.all([
      clubUsersPublishedEventsCounts(clubUsers),
      viewer && clubUsers.length ? followStatesFor(viewer, clubUsers.map((u) => u._id)) : Promise.resolve(new Map()),
    ]);
    const clubsNearby = ranked.map(({ u, km }) => {
      const id = String(u._id);
      const out = {
        id,
        name: publicDisplayName(u),
        avatarUrl: eventRoutes.absUrlFromUpload(req, u.profilePicture || null),
        eventsCount: eventCounts.get(id) || 0,
        followersCount: Number(u.followersCount || 0),
        isFollowing: !!(follow.get(id) && follow.get(id).isFollowing),
      };
      if (loc) out.distanceKm = km === null ? null : round1(km);
      return out;
    });

    return res.json({ tonight: tonightOut, genresThisWeek, clubsNearby });
  } catch (err) {
    console.error("[GET /api/search/discover] error:", err);
    return res.status(500).json({ error: "server_error", message: "No se pudo cargar el buscador" });
  }
});

module.exports = router;
