// routes/searchRoutes.js
const express = require("express");
const rateLimit = require("express-rate-limit");
const router = express.Router();
const User = require("../models/User");
const Event = require("../models/Event");
const { accessInfo } = require("../utils/accessType");
const { ageInfo } = require("../utils/eventAge");
const { eventAvailability } = require("../utils/stock");
// Nombres públicos: nunca nada derivado del teléfono (utils/publicName.js)
const { publicUsername, publicDisplayName, sanitizePublicUser, NOT_PHONE_DERIVED_USERNAME } = require("../utils/publicName");
const { anyAuthWithId, optionalAnyAuth } = require("../middlewares/authMiddleware");
// Privacidad: attendeesCount/iAttend en los eventos (sin enseñar quién va)
const { attendanceInfo, resolveViewerId, resolveViewer, withoutAttendees } = require("../utils/privacy");
const { blockedIdSet } = require("../utils/blocks"); // búsqueda de usuarios: sin bloqueados
const mongoose = require("mongoose");
// Eventos: mismo criterio de visibilidad que la home y el buscador nuevo
const { hiddenUserIds, visibleEventsMatch } = require("../utils/discover");

// 30 búsquedas de usuarios por minuto por usuario autenticado (va DESPUÉS de anyAuthWithId)
const userSearchLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `u:${req.user.id}`,
  handler: (_req, res) => res.status(429).json({ error: "rate_limited", message: "Demasiadas búsquedas, espera un momento" }),
});

// ---- helpers ----
function escapeRegex(s = "") {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function getPagination(req) {
  const page = Math.max(parseInt(req.query.page) || 1, 1);
  const pageSize = Math.min(Math.max(parseInt(req.query.pageSize) || 20, 1), 50);
  const skip = (page - 1) * pageSize;
  return { page, pageSize, skip };
}

// Salud rápida
router.get("/health", (_req, res) => res.json({ ok: true, ts: Date.now() }));

/* ========================== USERS =========================== */
/**
 * GET /search/users?q=texto&page=1&pageSize=20
 * Requiere auth. Busca por username, entName o name.
 * ⚠️ Ni se busca ni se devuelve email ni teléfono: permitiría recorrer la base de usuarios.
 */
router.get("/users", anyAuthWithId, userSearchLimiter, async (req, res) => {
  try {
    const qRaw = (req.query.q || "").toString().trim();
    const { page, pageSize, skip } = getPagination(req);

    if (!qRaw) {
      return res.json({ items: [], total: 0, page, pageSize, hasMore: false });
    }

    const rx = new RegExp(escapeRegex(qRaw), "i");
    // Sin bloqueados (en cualquier dirección) ni cuentas suspendidas
    const viewer = await resolveViewer(req);
    const hide = viewer ? [...(await blockedIdSet(viewer._id))].map((id) => new mongoose.Types.ObjectId(id)) : [];
    const match = {
      $or: [
        // Los usernames sacados del teléfono no se buscan (permitiría buscar por número)
        { $and: [{ username: rx }, NOT_PHONE_DERIVED_USERNAME] },
        { entName: rx },
        { name: rx },
      ],
      ...(hide.length ? { _id: { $nin: hide } } : {}),
      suspendedAt: null,
    };

    const [total, items] = await Promise.all([
      User.countDocuments(match),
      User.find(match)
        .select("_id username phoneNumber entityName entName profilePicture role")
        .sort({ username: 1 })
        .skip(skip)
        .limit(pageSize)
        .lean(),
    ]);

    res.json({
      // username público (nunca del teléfono); el teléfono no sale
      // + displayName: nombre visible (entityName, si no entName; si no, el username público)
      items: items.map(({ phoneNumber, entityName, ...u }) => ({
        ...u,
        username: publicUsername({ ...u, phoneNumber }),
        displayName: publicDisplayName({ ...u, entityName, phoneNumber }),
      })),
      total,
      page,
      pageSize,
      hasMore: skip + items.length < total,
    });
  } catch (err) {
    console.error("[search/users] error:", err);
    res.status(500).json({ error: "server_error", message: "Error buscando usuarios" });
  }
});

/* ========================== EVENTS ========================== */
/**
 * GET /search/events
 * Query params: q, city, category, from, to, page, pageSize
 * Sesión opcional (solo para iAttend): sin token o con uno inválido sigue como anónimo.
 */
router.get("/events", optionalAnyAuth, async (req, res) => {
  try {
    const qRaw = (req.query.q || "").toString().trim();
    const city = (req.query.city || "").toString().trim();
    const category = (req.query.category || "").toString().trim();
    const from = req.query.from ? new Date(req.query.from) : null;
    const to = req.query.to ? new Date(req.query.to) : null;

    const { page, pageSize, skip } = getPagination(req);

    // Sin borradores ni eventos de cuentas suspendidas o con bloqueo con quien consulta
    const filter = visibleEventsMatch(await hiddenUserIds(await resolveViewer(req)));
    if (qRaw) {
      const rx = new RegExp(escapeRegex(qRaw), "i");
      filter.$or = [
        { title: rx },
        { description: rx },
        { city: rx },
        { street: rx },
        { categories: rx }, // funciona para string o array
      ];
    }
    if (city) filter.city = new RegExp(`^${escapeRegex(city)}$`, "i");
    if (category) filter.categories = new RegExp(escapeRegex(category), "i");
    if (from || to) {
      filter.date = {};
      if (from) filter.date.$gte = from;
      if (to) filter.date.$lte = to;
    }

    const [total, items] = await Promise.all([
      Event.countDocuments(filter),
      Event.find(filter)
        // accessType/price/aforo/vendidas/tandas: para accessInfo y eventAvailability
        .select("title date city street image categories createdBy attendees accessType price capacity ticketsSold ticketsReserved ticketTiers salesStart salesEnd minAge")
        .populate("createdBy", "username phoneNumber profilePicture")
        .sort({ date: 1 })
        .skip(skip)
        .limit(pageSize)
        .lean(),
    ]);
    const viewerId = await resolveViewerId(req); // una sola consulta, para iAttend

    res.json({
      // Sin el array attendees (fase B): se lee solo para attendeesCount + iAttend
      // attendeesCount + iAttend: número de asistentes y si va quien consulta (false sin sesión)
      // accessType + requiresTicket: qué botón mostrar sin pedir el detalle
      // soldOut + spotsLeft: disponibilidad sin pedir /tiers (sin consultas extra)
      // minAge: edad mínima del evento (M1; sin el campo = 18)
      items: items.map((e) => ({ ...withoutAttendees(e), ...attendanceInfo(e, viewerId), createdBy: sanitizePublicUser(e.createdBy), ...accessInfo(e), ...ageInfo(e), ...eventAvailability(e) })),
      total,
      page,
      pageSize,
      hasMore: skip + items.length < total,
    });
  } catch (err) {
    console.error("[search/events] error:", err);
    res.status(500).json({ error: "server_error", message: "Error buscando eventos" });
  }
});

module.exports = router;
