// routes/homeRoutes.js
// GET /api/home/summary (con sesión): datos de la home.
//  - days: los próximos 7 días con cuántos eventos hay. Días de «noche»: de
//    06:00 a 06:00 de Madrid (lo de 00:00-05:59 es del día anterior; también
//    tonight y friendsTonight).
//  - friendsTonight: a quién sigo que va hoy a algo (solo quien puedo ver).
//  - nextPlan: mi próximo evento (entrada válida o «Voy»).
// Privacidad: eventos publicados y de creadores no suspendidos ni con bloqueo;
// personas solo si las sigo (relación completa) y canSee 'attendances'. Sin
// datos personales. Consultas fijas, sin N+1.
const express = require("express");
const Event = require("../models/Event");
const User = require("../models/User");
const Ticket = require("../models/Ticket");
const { anyAuth } = require("../middlewares/authMiddleware");
const { resolveViewer, canSee, isAcceptedFollower } = require("../utils/privacy");
const { publicUsername, publicDisplayName } = require("../utils/publicName");
const { nextNights } = require("../utils/madridTime");
const {
  eventSpan,
  hiddenUserIds,
  toOids,
  visibleEventsMatch,
  windowPrefilter,
  notFinishedPrefilter,
  dayIndexOf,
  isTonight,
} = require("../utils/discover");
const eventRoutes = require("./eventRoutes");

const router = express.Router();

const DAYS = 7;
const FRIENDS_PREVIEW = 3;
// Lo que necesita formatEventCard (igual que GET /api/events)
const CREATOR_FIELDS = "username phoneNumber profilePicture displayName";
// Lo que lee canSee de cada persona (como GET /api/events/:id/attendees)
const FRIEND_FIELDS = "username entityName entName phoneNumber profilePicture role isPrivate attendancesVisibility privacySettings suspendedAt blockedUsers";
const VALID_TICKET_STATUSES = ["issued", "checked_in"];

/**
 * Identidad para las entradas (misma regla que /my-tickets/full): uid de
 * Firebase y _id de Mongo; el email solo si Firebase lo da como verificado.
 */
function ticketOwner(req, viewer) {
  const fb = req.firebaseUser || {};
  const ids = [fb.uid, viewer && viewer.firebaseUid, viewer && viewer._id, req.user && req.user.id]
    .filter(Boolean)
    .map(String);
  const verified = fb.emailVerified === true || fb.email_verified === true;
  const email = verified && typeof fb.email === "string" ? fb.email.trim().toLowerCase() : "";
  return { ownerIds: [...new Set(ids)], verifiedEmail: email && !/@firebase\.local$/.test(email) ? email : "" };
}

router.get("/summary", anyAuth, async (req, res) => {
  try {
    const now = new Date();
    const nowMs = now.getTime();
    const days = nextNights(DAYS, now); // noches: de 06:00 a 06:00 de Madrid
    const today = days[0];
    const viewer = await resolveViewer(req);
    const hidden = await hiddenUserIds(viewer);
    const visible = visibleEventsMatch(hidden);
    const following = viewer && Array.isArray(viewer.following) ? viewer.following.map(String) : [];

    // 1) Eventos de la semana (solo fechas) y, de los de hoy, a quién sigo que va
    const followingOids = toOids(following);
    const weekEvents = await Event.aggregate([
      { $match: { $and: [visible, windowPrefilter(today.start, days[days.length - 1].end, now)] } },
      {
        $project: {
          startAt: 1,
          date: 1,
          endAt: 1,
          friends: followingOids.length
            ? { $setIntersection: [{ $ifNull: ["$attendees", []] }, followingOids] }
            : [],
        },
      },
    ]);

    const counts = days.map(() => 0);
    const friendIds = new Set();
    for (const ev of weekEvents) {
      const span = eventSpan(ev);
      const i = dayIndexOf(span, days, nowMs);
      if (i >= 0) counts[i] += 1;
      if (isTonight(span, today, nowMs)) for (const f of ev.friends || []) friendIds.add(String(f));
    }

    // 2) friendsTonight: solo seguidos con relación completa cuyas asistencias puedo ver
    let friends = [];
    if (viewer && friendIds.size) {
      const users = await User.find({ _id: { $in: toOids(friendIds) } })
        .select(FRIEND_FIELDS)
        .select({ followers: { $elemMatch: { $eq: viewer._id } } }) // solo si incluye al viewer
        .lean();
      friends = users
        .filter((u) => !hidden.has(String(u._id)))
        .filter((u) => isAcceptedFollower(viewer, u) && canSee(viewer, u, "attendances"))
        .map((u) => ({ id: String(u._id), username: publicUsername(u), displayName: publicDisplayName(u), avatarUrl: eventRoutes.absUrlFromUpload(req, u.profilePicture || null) }))
        .sort((a, b) => a.username.localeCompare(b.username) || a.id.localeCompare(b.id));
    }

    // 3) nextPlan: entradas válidas (compradas o asignadas) y «Voy», no terminados
    const owner = ticketOwner(req, viewer);
    const ticketFilter = eventRoutes.ticketViewerFilter(owner);
    const tickets = ticketFilter
      ? await Ticket.find({ $and: [ticketFilter, { status: { $in: VALID_TICKET_STATUSES } }] }).select("eventId").lean()
      : [];
    const ticketsByEvent = new Map();
    for (const t of tickets) {
      const k = String(t.eventId);
      ticketsByEvent.set(k, (ticketsByEvent.get(k) || 0) + 1);
    }
    const mineOr = [];
    const ticketEventOids = toOids(ticketsByEvent.keys());
    if (ticketEventOids.length) mineOr.push({ _id: { $in: ticketEventOids } });
    if (viewer) mineOr.push({ attendees: viewer._id });
    let nextPlan = null;
    if (mineOr.length) {
      const mine = await Event.find({ $and: [{ $or: mineOr }, notFinishedPrefilter(now)] })
        .select("_id startAt date endAt")
        .lean();
      const next = mine
        .map((ev) => ({ ev, span: eventSpan(ev) }))
        .filter((x) => x.span.startMs !== null && x.span.endMs > nowMs)
        .sort((a, b) => a.span.startMs - b.span.startMs || String(a.ev._id).localeCompare(String(b.ev._id)))[0];
      if (next) {
        const full = await Event.findById(next.ev._id).populate("createdBy", CREATOR_FIELDS).lean();
        if (full) {
          const ticketsCount = ticketsByEvent.get(String(full._id)) || 0;
          nextPlan = {
            event: eventRoutes.formatEventCard(req, full, viewer ? String(viewer._id) : ""),
            hasTicket: ticketsCount > 0,
            ticketsCount,
          };
        }
      }
    }

    return res.json({
      days: days.map((d, i) => ({ date: d.date, label: d.label, eventsCount: counts[i] })),
      friendsTonight: { total: friends.length, preview: friends.slice(0, FRIENDS_PREVIEW) },
      nextPlan,
    });
  } catch (err) {
    console.error("[GET /api/home/summary] error:", err);
    return res.status(500).json({ error: "server_error", message: "No se pudo cargar la home" });
  }
});

module.exports = router;
