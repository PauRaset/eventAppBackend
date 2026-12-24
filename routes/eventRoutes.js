// routes/eventRoutes.js
const express = require("express");
const multer = require("multer");
const path = require("path");
const sharp = require("sharp");
const fs = require("fs");
const mongoose = require("mongoose");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");

const router = express.Router();

const Event = require("../models/Event");
const Order = require("../models/Order"); // entradas: compra pagada = Order.status 'paid'
const Ticket = require("../models/Ticket");
const Club = require("../models/Club");
const QrScan = require("../models/QrScan");
const ShareLink = require("../models/ShareLink");
const ShareOpen = require("../models/ShareOpen");
const { isPhotoMission } = require("../utils/photoMissions");
const { getTemplatesForClub } = require("../utils/promotionTemplates");
const { reviewPhoto, enqueuePhotoReview, getAutoApproveMin } = require("../utils/photoReview");
const { purgeRejectedPhoto } = require("../utils/rejectedPhotos"); // foto rechazada = sin archivo
const { makeToken } = require("../utils/ticketToken");
const User = require("../models/User");
const { ensureFirebaseLinked } = require("../utils/identityLink"); // cuentas antiguas sin firebaseUid
const Notification = require("../models/Notification");
const { sendPushNotificationToUser } = require("../utils/sendPushNotification");
const { notificationText, languageForUser, languagesForUsers } = require("../utils/notificationText");
const { orderLanguage } = require("../utils/userLanguage"); // idioma de la orden
const { geocodeAddress, applyGeo, buildAddress } = require("../utils/geocode");
const { sanitizeTiers, validateTierChanges, syncEventPrice } = require("../utils/tiers");
const { accessInfo, accessTypeOf, validateAccessType, deriveAccessType } = require("../utils/accessType");
// Nombres públicos: nunca nada derivado del teléfono (utils/publicName.js)
const {
  publicUsername,
  publicDisplayName,
  publicStoredName,
  sanitizePublicUser,
} = require("../utils/publicName");
const { issueTicketsForOrder, sendOrderTicketsEmail } = require("../utils/ticketIssuing");
const {
  sellStockDirect,
  releaseSoldStock,
  tierRemaining,
  capacityRemaining,
  eventAvailability,
} = require("../utils/stock");
const { publicGuestListField } = require("../utils/publicGuestList");
const { resolveFeeConfig, computeFeeCents, eurToCents, centsToEur } = require("../utils/platformFee");

/**
 * Comisión y total de UNA entrada de este precio (utils/platformFee.js, el
 * mismo cálculo que payments.js manda a Stripe): { feeEUR, totalEUR }.
 */
function tierFeeFields(priceEUR, feeCfg) {
  const priceCents = eurToCents(priceEUR);
  const safePrice = Number.isFinite(priceCents) && priceCents > 0 ? priceCents : 0;
  const feeCents = computeFeeCents(safePrice, feeCfg);
  return { feeEUR: centsToEur(feeCents), totalEUR: centsToEur(safePrice + feeCents) };
}

/**
 * accessType a guardar al crear/editar un evento, con precio y tandas FINALES.
 *  - Si el cliente lo manda: tiene que ser válido y coherente (si no, 400).
 *  - Si no lo manda (portal sin el campo todavía): se conserva el actual si
 *    sigue siendo coherente; si no, se deduce del precio (paid / free_open).
 * Devuelve { accessType } o { problem: { error, message } }.
 */
/**
 * Aforo (Event.capacity) que llega del cliente. Entero >= 0; 0 = sin límite.
 * undefined -> no viene; null o "" -> 0 (sin límite).
 * Devuelve { value } o { problem }.
 */
function parseCapacityInput(v) {
  if (v === undefined) return { value: undefined };
  if (v === null || (typeof v === "string" && v.trim() === "")) return { value: 0 };
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) {
    return {
      problem: {
        error: "invalid_capacity",
        message: "El aforo debe ser un número entero mayor o igual que 0 (0 = sin límite)",
      },
    };
  }
  return { value: n };
}

function resolveAccessTypeForSave(requested, finalState, currentType = null) {
  if (requested !== undefined && requested !== null && String(requested).trim() !== "") {
    const t = String(requested).trim();
    const problem = validateAccessType(t, finalState);
    return problem ? { problem } : { accessType: t };
  }
  if (currentType) {
    const problem = validateAccessType(currentType, finalState);
    if (!problem) return { accessType: currentType };
    // Un free_limited que se queda sin aforo o con tandas es un error del
    // cliente: no se convierte en silencio a free_open.
    if (problem.error === "free_limited_requires_capacity" || problem.error === "free_limited_no_tiers") {
      return { problem };
    }
  }
  return { accessType: deriveAccessType(finalState) };
}

/** ticketTiers puede llegar como array (JSON) o como string (FormData). */
function parseTiersInput(raw) {
  if (raw === undefined || raw === null || raw === "") return { value: undefined };
  if (Array.isArray(raw)) return { value: raw };
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed)
        ? { value: parsed }
        : { error: "ticketTiers debe ser una lista" };
    } catch (_) {
      return { error: "ticketTiers no es un JSON válido" };
    }
  }
  return { error: "ticketTiers debe ser una lista" };
}
const UserClubPromotionProgress = require("../models/UserClubPromotionProgress");

// Tu middleware JWT actual (export default)
const authenticateToken = require("../middlewares/authMiddleware");
// Alta completa + edad mínima en acciones del espectador (ONBOARDING_ENFORCED false/log/true)
const requireOnboarding = require("../middlewares/requireOnboarding");
const { sessionUser: onboardingSessionUser, onboardingUserById, checkOnboarding, applyMode } = requireOnboarding;
const { onboardingMode } = require("../utils/onboarding");
// Edad mínima del evento / tramo con alcohol (fase M1, mismo interruptor ONBOARDING_ENFORCED)
const requireEventAge = require("../middlewares/requireEventAge");
const { eventAgeBlock, enforceAge, EVENT_AGE_FIELDS } = requireEventAge;
const eventAge = require("../utils/eventAge");
const { ageInfo } = eventAge;
// Privacidad: attendeesCount/iAttend en los listados y canSee en los asistentes
const { attendanceInfo, resolveViewerId, resolveViewer, canSee, isBlocked, withoutAttendees } = require("../utils/privacy");
// Listados públicos: mismo criterio de visibilidad que la home y el buscador
// (publicados; sin creadores suspendidos ni con bloqueo con quien consulta)
const { hiddenUserIds, visibleEventsMatch } = require("../utils/discover");

/** Filtro de los eventos que quien consulta puede ver en los listados (utils/discover). */
async function visibleEventsFilter(req) {
  const viewer = await resolveViewer(req);
  return visibleEventsMatch(await hiddenUserIds(viewer));
}

// Inicializa firebase-admin (y permite usar admin directamente)
require("../middlewares/firebaseAdmin");
const admin = require("firebase-admin");

/* -------------------------------------------------------------
   Helpers
------------------------------------------------------------- */
function extractIdToken(req) {
  const h = req.headers || {};
  const auth = h.authorization || h.Authorization || "";

  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  if (auth.startsWith("Firebase ")) return auth.slice(8).trim();

  return (
    h["x-firebase-id-token"] ||
    h["firebase-id-token"] ||
    h["firebase_token"] ||
    h["idtoken"] ||
    (req.body && (req.body.firebaseIdToken || req.body.idToken)) ||
    null
  );
}

function backendBase(req) {
  return process.env.BACKEND_URL || `${req.protocol}://${req.get("host")}`;
}

/**
 * Devuelve URL absoluta para cualquier path/URL de /uploads.
 * - Si ya es http(s) y contiene /uploads/, lo re-mapea al dominio actual.
 * - Si ya es http(s) y no es de /uploads, lo deja tal cual.
 * - Si es relativo (p.ej. "uploads/..." o "/uploads/..."), lo normaliza.
 */
function absUrlFromUpload(req, p) {
  if (!p) return null;
  const base = backendBase(req);
  if (typeof p !== "string") p = String(p);

  if (p.startsWith("http")) {
    const idx = p.indexOf("/uploads/");
    if (idx !== -1) return `${base}${p.substring(idx)}`;
    return p; // URL externa ajena a /uploads
  }
  const clean = p.startsWith("/") ? p : `/${p}`;
  return `${base}${clean}`;
}

function joinUrl(base, rel) {
  if (!base) return rel || null;
  if (!rel) return null;
  const b = base.replace(/\/+$/, "");
  const r = rel.replace(/^\/+/, "");
  return `${b}/${r}`;
}

function buildEventPhotoAccessUrl(req, eventId, photoId) {
  return joinUrl(backendBase(req), `/api/events/${eventId}/photos/${photoId}/file`);
}

function summarizePhotoReactions(reactions = []) {
  const summary = {
    hype: 0,
    love: 0,
    party: 0,
    energy: 0,
  };

  for (const r of reactions || []) {
    const key = (r?.type || "").toString();
    if (summary[key] !== undefined) {
      summary[key] += 1;
    }
  }

  return {
    counts: summary,
    total: Object.values(summary).reduce((a, b) => a + b, 0),
  };
}

function shapePhotoSignatures(req, signatures = [], viewerUserId = null, cap = 60) {
  const list = Array.isArray(signatures) ? signatures : [];
  const shaped = list.slice(0, cap).map((s) => ({
    userId: String(s?.userId || ""),
    username: s?.userId ? publicStoredName(s?.username, s.userId) : null,
    avatarUrl: absUrlFromUpload(req, s?.profilePicture || null),
    x: typeof s?.x === "number" ? s.x : 0,
    y: typeof s?.y === "number" ? s.y : 0,
  }));
  const mine = list.find(
    (s) => String(s?.userId || "") === String(viewerUserId)
  );
  return {
    signatures: shaped,
    signatureCount: list.length,
    mySignature: mine ? { x: mine.x, y: mine.y } : null,
  };
}

// --- Notification helpers for photo reactions ---
function reactionLabel(type) {
  switch (type) {
    case "hype":
      return "hype";
    case "love":
      return "corazón";
    case "party":
      return "fiesta";
    case "energy":
      return "energía";
    default:
      return "reacción";
  }
}

async function createPhotoReactionNotification({ req, event, photo, reactionType, userReaction }) {
  try {
    if (!userReaction) return;

    const actorId = req.user?.id;
    const ownerId = photo?.by ? String(photo.by) : "";

    if (!actorId || !ownerId) return;

    // No notificar si reaccionas a tu propia foto.
    if (String(actorId) === String(ownerId)) return;

    const actor = await User.findById(actorId).select("username displayName phoneNumber profilePicture").lean();
    // Texto en el idioma de quien la recibe (sin idioma = es, el de siempre)
    const text = notificationText(await languageForUser(ownerId), "photo_reaction", {
      actorName: actor ? publicUsername(actor) : null,
      eventTitle: event?.title,
    });
    const photoId = photo?.photoId || rawPhotoValue(photo) || "";
    const previewImage = absUrlFromUpload(req, rawPhotoValue(photo));

    const notification = await Notification.findOneAndUpdate(
      {
        user: ownerId,
        actor: actorId,
        event: event._id,
        photoId,
        type: "photo_reaction",
      },
      {
        $set: {
          reactionType,
          title: text.title,
          body: text.body,
          routeTarget: `event:${event._id}/photos`,
          previewImage,
          read: false,
          readAt: null,
          pushSent: false,
          meta: {
            ...text.meta,
            reactionLabel: reactionLabel(reactionType),
          },
        },
        $setOnInsert: {
          user: ownerId,
          actor: actorId,
          event: event._id,
          photoId,
          type: "photo_reaction",
        },
      },
      {
        upsert: true,
        new: true,
        setDefaultsOnInsert: true,
      }
    );

    if (notification?._id) {
      await sendPushNotificationToUser(ownerId, notification);
    }
  } catch (e) {
    console.warn("[notifications] createPhotoReactionNotification failed:", e?.message || e);
  }
}

// --- Notification helpers for new approved event photo ---
// Aviso «fotos nuevas» AGRUPADO: como máximo uno por usuario y evento cada
// NEW_PHOTO_NOTIF_WINDOW_MS (30 min). La primera foto aprobada crea la
// notificación y manda el push; las siguientes de esa media hora actualizan esa
// misma notificación (foto de vista previa, photoId y meta.photoCount, y vuelve
// a no leída) SIN push. Pasada la media hora, la siguiente foto crea otra.
// Todo por lotes: una consulta de idiomas, una de avisos recientes, un
// updateMany, un insertMany y los push de PHOTO_PUSH_BATCH en PHOTO_PUSH_BATCH.
// Las de un mismo evento van en serie (newPhotoNotifQueue) para que dos fotos
// aprobadas a la vez no creen dos avisos.
const NEW_PHOTO_NOTIF_WINDOW_MS = 30 * 60 * 1000;
const PHOTO_PUSH_BATCH = 20;
const newPhotoNotifQueue = new Map(); // eventId -> promesa de la última tanda

async function createNewEventPhotoNotificationsNow({ eventId, eventTitle, recipients, photoId, previewImage }) {
  // La misma foto aprobada otra vez (IA y luego club, por ejemplo): no se avisa de nuevo
  if (photoId && (await Notification.exists({ type: "new_event_photo", event: eventId, $or: [{ photoId }, { "meta.photoIds": photoId }] }))) return;
  const now = new Date();
  const recent = await Notification.find({
    type: "new_event_photo",
    event: eventId,
    user: { $in: recipients },
    createdAt: { $gte: new Date(now.getTime() - NEW_PHOTO_NOTIF_WINDOW_MS) },
  })
    .select("_id user")
    .lean();
  const grouped = new Set(recent.map((n) => String(n.user)));

  // Ya avisados en esta media hora: misma notificación, sin push
  if (recent.length) {
    await Notification.updateMany(
      { _id: { $in: recent.map((n) => n._id) } },
      {
        $set: { previewImage, photoId, "meta.photoId": photoId, read: false, readAt: null },
        $inc: { "meta.photoCount": 1 },
        $addToSet: { "meta.photoIds": photoId },
      }
    );
  }

  const fresh = recipients.filter((userId) => !grouped.has(String(userId)));
  if (!fresh.length) return;
  const langs = await languagesForUsers(fresh);
  const docs = fresh.map((userId) => {
    // Texto en el idioma de cada destinatario (sin idioma = es)
    const text = notificationText(langs.get(String(userId)), "new_event_photo", { eventTitle });
    return {
      user: userId,
      event: eventId,
      photoId,
      type: "new_event_photo",
      title: text.title,
      body: text.body,
      routeTarget: `event:${eventId}/photos`,
      previewImage,
      read: false,
      readAt: null,
      pushSent: false,
      meta: { ...text.meta, photoId, photoIds: [photoId], photoCount: 1 },
    };
  });
  let created = [];
  try {
    created = await Notification.insertMany(docs, { ordered: false });
  } catch (e) {
    created = Array.isArray(e?.insertedDocs) ? e.insertedDocs : [];
    console.warn("[notifications] new_event_photo: algunas no se pudieron crear:", e?.message || e);
  }
  for (let i = 0; i < created.length; i += PHOTO_PUSH_BATCH) {
    const batch = created.slice(i, i + PHOTO_PUSH_BATCH);
    await Promise.all(batch.map((n) => sendPushNotificationToUser(n.user, n)));
  }
}

/**
 * Avisa a los asistentes de una foto aprobada (agrupado, ver arriba). Se puede
 * esperar (termina cuando están creados los avisos y mandados los push), pero
 * applyPhotoApprovalEffects NO la espera: va en segundo plano para no ocupar la
 * cola de revisión de la IA. Nunca lanza.
 */
async function createNewEventPhotoNotifications({ req, event, photo }) {
  try {
    if (!event || !photo) return;

    // Todo lo que hace falta se copia YA (req y event pueden cambiar después)
    const eventId = event._id;
    const eventTitle = event.title;
    const photoId = photo?.photoId || rawPhotoValue(photo) || "";
    const previewImage = absUrlFromUpload(req, rawPhotoValue(photo));
    const uploaderId = photo?.by ? String(photo.by) : null;
    const ownerId = event.createdBy ? String(event.createdBy._id || event.createdBy) : null;

    const attendeeIds = Array.isArray(event.attendees)
      ? event.attendees.map((id) => String(id)).filter(Boolean)
      : [];

    const recipients = Array.from(new Set(attendeeIds)).filter((userId) => {
      if (!userId) return false;
      if (uploaderId && String(userId) === String(uploaderId)) return false;
      if (ownerId && String(userId) === String(ownerId)) return false;
      return true;
    });

    if (!recipients.length) return;

    const key = String(eventId);
    const prev = newPhotoNotifQueue.get(key) || Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(() => createNewEventPhotoNotificationsNow({ eventId, eventTitle, recipients, photoId, previewImage }));
    newPhotoNotifQueue.set(key, run);
    try {
      await run;
    } finally {
      if (newPhotoNotifQueue.get(key) === run) newPhotoNotifQueue.delete(key);
    }
  } catch (e) {
    console.warn("[notifications] createNewEventPhotoNotifications failed:", e?.message || e);
  }
}

/** Nombre del club de un evento (Club por event.club; si no, nombre público del creador). null si no hay. */
async function clubNameForEvent(event) {
  try {
    let clubRef = event?.club;
    let createdBy = event?.createdBy;
    if (event?._id && (clubRef === undefined || createdBy === undefined)) {
      const e = await Event.findById(event._id).select("club createdBy").lean();
      clubRef = e?.club;
      createdBy = e?.createdBy;
    }
    if (clubRef) {
      const c = await Club.findById(clubRef).select("name").lean();
      if (c?.name) return String(c.name);
    }
    if (createdBy) {
      const u = await User.findById(createdBy._id || createdBy).select("entityName entName displayName username phoneNumber role").lean();
      const name = u ? publicDisplayName(u) : "";
      if (name) return name;
    }
  } catch (_) { /* sin nombre: "Tu club" en su idioma */ }
  return null;
}

/**
 * Notificación (bandeja + push) a quien subió una foto de MISIÓN, en su idioma:
 *  - 'photo_rejected'      la foto no se ha aceptado (IA o club); reason = el
 *                          motivo (sin motivo, el texto sin esa parte)
 *  - 'promotion_completed' la foto aprobada ha completado su misión
 * meta: eventId, missionId, clubId, photoId y levelNumber; photo_rejected abre el
 * evento (routeTarget event:<id>), promotion_completed las promociones (como
 * la de las solicitudes). Fotos sin misión: nada. Nunca lanza.
 */
async function notifyMissionPhoto({ type, event, photo, reason = "", missionTitle = null, levelNumber = null }) {
  try {
    const userId = photo?.by ? String(photo.by) : null;
    const eventId = event?._id ? String(event._id) : null;
    const missionId = photo?.validatedForMissionId || photo?.missionId || null;
    if (!userId || !eventId || !missionId || !mongoose.isValidObjectId(userId)) return;

    const clubId = event.createdBy ? String(event.createdBy._id || event.createdBy) : null;
    const title = String(missionTitle || photo.validatedForMissionTitle || photo.missionTitle || "").trim();
    const level = levelNumber ?? photo.validatedForLevelNumber ?? photo.levelNumber ?? null;
    const photoId = photo.photoId ? String(photo.photoId) : null;
    const cleanReason = String(reason || "").replace(/\s+/g, " ").trim().slice(0, 300);
    const rejected = type === "photo_rejected";

    const text = notificationText(
      await languageForUser(userId),
      type,
      { missionTitle: title, clubName: await clubNameForEvent(event), ...(rejected ? { reason: cleanReason } : {}) },
      { generic: !title, variant: rejected && !cleanReason ? "no_reason" : null }
    );

    const notification = await Notification.create({
      user: userId,
      type,
      event: eventId,
      photoId,
      title: text.title,
      body: text.body,
      routeTarget: rejected ? `event:${eventId}` : "promotion:level_reward",
      previewImage: null,
      pushSent: false,
      read: false,
      readAt: null,
      meta: {
        ...text.meta,
        eventId,
        missionId,
        missionKey: missionId,
        clubId,
        photoId,
        levelNumber: level,
      },
    });
    if (notification?._id) await sendPushNotificationToUser(userId, notification);
  } catch (e) {
    console.warn("[notifications] notifyMissionPhoto failed:", type, e?.message || e);
  }
}

/**
 * «Nivel completado» (promotion_level_up, bandeja + push, en su idioma) cuando
 * una foto aprobada completa un nivel: el mismo texto, routeTarget y meta
 * (levelNumber, clubId, clubName) que la de approveClaim. Nunca lanza.
 */
async function notifyLevelCompletedByPhoto({ event, userId, clubId, levelNumber }) {
  try {
    if (!userId || !mongoose.isValidObjectId(String(userId))) return;
    const text = notificationText(await languageForUser(userId), "promotion_level_up", {
      levelNumber,
      clubName: await clubNameForEvent(event),
    });
    const notification = await Notification.create({
      user: userId,
      type: "promotion_level_up",
      title: text.title,
      body: text.body,
      routeTarget: "promotion:level_reward",
      previewImage: null,
      pushSent: false,
      read: false,
      readAt: null,
      meta: { ...text.meta, clubId, levelNumber },
    });
    if (notification?._id) await sendPushNotificationToUser(userId, notification);
  } catch (e) {
    console.warn("[notifications] notifyLevelCompletedByPhoto failed:", e?.message || e);
  }
}

/**
 * «Foto no aceptada» (photo_rejected, bandeja + push) de una foto NORMAL (sin
 * misión), en el idioma de quien la subió: «Tu foto en {evento} no ha sido
 * aceptada: {motivo}» (sin motivo, sin esa parte). meta con eventId, eventTitle,
 * clubId y photoId; abre el evento (routeTarget event:<id>). Nunca lanza.
 */
async function notifyWallPhotoRejected({ event, photo, reason = "" }) {
  try {
    const userId = photo?.by ? String(photo.by) : null;
    const eventId = event?._id ? String(event._id) : null;
    if (!userId || !eventId || !mongoose.isValidObjectId(userId)) return;
    let eventTitle = event.title;
    if (eventTitle === undefined) eventTitle = (await Event.findById(eventId).select("title").lean())?.title;
    const clubId = event.createdBy ? String(event.createdBy._id || event.createdBy) : null;
    const photoId = photo.photoId ? String(photo.photoId) : null;
    const cleanReason = String(reason || "").replace(/\s+/g, " ").trim().slice(0, 300);
    const text = notificationText(
      await languageForUser(userId),
      "photo_rejected",
      { eventTitle: eventTitle || "", reason: cleanReason },
      { variant: cleanReason ? "wall" : "wall_no_reason" }
    );
    const notification = await Notification.create({
      user: userId,
      type: "photo_rejected",
      event: eventId,
      photoId,
      title: text.title,
      body: text.body,
      routeTarget: `event:${eventId}`,
      previewImage: null,
      pushSent: false,
      read: false,
      readAt: null,
      meta: { ...text.meta, eventId, clubId, photoId },
    });
    if (notification?._id) await sendPushNotificationToUser(userId, notification);
  } catch (e) {
    console.warn("[notifications] notifyWallPhotoRejected failed:", e?.message || e);
  }
}

/** «Foto no aceptada» de cualquier foto: de misión (con su misión) o normal. */
async function notifyPhotoRejected({ event, photo, reason = "" }) {
  const missionId = photo?.validatedForMissionId || photo?.missionId || null;
  if (missionId) return notifyMissionPhoto({ type: "photo_rejected", event, photo, reason });
  return notifyWallPhotoRejected({ event, photo, reason });
}

function rawPhotoValue(entry) {
  if (!entry) return "";
  if (typeof entry === "string") return entry;
  return entry.url || entry.path || entry.href || entry.secure_url || entry.photo || entry.image || "";
}

function parseLevelNumberMaybe(v) {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isNaN(n) ? null : n;
}

function extractPhotoMissionMeta(body = {}) {
  return {
    missionType: (body.missionType || body.photoMissionType || body.targetMissionType || "").toString().trim() || null,
    missionId: (body.missionId || body.photoMissionId || body.targetMissionId || "").toString().trim() || null,
    missionTitle: (body.missionTitle || body.photoMissionTitle || body.targetMissionTitle || "").toString().trim() || null,
    missionDescription:
      (body.missionDescription ||
        body.photoMissionDescription ||
        body.targetMissionDescription ||
        "").toString().trim() || null,
    missionCurrent: parseLevelNumberMaybe(
      body.missionCurrent || body.photoMissionCurrent || body.targetMissionCurrent
    ),
    missionTarget: parseLevelNumberMaybe(
      body.missionTarget || body.photoMissionTarget || body.targetMissionTarget
    ),
    levelNumber: parseLevelNumberMaybe(body.levelNumber || body.photoLevelNumber || body.targetLevelNumber),
  };
}

function extractPhotoValidationMeta(body = {}) {
  return {
    validatedForMissionType: (body.validatedForMissionType || body.missionType || "").toString().trim() || null,
    validatedForMissionId: (body.validatedForMissionId || body.missionId || "").toString().trim() || null,
    validatedForMissionTitle: (body.validatedForMissionTitle || body.missionTitle || "").toString().trim() || null,
    validatedForLevelNumber: parseLevelNumberMaybe(
      body.validatedForLevelNumber || body.levelNumber
    ),
    validationResult: (body.validationResult || "").toString().trim() || null,
  };
}

function parseQrPayloadValue(value) {
  const raw = (value || "").toString().trim();
  if (!raw) return null;

  if (raw.startsWith("NV_EVENT:")) {
    const parts = raw.split(":");
    return {
      eventId: (parts[1] || "").trim() || null,
      qrToken: (parts[2] || "").trim() || null,
    };
  }

  return {
    eventId: null,
    qrToken: raw,
  };
}

function buildQrResolveResponse(req, event, activePhotoMission = null) {
  const eventId = String(event._id);
  return {
    ok: true,
    eventId,
    qrToken: event.qrToken || null,
    tokenUploadUrl: joinUrl(backendBase(req), `/api/events/scan/${event.qrToken}/photo`),
    uploadUrl: joinUrl(backendBase(req), `/api/events/scan/${event.qrToken}/photo`),
    photoUploadUrl: joinUrl(backendBase(req), `/api/events/scan/${event.qrToken}/photo`),
    mission: activePhotoMission
      ? {
          missionKey: activePhotoMission.missionKey || null,
          missionId: activePhotoMission.missionId || activePhotoMission.missionKey || null,
          type: activePhotoMission.type || null,
          title: activePhotoMission.title || "",
          target: activePhotoMission.target ?? 1,
          current: activePhotoMission.current ?? 0,
          levelNumber: activePhotoMission.levelNumber ?? null,
          status: activePhotoMission.status || null,
          requiresApproval: !!activePhotoMission.requiresApproval,
        }
      : null,
    missionType: activePhotoMission?.type || null,
    missionId: activePhotoMission?.missionId || activePhotoMission?.missionKey || null,
    missionTitle: activePhotoMission?.title || "",
    missionTarget: activePhotoMission?.target ?? 1,
    missionCurrent: activePhotoMission?.current ?? 0,
    levelNumber: activePhotoMission?.levelNumber ?? null,
    event: {
      _id: eventId,
      id: eventId,
      title: event.title || "Evento",
      imageUrl: absUrlFromUpload(req, event.image),
      startAt: event.startAt || event.date || null,
      date: event.date || event.startAt || null,
      city: event.city || "",
      street: event.street || "",
      postalCode: event.postalCode || "",
      categories: Array.isArray(event.categories)
        ? event.categories
        : parseCategoriesMaybe(event.categories),
    },
    flow: {
      type: "event_qr_camera_upload",
      cameraOnly: true,
      allowGallery: false,
      allowRetake: true,
    },
    upload: {
      method: "POST",
      url: joinUrl(backendBase(req), `/api/events/${eventId}/photos`),
      tokenUploadUrl: joinUrl(backendBase(req), `/api/events/scan/${event.qrToken}/photo`),
      uploadUrl: joinUrl(backendBase(req), `/api/events/scan/${event.qrToken}/photo`),
      photoUploadUrl: joinUrl(backendBase(req), `/api/events/scan/${event.qrToken}/photo`),
      fieldNames: ["file", "files", "photo", "image"],
    },
  };
}

/* Utils de ficheros */
const ROOT_UPLOADS_DIR = path.join(__dirname, "..", "uploads");
function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/* -------------------------------------------------------------
   Normalizadores de payload
------------------------------------------------------------- */
function parseDateMaybe(v) {
  if (!v) return undefined;
  if (v instanceof Date) return v;
  const d = new Date(v);
  return isNaN(d.getTime()) ? undefined : d;
}

function parseNumberMaybe(v) {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isNaN(n) ? undefined : n;
}

function parseCategoriesMaybe(value) {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string") {
    // Soporta JSON string o "a,b,c"
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch (_) {
      return value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .map(String);
    }
  }
  return [];
}

/* ------------------------------------------------------------------
   AUTH BRIDGE
------------------------------------------------------------------- */

// decide en tiempo real si verificar Firebase o JWT
async function anyAuth(req, res, next) {
  const token = extractIdToken(req);
  if (!token) {
    // no hubo token Firebase -> probamos tu JWT clásico
    return authenticateToken(req, res, next);
  }

  try {
    const decoded = await admin.auth().verifyIdToken(token);
    req.firebaseUser = {
      uid: decoded.uid,
      phone: decoded.phone_number || decoded.phoneNumber || null,
      // Email solo fiable si Firebase lo marca como verificado (lo usa /my-tickets/full)
      email: decoded.email || null,
      emailVerified: decoded.email_verified === true,
    };
    await ensureFirebaseLinked(decoded.uid, req.firebaseUser.phone, `${req.method} /api/events${req.path}`); // cuenta antigua sin uid
    return next();
  } catch (_) {
    // No era (o no válido) como Firebase -> usar tu JWT clásico
    return authenticateToken(req, res, next);
  }
}

// a partir de lo que haya puesto anyAuth, garantizamos req.user.id
async function ensureUserId(req, res, next) {
  if (req.user && req.user.id) return next(); // ya viene de tu JWT

  if (req.firebaseUser && req.firebaseUser.uid) {
    try {
      const user = await User.findOrCreateSpectator(req.firebaseUser.uid, req.firebaseUser.phone);

      req.user = { id: user._id.toString() };
      return next();
    } catch (err) {
      // El token ya es válido: un fallo aquí es del servidor (503, no 401)
      console.error("[ensureUserId] fallo resolviendo usuario desde Firebase:", err);
      return res.status(503).json({ error: "service_unavailable", message: "No se pudo resolver el usuario. Inténtalo de nuevo" });
    }
  }

  // No hubo ni JWT ni Firebase
  return res.status(401).json({ error: "unauthenticated", message: "Usuario no autenticado" });
}

async function optionalUserId(req, res, next) {
  try {
    if (req.user && req.user.id) return next();

    const token = extractIdToken(req);
    if (!token) return next();

    try {
      const decoded = await admin.auth().verifyIdToken(token);
      const user = await User.findOrCreateSpectator(decoded.uid, decoded.phone_number || decoded.phoneNumber || null);

      req.firebaseUser = {
        uid: decoded.uid,
        phone: decoded.phone_number || decoded.phoneNumber || null,
      };

      req.user = { id: user._id.toString() };
    } catch (err) {
      // Token no válido: anónimo, sin log (como siempre). Usuario sin resolver: con el motivo
      if (err && err.code === "USER_UNRESOLVED") {
        console.warn(`[optionalUserId] sigue como anónimo: ${err.message} · ${req.method} /api/events${req.path}`);
      }
    }

    return next();
  } catch (e) {
    console.warn("[optionalUserId] error:", e?.message || e);
    return next();
  }
}

/* ------------------------------------------------------------------
   PROMOTIONS BRIDGE (auto-progress levels)
------------------------------------------------------------------- */

function computeLevelProgress(level) {
  const missions = Array.isArray(level?.missions) ? level.missions : [];
  // Nivel sin misiones (p. ej. el 10 del catálogo): completo en cuanto se llega a él
  if (!missions.length) return level?.status === "locked" ? 0 : 1;
  const ratios = missions.map((m) => {
    const target = Number(m.target || 1);
    const cur = Number(m.current || 0);
    if (!target || target <= 0) return 0;
    return Math.max(0, Math.min(1, cur / target));
  });
  return Math.max(0, Math.min(1, ratios.reduce((a, b) => a + b, 0) / ratios.length));
}

function allMissionsCompleted(level) {
  if (!level || level.status === "locked") return false;
  const missions = Array.isArray(level.missions) ? level.missions : [];
  if (!missions.length) return true; // nivel sin misiones: completo al llegar
  return missions.every((m) => m.status === "completed");
}

/** Nivel superado: premio canjeado o reservado (promotionsController.isLevelPassed). */
function isLevelPassed(level) {
  return !!level && (level.rewardRedeemed === true || level.rewardReserved === true);
}

function unlockNextLevel(progress, completedLevelNumber) {
  // Igual que promotionsController: el siguiente nivel no se abre hasta canjear
  // el premio de este (lo abre redeemCurrentLevelReward). Antes se abría aquí y
  // el controlador lo volvía a bloquear al leer, mientras tanto currentLevel
  // apuntaba a un nivel no alcanzado.
  const completed = (progress.levels || []).find((l) => Number(l.levelNumber) === Number(completedLevelNumber));
  if (completed && !isLevelPassed(completed)) {
    progress.currentLevel = Number(completedLevelNumber);
    progress.currentRewardTitle = completed.reward?.title || "";
    return;
  }

  const nextLevelNumber = Number(completedLevelNumber) + 1;
  const next = (progress.levels || []).find((l) => Number(l.levelNumber) === nextLevelNumber);
  if (!next) return;

  if (next.status === "locked") {
    next.status = "in_progress";
    for (const m of next.missions || []) {
      if (m.status === "locked") m.status = "in_progress";
      if (!m.startedAt) m.startedAt = new Date();
      m.updatedAt = new Date();
    }
  }

  progress.currentLevel = nextLevelNumber;
  progress.currentRewardTitle = next.reward?.title || "";
}

function refreshCurrentSnapshot(progress) {
  const cur = (progress.levels || []).find((l) => Number(l.levelNumber) === Number(progress.currentLevel));
  if (!cur) {
    progress.currentProgress = 0;
    return;
  }
  cur.progress = computeLevelProgress(cur);
  progress.currentProgress = cur.progress;
  progress.currentRewardTitle = cur.reward?.title || "";
}

function clampNonNegative(n) {
  const x = Number(n || 0);
  return x < 0 ? 0 : x;
}

/**
 * Aplica UNA foto aprobada a UNA misión concreta, identificada por su missionKey.
 * ⚠️ Sin missionKey no se toca nada: una foto sin misión es una foto del muro.
 * (Antes, sin datos de misión, contaba para TODAS las misiones de foto de todos
 * los niveles, y también se emparejaba por tipo o título.)
 */
function updatePhotoMissionsForLevel(level, eventId, missionKey) {
  if (!missionKey) return false;
  let matched = false;

  for (const m of level.missions || []) {
    if (String(m.missionKey || "") !== String(missionKey)) continue;
    if (!isPhotoMission(m)) continue;
    matched = true;

    const perEvent = !!(m.params && m.params.perEvent) || !!(m.meta && m.meta.perEvent);

    if (perEvent) {
      const list = Array.isArray(m.meta?.eventIds) ? m.meta.eventIds : [];
      const set = new Set(list.map(String));
      if (eventId) set.add(String(eventId));
      const updated = Array.from(set);
      m.meta = { ...(m.meta || {}), eventIds: updated, perEvent: true };
      m.current = Math.min(updated.length, Number(m.target || 1));
    } else {
      // Cada foto aprobada PARA ESTA misión suma 1 (antes usaba el contador global
      // del club, que mezclaba fotos de cualquier misión y del muro).
      m.current = Math.min(Number(m.current || 0) + 1, Number(m.target || 1));
    }

    if (level.status === "locked") continue;

    if (m.current >= Number(m.target || 1)) {
      m.status = "completed";
      m.completedAt = m.completedAt || new Date();
    } else {
      if (m.status !== "pending") m.status = "in_progress";
      m.completedAt = null;
    }

    m.updatedAt = new Date();
  }

  return matched;
}


async function ensurePromotionProgressDoc({ userId, clubId }) {
  let progress = await UserClubPromotionProgress.findOne({ user: userId, club: clubId });
  if (progress) return progress;

  // Mismo criterio que promotionsController: las del club si tiene, si no las
  // globales (antes aquí solo globales). Sin ninguna, getTemplatesForClub lo
  // deja en el log.
  const templates = await getTemplatesForClub(clubId, { source: "eventRoutes" });
  if (!templates.length) {
    console.warn("[promotions] progreso NO creado por falta de plantillas", {
      userId: String(userId || ""),
      clubId: String(clubId || ""),
    });
    return null;
  }

  const built = UserClubPromotionProgress.buildFromTemplates({ templates, startLevel: 1 });
  try {
    progress = await UserClubPromotionProgress.create({
      user: userId,
      club: clubId,
      ...built,
    });
  } catch (e) {
    // Dos sincronizaciones a la vez para un usuario sin progreso: la otra ya lo
    // creó (índice único user+club). Usamos el suyo en vez de fallar.
    if (e?.code !== 11000) throw e;
    progress = await UserClubPromotionProgress.findOne({ user: userId, club: clubId });
  }

  return progress;
}

// Qué es "misión de foto" lo decide utils/photoMissions.js (isPhotoMission),
// por LISTA DE TIPOS. Antes se buscaba 'photo'/'foto'/'selfie' en el tipo o el título.

function isActivePhotoMissionStatus(status) {
  const normalized = (status || "").toString().trim().toLowerCase();
  return ["in_progress", "pending", "rejected"].includes(normalized);
}

async function resolveActivePhotoMissionForUser({ userId, event }) {
  if (!userId || !event) return null;

  const clubId =
    event.createdBy ||
    event.clubId ||
    event.club ||
    null;

  if (!clubId) return null;

  const progress = await UserClubPromotionProgress.findOne({
    user: userId,
    club: clubId,
  }).lean();

  if (!progress) return null;

  const currentLevelNumber = Number(progress.currentLevel || 1);
  const levels = Array.isArray(progress.levels) ? progress.levels : [];
  const currentLevel = levels.find(
    (level) => Number(level?.levelNumber) === currentLevelNumber
  );

  if (!currentLevel) return null;

  const missions = Array.isArray(currentLevel.missions) ? currentLevel.missions : [];
  const mission = missions.find((m) => {
    if (!m) return false;
    return isPhotoMission(m) && isActivePhotoMissionStatus(m.status);
  });

  if (!mission) return null;

  return {
    missionKey: mission.missionKey || null,
    missionId: mission.missionKey || null,
    type: mission.type || null,
    title: mission.title || "",
    target: Number(mission.target || 1),
    current: Number(mission.current || 0),
    levelNumber: currentLevel.levelNumber ?? currentLevelNumber,
    status: mission.status || null,
    requiresApproval: mission.requiresApproval !== false,
  };
}

/**
 * Clave de "club" con la que se guarda el progreso de promociones de un evento.
 * Mismo criterio que resolveActivePhotoMissionForUser (createdBy primero), para
 * que validar, escanear y aprobar miren el MISMO documento de progreso.
 */
function promotionClubKeyForEvent(event) {
  const raw = event?.createdBy || event?.clubId || event?.club || null;
  if (!raw) return null;
  return String(raw._id || raw);
}

/**
 * EL SERVIDOR DECIDE LA MISIÓN: valida el missionKey que manda la app contra el
 * progreso real del usuario en el club del evento. Debe existir, ser del nivel
 * actual, ser de foto y no estar completada. Devuelve los datos de la misión
 * sacados del PROGRESO (no del cuerpo de la petición), o null si no es válida.
 */
async function resolvePhotoMissionForUpload({ userId, event, missionKey }) {
  const clubId = promotionClubKeyForEvent(event);
  if (!userId || !clubId || !missionKey) return null;

  const progress = await UserClubPromotionProgress.findOne({ user: userId, club: clubId }).lean();
  if (!progress) return null;

  const currentLevelNumber = Number(progress.currentLevel || 1);
  const level = (progress.levels || []).find((l) => Number(l?.levelNumber) === currentLevelNumber);
  if (!level || level.status === "locked") return null;

  const mission = (level.missions || []).find((m) => m && String(m.missionKey || "") === String(missionKey));
  if (!mission) return null;
  if (!isPhotoMission(mission)) return null;
  if (String(mission.status || "") === "completed") return null;

  return {
    missionType: mission.type || null,
    missionId: mission.missionKey,
    missionTitle: mission.title || null,
    missionTarget: Number(mission.target || 1),
    missionCurrent: Number(mission.current || 0),
    levelNumber: Number(level.levelNumber),
    // Para la revisión con IA (no se guardan en la foto)
    photoCriteria: String(mission.photoCriteria || ''),
    photoCriteriaExclude: String(mission.photoCriteriaExclude || ''),
  };
}

// Una foto de misión exige haber escaneado el QR del evento en este margen.
const QR_SCAN_WINDOW_MS = 4 * 60 * 60 * 1000;

async function hasRecentQrScan(userId, eventId) {
  if (!mongoose.isValidObjectId(String(userId || "")) || !mongoose.isValidObjectId(String(eventId || ""))) {
    return false;
  }
  const since = new Date(Date.now() - QR_SCAN_WINDOW_MS);
  const scan = await QrScan.findOne({ user: userId, event: eventId, scannedAt: { $gte: since } })
    .select("_id")
    .lean();
  return !!scan;
}

/**
 * Registra un escaneo (prueba de presencia). Devuelve { firstScan } (primer escaneo de ese evento).
 * promotionEligible false: no cuenta para scan_qr (escaneo sin el alta completa).
 */
async function recordQrScan(req, event, { promotionEligible = true } = {}) {
  const userId = req.user?.id;
  if (!mongoose.isValidObjectId(String(userId || ""))) return { firstScan: false };

  const previous = await QrScan.findOne({ user: userId, event: event._id }).select("_id").lean();
  await QrScan.create({
    user: userId,
    event: event._id,
    scannedAt: new Date(),
    promotionEligible: promotionEligible !== false,
    ip: (req.ip || "").toString(),
    userAgent: (req.headers["user-agent"] || "").toString().slice(0, 300),
  });
  return { firstScan: !previous };
}

/* ------------------------------------------------------------------
   MISIONES ACUMULADAS POR CLUB
     - scan_qr:      eventos DISTINTOS del club cuyo QR ha escaneado (QrScan)
     - attend_event: eventos del club donde está marcado como asistente
     - share_event, link_clicks, referred_purchases (referidos)
   Se RECALCULAN desde los datos (idempotente: llamarla de más no cuenta de
   más, y lo que se deshace —reembolso, desmarcar asistencia— se descuenta
   solo). Conteo ACUMULADO en el club: cuenta todo lo hecho en ese club,
   también antes de llegar al nivel, así que 7 eventos escaneados cumplen a la
   vez los niveles de 2, 4 y 7.
------------------------------------------------------------------- */
const REFERRAL_MISSION_TYPES = new Set(["share_event", "link_clicks", "referred_purchases"]);
const ACCUMULATED_MISSION_TYPES = new Set([...REFERRAL_MISSION_TYPES, "scan_qr", "attend_event"]);

// Acumuladas que pueden BAJAR y deshacer una misión completada (en niveles
// cuyo premio aún no se ha canjeado): desmarcar asistencia y reembolsos.
// scan_qr, share_event y link_clicks nunca bajan (los datos no se borran) y
// mantienen la regla de que una misión completada ya no se toca.
const DECREASABLE_MISSION_TYPES = new Set(["attend_event", "referred_purchases"]);

/** uid de Firebase o _id de Mongo -> _id de Mongo (string), o null. */
async function resolveMongoUserId(key) {
  const k = String(key || "").trim();
  if (!k) return null;
  if (/^[a-fA-F0-9]{24}$/.test(k)) {
    const u = await User.findById(k).select("_id").lean();
    if (u) return String(u._id);
  }
  const byUid = await User.findOne({ firebaseUid: k }).select("_id").lean();
  return byUid ? String(byUid._id) : null;
}

/** Eventos del club, con la MISMA clave que el resto del progreso (no los clubId guardados). */
async function eventIdsForClubKey(clubKey) {
  const key = String(clubKey || "");
  if (!key) return [];
  const or = [{ clubId: key }];
  if (/^[a-fA-F0-9]{24}$/.test(key)) or.push({ createdBy: key }, { club: key });
  const events = await Event.find({ $or: or }).select("_id createdBy clubId club").lean();
  return events.filter((e) => promotionClubKeyForEvent(e) === key).map((e) => String(e._id));
}

/** Recuentos acumulados del usuario en el club (todas las misiones acumuladas). */
async function computeAccumulatedCounts({ userId, clubKey }) {
  const me = await User.findById(userId).select("_id firebaseUid email").lean();
  if (!me) return null;
  const myId = String(me._id);
  const keys = [myId, me.firebaseUid].filter(Boolean).map(String); // ShareLink/Order guardan uno u otro
  const myEmail = String(me.email || "").trim().toLowerCase();

  const eventIds = await eventIdsForClubKey(clubKey);
  if (!eventIds.length) {
    return { share_event: 0, link_clicks: 0, referred_purchases: 0, scan_qr: 0, attend_event: 0 };
  }

  const [scannedEvents, attendedEvents, sharedEvents, openers, orders] = await Promise.all([
    // scan_qr: eventos DISTINTOS del club escaneados alguna vez (no escaneos)
    // (sin los escaneos hechos sin el alta completa: promotionEligible false)
    QrScan.distinct("event", { user: me._id, event: { $in: eventIds }, promotionEligible: { $ne: false } }),
    // attend_event: eventos del club donde sigue marcado como asistente
    Event.countDocuments({ _id: { $in: eventIds }, attendees: me._id }),
    // share_event: eventos DISTINTOS del club que ha compartido
    ShareLink.distinct("eventId", { createdByUserId: { $in: keys }, eventId: { $in: eventIds } }),
    // link_clicks: personas DISTINTAS (autenticadas, no él) que abrieron sus enlaces
    ShareOpen.distinct("openerUserId", { sharerUserId: myId, eventId: { $in: eventIds } }),
    // referred_purchases: órdenes PAGADAS (no reembolsadas) con su enlace
    Order.find({ refUserId: { $in: keys }, status: "paid", eventId: { $in: eventIds } })
      .select("userId email")
      .lean(),
  ]);

  // Compradores DISTINTOS: por _id de Mongo (traduciendo uid) o, sin cuenta, por email.
  const uidsToMap = [...new Set(orders.map((o) => String(o.userId || "")).filter((v) => v && !/^[a-fA-F0-9]{24}$/.test(v)))];
  const uidMap = new Map();
  if (uidsToMap.length) {
    const users = await User.find({ firebaseUid: { $in: uidsToMap } }).select("_id firebaseUid").lean();
    for (const u of users) uidMap.set(String(u.firebaseUid), String(u._id));
  }
  const buyers = new Set();
  for (const o of orders) {
    const uid = String(o.userId || "");
    const buyerId = /^[a-fA-F0-9]{24}$/.test(uid) ? uid : uidMap.get(uid) || null;
    const email = String(o.email || "").trim().toLowerCase();
    if (buyerId && (buyerId === myId || keys.includes(uid))) continue; // autorreferencia
    if (!buyerId && email && myEmail && email === myEmail) continue;   // autorreferencia (sin cuenta)
    const buyerKey = buyerId ? `u:${buyerId}` : email ? `e:${email}` : null;
    if (buyerKey) buyers.add(buyerKey);
  }

  return {
    share_event: sharedEvents.length,
    link_clicks: openers.filter((o) => String(o) !== myId).length,
    referred_purchases: buyers.size,
    scan_qr: scannedEvents.length,
    attend_event: attendedEvents,
  };
}

/**
 * Aplica los recuentos a las misiones acumuladas de un nivel.
 *  - Nivel con el premio CANJEADO: congelado, no se toca nada.
 *  - attend_event y referred_purchases (DECREASABLE_MISSION_TYPES): se
 *    recalculan en los dos sentidos; si el recuento baja del objetivo, la
 *    misión completada vuelve a pendiente.
 *  - El resto: una misión completada ya no se toca (sus datos no bajan).
 * En niveles bloqueados se actualiza current (acumulado) pero no se completa:
 * se completa en cuanto el nivel se desbloquea y se sincroniza.
 */
function applyAccumulatedCountsToLevel(level, counts) {
  if (isLevelPassed(level)) return; // premio cobrado o reservado: nunca se revierte

  for (const m of level.missions || []) {
    if (!ACCUMULATED_MISSION_TYPES.has(m.type)) continue;
    const decreasable = DECREASABLE_MISSION_TYPES.has(m.type);
    if (m.status === "completed" && !decreasable) continue;

    const target = Number(m.target || 1);
    m.current = Math.min(Number(counts[m.type] || 0), target);
    m.updatedAt = new Date();
    if (level.status === "locked") {
      if (m.status === "completed" && m.current < target) {
        m.status = "locked";
        m.completedAt = null;
      }
      continue;
    }

    if (m.current >= target) {
      m.status = "completed";
      m.completedAt = m.completedAt || new Date();
    } else if (m.status !== "pending") {
      m.status = "in_progress";
      m.completedAt = null;
    }
  }
}

/**
 * Recalcula las misiones acumuladas del usuario en el club y guarda.
 * Opciones para scripts (scripts/backfillAccumulatedMissions.js):
 *  - dryRun:   calcula pero NO guarda.
 *  - backfill: no es actividad del usuario: no toca lastActivityAt y solo
 *              guarda si algo cambia.
 * Devuelve { before, after, changed } (fotos del progreso) o { error }.
 */
async function syncAccumulatedMissions({ userId, clubKey, eventId = null, dryRun = false, backfill = false }) {
  if (!/^[a-fA-F0-9]{24}$/.test(String(userId || "")) || !clubKey) return { error: "invalid_ids" };

  // Si otra sincronización guarda el mismo progreso a la vez, Mongoose rechaza
  // la nuestra (VersionError). Como se RECALCULA desde los datos, reintentar
  // con el documento fresco es seguro: no puede contar de más.
  // Espera aleatoria entre intentos para que varias a la vez (escaneos seguidos)
  // no vuelvan a chocar.
  const MAX_ATTEMPTS = 6;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      return await syncAccumulatedMissionsOnce({ userId, clubKey, eventId, dryRun, backfill });
    } catch (e) {
      if (e?.name === "VersionError" && attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 20 + Math.floor(Math.random() * 80 * attempt)));
        continue;
      }
      console.warn("[promotions] syncAccumulatedMissions failed:", e?.message || e);
      return { error: e?.message || String(e) };
    }
  }
}

/** Foto comparable del progreso: nivel actual, contadores y estado de cada misión. */
function snapshotProgress(progress) {
  return {
    currentLevel: Number(progress.currentLevel || 0),
    qrScansInClub: Number(progress.counters?.qrScansInClub || 0),
    attendancesInClub: Number(progress.counters?.attendancesInClub || 0),
    levels: (progress.levels || []).map((l) => ({
      levelNumber: Number(l.levelNumber),
      status: l.status,
      missions: (l.missions || []).map((m) => ({
        missionKey: m.missionKey,
        type: m.type,
        current: Number(m.current || 0),
        target: Number(m.target || 1),
        status: m.status,
      })),
    })),
  };
}

async function syncAccumulatedMissionsOnce({ userId, clubKey, eventId, dryRun = false, backfill = false }) {
  const counts = await computeAccumulatedCounts({ userId, clubKey });
  if (!counts) return { error: "user_not_found" };

  // En scripts no se crea progreso nuevo: solo se repasan los que ya existen.
  const progress = backfill || dryRun
    ? await UserClubPromotionProgress.findOne({ user: userId, club: clubKey })
    : await ensurePromotionProgressDoc({ userId, clubId: clubKey });
  if (!progress) return { error: "progress_not_found" };

  const before = snapshotProgress(progress);

  // Contadores informativos, ahora sacados de los datos (antes se sumaban +1/-1)
  progress.counters = progress.counters || {};
  progress.counters.qrScansInClub = counts.scan_qr;
  progress.counters.attendancesInClub = counts.attend_event;

  for (const lvl of progress.levels || []) {
    applyAccumulatedCountsToLevel(lvl, counts);
    lvl.progress = computeLevelProgress(lvl);
  }

  // Vuelta atrás: un nivel completado SIN canjear cuyas misiones ya no se
  // cumplen (asistencia desmarcada, reembolso) vuelve a en curso y su premio
  // deja de estar disponible. Un nivel canjeado (o con el premio reservado) nunca se toca.
  for (const lvl of progress.levels || []) {
    if (isLevelPassed(lvl)) continue;
    if (lvl.status === "completed" && !allMissionsCompleted(lvl)) {
      lvl.status = "in_progress";
      lvl.completedAt = null;
      lvl.progress = computeLevelProgress(lvl);
      // El nivel actual no puede quedar por encima de uno que vuelve a estar en curso
      if (Number(lvl.levelNumber) < Number(progress.currentLevel)) {
        progress.currentLevel = Number(lvl.levelNumber);
      }
    }
  }

  // Completar niveles y, al desbloquear uno, aplicarle también el acumulado.
  let guard = 0;
  while (guard++ < 15) {
    const cur = (progress.levels || []).find((l) => Number(l.levelNumber) === Number(progress.currentLevel));
    if (!cur) break;

    applyAccumulatedCountsToLevel(cur, counts);
    cur.progress = computeLevelProgress(cur);
    if (cur.status !== "completed" && allMissionsCompleted(cur)) {
      cur.status = "completed";
      cur.completedAt = new Date();
      unlockNextLevel(progress, cur.levelNumber);
      continue;
    }
    break;
  }

  refreshCurrentSnapshot(progress);
  const after = snapshotProgress(progress);
  const changed = JSON.stringify(before) !== JSON.stringify(after);
  if (dryRun || (backfill && !changed)) return { before, after, changed };

  if (eventId) progress.lastEventId = eventId;
  if (!backfill) progress.lastActivityAt = new Date();
  progress.markModified("levels");
  await progress.save(); // VersionError -> lo reintenta syncAccumulatedMissions
  return { before, after, changed };
}

// Nombre anterior: lo usan share.js, el webhook de Stripe y promotionsController.
const syncReferralMissions = syncAccumulatedMissions;

/**
 * Atajo para share.js, el webhook de Stripe y promociones: recibe la identidad
 * como venga guardada (uid o _id) y el evento, y resuelve usuario y club.
 */
async function syncReferralForEvent({ userKey, eventId }) {
  try {
    const userId = await resolveMongoUserId(userKey);
    if (!userId || !mongoose.isValidObjectId(String(eventId || ""))) return;
    const event = await Event.findById(eventId).select("_id createdBy clubId club").lean();
    const clubKey = promotionClubKeyForEvent(event);
    if (clubKey) await syncAccumulatedMissions({ userId, clubKey });
  } catch (e) {
    console.warn("[promotions] syncReferralForEvent failed:", e?.message || e);
  }
}

/** Si otra sincronización ha cambiado de nivel, el nivel nuevo recibe todo el acumulado. */
async function syncAccumulatedIfLevelChanged({ userId, clubId, previousLevel, progress }) {
  if (progress && Number(progress.currentLevel) !== Number(previousLevel)) {
    await syncAccumulatedMissions({ userId: String(userId), clubKey: String(clubId) });
  }
}

/** QR escaneado: recalcula scan_qr (eventos distintos) y el resto del acumulado. */
async function syncPromotionAfterQrScan({ userId, clubId, eventId }) {
  await syncAccumulatedMissions({ userId: String(userId), clubKey: String(clubId), eventId });
}

/**
 * ¿Puede este usuario gestionar el evento? Dueño (createdBy) o dueño/manager
 * del Club vinculado. Solo por ids (_id de Mongo / uid de Firebase), NUNCA por
 * email: User.email se puede cambiar sin verificar.
 */
async function canManageEvent(req, event) {
  const ids = new Set([req.user?.id, req.firebaseUser?.uid].filter(Boolean).map(String));
  if (!ids.size) return false;

  const createdBy = event?.createdBy ? String(event.createdBy._id || event.createdBy) : "";
  if (createdBy && ids.has(createdBy)) return true;

  const clubRef = event?.club || (/^[a-fA-F0-9]{24}$/.test(String(event?.clubId || "")) ? event.clubId : null);
  if (!clubRef) return false;

  const club = await Club.findById(clubRef).select("ownerUserId managers").lean();
  if (!club) return false;

  if (mongoose.isValidObjectId(String(req.user?.id || ""))) {
    const me = await User.findById(req.user.id).select("firebaseUid").lean();
    if (me?.firebaseUid) ids.add(String(me.firebaseUid));
  }
  return [club.ownerUserId, ...(club.managers || [])].filter(Boolean).some((p) => ids.has(String(p)));
}

/**
 * Asistencia marcada o desmarcada: recalcula attend_event (eventos del club con
 * el usuario en attendees) y el resto del acumulado. attendedNow ya no hace
 * falta: se cuenta desde los datos, no sumando +1/-1.
 */
async function syncPromotionAfterAttend({ userId, clubId, eventId }) {
  await syncAccumulatedMissions({ userId: String(userId), clubKey: String(clubId), eventId });
}

/**
 * Una foto APROBADA avanza SOLO la misión cuyo missionKey lleva. Sin missionKey
 * no hace nada (foto del muro). Sin emparejar por tipo/título ni "la primera
 * misión de foto activa": eso permitía que una foto contara para misiones que
 * el usuario no eligió.
 */
async function syncPromotionAfterPhotoApproved({
  userId,
  clubId,
  eventId,
  missionType = null,
  missionKey = null,
  missionTitle = null,
  levelNumber = null,
  outcome = null, // opcional: se rellena con { missionCompleted, missionTitle, levelNumber, levelsCompleted }
}) {
  // Devuelve true solo si de verdad avanzó una misión (y se guardó).
  try {
    if (!missionKey) return false;

    const progress = await ensurePromotionProgressDoc({ userId, clubId });
    if (!progress) {
      console.warn("[promotions] syncPromotionAfterPhotoApproved: sin progreso (¿no hay plantillas globales?)", {
        userId: String(userId || ""),
        clubId: String(clubId || ""),
        missionKey,
      });
      return false;
    }

    const previousLevel = progress.currentLevel; // para el acumulado del club
    progress.counters = progress.counters || {};
    progress.counters.photosUploadedInClub = clampNonNegative((progress.counters.photosUploadedInClub || 0) + 1);

    const levels = progress.levels || [];
    const numericLevelNumber = levelNumber == null ? null : Number(levelNumber);

    let matchedMission = false;

    let completedMission = null; // la misión que ESTA foto ha completado (antes no lo estaba)
    for (const lvl of levels) {
      const sameLevel = numericLevelNumber == null || Number(lvl.levelNumber) === numericLevelNumber;
      const wasDone = new Set(
        (lvl.missions || []).filter((m) => m && m.status === "completed").map((m) => String(m.missionKey || ""))
      );
      if (sameLevel && updatePhotoMissionsForLevel(lvl, eventId, missionKey)) {
        matchedMission = true;
        const m = (lvl.missions || []).find((x) => x && String(x.missionKey || "") === String(missionKey));
        if (!completedMission && m && m.status === "completed" && !wasDone.has(String(missionKey))) {
          completedMission = { missionTitle: m.title || "", levelNumber: Number(lvl.levelNumber) };
        }
      }
      lvl.progress = computeLevelProgress(lvl);
    }

    if (!matchedMission) {
      console.warn("[promotions] syncPromotionAfterPhotoApproved: no mission matched", {
        userId: String(userId || ""),
        clubId: String(clubId || ""),
        eventId: String(eventId || ""),
        missionType,
        missionKey,
        missionTitle,
        levelNumber,
      });
    }

    let guard = 0;
    const levelsCompleted = []; // niveles que ESTA foto ha completado
    while (guard++ < 15) {
      const cur = (progress.levels || []).find((l) => Number(l.levelNumber) === Number(progress.currentLevel));
      if (!cur) break;

      cur.progress = computeLevelProgress(cur);
      if (cur.status !== "completed" && allMissionsCompleted(cur)) {
        cur.status = "completed";
        cur.completedAt = new Date();
        levelsCompleted.push(Number(cur.levelNumber));
        unlockNextLevel(progress, cur.levelNumber);
        continue;
      }
      break;
    }

    refreshCurrentSnapshot(progress);
    progress.lastEventId = eventId || progress.lastEventId;
    progress.lastActivityAt = new Date();
    await progress.save();
    if (outcome && completedMission) Object.assign(outcome, { missionCompleted: true, ...completedMission });
    if (outcome) outcome.levelsCompleted = levelsCompleted;
    await syncAccumulatedIfLevelChanged({ userId, clubId, previousLevel, progress });
    return matchedMission;
  } catch (e) {
    console.warn("[promotions] syncPromotionAfterPhotoApproved failed:", e?.message || e);
    return false;
  }
}

/* ------------------------------------------------------------------
   Configuración de multer
------------------------------------------------------------------- */
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    ensureDir(ROOT_UPLOADS_DIR);
    cb(null, ROOT_UPLOADS_DIR);
  },
  filename: (req, file, cb) => cb(null, Date.now() + "_" + file.originalname),
});
// Subida de FOTOS de evento (galería, misiones y QR) y de la IMAGEN del evento
// (crear, PATCH/PUT y POST /:id/image): solo imágenes y como máximo
// PHOTO_MAX_BYTES por archivo.
//  - Más grande → 413 { error: "photo_too_large", maxBytes, maxMB }
//  - No es imagen → 415 { error: "photo_invalid_type" }
// Ojo: la app (dio, MultipartFile.fromFile sin contentType) manda las fotos
// como application/octet-stream. Por eso vale image/* o, si el tipo es
// octet-stream o no viene, la extensión del nombre (jpg, png, heic…).
// multer borra el archivo a medio escribir cuando corta la subida.
const PHOTO_MAX_MB = 15;
const PHOTO_MAX_BYTES = PHOTO_MAX_MB * 1024 * 1024;
const PHOTO_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif", ".gif"]);
function isImageUpload(file) {
  const mime = String(file?.mimetype || "").toLowerCase().trim();
  if (mime.startsWith("image/")) return true;
  if (mime && mime !== "application/octet-stream" && mime !== "binary/octet-stream") return false;
  return PHOTO_EXTENSIONS.has(path.extname(String(file?.originalname || "")).toLowerCase());
}
const imageMulter = multer({
  storage,
  limits: { fileSize: PHOTO_MAX_BYTES },
  fileFilter: (_req, file, cb) => {
    if (isImageUpload(file)) return cb(null, true);
    const err = new Error("photo_invalid_type");
    err.code = "PHOTO_INVALID_TYPE";
    return cb(err);
  },
});
/** Envuelve un middleware de multer con las respuestas de arriba. */
function withImageLimits(multerMw) {
  return function imageUpload(req, res, next) {
    multerMw(req, res, (err) => {
      if (!err) return next();
      cleanupUploadedFiles([].concat(req.files || [], req.file ? [req.file] : []));
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({
          error: "photo_too_large",
          message: `La foto es demasiado grande (máximo ${PHOTO_MAX_MB} MB)`,
          maxBytes: PHOTO_MAX_BYTES,
          maxMB: PHOTO_MAX_MB,
        });
      }
      if (err.code === "PHOTO_INVALID_TYPE") {
        return res.status(415).json({ error: "photo_invalid_type", message: "Solo se pueden subir imágenes" });
      }
      return next(err); // como antes: otros errores de multer
    });
  };
}
const photoUpload = withImageLimits(imageMulter.any());        // fotos del evento (cualquier campo)
const eventImageUpload = withImageLimits(imageMulter.single("image")); // imagen del evento

/**
 * Efectos de APROBAR una foto, iguales la apruebe el club o la IA:
 *  - avisar a los asistentes de que hay foto nueva,
 *  - avanzar la misión de la foto UNA SOLA VEZ en toda su vida (photo.missionCounted).
 * `req` solo se usa para construir URLs absolutas (en segundo plano: pseudo-req).
 */
async function applyPhotoApprovalEffects({ req, event, photo }) {
  // En segundo plano: el aviso a los asistentes (cientos en un evento lleno) no
  // ocupa la cola de revisión de la IA ni retrasa la respuesta del club.
  // createNewEventPhotoNotifications copia lo que necesita antes de su primer await.
  createNewEventPhotoNotifications({ req, event, photo }).catch(() => {});

  // Promotions: SOLO para la misión que lleva la foto (sin missionId = foto del
  // muro: no avanza nada).
  const clubId = event.createdBy ? String(event.createdBy._id || event.createdBy) : null;
  const uploaderId = photo.by ? String(photo.by) : null;
  const missionKey = photo.validatedForMissionId || photo.missionId || null;
  if (!clubId || !uploaderId || !missionKey || !photo.photoId) return;

  // Contar UNA vez por foto: comprobar y marcar en una sola escritura atómica.
  // Si dos aprobaciones llegan a la vez, solo una gana la marca y suma.
  // Rechazar después NO desmarca: aprobar, rechazar y aprobar no vuelve a sumar.
  const claim = await Event.updateOne(
    { _id: event._id, photos: { $elemMatch: { photoId: photo.photoId, missionCounted: { $ne: true } } } },
    { $set: { "photos.$.missionCounted": true } }
  );
  if ((claim.n ?? claim.matchedCount) !== 1) return; // ya contó antes

  const outcome = {};
  const counted = await syncPromotionAfterPhotoApproved({
    userId: uploaderId,
    clubId,
    eventId: String(event._id),
    missionType: photo.validatedForMissionType || photo.missionType || null,
    missionKey,
    missionTitle: photo.validatedForMissionTitle || photo.missionTitle || null,
    levelNumber: photo.validatedForLevelNumber ?? photo.levelNumber ?? null,
    outcome,
  });

  // «Misión completada» a quien la subió, la apruebe la IA o el club, solo si
  // ESTA foto ha completado la misión (con objetivo de 3 fotos, al llegar a 3/3).
  if (counted && outcome.missionCompleted) {
    await notifyMissionPhoto({
      type: "promotion_completed",
      event,
      photo,
      missionTitle: outcome.missionTitle,
      levelNumber: outcome.levelNumber,
    });
  }
  // «Nivel completado» si además ha completado el nivel (como approveClaim).
  if (counted) {
    for (const levelNumber of outcome.levelsCompleted || []) {
      await notifyLevelCompletedByPhoto({ event, userId: uploaderId, clubId, levelNumber });
    }
  }

  if (!counted) {
    // No llegó a sumar (sin progreso, misión no encontrada o error): se quita la
    // marca para que una aprobación posterior pueda contarla cuando sí sea posible.
    await Event.updateOne(
      { _id: event._id, "photos.photoId": photo.photoId },
      { $set: { "photos.$.missionCounted": false } }
    );
  }
}

/** «Foto no aceptada» tras un rechazo de la IA (misión o normal): motivo = aiReasonUser (idioma del usuario). */
async function notifyAiRejection(eventId, photoId) {
  try {
    const ev = await Event.findOne({ _id: eventId, "photos.photoId": photoId }, { title: 1, createdBy: 1, club: 1, "photos.$": 1 }).lean();
    const photo = ev?.photos?.[0];
    if (!photo || photo.status !== "rejected") return;
    await notifyPhotoRejected({ event: ev, photo, reason: photo.aiReasonUser || "" });
  } catch (e) {
    console.warn("[photoReview] notifyAiRejection failed:", e?.message || e);
  }
}

/** req mínimo para absUrlFromUpload cuando no hay petición (tareas en segundo plano). */
function pseudoReqFromBase(base) {
  try {
    const u = new URL(base);
    return { protocol: u.protocol.replace(":", ""), get: (h) => (String(h).toLowerCase() === "host" ? u.host : undefined) };
  } catch {
    return { protocol: "https", get: () => "api.nightvibe.life" };
  }
}

/**
 * Revisión con IA de una foto ya guardada (se ejecuta en segundo plano).
 *  - Moderación bloquea      -> status 'rejected' y se BORRA el archivo, con CUALQUIER confianza.
 *  - Misión no cumplida      -> status 'rejected' (archivo conservado), solo si seguía 'pending'.
 *  - Foto normal (sin misión): la IA valora además si encaja en NightVibe
 *    (personas en ambiente de fiesta); no encaja -> 'rejected' como una misión no
 *    cumplida (archivo conservado PHOTO_REJECTED_AI_GRACE_DAYS para que el club
 *    pueda rectificar).
 *  - IA aprueba (misión cumplida o foto normal que encaja) con confianza >=
 *    PHOTO_REVIEW_AUTO_APPROVE_MIN (0.90) -> status 'approved' automáticamente,
 *    mismo camino que el club (notificaciones + avance de la misión, si la hay),
 *    reviewSource 'ai'.
 *  - IA aprueba con menos confianza -> sigue 'pending' para el club.
 *  - needs_review / fallo    -> sigue 'pending'.
 * Las decisiones de la IA solo se aplican si la foto sigue 'pending': nunca pisan
 * una decisión del club (salvo el bloqueo por moderación, que siempre actúa).
 * Nunca lanza: un fallo de la IA no bloquea a nadie ni pierde la foto.
 */
async function runPhotoReview({ eventId, photoId, imagePath, isMissionPhoto, photoCriteria, photoCriteriaExclude, publicBase, uploaderId = null }) {
  let result = await reviewPhoto({
    imagePath,
    photoCriteria,
    photoCriteriaExclude,
    // aiReasonUser en el idioma de quien sube la foto (sin idioma = es); aiReason, siempre en español
    language: await languageForUser(uploaderId),
    wallFit: !isMissionPhoto, // foto normal: ¿encaja en NightVibe?
    logContext: { eventId: String(eventId), photoId },
  });

  // Foto de misión sin criterio definido (misión aún no migrada): la IA no puede
  // validar la misión, así que lo que no sea un bloqueo de moderación lo revisa el club.
  if (isMissionPhoto && !String(photoCriteria || "").trim() && result.moderation !== "blocked") {
    result = {
      ...result,
      status: "needs_review",
      reason: "La misión no tiene criterio de foto definido; la revisa el club.",
      userReason: "",
    };
  }

  const ai = {
    "photos.$.aiStatus": result.status,
    "photos.$.aiReason": String(result.reason || "").slice(0, 500),
    "photos.$.aiReasonUser": String(result.userReason || "").slice(0, 500),
    "photos.$.aiConfidence": result.confidence ?? null,
    "photos.$.aiCheckedAt": new Date(),
  };

  // Decisión tomada por la IA (sin persona detrás)
  const aiDecision = {
    "photos.$.reviewSource": "ai",
    "photos.$.reviewedBy": null,
    "photos.$.reviewedAt": new Date(),
  };

  try {
    if (result.moderation === "blocked") {
      // Rechazo directo, aunque el club ya la hubiera tocado: contenido explícito fuera.
      // El umbral de confianza NO aplica a la moderación.
      // ¿Ya estaba rechazada? (entonces ya se avisó: «Foto no aceptada» una vez por rechazo)
      const before = await Event.findOne({ _id: eventId, "photos.photoId": photoId }, { "photos.$": 1 }).lean();
      const wasRejected = before?.photos?.[0]?.status === "rejected";
      await Event.updateOne(
        { _id: eventId, "photos.photoId": photoId },
        {
          $set: {
            ...ai,
            ...aiDecision,
            "photos.$.status": "rejected",
            "photos.$.validationResult": "ai_blocked",
          },
        }
      );
      try {
        fs.unlinkSync(imagePath);
      } catch (e) {
        console.warn("[photoReview] no se pudo borrar el archivo bloqueado:", imagePath, e?.message || e);
      }
      console.warn("[photoReview] foto BLOQUEADA por moderación y archivo borrado", { eventId: String(eventId), photoId });
      await purgeRejectedPhoto(eventId, photoId); // la entrada se queda sin imagen
      if (!wasRejected) await notifyAiRejection(eventId, photoId);
      return;
    }

    if (result.status === "rejected") {
      // Misión no cumplida: rechazo, pero sin pisar una decisión del club ya tomada.
      const r = await Event.updateOne(
        { _id: eventId, photos: { $elemMatch: { photoId, status: "pending" } } },
        {
          $set: {
            ...ai,
            ...aiDecision,
            "photos.$.status": "rejected",
            "photos.$.validationResult": "ai_not_matched",
          },
        }
      );
      if ((r.n ?? r.matchedCount) === 1) {
        await notifyAiRejection(eventId, photoId);
        return;
      }
    }

    // Aprobación AUTOMÁTICA (misión o foto normal), solo con confianza alta.
    const minConfidence = getAutoApproveMin();
    if (
      result.status === "approved" &&
      typeof result.confidence === "number" &&
      result.confidence >= minConfidence
    ) {
      // Atómica y condicionada: solo si sigue 'pending' (el club no ha decidido
      // mientras tanto) y no está bloqueada. Así nunca cuenta dos veces.
      const r = await Event.updateOne(
        {
          _id: eventId,
          photos: { $elemMatch: { photoId, status: "pending", validationResult: { $ne: "ai_blocked" } } },
        },
        {
          $set: {
            ...ai,
            ...aiDecision,
            "photos.$.status": "approved",
            "photos.$.validationResult": "ai_matched",
          },
        }
      );

      if ((r.n ?? r.matchedCount) === 1) {
        const event = await Event.findById(eventId).select("_id title createdBy attendees photos").lean();
        const photo = (event?.photos || []).find((p) => p && p.photoId === photoId);
        if (event && photo) {
          await applyPhotoApprovalEffects({
            req: pseudoReqFromBase(publicBase),
            event,
            photo,
          });
        }
        console.log(`[photoReview] foto ${isMissionPhoto ? "de misión" : "normal"} APROBADA automáticamente`, {
          eventId: String(eventId),
          photoId,
          confidence: result.confidence,
          minConfidence,
        });
        return;
      }
    }

    // approved sin aprobación automática (poca confianza o el club ya decidió),
    // needs_review, o rechazo cuando el club ya decidió: solo datos de la IA.
    await Event.updateOne({ _id: eventId, "photos.photoId": photoId }, { $set: ai });
  } catch (e) {
    console.warn("[photoReview] no se pudo guardar el resultado:", e?.message || e, { eventId: String(eventId), photoId });
  }
}

/** Borra los temporales de multer de una subida que se rechaza antes de procesarla. */
function cleanupUploadedFiles(files) {
  for (const f of files || []) {
    try { if (f?.path) fs.unlinkSync(f.path); } catch {}
  }
}

/* Proceso de imagen (resize → .jpg). Lo usan las fotos de la galería (postPhotosHandler). */
async function processImageToJpg(srcPath, outDir, baseName) {
  return toJpgWithFallback(srcPath, outDir, baseName, (img) =>
    img.resize(1080, 1920, { fit: "cover" }).jpeg({ quality: 82 }) // 9:16 vertical (formato del feed)
  );
}

/* Portada del evento (crear, PATCH/PUT /:id y POST /:id/image): mantiene la proporción,
   sin recortar ni ampliar; solo se reduce si algún lado pasa de 1920 px. */
const COVER_MAX_SIDE_PX = 1920;
async function processCoverToJpg(srcPath, outDir, baseName) {
  return toJpgWithFallback(srcPath, outDir, baseName, (img) =>
    img
      .resize(COVER_MAX_SIDE_PX, COVER_MAX_SIDE_PX, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 85 })
  );
}

async function toJpgWithFallback(srcPath, outDir, baseName, pipeline) {
  ensureDir(outDir);
  const outPath = path.join(outDir, `${baseName}.jpg`);
  try {
    await pipeline(sharp(srcPath).rotate()).toFile(outPath);
    return outPath;
  } catch (e) {
    // fallback: copia tal cual si sharp falla (p.ej., formato raro)
    const fallback = path.join(outDir, `${baseName}${path.extname(srcPath) || ""}`);
    fs.copyFileSync(srcPath, fallback);
    return fallback;
  } finally {
    try { fs.unlinkSync(srcPath); } catch {}
  }
}

/* -------------------------------------------------------------
   Helpers de normalización de fotos con metadatos
------------------------------------------------------------- */
// Se guarda en fotos (byUsername) y firmas: nombre público, nunca del teléfono.
// (Antes, sin username, guardaba los dígitos del teléfono.)
function usernameFromUserDoc(u) {
  if (!u) return null;
  return publicUsername(u);
}

function toPhotoTileAbs(req, entry, viewerUserId = null) {
  // Acepta string o objeto y devuelve objeto { url, byUsername?, uploadedAt? } con URL absoluta
  if (!entry) return null;

  if (typeof entry === "string") {
    return { url: absUrlFromUpload(req, entry) };
  }
  if (typeof entry === "object") {
    const url =
      absUrlFromUpload(req, entry.url || entry.path || entry.href || entry.secure_url || entry.photo || entry.image);
    const storedBy =
      entry.byUsername ||
      (entry.byUser && entry.byUser.username) ||
      (entry.user && entry.user.username) ||
      entry.username ||
      null;
    // Guardado al subir: los antiguos pueden ser dígitos del teléfono
    const byUsername = storedBy && entry.by ? publicStoredName(storedBy, entry.by) : storedBy && publicStoredName(storedBy, null);

    const reactionSummary = summarizePhotoReactions(entry.reactions || []);
    const sig = shapePhotoSignatures(req, entry.signatures, viewerUserId);

    return {
      url,
      ...(entry.photoId ? { photoId: entry.photoId } : {}),
      ...(entry.by ? { by: entry.by } : {}),
      ...(byUsername ? { byUsername } : {}),
      ...(entry.uploadedAt ? { uploadedAt: entry.uploadedAt } : {}),
      reactions: reactionSummary.counts,
      reactionsTotal: reactionSummary.total,
      myReaction: (entry.reactions || []).find(
        (r) => String(r?.userId || "") === String(viewerUserId)
      )?.type || null,
      ...sig,
    };
  }
  return null;
}

function isApprovedPhotoEntry(p) {
  if (!p) return false;
  if (typeof p === "string") return true; // legacy
  if (typeof p === "object") {
    if (p.hiddenAt) return false; // oculta por moderación: para todos
    const st = String(p.status || "approved");
    return st === "approved";
  }
  return false;
}

function approvedOnly(list) {
  return Array.isArray(list) ? list.filter(isApprovedPhotoEntry) : [];
}

/**
 * Fotos de los MOMENTOS del evento para quien mira: las aprobadas (para todos;
 * las del muro, como siempre) y, SOLO para quien la subió, sus fotos aún
 * pendientes de revisión, marcadas con status 'pending' e inReview true (la app
 * las enseña como «En revisión»). Rechazadas y ocultas: nunca. Mismo orden.
 */
function momentsTiles(req, list, viewerId = req.user?.id || null) {
  const me = viewerId ? String(viewerId) : null;
  return (Array.isArray(list) ? list : [])
    .map((p) => {
      if (isApprovedPhotoEntry(p)) return toPhotoTileAbs(req, p, viewerId);
      if (me && p && typeof p === "object" && !p.hiddenAt && String(p.status) === "pending" && p.by && String(p.by) === me) {
        const tile = toPhotoTileAbs(req, p, viewerId);
        return tile ? { ...tile, status: "pending", inReview: true } : null;
      }
      return null;
    })
    .filter(Boolean);
}

/* -------------------------------------------------------------
   Normalizador público de usuario (para asistentes)
   Solo se llama con asistentes que quien consulta PUEDE ver (canSee en
   attendeesHandler): los demás ya no salen. Antes, los perfiles privados
   salían como "priv_<hash>" sin nombre ni foto también para sus seguidores.
   `private: false` se mantiene: para la app, private:true significa
   "anónimo, sin nombre ni foto" (event_detail_screen.dart).
------------------------------------------------------------- */
function shapePublicUser(req, u) {
  if (!u) return null;

  // Nunca del teléfono: sin username (o derivado de él) -> alias neutro del _id
  const username = publicUsername(u);
  const displayName = publicDisplayName({ ...u, entityName: u.entityName || u.name });
  const profilePicture = u.profilePicture || null; // relativo (frontend lo sabe resolver)
  return {
    _id: u._id,
    id: String(u._id || ""),
    private: false,
    username,
    displayName,
    profilePicture,                             // 👈 clave que busca el front
    avatarUrl: absUrlFromUpload(req, profilePicture), // comodidad
  };
}

/**
 * Aviso de geocodificación para el portal: { geocode: "not_found" } si el
 * evento queda sin coordenadas (no saldría en el mapa) o si la dirección nueva
 * no se ha encontrado (al editar se conservan las coordenadas anteriores).
 * Si todo va bien no añade nada: la respuesta es la de siempre.
 */
function geocodeWarning(ev, { failedNow = false } = {}) {
  const coords = ev && ev.location && Array.isArray(ev.location.coordinates) ? ev.location.coordinates : [];
  const missing = coords.length < 2;
  if (!missing && !failedNow) return {};
  if (ev && ev.isPublished !== false) {
    console.warn(`[geocode] evento ${ev._id} publicado ${missing ? "SIN coordenadas" : "con la dirección nueva sin encontrar"}: «${ev.geoSourceAddress || ""}»`);
  }
  return { geocode: "not_found" };
}

/* ------------------------------------------------------------------
   CREAR EVENTO  (requiere usuario)
------------------------------------------------------------------- */
router.post("/", anyAuth, ensureUserId, eventImageUpload, async (req, res) => {
  try {
    stripGuestListKeys(req.body); // la lista se configura aparte (guest-list-config)
    stripOperatorKeys(req.body, "POST /events");
    // La comisión de NightVibe nunca la fija el club (utils/platformFee.js).
    // Este handler ya solo lee campos concretos; se quita por si eso cambia.
    if (req.body && typeof req.body === "object") delete req.body.platformFeeEUR;
    const {
      title,
      description,
      // fechas (compat: si solo viene "date", la usamos como startAt)
      startAt: startAtRaw,
      endAt: endAtRaw,
      date: legacyDate,

      // ubicación
      city,
      street,
      postalCode,

      // extras
      categories, // puede venir string o array
      age,
      dressCode,
      price,
    } = req.body;

    let image = null;
    const userId = req.user.id;

    if (req.file) {
      const processedDir = ROOT_UPLOADS_DIR;
      const processedImagePath = await processCoverToJpg(
        req.file.path,
        processedDir,
        `resized-${Date.now()}-${path.parse(req.file.originalname).name}`
      );
      // Guardamos path relativo desde /uploads
      image = path.relative(path.join(__dirname, ".."), processedImagePath).replace(/\\/g, "/");
    }

    // Normalizar fechas
    const startAt = parseDateMaybe(startAtRaw || legacyDate);
    const endAt   = parseDateMaybe(endAtRaw);

    // Normalizar categorías
    const parsedCategories = parseCategoriesMaybe(categories);

    // age/price a número (si vienen string)
    const ageNum   = parseNumberMaybe(age);
    const priceNum = parseNumberMaybe(price);

    const newEvent = new Event({
      title,
      description,

      // fechas
      startAt,
      endAt,
      date: startAt || undefined, // compat con código legacy que mire "date"

      // ubicación
      city,
      street,
      postalCode,

      // imagen principal
      image,

      // extras
      categories: parsedCategories,
      age: typeof ageNum === "number" ? ageNum : age,
      dressCode,
      price: typeof priceNum === "number" ? priceNum : price,

      // Relación del evento con el usuario/club autenticado.
      // Por ahora usamos el mismo userId como owner del panel club.
      createdBy: userId,
      clubId: userId,
      club: userId,

      // photos se inicializa por schema ([])
      // QR subir foto a evento
      qrToken: new mongoose.Types.ObjectId().toString(),
    });

    // Geocodificamos una sola vez, aquí, para que el mapa no tenga que
    // hacerlo en el móvil. Si falla, el evento se guarda igualmente con
    // geoStatus 'failed' y se puede reintentar luego.
    const geo = await geocodeAddress({ street, postalCode, city, name: title });
    applyGeo(newEvent, geo, buildAddress({ street, postalCode, city }));

    // Tandas (opcional). Sin ticketTiers, el evento es legacy (price/capacity).
    const tiersInput = parseTiersInput(req.body.ticketTiers);
    if (tiersInput.error) {
      return res.status(400).json({ message: tiersInput.error });
    }
    if (Array.isArray(tiersInput.value) && tiersInput.value.length > 0) {
      const { tiers, error, errorCode } = sanitizeTiers(tiersInput.value);
      if (error) return res.status(400).json({ ...(errorCode ? { error: errorCode } : {}), message: error });
      newEvent.ticketTiers = tiers;
      syncEventPrice(newEvent);
    }

    // Aforo (0 = sin límite). Antes esta ruta no lo leía: todo evento nacía ilimitado.
    const cap = parseCapacityInput(req.body.capacity);
    if (cap.problem) return res.status(400).json(cap.problem);
    newEvent.capacity = cap.value ?? 0;

    // Tipo de acceso (gratis libre / gratis con aforo / de pago)
    const access = resolveAccessTypeForSave(req.body.accessType, {
      price: newEvent.price,
      ticketTiers: newEvent.ticketTiers,
      capacity: newEvent.capacity,
    });
    if (access.problem) return res.status(400).json(access.problem);
    newEvent.accessType = access.accessType;

    // Edad mínima (M1): 16, 18 o 21. Sin ella el evento es +18.
    const minAgeInput = eventAge.parseEventMinAgeInput(req.body.minAge);
    if (minAgeInput.problem) return res.status(400).json(minAgeInput.problem);
    if (minAgeInput.value !== undefined) newEvent.minAge = minAgeInput.value;

    const savedEvent = await newEvent.save();
    res.status(201).json({
      ...savedEvent.toObject(),
      ...accessInfo(savedEvent),
      ...ageInfo(savedEvent), // minAge (sin el campo = 18)
      ...eventAvailability(savedEvent), // soldOut + spotsLeft (sin consultas extra)
      qrPayload: `NV_EVENT:${savedEvent._id}:${savedEvent.qrToken}`,
      ...geocodeWarning(savedEvent), // geocode: "not_found" si no saldrá en el mapa
    });
  } catch (error) {
    console.error("Error al guardar el evento:", error);
    res.status(500).json({ message: "Error al guardar el evento", error: error.message });
  }
});

  /* ------------------------------------------------------------------
    LISTAR SOLO EVENTOS DEL CLUB/AUTH ACTUAL (panel clubs)
  ------------------------------------------------------------------- */

router.get("/mine", anyAuth, ensureUserId, async (req, res) => {
  try {
    const userId = req.user.id;

    // Criterio unión (utils/clubEvents, el de eventsCount): sus propios eventos
    // (createdBy / clubId / club = su _id) y, si es cuenta de club, también los
    // de su documento Club. Para el resto de usuarios, solo los propios.
    const me = await User.findById(userId).select("_id role firebaseUid email").lean();
    const { clubUnionEventsFilter } = require("../utils/clubEvents");
    const mineFilter = (me && (await clubUnionEventsFilter({ user: me }))) || {
      $or: [{ createdBy: userId }, { clubId: userId }, { club: userId }],
    };

    const docs = await Event.find(mineFilter)
      // Eventos del propio club (ruta autenticada): sí incluye el secreto del QR.
      // Sin "+qrToken" el backfill de abajo regeneraría el token en cada carga.
      .select("+qrToken")
      .sort({ startAt: -1, date: -1, createdAt: -1 })
      .populate("createdBy", "username phoneNumber profilePicture displayName");

    // Backfill de qrToken para eventos antiguos que no lo tengan todavía.
    for (const doc of docs) {
      if (!doc.qrToken) {
        doc.qrToken = new mongoose.Types.ObjectId().toString();
        await doc.save();
      }
    }

    const events = docs.map((doc) => doc.toObject());

    // Resumen de la lista de cada evento que la tenga: UNA agregación para todos
    // (mismo criterio que las estadísticas de promotores: apuntados = entradas de
    // lista issued + checked_in; checkedIn = checked_in)
    const withList = events.filter((e) => e.guestList && e.guestList.enabled === true);
    const listCounts = new Map();
    if (withList.length) {
      const rows = await Ticket.aggregate([
        {
          $match: {
            eventId: { $in: withList.map((e) => String(e._id)) },
            channel: "list",
            status: { $in: ["issued", "checked_in"] },
          },
        },
        {
          $group: {
            _id: "$eventId",
            signedUp: { $sum: 1 },
            checkedIn: { $sum: { $cond: [{ $eq: ["$status", "checked_in"] }, 1, 0] } },
          },
        },
      ]);
      for (const r of rows) listCounts.set(String(r._id), r);
    }
    const guestListSummaryOf = (event) => {
      if (!(event.guestList && event.guestList.enabled === true)) return {};
      const c = listCounts.get(String(event._id));
      return { guestListSummary: { enabled: true, signedUp: c ? c.signedUp : 0, checkedIn: c ? c.checkedIn : 0 } };
    };

    const formattedEvents = events.map((event) => {
      const photos = approvedOnly(event.photos)
        .map((p) => toPhotoTileAbs(req, p, req.user?.id || null))
        .filter(Boolean);

      return {
        ...event,
        ...guestListSummaryOf(event), // solo eventos con lista: { enabled, signedUp, checkedIn }
        // ¿Puede editarlo y borrarlo? El MISMO permiso de siempre de PUT/PATCH/
        // DELETE /:id (createdBy === req.user.id). Informativo: no cambia permisos.
        canEdit: String((event.createdBy && event.createdBy._id) || event.createdBy || "") === String(req.user.id),
        imageUrl: absUrlFromUpload(req, event.image),
        ...accessInfo(event), // accessType + requiresTicket (la app no interpreta precios)
        ...ageInfo(event), // minAge (sin el campo = 18)
        ...eventAvailability(event), // soldOut + spotsLeft (sin consultas extra)
        ...publicGuestListField(event), // lista de promotores: solo la parte pública
        photos,
        createdBy: event.createdBy
          ? {
              ...sanitizePublicUser(event.createdBy), // username público, sin teléfono
              profilePictureUrl: absUrlFromUpload(req, event.createdBy.profilePicture),
            }
          : null,
        categories: Array.isArray(event.categories)
          ? event.categories
          : parseCategoriesMaybe(event.categories),
      };
    });

    return res.json(formattedEvents);
  } catch (error) {
    console.error("[GET /events/mine] Error al obtener eventos del club:", error);
    return res.status(500).json({
      message: "Error al obtener los eventos del club",
      error: error.message || String(error),
    });
  }
});

/* ------------------------------------------------------------------
   LISTAR EVENTOS (público)
------------------------------------------------------------------- */
router.get("/", optionalUserId, async (req, res) => {
  try {
    // Sin borradores ni eventos de cuentas suspendidas o con bloqueo (/events/mine sigue con los propios)
    const visible = await visibleEventsFilter(req);
    const events = await Event.find(visible).populate("createdBy", "username phoneNumber profilePicture displayName").lean();
    const viewerId = await resolveViewerId(req); // una sola consulta, para iAttend

    // Mismo objeto por evento que el resto de listados (formatEventCard)
    const formattedEvents = events.map((event) => formatEventCard(req, event, viewerId));

    res.json(formattedEvents);
  } catch (error) {
    console.error("Error al obtener los eventos:", error);
    res.status(500).json({ message: "Error al obtener los eventos", error });
  }
});

/**
 * Tarjeta pública de un evento: el objeto por evento de GET /api/events y
 * /search (que la usan), /home (nextPlan), /discover (tonight),
 * /users/:id/events y la página pública del promotor. Una sola definición. `event`: documento lean con
 * createdBy populado ("username phoneNumber profilePicture displayName").
 * Privacidad: SIN el array `attendees` (ids de los asistentes; ni la web
 * /p/[slug] ni la app lo leen); en su lugar attendeesCount e iAttend
 * (viewerId: _id de Mongo de quien consulta; la página pública no tiene
 * sesión -> iAttend false).
 */
function formatEventCard(req, event, viewerId = "") {
  const photos = approvedOnly(event.photos)
    .map((p) => toPhotoTileAbs(req, p, req.user?.id || null))
    .filter(Boolean);

  const { attendees, ...rest } = event; // eslint-disable-line no-unused-vars
  return {
    ...rest,
    ...attendanceInfo(event, viewerId), // attendeesCount + iAttend
    imageUrl: absUrlFromUpload(req, event.image),
    ...accessInfo(event), // accessType + requiresTicket (la app no interpreta precios)
    ...ageInfo(event), // minAge (sin el campo = 18)
    ...eventAvailability(event), // soldOut + spotsLeft (sin consultas extra)
    ...publicGuestListField(event), // lista de promotores: solo la parte pública
    photos,
    createdBy: event.createdBy
      ? {
          ...sanitizePublicUser(event.createdBy), // username público, sin teléfono
          profilePictureUrl: absUrlFromUpload(req, event.createdBy.profilePicture),
        }
      : null,
    categories: Array.isArray(event.categories)
      ? event.categories
      : parseCategoriesMaybe(event.categories),
  };
}

/* ------------------------------------------------------------------
   BUSCAR EVENTOS (público)
   GET /api/events/search?q=...
   ⚠️ IMPORTANTE: esta ruta debe ir ANTES que cualquier /:id
------------------------------------------------------------------- */
router.get("/search", optionalUserId, async (req, res) => {
  try {
    const qRaw = (req.query.q || req.query.query || req.query.search || "").toString();
    const q = qRaw.trim();

    if (!q) {
      return res.json([]);
    }

    // Escapar regex para evitar caracteres especiales.
    const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(escapeRegExp(q), "i");

    // Busca por campos comunes.
    // (Si quieres afinar luego: categorías, clubName/entityName, etc.)
    const filter = {
      ...(await visibleEventsFilter(req)), // sin borradores, suspendidos ni bloqueos
      $or: [
        { title: rx },
        { description: rx },
        { city: rx },
        { street: rx },
        { postalCode: rx },
        { categories: rx }, // categories suele ser array; Mongoose soporta regex sobre arrays de strings
      ],
    };

    const events = await Event.find(filter)
      .sort({ startAt: 1, date: 1, createdAt: -1 })
      .limit(40)
      .populate("createdBy", "username phoneNumber profilePicture displayName")
      .lean();
    const viewerId = await resolveViewerId(req); // una sola consulta, para iAttend

    const formattedEvents = events.map((event) => formatEventCard(req, event, viewerId));

    return res.json(formattedEvents);
  } catch (error) {
    console.error("[GET /events/search] Error al buscar eventos:", error);
    return res.status(500).json({
      message: "Error al buscar eventos",
      error: error.message || String(error),
    });
  }
});

/* ------------------------------------------------------------------
   MAPA — proyección mínima para pintar pines
   ⚠️  Debe quedar ANTES de /:id para que Express no lo interprete como id
------------------------------------------------------------------- */
router.get("/map", optionalUserId, async (req, res) => {
  try {
    const now = new Date();

    const geoFilter = { "location.coordinates": { $exists: true } };

    // Solo eventos publicados y no terminados
    const dateFilter = {
      isPublished: { $ne: false },
      $or: [
        { endAt: { $gte: now } },
        { startAt: { $gte: now } },
        { endAt: null, startAt: null },
      ],
    };

    // + sin eventos de cuentas suspendidas o con bloqueo con quien consulta
    let filter = { ...(await visibleEventsFilter(req)), ...geoFilter, ...dateFilter };

    // Bounding box opcional: ?swLat=&swLng=&neLat=&neLng=
    const { swLat, swLng, neLat, neLng } = req.query;
    if (swLat != null && swLng != null && neLat != null && neLng != null) {
      const sw = [parseFloat(swLng), parseFloat(swLat)];
      const ne = [parseFloat(neLng), parseFloat(neLat)];
      if (!sw.some(Number.isNaN) && !ne.some(Number.isNaN)) {
        filter.location = {
          $geoWithin: { $box: [sw, ne] },
        };
      }
    }

    const projection = {
      _id: 1,
      title: 1,
      image: 1,
      startAt: 1,
      date: 1,
      city: 1,
      street: 1,
      price: 1,
      currency: 1,
      location: 1,
      categories: 1,
      clubId: 1,
      attendees: 1, // solo para contar, no se devuelve
      accessType: 1,
      capacity: 1, // free_limited exige aforo: sin él, accessInfo no lo daría por válido
      // Disponibilidad (eventAvailability) y tipo de acceso: todo del propio evento
      ticketsSold: 1,
      ticketsReserved: 1,
      ticketTiers: 1,
      salesStart: 1, // availability: "aún no a la venta" / "venta terminada"
      salesEnd: 1,
      minAge: 1, // ageInfo
    };

    // Una sola consulta: el evento + el nombre del club (mismo criterio que
    // /my-tickets/full: Club por event.club; si no, el nombre público del
    // creador). De club y creador solo salen los campos del nombre; el
    // teléfono se usa únicamente para descartar nombres sacados de él.
    const events = await Event.aggregate([
      { $match: filter },
      { $project: { ...projection, club: 1, createdBy: 1 } },
      { $lookup: { from: Club.collection.name, localField: "club", foreignField: "_id", as: "_club" } },
      { $lookup: { from: User.collection.name, localField: "createdBy", foreignField: "_id", as: "_creator" } },
      {
        $addFields: {
          _clubName: { $arrayElemAt: ["$_club.name", 0] },
          _creator: {
            $let: {
              vars: { u: { $arrayElemAt: ["$_creator", 0] } },
              in: {
                $cond: [
                  { $ifNull: ["$$u._id", false] },
                  {
                    _id: "$$u._id",
                    username: "$$u.username",
                    entityName: "$$u.entityName",
                    entName: "$$u.entName",
                    displayName: "$$u.displayName",
                    phoneNumber: "$$u.phoneNumber",
                  },
                  null,
                ],
              },
            },
          },
        },
      },
      { $project: { _club: 0 } },
    ]);
    const clubNameOf = (e) =>
      (typeof e._clubName === "string" && e._clubName.trim()) ||
      (e._creator ? publicDisplayName(e._creator) : "") ||
      "";
    const viewerId = await resolveViewerId(req); // una sola consulta, para iAttend

    const result = events.map((e) => ({
      _id: e._id,
      title: e.title,
      image: e.image,
      imageUrl: absUrlFromUpload(req, e.image),
      startAt: e.startAt,
      date: e.date,
      city: e.city,
      street: e.street,
      price: e.price,
      currency: e.currency,
      location: e.location,
      categories: Array.isArray(e.categories)
        ? e.categories
        : parseCategoriesMaybe(e.categories),
      clubId: e.clubId,
      clubName: clubNameOf(e), // Club o, si no hay, nombre público del creador
      ...attendanceInfo(e, viewerId), // attendeesCount (como antes) + iAttend (false sin sesión)
      ...accessInfo(e),
      ...ageInfo(e), // minAge (sin el campo = 18)
      ...eventAvailability(e), // soldOut + spotsLeft (sin consultas extra)
    }));

    return res.json(result);
  } catch (err) {
    console.error("[GET /events/map] error:", err);
    return res
      .status(500)
      .json({ message: "Error obteniendo eventos del mapa", error: err.message });
  }
});

/* ------------------------------------------------------------------
   Asistentes de un evento (la app: "ver asistentes")
   - Requiere sesión (401 sin token). Mismo formato en las tres variantes
     (?full=1, /populated y sin nada): { attendees, total, hidden }. La app
     ya lee { attendees: [...] } en las tres (home_screen/event_detail_screen).
   - Solo los asistentes que quien consulta puede ver según
     canSee(viewer, asistente, 'attendances') (utils/privacy.js): perfil
     privado y visibilidad de asistencias de cada uno. Los demás no salen
     (ni como "priv_"): cuentan en hidden. total = asistentes con cuenta.
   - Las cuentas suspendidas y las bloqueadas (en cualquier dirección) no
     cuentan ni en total ni en hidden; quien consulta, siempre se ve.
   - Campos públicos de siempre (shapePublicUser): nunca teléfono ni email.
------------------------------------------------------------------- */
// Lo que lee shapePublicUser (igual que antes) + lo que necesita canSee
// entityName/entName: el nombre visible (displayName de shapePublicUser; antes salía el username)
const ATTENDEE_FIELDS =
  "username displayName entityName entName profilePicture phoneNumber role isPrivate attendancesVisibility privacySettings suspendedAt"; // role: un club siempre es público

async function attendeesHandler(req, res) {
  try {
    const id = req.params.id;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }

    const event = await Event.findById(id).select("_id attendees").lean();
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    const viewer = await resolveViewer(req);
    if (!viewer) return res.status(401).json({ error: "unauthenticated", message: "Usuario no autenticado" });

    const ids = Array.isArray(event.attendees) ? event.attendees : [];
    // followers: solo si incluye a quien consulta ($elemMatch), no el array entero
    const users = ids.length
      ? await User.find({ _id: { $in: ids } })
          .select(ATTENDEE_FIELDS)
          .select({ followers: { $elemMatch: { $eq: viewer._id } } })
          .lean()
      : [];
    const byId = new Map(users.map((u) => [String(u._id), u]));
    // Mismo orden que en el evento. Fuera del todo (ni en total ni en hidden):
    // cuentas borradas que siguen en el array, suspendidas y con bloqueo en
    // cualquier dirección (resolveViewer trae blockedUsers y blockedBy). Quien
    // consulta se ve siempre a sí mismo.
    const viewerId = String(viewer._id);
    const existing = ids
      .map((x) => byId.get(String(x)))
      .filter((u) => u && (String(u._id) === viewerId || (!u.suspendedAt && !isBlocked(viewer, u))));
    const visible = existing.filter((u) => canSee(viewer, u, "attendances"));

    return res.json({
      attendees: visible.map((u) => shapePublicUser(req, u)).filter(Boolean),
      total: existing.length,
      hidden: existing.length - visible.length,
    });
  } catch (err) {
    console.error("[GET /events/:id/attendees] error:", err);
    res.status(500).json({ error: "server_error", message: "Error obteniendo asistentes" });
  }
}

/* ------------------------------------------------------------------
   QR SCAN FLOW
   - El QR del evento abre la cámara dentro de la app
   - La app resuelve el token y sube la foto al evento correcto
------------------------------------------------------------------- */
/**
 * Escanear el QR del local = prueba de presencia. Registra el escaneo (QrScan),
 * hace avanzar las misiones scan_qr (solo en el primer escaneo de cada evento)
 * y devuelve la misión de foto activa del usuario.
 */
async function handleQrScanResolve(req, res, rawPayload, logTag) {
  try {
    const parsed = parseQrPayloadValue(rawPayload);

    if (!parsed || !parsed.qrToken) {
      return res.status(400).json({ error: "invalid_qr", message: "QR inválido" });
    }

    const query = { qrToken: parsed.qrToken };
    if (parsed.eventId && mongoose.isValidObjectId(parsed.eventId)) {
      query._id = parsed.eventId;
    }

    // +qrToken: buildQrResolveResponse lo usa para las URLs de subida
    const event = await Event.findOne(query).select("+qrToken").lean();
    if (!event) {
      return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado para este QR" });
    }

    // Sin el alta completa (ONBOARDING_ENFORCED=true) el escaneo se registra
    // como prueba de presencia, pero NO suma progreso de promociones.
    let promotionBlock = null;
    if (onboardingMode() !== "false") {
      const me = await onboardingSessionUser(req);
      promotionBlock = checkOnboarding(req, me, "self");
    }

    await recordQrScan(req, event, { promotionEligible: !promotionBlock });
    const clubId = promotionClubKeyForEvent(event);
    if (clubId && !promotionBlock) {
      // Recalcula desde los QrScan (eventos distintos): reescanear no suma, y si
      // una sincronización anterior falló, este escaneo la repara.
      await syncPromotionAfterQrScan({ userId: req.user.id, clubId, eventId: event._id });
    }

    const activePhotoMission = await resolveActivePhotoMissionForUser({
      userId: req.user.id,
      event,
    });

    const body = buildQrResolveResponse(req, event, activePhotoMission);
    // Solo si no ha contado: 'onboarding_required' | 'underage' (+ missingOnboarding)
    if (promotionBlock) {
      body.promotionSkipped = promotionBlock.error;
      if (promotionBlock.missingOnboarding) body.missingOnboarding = promotionBlock.missingOnboarding;
    }
    return res.json(body);
  } catch (e) {
    console.error(`[${logTag}] error:`, e);
    return res.status(500).json({ error: "server_error", message: "Error resolviendo QR" });
  }
}

router.post("/scan/resolve", anyAuth, ensureUserId, (req, res) =>
  handleQrScanResolve(
    req,
    res,
    req.body?.qrPayload || req.body?.payload || req.body?.qr || req.body?.token,
    "POST /events/scan/resolve"
  )
);

router.get("/scan/:token/resolve", anyAuth, ensureUserId, (req, res) =>
  handleQrScanResolve(req, res, req.params.token, "GET /events/scan/:token/resolve")
);

router.post("/scan/:token/photo", anyAuth, ensureUserId, requireOnboarding, photoUpload, async (req, res, next) => {
  try {
    const parsed = parseQrPayloadValue(req.params.token);

    if (!parsed || !parsed.qrToken) {
      return res.status(400).json({ error: "invalid_qr", message: "QR inválido" });
    }

    const query = { qrToken: parsed.qrToken };
    if (parsed.eventId && mongoose.isValidObjectId(parsed.eventId)) {
      query._id = parsed.eventId;
    }

    const event = await Event.findOne(query).select("_id").lean();
    if (!event) {
      return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado para este QR" });
    }

    req.params.id = String(event._id);
    req.viaQrScan = true; // la foto queda marcada como subida por el flujo del QR
    return postPhotosHandler(req, res, next);
  } catch (e) {
    console.error("[POST /events/scan/:token/photo] error:", e);
    return res.status(500).json({ error: "server_error", message: "Error subiendo foto desde QR" });
  }
});

/* =======================================================================
   ENTRADAS COMPRADAS (has-ticket)
   Compras guardadas en Order.userId = UID de Firebase. Casamos contra el uid
   de Firebase (y req.user.id por robustez). Compra válida = status 'paid'.
   ======================================================================= */

// GET /api/events/my-tickets -> { eventIds: [...] }
// El Home lo pide UNA vez y construye un Set (evita N peticiones, una por tarjeta).
// IMPORTANTE: debe quedar ANTES de `router.get("/:id", ...)`, si no Express
// interpretaría "my-tickets" como un :id.
router.get("/my-tickets", optionalUserId, async (req, res) => {
  try {
    const buyerIds = [req.firebaseUser?.uid, req.user?.id].filter(Boolean);
    if (buyerIds.length === 0) return res.json({ eventIds: [] });

    // Tiene entrada si la compró (Order pagada) O si se la han asignado (Ticket)
    const [orderEventIds, assignedEventIds] = await Promise.all([
      Order.distinct("eventId", { userId: { $in: buyerIds }, status: "paid" }),
      Ticket.distinct("eventId", { assignedToUserId: { $in: buyerIds }, status: { $nin: ["refunded", "cancelled"] } }),
    ]);

    const eventIds = [
      ...new Set([...(orderEventIds || []), ...(assignedEventIds || [])].map((x) => String(x)).filter(Boolean)),
    ];
    return res.json({ eventIds });
  } catch (err) {
    console.error("[GET /events/my-tickets] error:", err);
    return res.status(500).json({ eventIds: [] });
  }
});

/* ------------------------------------------------------------------
   MIS ENTRADAS (detalle completo para la app)
   GET /api/events/my-tickets/full
   ANTES de "/:id" para que Express no lo tome como un id.

   Busca por:
   - ownerUserId = uid de Firebase
   - ownerUserId = _id de Mongo
   - email del comprador, SOLO si Firebase lo da como verificado. User.email
     no sirve: /api/auth/update deja poner cualquiera sin verificar, y como el
     check-in valida por serial, devolver el serial a quien no es el dueño
     permitiría entrar con su entrada.

   Nunca devuelve tokenHash, token ni checkedInBy.
------------------------------------------------------------------- */

// Un evento se considera terminado en endAt; si no lo tiene, 12 h después de
// empezar (eventos nocturnos que no rellenan la hora de fin).
const EVENT_DEFAULT_DURATION_MS = 12 * 60 * 60 * 1000;

function eventTimes(ev) {
  const start = ev?.startAt || ev?.date || null;
  const startMs = start ? new Date(start).getTime() : null;
  let endMs = ev?.endAt ? new Date(ev.endAt).getTime() : null;
  if (endMs === null && startMs !== null) endMs = startMs + EVENT_DEFAULT_DURATION_MS;
  return {
    startMs: Number.isFinite(startMs) ? startMs : null,
    endMs: Number.isFinite(endMs) ? endMs : null,
  };
}

function escapeRegExpLiteral(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Identidad del usuario para decidir qué entradas son suyas.
 * Hay DOS criterios, a propósito separados (no mezclar ni duplicar en otro sitio):
 *  (b) PROPIEDAD = comprador: ticketOwnerFilter / isTicketOwner.
 *      Gobierna asignar y quitar la asignación.
 *  (a) VISIBILIDAD = comprador O destinatario asignado (assignedToUserId):
 *      ticketViewerFilter / canViewTicket. Gobierna /my-tickets/full y el QR.
 * ⚠️ Nunca uses (a) para asignar: el destinatario podría reasignar la entrada.
 * - ownerIds: uid de Firebase y _id de Mongo.
 * - verifiedEmail: SOLO el email que Firebase marca como verificado
 *   (User.email se puede cambiar sin verificar en /api/auth/update).
 */
function ticketOwnerFromRequest(req) {
  const ownerIds = [...new Set([req.firebaseUser?.uid, req.user?.id].filter(Boolean).map(String))];
  const email =
    req.firebaseUser?.emailVerified === true && typeof req.firebaseUser.email === "string"
      ? req.firebaseUser.email.trim().toLowerCase()
      : "";
  const verifiedEmail = email && !/@firebase\.local$/.test(email) ? email : "";
  return { ownerIds, verifiedEmail };
}

/** Filtro de Mongo con las entradas del usuario, o null si no hay identidad. */
function ticketOwnerFilter(owner) {
  const or = [];
  if (owner.ownerIds.length) or.push({ ownerUserId: { $in: owner.ownerIds } });
  if (owner.verifiedEmail) {
    or.push({ email: new RegExp(`^${escapeRegExpLiteral(owner.verifiedEmail)}$`, "i") });
  }
  return or.length ? { $or: or } : null;
}

/** Misma regla que ticketOwnerFilter, aplicada a un ticket ya cargado. (b) PROPIEDAD: solo el comprador. */
function isTicketOwner(ticket, owner) {
  if (!ticket) return false;
  if (ticket.ownerUserId && owner.ownerIds.includes(String(ticket.ownerUserId))) return true;
  if (
    owner.verifiedEmail &&
    typeof ticket.email === "string" &&
    ticket.email.toLowerCase() === owner.verifiedEmail // = regex ^email$ con flag i
  ) {
    return true;
  }
  return false;
}

/** ¿Es el usuario el destinatario asignado de la entrada? (uid de Firebase o _id de Mongo) */
function isTicketAssignee(ticket, owner) {
  return !!(ticket?.assignedToUserId && owner.ownerIds.includes(String(ticket.assignedToUserId)));
}

/**
 * (a) VISIBILIDAD: ¿puede ver la entrada y mostrar su QR? Comprador o destinatario.
 * ⚠️ NO usar para asignar/quitar la asignación: eso es isTicketOwner.
 */
function canViewTicket(ticket, owner) {
  return isTicketOwner(ticket, owner) || isTicketAssignee(ticket, owner);
}

/** Filtro de Mongo de (a): entradas compradas por el usuario + las que le han asignado. */
function ticketViewerFilter(owner) {
  const or = [...(ticketOwnerFilter(owner)?.$or || [])];
  if (owner.ownerIds.length) or.push({ assignedToUserId: { $in: owner.ownerIds } });
  return or.length ? { $or: or } : null;
}

/* ------------------------------------------------------------------
   ENTRADAS CON NOMBRE (asignación a un acompañante)
   El comprador NUNCA pierde la custodia: la asignación es una invitación
   (enlace con claimToken), no una cesión. La propiedad sigue siendo
   ticketOwnerFromRequest / isTicketOwner.
------------------------------------------------------------------- */
function newClaimToken() {
  return crypto.randomBytes(16).toString("base64url"); // 128 bits, corto para URL
}

function claimUrlFor(claimToken) {
  const base = (process.env.PUBLIC_WEB_URL || "https://nightvibe.life").replace(/\/+$/, "");
  return `${base}/t/${claimToken}`;
}

/**
 * Teléfono a formato internacional (+34...) si se puede; si no, lo que llegó.
 * Solo informativo: NO se usa para autenticar.
 */
function normalizePhoneLoose(raw) {
  const input = String(raw || "").trim().slice(0, 40);
  if (!input) return "";
  let s = input.replace(/[\s\-().]/g, "");
  if (s.startsWith("00")) s = `+${s.slice(2)}`;
  if (/^\+\d{8,15}$/.test(s)) return s;
  if (/^[6789]\d{8}$/.test(s)) return `+34${s}`;   // número español sin prefijo
  if (/^34[6789]\d{8}$/.test(s)) return `+${s}`;   // español con 34 pero sin "+"
  return input;
}

/**
 * Asignación para /my-tickets/full, SOLO para el comprador (role 'owner'), o null.
 * userId: destinatario de la app (asignación a usuario) o null (asignación por enlace).
 */
function assignmentView(t) {
  if (!t.claimToken && !t.assignedAt && !t.assignedToUserId) return null;
  return {
    // Asignación a un usuario de la app: su username (guardado al asignar) puede
    // ser uno antiguo sacado del teléfono -> nombre público. Por enlace: el
    // nombre que escribió el propio comprador.
    name: t.assignedToUserId ? publicStoredName(t.assignedToName, t.assignedToUserId) || "" : t.assignedToName || "",
    phone: t.assignedToPhone || "",
    userId: t.assignedToUserId || null,
    assignedAt: t.assignedAt || null,
    claimToken: t.claimToken || null,
    claimUrl: t.claimToken ? claimUrlFor(t.claimToken) : null,
    claimedAt: t.claimedAt || null,
  };
}

/**
 * Busca al destinatario de una asignación por _id de Mongo o uid de Firebase
 * (nunca por teléfono, email ni username).
 */
async function findAssignableUser(userId) {
  const key = typeof userId === "string" ? userId.trim() : "";
  if (!key) return null;
  const filter = /^[a-fA-F0-9]{24}$/.test(key) ? { _id: key } : { firebaseUid: key };
  return User.findOne(filter).select("_id username role firebaseUid phoneNumber").lean();
}

/**
 * Notificación (bandeja + push) al destinatario de una entrada asignada.
 * Mismo patrón que socialController: documento Notification y luego push.
 * Nunca lanza: un fallo aquí no debe deshacer la asignación.
 */
async function notifyTicketAssigned({ req, ticket, recipient }) {
  try {
    const buyerId = String(req.user?.id || "");
    const [buyer, ev] = await Promise.all([
      mongoose.isValidObjectId(buyerId) ? User.findById(buyerId).select("username phoneNumber").lean() : null,
      mongoose.isValidObjectId(String(ticket.eventId))
        ? Event.findById(ticket.eventId).select("_id title image").lean()
        : null,
    ]);
    // Texto en el idioma de quien la recibe (sin idioma = es)
    const text = notificationText(await languageForUser(recipient._id), "ticket_assigned", {
      buyerName: buyer ? publicUsername(buyer) : null,
      eventTitle: ev?.title,
    });

    const notification = await Notification.findOneAndUpdate(
      { user: recipient._id, type: "ticket_assigned", ticketId: ticket._id },
      {
        $set: {
          title: text.title,
          body: text.body,
          // Mismo criterio que `event:<id>/photos`: entidad + pestaña
          routeTarget: `profile:${recipient._id}/tickets`,
          previewImage: ev ? absUrlFromUpload(req, ev.image) : null,
          actor: buyer?._id || null,
          event: ev?._id || null,
          read: false,
          readAt: null,
          pushSent: false,
          meta: { ...text.meta, givenByUsername: buyer ? publicUsername(buyer) : "" },
        },
        $setOnInsert: { user: recipient._id, type: "ticket_assigned", ticketId: ticket._id },
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    if (notification?._id) {
      await sendPushNotificationToUser(recipient._id, notification);
    }
  } catch (e) {
    console.warn("[notifications] notifyTicketAssigned failed:", e?.message || e);
  }
}

/**
 * Carga el ticket de :ticketId comprobando que es del usuario y que no está usado.
 * Devuelve { ticket } o { status, body } con el error a responder.
 */
async function loadOwnTicketForAssignment(req, logTag) {
  const { ticketId } = req.params;
  if (!mongoose.isValidObjectId(ticketId)) {
    return { status: 400, body: { error: "invalid_id", message: "ID de entrada inválido" } };
  }

  const ticket = await Ticket.findById(ticketId)
    .select("_id eventId status ownerUserId email claimToken assignedToUserId channel ticketTypeId")
    .lean();
  if (!ticket) {
    return { status: 404, body: { error: "not_found", message: "Entrada no encontrada" } };
  }

  // ⚠️ (b) PROPIEDAD: solo el COMPRADOR asigna o quita la asignación. NO canViewTicket:
  // el destinatario puede ver la entrada, pero no reasignarla.
  if (!isTicketOwner(ticket, ticketOwnerFromRequest(req))) {
    console.warn(`[${logTag}] acceso denegado`, {
      ticketId: String(ticket._id),
      userId: req.user?.id || null,
    });
    return { status: 403, body: { error: "forbidden", message: "Esta entrada no es tuya" } };
  }

  if (ticket.status === "checked_in") {
    return { status: 409, body: { error: "already_used", message: "Esta entrada ya se ha usado" } };
  }

  return { ticket };
}

/**
 * Precio unitario (EUR) de una entrada, por orden de preferencia:
 * 1) priceEUR del tier del evento, 2) unitAmount (céntimos) del item de la orden
 * con ese ticketTypeId, 3) amountEUR / qty de la orden. Si nada aplica, null.
 */
function ticketUnitPriceEUR(ticket, tier, order) {
  const tierPrice = Number(tier?.priceEUR);
  if (tier && tier.priceEUR != null && Number.isFinite(tierPrice)) return tierPrice;

  if (ticket.ticketTypeId && Array.isArray(order?.items)) {
    const item = order.items.find((it) => it?.ticketTypeId === ticket.ticketTypeId);
    const cents = Number(item?.unitAmount);
    if (item && item.unitAmount != null && Number.isFinite(cents)) return cents / 100;
  }

  const total = Number(order?.amountEUR);
  const qty = Number(order?.qty);
  if (order?.amountEUR != null && Number.isFinite(total) && Number.isFinite(qty) && qty > 0) {
    return Math.round((total / qty) * 100) / 100;
  }

  return null;
}

router.get("/my-tickets/full", anyAuth, ensureUserId, async (req, res) => {
  try {
    // (a) VISIBILIDAD: las que compré + las que me han asignado
    const owner = ticketOwnerFromRequest(req);
    const viewerFilter = ticketViewerFilter(owner);
    if (!viewerFilter) return res.json([]);

    // ownerUserId/email solo para decidir el papel (isTicketOwner); NO se devuelven.
    // Las reservas gratuitas canceladas no se listan (la plaza ya se devolvió).
    const tickets = await Ticket.find({ $and: [viewerFilter, { status: { $ne: "cancelled" } }] })
      .select(
        "_id eventId orderId serial status issuedAt checkedInAt ticketTypeId ownerUserId email " +
          "assignedToName assignedToPhone assignedToUserId assignedAt claimToken claimedAt " +
          "channel promoterCode"
      )
      .lean();
    if (!tickets.length) return res.json([]);

    // Papel de cada entrada: 'owner' (la compré yo) o 'assigned' (me la han dado)
    const roleById = new Map(
      tickets.map((t) => [String(t._id), isTicketOwner(t, owner) ? "owner" : "assigned"])
    );

    // Quién me dio las asignadas: username del comprador (ownerUserId = uid de Firebase o _id)
    const giverKeys = [
      ...new Set(
        tickets
          .filter((t) => roleById.get(String(t._id)) === "assigned" && t.ownerUserId)
          .map((t) => String(t.ownerUserId))
      ),
    ];
    const givers = giverKeys.length
      ? await User.find({
          $or: [
            { _id: { $in: giverKeys.filter((k) => /^[a-fA-F0-9]{24}$/.test(k)) } },
            { firebaseUid: { $in: giverKeys } },
          ],
        })
          .select("_id firebaseUid username phoneNumber")
          .lean()
      : [];
    const giverNameByKey = new Map();
    for (const g of givers) {
      const name = publicUsername(g);
      giverNameByKey.set(String(g._id), name);
      if (g.firebaseUid) giverNameByKey.set(String(g.firebaseUid), name);
    }

    // --- Carga en bloque: eventos, órdenes y clubs ---
    const eventIds = [...new Set(tickets.map((t) => String(t.eventId)).filter(mongoose.isValidObjectId))];
    const orderIds = [...new Set(tickets.map((t) => t.orderId && String(t.orderId)).filter(Boolean))];

    const [events, orders] = await Promise.all([
      Event.find({ _id: { $in: eventIds } })
        // accessType/price/capacity: para accessInfo (tipo de acceso del evento)
        // minAge/containsAlcohol: edad del evento y tramo con alcohol (M1)
        .select("_id title image startAt endAt date city street ticketTiers.tierId ticketTiers.name ticketTiers.priceEUR ticketTiers.containsAlcohol club createdBy accessType price capacity minAge guestList.entryUntil")
        .lean(),
      Order.find({ _id: { $in: orderIds } })
        .select("_id amountEUR currency qty tierName items.ticketTypeId items.unitAmount freeReservation status")
        .lean(),
    ]);
    const eventById = new Map(events.map((e) => [String(e._id), e]));
    const orderById = new Map(orders.map((o) => [String(o._id), o]));

    // Nombre del club: Club por event.club; si no, el User propietario (entityName...)
    const clubRefIds = [...new Set(events.map((e) => e.club && String(e.club)).filter(Boolean))];
    const ownerRefIds = [...new Set(events.map((e) => e.createdBy && String(e.createdBy)).filter(Boolean))];
    const [clubs, owners] = await Promise.all([
      clubRefIds.length ? Club.find({ _id: { $in: clubRefIds } }).select("_id name").lean() : [],
      ownerRefIds.length
        ? User.find({ _id: { $in: ownerRefIds } }).select("_id entityName entName displayName username phoneNumber").lean()
        : [],
    ]);
    const clubNameById = new Map(clubs.map((c) => [String(c._id), c.name]));
    const ownerNameById = new Map(
      owners.map((u) => [String(u._id), publicDisplayName(u)])
    );

    const now = Date.now();

    const rows = tickets.map((t) => {
      const ev = eventById.get(String(t.eventId)) || null;
      const ord = t.orderId ? orderById.get(String(t.orderId)) : null;
      const { startMs, endMs } = eventTimes(ev);
      const ended = endMs !== null && endMs < now;

      const tier = t.ticketTypeId
        ? (ev?.ticketTiers || []).find((x) => x.tierId === t.ticketTypeId)
        : null;

      let state;
      if (t.status === "refunded") state = "reembolsada";
      else if (t.status === "checked_in") state = "usada";
      else if (ended) state = "pasada";
      else state = "activa";

      const clubName =
        (ev?.club && clubNameById.get(String(ev.club))) ||
        (ev?.createdBy && ownerNameById.get(String(ev.createdBy))) ||
        "";

      const role = roleById.get(String(t._id));
      const isOwnerRole = role === "owner";

      return {
        _sortStart: startMs,
        _upcoming: !ended,
        ticketId: String(t._id),
        // Solo para el comprador: para reenviar el email (POST /my-tickets/:orderId/resend-email)
        orderId: isOwnerRole && t.orderId ? String(t.orderId) : null,
        role, // 'owner' = la compré yo | 'assigned' = me la han dado
        givenBy: isOwnerRole
          ? null
          : { username: (t.ownerUserId && giverNameByKey.get(String(t.ownerUserId))) || "" },
        serial: t.serial,
        status: t.status,
        state,
        issuedAt: t.issuedAt || null,
        checkedInAt: t.checkedInAt || null,
        ticketTypeId: t.ticketTypeId || null,
        tierName: tier?.name || ord?.tierName || null,
        // Edad (M1): mínima del evento (sin el campo = 18; null sin evento) y
        // si el tramo de esta entrada lleva alcohol (exige 18)
        minAge: ev ? eventAge.eventMinAge(ev) : null,
        containsAlcohol: eventAge.tierHasAlcohol(tier),
        event: ev
          ? {
              _id: String(ev._id),
              title: ev.title || "",
              imageUrl: absUrlFromUpload(req, ev.image),
              startAt: ev.startAt || ev.date || null,
              city: ev.city || "",
              street: ev.street || "",
              ...accessInfo(ev), // accessType + requiresTicket
            }
          : null,
        // Reserva gratuita (POST /:id/reserve). Mejor señal que event.accessType
        // para el botón: el tipo del evento podría cambiar después de reservar.
        freeReservation: !!ord?.freeReservation,
        // "Cancelar reserva": solo quien reservó, mientras la reserva siga activa
        // y la entrada no se haya usado en la puerta (DELETE /:id/reserve).
        canCancelReservation:
          isOwnerRole && !!ord?.freeReservation && ord.status === "paid" && t.status === "issued",
        // Lista de promotores. Las de lista nunca son freeReservation, así que
        // canCancelReservation es false: la baja es DELETE /:id/guest-list.
        channel: t.channel === "list" ? "list" : "general",
        promoterCode: t.promoterCode || null,
        // Hora límite de entrada con lista: solo en entradas de lista y si está puesta
        ...(t.channel === "list" && ev?.guestList?.entryUntil ? { entryUntil: ev.guestList.entryUntil } : {}),
        // Plaza de lista PAGADA: no hay baja desde la app (solo reembolso del club)
        canLeaveList:
          isOwnerRole && t.channel === "list" && t.status === "issued" && (startMs === null || startMs > now) &&
          !(Number(ord?.amountEUR) > 0),
        // Campo NUEVO: hoy la app decide el botón "Asignar a alguien" con
        // freeReservation; canAssign añade además las plazas de lista (personales).
        canAssign:
          isOwnerRole && state === "activa" && !assignmentView(t) && !ord?.freeReservation && t.channel !== "list",
        club: clubName ? { name: clubName } : null,
        // amountEUR es el total de la orden (qty entradas), sin la comisión.
        // unitAmountEUR es el precio de ESTA entrada.
        // Solo para el comprador: lo que pagó no es asunto del destinatario.
        order: ord && isOwnerRole
          ? {
              amountEUR: ord.amountEUR ?? null,
              unitAmountEUR: ticketUnitPriceEUR(t, tier, ord),
              currency: ord.currency || "eur",
              qty: ord.qty || 1,
            }
          : null,
        // Asignación (claimToken/claimUrl incluidos) SOLO para el comprador
        assignment: isOwnerRole ? assignmentView(t) : null,
      };
    });

    // Futuras primero (la más próxima arriba); luego pasadas (la más reciente arriba).
    // Sin fecha: al final de su grupo.
    rows.sort((a, b) => {
      if (a._upcoming !== b._upcoming) return a._upcoming ? -1 : 1;
      const as = a._sortStart, bs = b._sortStart;
      if (as === null && bs === null) return 0;
      if (as === null) return 1;
      if (bs === null) return -1;
      return a._upcoming ? as - bs : bs - as;
    });

    return res.json(rows.map(({ _sortStart, _upcoming, ...rest }) => rest));
  } catch (err) {
    console.error("[GET /events/my-tickets/full] error:", err);
    return res.status(500).json({ error: "server_error", message: "Error obteniendo tus entradas" });
  }
});

/* ------------------------------------------------------------------
   REENVIAR EL EMAIL DE LAS ENTRADAS (la app: "No me ha llegado el email")
   POST /api/events/my-tickets/:orderId/resend-email
   - Solo el COMPRADOR (orden suya, o entradas suyas por isTicketOwner; el
     destinatario de una entrada asignada no). Si no, 404 (no se revela si existe).
   - Siempre al email de la orden (nunca a otro: el QR es la entrada).
   - Sin volver a emitir: las entradas válidas de la orden, QR por serial.
   - Límites: 5 por hora y usuario, y 1 por orden cada 60 s.
   -> 200 { ok, sentTo (enmascarado), tickets } | 404 order_not_found |
      409 order_not_paid | 400 no_email | 404 no_tickets | 429 | 502 email_failed
------------------------------------------------------------------- */
const RESEND_EMAIL_COOLDOWN_MS = 60 * 1000;
const resendEmailLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `u:${req.user.id}`,
  handler: (_req, res) =>
    res.status(429).json({ ok: false, reason: "rate_limited", message: "Demasiados reenvíos, inténtalo más tarde" }),
});

/** "ra****@gmail.com": la persona reconoce su email sin enseñarlo entero. */
function maskEmail(email) {
  const [user, domain] = String(email || "").split("@");
  if (!user || !domain) return "";
  const keep = user.length <= 2 ? 1 : 2;
  return `${user.slice(0, keep)}${"*".repeat(Math.max(1, user.length - keep))}@${domain}`;
}

router.post("/my-tickets/:orderId/resend-email", anyAuth, ensureUserId, resendEmailLimiter, async (req, res) => {
  try {
    const { orderId } = req.params;
    const notFound = () => res.status(404).json({ error: "order_not_found", ok: false, reason: "order_not_found", message: "Pedido no encontrado" });
    if (!mongoose.isValidObjectId(orderId)) return notFound();

    const order = await Order.findById(orderId);
    if (!order) return notFound();

    // Comprador: la orden es suya o alguna entrada de la orden es suya (comprador, no asignada)
    const owner = ticketOwnerFromRequest(req);
    let isBuyer = !!order.userId && owner.ownerIds.includes(String(order.userId));
    if (!isBuyer) {
      const tks = await Ticket.find({ orderId: order._id }).select("ownerUserId email").lean();
      isBuyer = tks.some((t) => isTicketOwner(t, owner));
    }
    if (!isBuyer) return notFound();

    if (order.status !== "paid") {
      return res.status(409).json({ error: "order_not_paid", ok: false, reason: "order_not_paid", message: "Este pedido no tiene entradas válidas" });
    }
    const toEmail = typeof order.email === "string" ? order.email.trim() : "";
    if (!toEmail) return res.status(400).json({ error: "no_email", ok: false, reason: "no_email", message: "El pedido no tiene email" });

    // 1 por orden cada 60 s (reclamado de forma atómica: dos toques a la vez = un email)
    const since = new Date(Date.now() - RESEND_EMAIL_COOLDOWN_MS);
    const claimed = await Order.findOneAndUpdate(
      { _id: order._id, $or: [{ emailResentAt: null }, { emailResentAt: { $lte: since } }] },
      { $set: { emailResentAt: new Date() }, $inc: { emailResendCount: 1 } },
      { new: true }
    );
    if (!claimed) {
      return res.status(429).json({ error: "rate_limited", ok: false, reason: "rate_limited", message: "Espera un minuto antes de volver a pedirlo" });
    }

    const { resendOrderTicketsEmail } = require("../utils/ticketEmailRetry");
    const r = await resendOrderTicketsEmail(claimed, { logTag: "resend-email" });
    if (r.error === "no_tickets") {
      return res.status(404).json({ error: "no_tickets", ok: false, reason: "no_tickets", message: "El pedido no tiene entradas válidas" });
    }
    if (!r.sent) {
      return res.status(502).json({ error: "email_failed", ok: false, reason: "email_failed", message: "No se pudo enviar el email. Inténtalo más tarde" });
    }
    return res.json({ ok: true, sentTo: maskEmail(toEmail), tickets: r.tickets });
  } catch (err) {
    console.error("[POST /events/my-tickets/:orderId/resend-email] error:", err?.message || err);
    return res.status(500).json({ error: "server_error", ok: false, reason: "server_error", message: "Error reenviando el email" });
  }
});

/* ------------------------------------------------------------------
   QR DE UNA ENTRADA (solo su dueño)
   GET /api/events/my-tickets/:ticketId/qr -> { serial, qrPayload }
   ANTES de "/:id". qrPayload = JSON.stringify({ serial, token: makeToken(serial) }),
   el mismo formato que el QR del email; la app pinta la imagen en el cliente.
------------------------------------------------------------------- */
router.get("/my-tickets/:ticketId/qr", anyAuth, ensureUserId, async (req, res) => {
  try {
    // El QR da acceso al evento: que nadie lo guarde en caché.
    res.set("Cache-Control", "no-store");

    const { ticketId } = req.params;
    if (!mongoose.isValidObjectId(ticketId)) {
      return res.status(400).json({ error: "invalid_ticket_id", message: "ID de entrada inválido" });
    }

    const ticket = await Ticket.findById(ticketId)
      .select("_id serial status ownerUserId email assignedToUserId")
      .lean();
    if (!ticket) return res.status(404).json({ error: "ticket_not_found", message: "Entrada no encontrada" });

    // ⚠️ (a) VISIBILIDAD: comprador o destinatario asignado, como /my-tickets/full.
    if (!canViewTicket(ticket, ticketOwnerFromRequest(req))) {
      console.warn("[GET /events/my-tickets/:ticketId/qr] acceso denegado", {
        ticketId: String(ticket._id),
        userId: req.user?.id || null,
      });
      return res.status(403).json({ error: "not_ticket_owner", message: "Esta entrada no es tuya" });
    }

    if (ticket.status === "refunded") {
      return res.status(403).json({ reason: "refunded", message: "Esta entrada está reembolsada" });
    }
    if (ticket.status === "cancelled") {
      return res.status(403).json({ reason: "cancelled", message: "Esta reserva está cancelada" });
    }

    if (!ticket.serial) {
      return res.status(409).json({ error: "ticket_without_serial", message: "La entrada no tiene serial" });
    }

    const serial = ticket.serial;
    const qrPayload = JSON.stringify({ serial, token: makeToken(serial) });
    return res.json({ serial, qrPayload });
  } catch (err) {
    console.error("[GET /events/my-tickets/:ticketId/qr] error:", err);
    return res.status(500).json({ error: "server_error", message: "Error generando el QR" });
  }
});

/** Respuesta 409 coherente cuando el update atómico no encuentra la entrada en 'issued'. */
async function assignmentConflict(res, ticketId) {
  const fresh = await Ticket.findById(ticketId).select("status").lean();
  if (fresh?.status === "checked_in") {
    return res.status(409).json({ error: "already_used", message: "Esta entrada ya se ha usado" });
  }
  if (fresh?.status === "refunded") {
    return res.status(409).json({ error: "refunded", message: "Esta entrada está reembolsada" });
  }
  if (fresh?.status === "cancelled") {
    return res.status(409).json({ error: "cancelled", message: "Esta reserva está cancelada" });
  }
  return res.status(409).json({ error: "conflict", message: "La entrada ha cambiado, inténtalo de nuevo" });
}

/** Evento (campos de edad) y tramo de una entrada, para comprobar la edad de quien la recibe. */
async function ticketAgeContext(ticket) {
  if (!ticket || !mongoose.isValidObjectId(String(ticket.eventId || ""))) return { event: null, tier: null };
  const event = await Event.findById(ticket.eventId).select(EVENT_AGE_FIELDS).lean();
  return { event, tier: eventAge.findTier(event, ticket.ticketTypeId) };
}

/**
 * Asignación a un USUARIO de la app ({ userId }). Sin enlace: el destinatario la
 * ve en su perfil. Sustituye cualquier asignación previa (enlace o usuario):
 * el claimToken anterior deja de valer.
 */
async function assignToAppUser(req, res, ticket) {
  const recipient = await findAssignableUser(req.body.userId);
  if (!recipient) {
    return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
  }
  if (recipient.role === "club") {
    return res.status(400).json({ error: "cannot_assign_to_club", message: "No se puede asignar una entrada a un club" });
  }
  const owner = ticketOwnerFromRequest(req);
  if (
    owner.ownerIds.includes(String(recipient._id)) ||
    (recipient.firebaseUid && owner.ownerIds.includes(String(recipient.firebaseUid)))
  ) {
    return res.status(400).json({ error: "cannot_assign_to_self", message: "Esta entrada ya es tuya" });
  }

  const recipientId = String(recipient._id);

  // Solo a quien sigues (como el selector /api/users/me/assignable): evita mandar
  // notificaciones push a desconocidos cambiando de destinatario.
  const buyer = mongoose.isValidObjectId(String(req.user?.id || ""))
    ? await User.findById(req.user.id).select("following").lean()
    : null;
  const follows = (buyer?.following || []).some((f) => String(f) === recipientId);
  if (!follows) {
    return res.status(403).json({ error: "not_following", message: "Solo puedes asignar entradas a gente que sigues" });
  }

  // El destinatario también necesita el alta completa y la edad mínima de
  // registro (ONBOARDING_ENFORCED; en log solo se registra). Sin detalles de
  // qué le falta: es otra persona.
  if (onboardingMode() !== "false") {
    const recipientFull = await onboardingUserById(recipientId);
    const block = checkOnboarding(req, recipientFull, "recipient");
    if (block) {
      return block.error === "underage"
        ? res.status(409).json({ error: "recipient_underage", message: "Esta persona no puede recibir entradas" })
        : res.status(409).json({ error: "recipient_onboarding_required", message: "Esta persona aún no ha completado su registro en la app" });
    }
    // Edad del destinatario para ESTE evento (y el tramo, si lleva alcohol), en
    // la fecha del evento (M1). Sin decir su edad: solo la mínima del evento.
    const ctx = await ticketAgeContext(ticket);
    const ageBlock = ctx.event
      ? enforceAge(req, recipientFull, eventAge.ageCheck(recipientFull, ctx.event, ctx.tier), "recipient")
      : null;
    if (ageBlock) {
      return res.status(409).json({
        error: "recipient_age_restricted",
        minAge: ageBlock.minAge,
        message: "Esta persona no tiene la edad mínima para esta entrada",
      });
    }
  }
  const updated = await Ticket.findOneAndUpdate(
    { _id: ticket._id, status: "issued" },
    {
      $set: {
        assignedToUserId: recipientId,
        assignedToName: publicUsername(recipient),
        assignedToPhone: "",
        assignedAt: new Date(),
        // Sin enlace: si había uno (asignación por enlace), deja de valer
        claimToken: null,
        claimedAt: null,
        claimedByUserId: null,
      },
    },
    { new: true }
  )
    .select("_id eventId assignedToUserId assignedToName")
    .lean();

  if (!updated) return assignmentConflict(res, ticket._id);

  // Solo se avisa si cambia el destinatario (no en cada reintento)
  if (String(ticket.assignedToUserId || "") !== recipientId) {
    await notifyTicketAssigned({ req, ticket: updated, recipient });
  }

  return res.json({
    ok: true,
    assignedToUserId: updated.assignedToUserId,
    assignedToName: updated.assignedToName,
  });
}

/* ------------------------------------------------------------------
   ASIGNAR UNA ENTRADA (solo su COMPRADOR: isTicketOwner)
   POST /api/events/my-tickets/:ticketId/assign
     { userId }      -> a un usuario de la app: { ok, assignedToUserId, assignedToName }
     { name, phone } -> por enlace: { ok, claimToken, claimUrl, assignedToName }
   ANTES de "/:id". Por enlace: si ya había claimToken se CONSERVA (el enlace ya
   compartido sigue valiendo tras cambiar el nombre).
------------------------------------------------------------------- */
// 20 asignaciones por hora y usuario (va DESPUÉS de ensureUserId: cuenta por req.user.id)
const assignLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `u:${req.user.id}`,
  handler: (_req, res) =>
    res.status(429).json({ error: "rate_limited", message: "Demasiadas asignaciones, inténtalo más tarde" }),
});

// Quien da la entrada necesita el alta (ONBOARDING_ENFORCED). Quitar la asignación (DELETE) no.
router.post("/my-tickets/:ticketId/assign", anyAuth, ensureUserId, requireOnboarding, assignLimiter, async (req, res) => {
  try {
    const loaded = await loadOwnTicketForAssignment(req, "POST /events/my-tickets/:ticketId/assign");
    if (!loaded.ticket) return res.status(loaded.status).json(loaded.body);
    const { ticket } = loaded;
    if (ticket.channel === "list") {
      return res.status(400).json({ error: "guest_list_not_transferable", message: "Las plazas de lista son personales" });
    }

    if (ticket.status === "refunded") {
      return res.status(409).json({ error: "refunded", message: "Esta entrada está reembolsada" });
    }
    if (ticket.status === "cancelled") {
      return res.status(409).json({ error: "cancelled", message: "Esta reserva está cancelada" });
    }

    const body = req.body || {};
    if (body.userId !== undefined && body.userId !== null) {
      return await assignToAppUser(req, res, ticket);
    }

    const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ") : "";
    if (!name) {
      return res.status(400).json({ error: "missing_name", message: "Falta el nombre" });
    }
    if (name.length > 80) {
      return res.status(400).json({ error: "name_too_long", message: "El nombre es demasiado largo" });
    }
    const phone = typeof body.phone === "string" ? normalizePhoneLoose(body.phone) : "";

    const claimToken = ticket.claimToken || newClaimToken();

    // Atómico: solo si sigue sin usar y nadie ha cambiado el claimToken entretanto
    // (dos asignaciones a la vez no deben generar dos enlaces distintos).
    const updated = await Ticket.findOneAndUpdate(
      { _id: ticket._id, status: "issued", claimToken: ticket.claimToken || null },
      {
        $set: {
          assignedToName: name,
          assignedToPhone: phone,
          assignedAt: new Date(),
          claimToken,
          // Por enlace sustituye a una asignación previa a un usuario de la app
          assignedToUserId: null,
        },
      },
      { new: true }
    )
      .select("claimToken assignedToName")
      .lean();

    if (!updated) return assignmentConflict(res, ticket._id);

    return res.json({
      ok: true,
      claimToken: updated.claimToken,
      claimUrl: claimUrlFor(updated.claimToken),
      assignedToName: updated.assignedToName,
    });
  } catch (err) {
    console.error("[POST /events/my-tickets/:ticketId/assign] error:", err);
    return res.status(500).json({ error: "server_error", message: "Error asignando la entrada" });
  }
});

/* ------------------------------------------------------------------
   QUITAR LA ASIGNACIÓN (solo su dueño)
   DELETE /api/events/my-tickets/:ticketId/assign -> { ok }
   Borra el claimToken: el enlace antiguo deja de valer.
------------------------------------------------------------------- */
router.delete("/my-tickets/:ticketId/assign", anyAuth, ensureUserId, async (req, res) => {
  try {
    const loaded = await loadOwnTicketForAssignment(req, "DELETE /events/my-tickets/:ticketId/assign");
    if (!loaded.ticket) return res.status(loaded.status).json(loaded.body);

    // Atómico: no se toca una entrada que se haya usado entretanto.
    const result = await Ticket.updateOne(
      { _id: loaded.ticket._id, status: { $ne: "checked_in" } },
      {
        $set: {
          assignedToName: "",
          assignedToPhone: "",
          assignedToUserId: null,
          assignedAt: null,
          claimToken: null,
          // El enlace nuevo (si se reasigna) aún no lo ha abierto nadie
          claimedAt: null,
          claimedByUserId: null,
        },
      }
    );

    if (!(result.n ?? result.matchedCount)) {
      return res.status(409).json({ error: "already_used", message: "Esta entrada ya se ha usado" });
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error("[DELETE /events/my-tickets/:ticketId/assign] error:", err);
    return res.status(500).json({ error: "server_error", message: "Error quitando la asignación" });
  }
});

/* ------------------------------------------------------------------
   ENLACE DEL ACOMPAÑANTE (PÚBLICO, sin autenticación)
   GET /api/tickets/claim/:claimToken  — montado en index.js como
   app.use("/api/tickets", eventRoutes.ticketClaimRouter).
   ⚠️ Solo lo imprescindible para enseñar la entrada: nada del comprador,
   de la orden ni ids internos.
------------------------------------------------------------------- */
const ticketClaimRouter = express.Router();

const claimLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minuto
  max: 60,             // 60 peticiones por IP/min
  standardHeaders: true,
  legacyHeaders: false,
  handler: (_req, res) => res.status(429).json({ ok: false, reason: "rate_limited" }),
});

/** ¿Es quien abre el enlace el dueño de la entrada? ownerUserId es el _id de Mongo o el uid de Firebase. */
async function isClaimTicketOwner(req, ticket, me) {
  const owner = String(ticket.ownerUserId || "");
  if (!owner) return false;
  if (owner === String(me._id)) return true;
  if (req.firebaseUser && req.firebaseUser.uid && owner === String(req.firebaseUser.uid)) return true;
  if (mongoose.isValidObjectId(owner)) return false;
  const u = await User.findById(me._id).select("firebaseUid").lean();
  return !!(u && u.firebaseUid && String(u.firebaseUid) === owner);
}

/**
 * Quién abre el enlace (ONBOARDING_ENFORCED):
 *  - false: como siempre, sin sesión.
 *  - log:   sin sesión o sin el alta, deja pasar y lo registra.
 *  - true:  hace falta sesión en la app (401 { reason: 'login_required' }) y el
 *           alta completa con la edad mínima de registro (403 onboarding_required
 *           / underage) y la edad mínima del evento / tramo (403
 *           event_age_restricted / tier_age_restricted, M1). El primero que la abre queda guardado en
 *           claimedByUserId y, desde entonces, el enlace solo enseña el QR a esa
 *           persona y al dueño de la entrada (ownerUserId); cualquier otro recibe
 *           el mismo 404 que un enlace no válido. El dueño al abrirla no la
 *           reclama (si no, al comprobar su propio enlace dejaría fuera al amigo).
 * En log se guarda igual el primero, pero a los demás solo se les registra
 * (claim_not_claimer) y se les deja pasar.
 * -> { block: null } | { notFound: true } | { block: { status, body } }
 */
async function claimGate(req, ticket) {
  const mode = onboardingMode();
  if (mode === "false") return { block: null };

  let me = await onboardingSessionUser(req);
  if (!me && req.firebaseUser && req.firebaseUser.uid) {
    // Sesión de Firebase válida sin cuenta todavía: se crea (alias, alta pendiente)
    const created = await User.findOrCreateSpectator(req.firebaseUser.uid, req.firebaseUser.phone_number || null);
    me = created.toObject();
  }
  if (!me) {
    const reason = applyMode(req, null, { error: "login_required" }, "recipient");
    if (!reason) return { block: null };
    return { block: { status: 401, body: { ok: false, reason: "login_required", error: "login_required", message: "Inicia sesión en la app para ver tu entrada" } } };
  }

  const myId = String(me._id);
  const isOwner = await isClaimTicketOwner(req, ticket, me);
  // Otra persona ya la ha reclamado: 404 genérico (antes que el alta, para no
  // dar pistas de que el enlace existe a quien no le toca)
  const notClaimer = (claimedBy) => !isOwner && !!claimedBy && String(claimedBy) !== myId;
  if (notClaimer(ticket.claimedByUserId) && applyMode(req, me, { error: "claim_not_claimer" }, "recipient")) {
    return { notFound: true };
  }

  const block = checkOnboarding(req, me, "recipient");
  if (block) {
    return { block: { status: 403, body: { ok: false, reason: block.error, ...block } } };
  }

  // Edad mínima del evento (y 18 si el tramo lleva alcohol) en la fecha del
  // evento (M1): 403 event_age_restricted / tier_age_restricted. No la reclama.
  const ctx = await ticketAgeContext(ticket);
  const ageBlock = ctx.event ? enforceAge(req, me, eventAge.ageCheck(me, ctx.event, ctx.tier), "recipient") : null;
  if (ageBlock) {
    return { block: { status: 403, body: { ok: false, reason: ageBlock.error, ...ageBlock } } };
  }

  // Primera persona (que no sea el dueño) que la abre: queda atada a ella.
  // Atómico: si dos la abren a la vez, solo una gana; la otra recibe el 404.
  if (!isOwner && !ticket.claimedByUserId) {
    const r = await Ticket.updateOne({ _id: ticket._id, claimedByUserId: null }, { $set: { claimedByUserId: myId } });
    if (!Number(r?.nModified ?? r?.modifiedCount ?? 0)) {
      const now = await Ticket.findById(ticket._id).select("claimedByUserId").lean();
      if (notClaimer(now && now.claimedByUserId) && applyMode(req, me, { error: "claim_not_claimer" }, "recipient")) {
        return { notFound: true };
      }
    }
  }
  return { block: null };
}

ticketClaimRouter.get("/claim/:claimToken", claimLimiter, authenticateToken.optionalAnyAuth, async (req, res) => {
  // El QR da acceso al evento: que nadie lo guarde en caché.
  res.set("Cache-Control", "no-store");
  const notFound = () => res.status(404).json({ ok: false, reason: "not_found" });

  try {
    const claimToken = String(req.params.claimToken || "");
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(claimToken)) return notFound();

    const ticket = await Ticket.findOne({ claimToken })
      .select("_id serial status eventId orderId ticketTypeId assignedToName claimedAt channel ownerUserId claimedByUserId")
      .lean();
    if (ticket && ticket.channel === "list") {
      return res.status(400).json({ error: "guest_list_not_transferable", message: "Las plazas de lista son personales" });
    }
    // Reembolsada: mismo 404, sin dar detalles
    if (!ticket || ticket.status === "refunded" || ticket.status === "cancelled" || !ticket.serial) return notFound();

    // Alta y edad de quien la recibe (antes de enseñar el QR)
    // y, con el control activo, que sea quien la reclamó primero (o el dueño)
    const gate = await claimGate(req, ticket);
    if (gate.notFound) return notFound();
    if (gate.block) return res.status(gate.block.status).json(gate.block.body);

    const ev = mongoose.isValidObjectId(String(ticket.eventId))
      ? await Event.findById(ticket.eventId)
          .select("title image startAt date city street ticketTiers.tierId ticketTiers.name club createdBy")
          .lean()
      : null;

    // tierName: tier del evento; si no, el de la orden (sin devolver nada más de ella)
    const tier = ticket.ticketTypeId
      ? (ev?.ticketTiers || []).find((x) => x.tierId === ticket.ticketTypeId)
      : null;
    let tierName = tier?.name || "";
    if (!tierName && ticket.orderId) {
      const ord = await Order.findById(ticket.orderId).select("tierName").lean();
      tierName = ord?.tierName || "";
    }

    // Nombre del club: mismo criterio que /my-tickets/full (Club por event.club; si no, el User creador)
    let clubName = "";
    if (ev?.club) {
      const c = await Club.findById(ev.club).select("name").lean();
      clubName = c?.name || "";
    }
    if (!clubName && ev?.createdBy) {
      const u = await User.findById(ev.createdBy).select("entityName entName displayName username phoneNumber").lean();
      clubName = u ? publicDisplayName(u) : "";
    }

    // Primera apertura del enlace
    if (!ticket.claimedAt) {
      await Ticket.updateOne({ _id: ticket._id, claimedAt: null }, { $set: { claimedAt: new Date() } });
    }

    const serial = ticket.serial;
    return res.json({
      ok: true,
      serial,
      qrPayload: JSON.stringify({ serial, token: makeToken(serial) }),
      status: ticket.status, // 'issued' | 'checked_in'
      assignedToName: ticket.assignedToName || "",
      tierName,
      event: {
        title: ev?.title || "",
        startAt: ev?.startAt || ev?.date || null,
        city: ev?.city || "",
        street: ev?.street || "",
        imageUrl: ev ? absUrlFromUpload(req, ev.image) : null,
      },
      club: { name: clubName },
    });
  } catch (err) {
    console.error("[GET /tickets/claim/:claimToken] error:", err?.message || err);
    return res.status(500).json({ ok: false, reason: "server_error" });
  }
});

// GET /api/events/:id/has-ticket -> { hasTicket: bool }
// Lo usa el Detalle al cargar y al volver de Stripe.
router.get("/:id/has-ticket", optionalUserId, async (req, res) => {
  try {
    const eventId = String(req.params.id || "").trim();
    if (!eventId) return res.status(400).json({ hasTicket: false });

    const buyerIds = [req.firebaseUser?.uid, req.user?.id].filter(Boolean);
    if (buyerIds.length === 0) return res.json({ hasTicket: false });

    // Tiene entrada si la compró (Order pagada) O si se la han asignado (Ticket)
    const [order, assigned] = await Promise.all([
      Order.findOne({ eventId, userId: { $in: buyerIds }, status: "paid" }).select("_id").lean(),
      Ticket.findOne({ eventId, assignedToUserId: { $in: buyerIds }, status: { $nin: ["refunded", "cancelled"] } })
        .select("_id")
        .lean(),
    ]);

    return res.json({ hasTicket: !!(order || assigned) });
  } catch (err) {
    console.error("[GET /events/:id/has-ticket] error:", err);
    return res.status(500).json({ hasTicket: false });
  }
});

/* ------------------------------------------------------------------
   TIERS — pop-up de selección de entrada
   Siempre devuelve la misma forma de datos, aunque el evento sea legacy.
------------------------------------------------------------------- */
router.get("/:id/tiers", optionalUserId, async (req, res) => {
  try {
    const id = req.params.id;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }

    const event = await Event.findById(id)
      .select(
        "_id createdBy price capacity ticketsSold ticketsReserved ticketTiers currency platformFeeEUR accessType salesStart salesEnd minAge startAt date"
      )
      .lean();

    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    // Edad (M1): con sesión, si puede comprar cada tramo (y entrar al evento) en
    // la fecha del evento. true / false, o null si no tiene fecha de nacimiento.
    const viewer = req.user && req.user.id ? await onboardingUserById(req.user.id) : null;
    const eligibleFor = (tier) => (viewer ? { ageEligible: eventAge.ageEligible(viewer, event, tier) } : {});

    // El mismo cálculo de comisión que payments.js (por entrada, según el precio)
    const feeCfg = await resolveFeeConfig({ event });

    const activeTiers = (event.ticketTiers || []).filter((t) => t.active !== false);
    const hasTiers = activeTiers.length > 0;

    let tiers;

    if (hasTiers) {
      const sorted = [...event.ticketTiers].sort(
        (a, b) => (a.order ?? 0) - (b.order ?? 0)
      );
      const seenNames = new Set();

      tiers = sorted.map((tier) => {
        const rem = tierRemaining(tier); // Infinity = ilimitada (utils/stock.js)

        const remaining = rem === Infinity ? null : rem;
        const soldOut = remaining !== null && remaining <= 0;

        // isNext: primer tier comprable de cada nombre distinto
        let isNext = false;
        if (!soldOut && !seenNames.has(tier.name)) {
          isNext = true;
          seenNames.add(tier.name);
        }

        return {
          tierId:      tier.tierId,
          name:        tier.name,
          description: tier.description || "",
          priceEUR:    tier.priceEUR,
          ...tierFeeFields(tier.priceEUR, feeCfg), // feeEUR + totalEUR (precio + comisión)
          remaining,
          soldOut,
          isNext,
          order: tier.order ?? 0,
          containsAlcohol: eventAge.tierHasAlcohol(tier),
          ...eligibleFor(tier),
        };
      });
    } else {
      // Tier sintético a partir de price/capacity legacy
      const rem = capacityRemaining(event); // Infinity = sin aforo (utils/stock.js)
      const remaining = rem === Infinity ? null : rem;
      const soldOut = remaining !== null && remaining <= 0;

      tiers = [
        {
          tierId:      "legacy",
          name:        "Entrada",
          description: "",
          priceEUR:    event.price || 0,
          ...tierFeeFields(event.price || 0, feeCfg), // feeEUR + totalEUR
          remaining,
          soldOut,
          isNext:      !soldOut,
          order:       0,
          containsAlcohol: false,
          ...eligibleFor(null),
        },
      ];
    }

    // Compatibilidad (apps que calculan platformFeeEUR × qty): la comisión de la
    // tanda que la app selecciona por defecto (la primera con isNext; si no hay,
    // la primera de la lista).
    const defaultTier = tiers.find((t) => t.isNext) || tiers[0] || null;
    const platformFeeEUR = defaultTier ? defaultTier.feeEUR : 0;

    return res.json({
      eventId:       String(event._id),
      ...accessInfo(event),
      ...ageInfo(event), // minAge del evento
      ...eligibleFor(null), // ageEligible del evento (sin tramo)
      ...eventAvailability(event), // soldOut + spotsLeft del evento entero
      hasTiers,
      tiers,
      currency:      event.currency || "eur",
      platformFeeEUR,
    });
  } catch (err) {
    console.error("[GET /events/:id/tiers] error:", err);
    return res
      .status(500)
      .json({ message: "Error obteniendo tiers del evento", error: err.message });
  }
});

/* ------------------------------------------------------------------
   TIERS (portal del club) — incluye sold y reserved.
   Solo el propietario del evento (mismo criterio que updateEventHandler).
------------------------------------------------------------------- */
router.get("/:id/tiers/admin", anyAuth, ensureUserId, async (req, res) => {
  try {
    const id = req.params.id;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }

    const event = await Event.findById(id)
      .select("_id createdBy price capacity ticketsSold ticketsReserved ticketTiers currency platformFeeEUR")
      .lean();
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    if (!event.createdBy || event.createdBy.toString() !== req.user.id) {
      return res.status(403).json({ error: "forbidden", message: "No tienes permiso para ver este evento" });
    }

    const feeCfg = await resolveFeeConfig({ event }); // mismo cálculo que payments.js
    const tiers = [...(event.ticketTiers || [])]
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((t) => {
        const unlimited = !t.quantity || t.quantity <= 0;
        const sold = t.sold || 0;
        const reserved = t.reserved || 0;
        return {
          tierId:      t.tierId,
          name:        t.name,
          description: t.description || "",
          priceEUR:    t.priceEUR,
          ...tierFeeFields(t.priceEUR, feeCfg), // feeEUR + totalEUR (lo que paga el comprador)
          quantity:    t.quantity,
          sold,
          reserved,
          remaining:   unlimited ? null : Math.max(0, t.quantity - sold - reserved),
          order:       t.order ?? 0,
          active:      t.active !== false,
          salesStart:  t.salesStart || null,
          salesEnd:    t.salesEnd || null,
        };
      });

    return res.json({
      eventId:         String(event._id),
      hasTiers:        tiers.some((t) => t.active),
      tiers,
      price:           event.price,
      capacity:        event.capacity || 0,
      ticketsSold:     event.ticketsSold || 0,
      ticketsReserved: event.ticketsReserved || 0,
      currency:        event.currency || "eur",
      // Compatibilidad: comisión de la primera tanda activa con plazas (o de la
      // primera); sin tandas, la del precio del evento. Por tanda: tiers[].feeEUR.
      platformFeeEUR: (() => {
        const def =
          tiers.find((t) => t.active && (t.remaining === null || t.remaining > 0)) || tiers[0] || null;
        return def ? def.feeEUR : tierFeeFields(event.price || 0, feeCfg).feeEUR;
      })(),
    });
  } catch (err) {
    console.error("[GET /events/:id/tiers/admin] error:", err);
    return res
      .status(500)
      .json({ message: "Error obteniendo tiers del evento", error: err.message });
  }
});

// Requieren sesión (privacidad): sin token 401
router.get("/:id/attendees", anyAuth, ensureUserId, attendeesHandler);
router.get("/:id/attendees/populated", anyAuth, ensureUserId, attendeesHandler);

/* ------------------------------------------------------------------
   DETALLE DE EVENTO (público; calcula isOwner si hay usuario)
------------------------------------------------------------------- */
/* ------------------------------------------------------------------
   QR DEL LOCAL (solo quien gestiona el evento)
   GET /api/events/:id/qr -> { eventId, qrToken, qrPayload }
   El qrToken es la prueba de presencia de las misiones: NO sale en ninguna
   ruta pública (Event.qrToken es select:false). El portal lo pide aquí para
   pintar el QR del evento.
------------------------------------------------------------------- */
router.get("/:id/qr", anyAuth, ensureUserId, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");

    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }

    const event = await Event.findById(id).select("+qrToken createdBy club clubId");
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "forbidden", message: "No tienes permiso para ver el QR de este evento" });
    }

    // Backfill para eventos antiguos sin qrToken (aquí sí está cargado: no regenera uno existente)
    if (!event.qrToken) {
      event.qrToken = new mongoose.Types.ObjectId().toString();
      await event.save();
    }

    return res.json({
      eventId: String(event._id),
      qrToken: event.qrToken,
      qrPayload: `NV_EVENT:${event._id}:${event.qrToken}`,
    });
  } catch (e) {
    console.error("[GET /events/:id/qr] error:", e);
    return res.status(500).json({ error: "server_error", message: "Error obteniendo el QR del evento" });
  }
});

/* ------------------------------------------------------------------
   ROTAR EL QR DEL LOCAL (solo quien gestiona el evento)
   POST /api/events/:id/qr/rotate -> { eventId, qrToken, qrPayload }
   Genera un qrToken nuevo: el QR anterior (impreso o filtrado) deja de valer
   al instante. Hay que volver a imprimir el QR. Los escaneos ya registrados
   (QrScan) siguen contando durante su ventana de 4 h.
------------------------------------------------------------------- */
router.post("/:id/qr/rotate", anyAuth, ensureUserId, async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");

    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }

    const event = await Event.findById(id).select("+qrToken createdBy club clubId");
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    if (!(await canManageEvent(req, event))) {
      return res.status(403).json({ error: "forbidden", message: "No tienes permiso para cambiar el QR de este evento" });
    }

    event.qrToken = crypto.randomBytes(16).toString("hex");
    await event.save();

    console.log("[qr] qrToken rotado", { eventId: String(event._id), by: req.user?.id || null });

    return res.json({
      eventId: String(event._id),
      qrToken: event.qrToken,
      qrPayload: `NV_EVENT:${event._id}:${event.qrToken}`,
    });
  } catch (e) {
    console.error("[POST /events/:id/qr/rotate] error:", e);
    return res.status(500).json({ error: "server_error", message: "Error cambiando el QR del evento" });
  }
});

router.get("/:id", optionalUserId, async (req, res) => {
  try {
    const event = await Event.findById(req.params.id).populate(
      "createdBy",
      "username phoneNumber profilePicture displayName"
    );
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    // ⚠️ Ruta PÚBLICA: sin qrToken ni qrPayload (secreto del QR del local).
    // El portal lo obtiene en GET /api/events/:id/qr (solo quien gestiona el evento).
    const obj = event.toObject();
    delete obj.qrToken;
    const viewerId = await resolveViewerId(req); // para iAttend

    const formattedEvent = {
      // Sin el array attendees (privacidad, fase B): solo attendeesCount + iAttend
      // (el portal usa attendeesCount en la página del evento)
      ...withoutAttendees(obj),
      ...attendanceInfo(obj, viewerId), // attendeesCount + iAttend (false sin sesión)
      imageUrl: absUrlFromUpload(req, obj.image),
      ...accessInfo(obj), // accessType + requiresTicket (la app no interpreta precios)
      ...ageInfo(obj), // minAge (sin el campo = 18)
      ...eventAvailability(obj), // soldOut + spotsLeft (sin consultas extra)
      ...publicGuestListField(obj), // lista de promotores: solo la parte pública
      photos: momentsTiles(req, obj.photos), // aprobadas + las mías en revisión
      createdBy: obj.createdBy
        ? {
            ...sanitizePublicUser(obj.createdBy), // username público, sin teléfono
            profilePictureUrl: absUrlFromUpload(req, obj.createdBy.profilePicture),
          }
        : null,
      categories: Array.isArray(obj.categories)
        ? obj.categories
        : parseCategoriesMaybe(obj.categories),
    };

    const userId = req.user ? req.user.id : null; // si algún middleware previo lo puso
    const isOwner = userId && obj.createdBy?._id?.toString() === userId;

    res.json({ ...formattedEvent, isOwner });
  } catch (error) {
    console.error("Error al obtener el evento:", error);
    res.status(500).json({ message: "Error al obtener el evento", error });
  }
});

/* ------------------------------------------------------------------
   ELIMINAR EVENTO (requiere usuario y ser owner)
------------------------------------------------------------------- */
router.delete("/:id", anyAuth, ensureUserId, async (req, res) => {
  try {
    const event = await Event.findById(req.params.id);
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    if (event.createdBy.toString() !== req.user.id) {
      return res.status(403).json({ error: "forbidden", message: "No tienes permiso para eliminar este evento" });
    }

    await Event.findByIdAndDelete(req.params.id);
    res.json({ message: "Evento eliminado correctamente" });
  } catch (error) {
    console.error("Error al eliminar el evento:", error);
    res.status(500).json({ error: "server_error", message: "Error interno del servidor" });
  }
});

/* ------------------------------------------------------------------
   GALERÍA: GET fotos (y alias)
------------------------------------------------------------------- */
async function getPhotosHandler(req, res) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }
    const event = await Event.findById(id).lean();
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    const photos = momentsTiles(req, event.photos); // aprobadas + las mías en revisión

    return res.json({ photos });
  } catch (e) {
    console.error("[GET photos] error:", e);
    return res.status(500).json({ error: "server_error", message: "Error obteniendo fotos" });
  }
}

router.get("/:id/photos", optionalUserId, getPhotosHandler);
router.get("/:id/gallery", optionalUserId, getPhotosHandler);
router.get("/:id/images", optionalUserId, getPhotosHandler);
router.get("/:id/media", optionalUserId, getPhotosHandler);

router.post(
  "/:id/photos/:photoId/react",
  anyAuth,
  ensureUserId,
  async (req, res) => {
    try {
      const { id, photoId } = req.params;
      const reactionType = (req.body?.type || "").toString().trim();

      if (!mongoose.isValidObjectId(id)) {
        return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
      }

      const allowed = ["hype", "love", "party", "energy"];

      if (!allowed.includes(reactionType)) {
        return res.status(400).json({ error: "invalid_reaction", message: "Reacción inválida" });
      }

      const event = await Event.findById(id);
      if (!event) {
        return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });
      }

      const idx = (event.photos || []).findIndex(
        (p) =>
          p &&
          typeof p === "object" &&
          String(p.photoId || "") === String(photoId) &&
          !p.hiddenAt // oculta por moderación: no se puede reaccionar ni firmar
      );

      if (idx === -1) {
        return res.status(404).json({ error: "photo_not_found", message: "Foto no encontrada" });
      }

      const photo = event.photos[idx];

      photo.reactions = Array.isArray(photo.reactions)
        ? photo.reactions
        : [];

      const existingIndex = photo.reactions.findIndex(
        (r) => String(r.userId || "") === String(req.user.id)
      );

      let userReaction = reactionType;

      // toggle same reaction
      if (
        existingIndex !== -1 &&
        String(photo.reactions[existingIndex].type) === reactionType
      ) {
        photo.reactions.splice(existingIndex, 1);
        userReaction = null;
      } else {
        if (existingIndex !== -1) {
          photo.reactions.splice(existingIndex, 1);
        }

        photo.reactions.push({
          userId: req.user.id,
          type: reactionType,
          createdAt: new Date(),
        });
      }

      await event.save();

      // --- Notification for reaction on photo ---
      await createPhotoReactionNotification({
        req,
        event,
        photo,
        reactionType,
        userReaction,
      });

      const summary = summarizePhotoReactions(photo.reactions || []);

      return res.json({
        ok: true,
        photoId,
        reactions: summary.counts,
        reactionsTotal: summary.total,
        myReaction: userReaction,
      });
    } catch (e) {
      console.error("[POST /events/:id/photos/:photoId/react] error:", e);
      return res.status(500).json({ error: "server_error",
        message: "Error reaccionando a la foto",
      });
    }
  }
);

/* ------------------------------------------------------------------
   FIRMAS DE FOTOS (firmar / quitar firma)
------------------------------------------------------------------- */

// Firmar una foto: deja tu firma en un punto (x,y relativos 0..1)
router.post(
  "/:id/photos/:photoId/sign",
  anyAuth,
  ensureUserId,
  async (req, res) => {
    try {
      const { id, photoId } = req.params;

      if (!mongoose.isValidObjectId(id)) {
        return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
      }

      let x = Number(req.body?.x);
      let y = Number(req.body?.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return res.status(400).json({ error: "invalid_coordinates", message: "Coordenadas inválidas" });
      }
      x = Math.min(1, Math.max(0, x));
      y = Math.min(1, Math.max(0, y));

      const event = await Event.findById(id);
      if (!event) {
        return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });
      }

      const idx = (event.photos || []).findIndex(
        (p) =>
          p &&
          typeof p === "object" &&
          String(p.photoId || "") === String(photoId) &&
          !p.hiddenAt // oculta por moderación: no se puede reaccionar ni firmar
      );
      if (idx === -1) {
        return res.status(404).json({ error: "photo_not_found", message: "Foto no encontrada" });
      }

      const photo = event.photos[idx];
      photo.signatures = Array.isArray(photo.signatures)
        ? photo.signatures
        : [];

      // snapshot del usuario para pintar la firma sin populate
      const user = await User.findById(req.user.id).select(
        "username phoneNumber profilePicture"
      );
      const username = usernameFromUserDoc(user) || "";
      const profilePicture = user?.profilePicture || "";

      const existingIndex = photo.signatures.findIndex(
        (s) => String(s.userId || "") === String(req.user.id)
      );

      if (existingIndex !== -1) {
        // ya firmó: actualiza posición y refresca snapshot
        photo.signatures[existingIndex].x = x;
        photo.signatures[existingIndex].y = y;
        photo.signatures[existingIndex].username = username;
        photo.signatures[existingIndex].profilePicture = profilePicture;
      } else {
        photo.signatures.push({
          userId: req.user.id,
          username,
          profilePicture,
          x,
          y,
          createdAt: new Date(),
        });
      }

      await event.save();

      const shaped = shapePhotoSignatures(req, photo.signatures, req.user.id);
      return res.json({
        ok: true,
        photoId,
        signatures: shaped.signatures,
        signatureCount: shaped.signatureCount,
        mySignature: shaped.mySignature,
      });
    } catch (e) {
      console.error("[POST /events/:id/photos/:photoId/sign] error:", e);
      return res.status(500).json({ error: "server_error", message: "Error firmando la foto" });
    }
  }
);

// Quitar tu firma de una foto
router.delete(
  "/:id/photos/:photoId/sign",
  anyAuth,
  ensureUserId,
  async (req, res) => {
    try {
      const { id, photoId } = req.params;

      if (!mongoose.isValidObjectId(id)) {
        return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
      }

      const event = await Event.findById(id);
      if (!event) {
        return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });
      }

      const idx = (event.photos || []).findIndex(
        (p) =>
          p &&
          typeof p === "object" &&
          String(p.photoId || "") === String(photoId) &&
          !p.hiddenAt // oculta por moderación: no se puede reaccionar ni firmar
      );
      if (idx === -1) {
        return res.status(404).json({ error: "photo_not_found", message: "Foto no encontrada" });
      }

      const photo = event.photos[idx];
      photo.signatures = Array.isArray(photo.signatures)
        ? photo.signatures
        : [];

      const existingIndex = photo.signatures.findIndex(
        (s) => String(s.userId || "") === String(req.user.id)
      );
      if (existingIndex !== -1) {
        photo.signatures.splice(existingIndex, 1);
        await event.save();
      }

      const shaped = shapePhotoSignatures(req, photo.signatures, req.user.id);
      return res.json({
        ok: true,
        photoId,
        signatures: shaped.signatures,
        signatureCount: shaped.signatureCount,
        mySignature: null,
      });
    } catch (e) {
      console.error("[DELETE /events/:id/photos/:photoId/sign] error:", e);
      return res.status(500).json({ error: "server_error", message: "Error quitando la firma" });
    }
  }
);

/* ------------------------------------------------------------------
   MODERACIÓN DE FOTOS (solo propietario/club)
------------------------------------------------------------------- */

// Listar fotos por estado (default: pending)
router.get("/:id/photos/moderation", anyAuth, ensureUserId, async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }

    const event = await Event.findById(id).lean();
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    // Solo propietario puede moderar
    if (event.createdBy?.toString?.() !== req.user.id) {
      return res.status(403).json({ error: "forbidden", message: "No tienes permiso para moderar fotos de este evento" });
    }

    const status = (req.query.status || "pending").toString();
    const all = Array.isArray(event.photos) ? event.photos : [];

    const filtered = all.filter((p) => {
      if (!p || typeof p !== "object") return false;
      if (p.hiddenAt) return false; // oculta por moderación: tampoco en el panel
      const st = String(p.status || "approved");
      return st === status;
    });

    const out = filtered.map((p) => ({
      photoId: p.photoId || "",
      url: buildEventPhotoAccessUrl(req, id, p.photoId || ""),
      rawUrl: rawPhotoValue(p),
      by: p.by || null,
      byUsername: publicStoredName(p.byUsername, p.by), // los antiguos pueden ser del teléfono
      uploadedAt: p.uploadedAt || null,
      status: p.status || "approved",
      reviewedBy: p.reviewedBy || null,
      reviewedAt: p.reviewedAt || null,
      reviewNote: p.reviewNote || "",
      missionType: p.missionType || null,
      missionId: p.missionId || null,
      missionTitle: p.missionTitle || null,
      missionDescription: p.missionDescription || null,
      missionCurrent: p.missionCurrent ?? null,
      missionTarget: p.missionTarget ?? null,
      levelNumber: p.levelNumber ?? null,
      viaQrScan: !!p.viaQrScan,
      // Qué opinó la IA (orientativo: la decisión es `status`, que toma el club)
      aiStatus: p.aiStatus || "not_run",
      aiReason: p.aiReason || "",
      aiConfidence: p.aiConfidence ?? null,
      aiCheckedAt: p.aiCheckedAt || null,
      // Quién decidió el status: 'club' | 'ai' | null (pendiente / antiguo)
      reviewSource: p.reviewSource || null,
      validatedForMissionType: p.validatedForMissionType || null,
      validatedForMissionId: p.validatedForMissionId || null,
      validatedForMissionTitle: p.validatedForMissionTitle || null,
      validatedForLevelNumber: p.validatedForLevelNumber ?? null,
      validationResult: p.validationResult || null,
      // Rechazada y ya borrada: sin imagen (el archivo no existe)
      fileDeleted: !!p.fileDeletedAt,
    }));

    return res.json({ eventId: id, status, photos: out, count: out.length });
  } catch (e) {
    console.error("[GET /events/:id/photos/moderation] error:", e);
    return res.status(500).json({ error: "server_error", message: "Error obteniendo fotos para moderación" });
  }
});

/* -------------------------------------------------------------------
   GET /api/events/:id/photos/:photoId — veredicto de UNA foto para quien la subió
   (la app lo consulta cada 2 s tras subir una foto de misión).
   Solo quien la subió: cualquier otro (o foto inexistente) -> 404.
   aiStatus es la DECISIÓN FINAL que ve el usuario, no la opinión cruda de la IA:
     'approved' / 'rejected'  = photos.status ya decidido (por la IA o por el club)
     'needs_review'           = la IA ya la miró y sigue pendiente del club
                                (p. ej. la IA la ve bien pero sin confianza para aprobarla)
     'pending'                = aún sin revisar
   aiReasonUser (idioma del usuario) y aiReason (español) solo si coinciden con la
   decisión (si el club decidió lo contrario que la IA, van vacíos).
   missionProgress { current, target, completed } de su misión, o null.
------------------------------------------------------------------- */
router.get("/:id/photos/:photoId", anyAuth, ensureUserId, async (req, res) => {
  try {
    const { id, photoId } = req.params;
    const notFound = () => res.status(404).json({ error: "photo_not_found", message: "Foto no encontrada" });
    if (!mongoose.isValidObjectId(id) || !photoId) return notFound();

    const event = await Event.findOne(
      { _id: id, "photos.photoId": photoId },
      { createdBy: 1, "photos.$": 1 }
    ).lean();
    const p = event?.photos?.[0];
    if (!p || !p.by || String(p.by) !== String(req.user.id)) return notFound();

    const status = String(p.status || "approved");
    const rawAi = String(p.aiStatus || "not_run");
    let aiStatus;
    if (status === "approved" || status === "rejected") aiStatus = status;
    else aiStatus = rawAi === "not_run" ? "pending" : "needs_review";
    const reasonsMatch = rawAi === aiStatus || (aiStatus === "needs_review" && rawAi !== "not_run");

    // Progreso de su misión (mismo club que al aprobar: event.createdBy)
    let missionProgress = null;
    const missionKey = p.validatedForMissionId || p.missionId || null;
    const clubId = event.createdBy ? String(event.createdBy) : null;
    if (missionKey && clubId && mongoose.isValidObjectId(clubId)) {
      const levelNumber = p.validatedForLevelNumber ?? p.levelNumber ?? null;
      const prog = await UserClubPromotionProgress.findOne({ user: req.user.id, club: clubId }).select("levels").lean();
      let mission = null;
      for (const lvl of prog?.levels || []) {
        if (levelNumber != null && Number(lvl.levelNumber) !== Number(levelNumber)) continue;
        mission = (lvl.missions || []).find((m) => m && m.missionKey === missionKey) || null;
        if (mission) break;
      }
      if (mission) {
        const target = Number(mission.target || 1);
        const current = Math.min(Number(mission.current || 0), target);
        missionProgress = { current, target, completed: current >= target };
      }
    }

    return res.json({
      eventId: String(event._id),
      photoId,
      status,
      aiStatus,
      aiReasonUser: reasonsMatch ? p.aiReasonUser || "" : "",
      aiReason: reasonsMatch ? p.aiReason || "" : "",
      reviewSource: p.reviewSource || null,
      missionId: missionKey,
      missionTitle: p.validatedForMissionTitle || p.missionTitle || null,
      levelNumber: p.validatedForLevelNumber ?? p.levelNumber ?? null,
      missionProgress,
    });
  } catch (e) {
    console.error("[GET /events/:id/photos/:photoId] error:", e);
    return res.status(500).json({ error: "server_error", message: "Error obteniendo la foto" });
  }
});

// Aprobar foto (cuenta para subir de nivel)
router.post("/:id/photos/:photoId/approve", anyAuth, ensureUserId, async (req, res) => {
  try {
    const { id, photoId } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }

    const event = await Event.findById(id);
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    if (event.createdBy?.toString?.() !== req.user.id) {
      return res.status(403).json({ error: "forbidden", message: "No tienes permiso para moderar fotos de este evento" });
    }

    const idx = (event.photos || []).findIndex((p) => p && typeof p === "object" && String(p.photoId || "") === String(photoId));
    if (idx === -1) return res.status(404).json({ error: "photo_not_found", message: "Foto no encontrada" });

    // Bloqueada por la moderación de la IA: el archivo ya se borró y la decisión
    // no se revierte. Rechazar o eliminar sí se puede; aprobar, no.
    if (event.photos[idx].validationResult === "ai_blocked") {
      return res.status(409).json({
        error: "blocked_by_moderation",
        message: "Esta foto fue bloqueada por contenido no permitido y no se puede aprobar.",
      });
    }
    // Rechazada y con el archivo ya borrado (utils/rejectedPhotos): no hay foto que aprobar.
    if (event.photos[idx].fileDeletedAt) {
      return res.status(409).json({
        error: "photo_file_deleted",
        message: "Esta foto se rechazó y ya se ha borrado: no se puede aprobar.",
      });
    }

    const note = (req.body?.reviewNote || "").toString();
    const validationMeta = extractPhotoValidationMeta(req.body || {});

    event.photos[idx].status = "approved";
    event.photos[idx].reviewedBy = req.user.id;
    event.photos[idx].reviewedAt = new Date();
    event.photos[idx].reviewSource = "club";
    event.photos[idx].reviewNote = note;
    event.photos[idx].validatedForMissionType = validationMeta.validatedForMissionType;
    event.photos[idx].validatedForMissionId = validationMeta.validatedForMissionId;
    event.photos[idx].validatedForMissionTitle = validationMeta.validatedForMissionTitle;
    event.photos[idx].validatedForLevelNumber = validationMeta.validatedForLevelNumber;
    event.photos[idx].validationResult = validationMeta.validationResult || "matched";

    await event.save();

    // Mismo camino que la aprobación automática de la IA (runPhotoReview).
    // El avance de la misión se cuenta una sola vez por foto (photo.missionCounted).
    await applyPhotoApprovalEffects({
      req,
      event,
      photo: event.photos[idx],
    });

    return res.json({
      ok: true,
      photo: {
        photoId: event.photos[idx].photoId,
        url: buildEventPhotoAccessUrl(req, id, event.photos[idx].photoId),
        rawUrl: rawPhotoValue(event.photos[idx]),
        status: event.photos[idx].status,
        reviewedBy: event.photos[idx].reviewedBy,
        reviewedAt: event.photos[idx].reviewedAt,
        reviewNote: event.photos[idx].reviewNote,
        missionType: event.photos[idx].missionType || null,
        missionId: event.photos[idx].missionId || null,
        missionTitle: event.photos[idx].missionTitle || null,
        levelNumber: event.photos[idx].levelNumber ?? null,
        validatedForMissionType: event.photos[idx].validatedForMissionType || null,
        validatedForMissionId: event.photos[idx].validatedForMissionId || null,
        validatedForMissionTitle: event.photos[idx].validatedForMissionTitle || null,
        validatedForLevelNumber: event.photos[idx].validatedForLevelNumber ?? null,
        validationResult: event.photos[idx].validationResult || null,
      },
    });
  } catch (e) {
    console.error("[POST /events/:id/photos/:photoId/approve] error:", e);
    return res.status(500).json({ error: "server_error", message: "Error aprobando foto" });
  }
});

// Rechazar foto (NO cuenta para subir de nivel)
router.post("/:id/photos/:photoId/reject", anyAuth, ensureUserId, async (req, res) => {
  try {
    const { id, photoId } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }

    const event = await Event.findById(id);
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    if (event.createdBy?.toString?.() !== req.user.id) {
      return res.status(403).json({ error: "forbidden", message: "No tienes permiso para moderar fotos de este evento" });
    }

    const idx = (event.photos || []).findIndex((p) => p && typeof p === "object" && String(p.photoId || "") === String(photoId));
    if (idx === -1) return res.status(404).json({ error: "photo_not_found", message: "Foto no encontrada" });

    const note = (req.body?.reviewNote || "").toString();
    const validationMeta = extractPhotoValidationMeta(req.body || {});
    const wasRejected = String(event.photos[idx].status || "approved") === "rejected";

    event.photos[idx].status = "rejected";
    event.photos[idx].reviewedBy = req.user.id;
    event.photos[idx].reviewedAt = new Date();
    event.photos[idx].reviewSource = "club";
    event.photos[idx].reviewNote = note;
    event.photos[idx].validatedForMissionType = validationMeta.validatedForMissionType;
    event.photos[idx].validatedForMissionId = validationMeta.validatedForMissionId;
    event.photos[idx].validatedForMissionTitle = validationMeta.validatedForMissionTitle;
    event.photos[idx].validatedForLevelNumber = validationMeta.validatedForLevelNumber;
    // Una foto bloqueada por moderación conserva la marca: si se perdiera al
    // rechazarla, después se podría aprobar (ver el 409 de /approve).
    if (event.photos[idx].validationResult !== "ai_blocked") {
      event.photos[idx].validationResult = validationMeta.validationResult || "not_matched";
    }

    await event.save();

    // «Foto no aceptada» a quien la subió (misión o normal, solo si no estaba
    // ya rechazada): motivo = la nota del club, si la ha puesto.
    if (!wasRejected) {
      await notifyPhotoRejected({ event, photo: event.photos[idx], reason: note });
    }

    // Rechazo del club = borrada del todo en el acto: sin archivo, fuera de los
    // momentos y sin imagen; quedan el estado, el motivo (reviewNote) y la fecha.
    const purge = await purgeRejectedPhoto(event._id, event.photos[idx].photoId);
    if (purge.purged) {
      event.photos[idx].url = "";
      event.photos[idx].fileDeletedAt = new Date();
    }

    return res.json({
      ok: true,
      photo: {
        photoId: event.photos[idx].photoId,
        url: buildEventPhotoAccessUrl(req, id, event.photos[idx].photoId),
        rawUrl: rawPhotoValue(event.photos[idx]),
        status: event.photos[idx].status,
        reviewedBy: event.photos[idx].reviewedBy,
        reviewedAt: event.photos[idx].reviewedAt,
        reviewNote: event.photos[idx].reviewNote,
        missionType: event.photos[idx].missionType || null,
        missionId: event.photos[idx].missionId || null,
        missionTitle: event.photos[idx].missionTitle || null,
        levelNumber: event.photos[idx].levelNumber ?? null,
        validatedForMissionType: event.photos[idx].validatedForMissionType || null,
        validatedForMissionId: event.photos[idx].validatedForMissionId || null,
        validatedForMissionTitle: event.photos[idx].validatedForMissionTitle || null,
        validatedForLevelNumber: event.photos[idx].validatedForLevelNumber ?? null,
        validationResult: event.photos[idx].validationResult || null,
        // Campo nuevo: true si la imagen ya está borrada (ahora o antes), como
        // en GET /photos/moderation
        fileDeleted: !!event.photos[idx].fileDeletedAt,
      },
    });
  } catch (e) {
    console.error("[POST /events/:id/photos/:photoId/reject] error:", e);
    return res.status(500).json({ error: "server_error", message: "Error rechazando foto" });
  }
});

// Acceso/proxy a una foto concreta del evento para evitar problemas de CORS
router.get("/:id/photos/:photoId/file", anyAuth, ensureUserId, async (req, res) => {
  try {
    const { id, photoId } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }

    const event = await Event.findById(id).lean();
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    if (event.createdBy?.toString?.() !== req.user.id) {
      return res.status(403).json({ error: "forbidden", message: "No tienes permiso para ver fotos de este evento" });
    }

    const photo = (event.photos || []).find(
      (p) => p && typeof p === "object" && String(p.photoId || "") === String(photoId) && !p.hiddenAt
    );
    if (!photo) {
      return res.status(404).json({ error: "photo_not_found", message: "Foto no encontrada" });
    }

    let raw = rawPhotoValue(photo);
    if (!raw) {
      return res.status(404).json({ error: "photo_not_found", message: "Ruta de foto no disponible" });
    }

    if (typeof raw !== "string") raw = String(raw);
    raw = raw.trim();

    // Si es una URL del propio backend que apunta a /uploads, la convertimos a path local.
    if (raw.startsWith("http")) {
      const idx = raw.indexOf("/uploads/");
      if (idx !== -1) {
        raw = raw.substring(idx + 1); // -> uploads/...
      }
    }

    // Caso 1: archivo local dentro de /uploads
    if (!raw.startsWith("http")) {
      const rel = raw.replace(/^\/+/, "");
      const abs = path.join(__dirname, "..", rel);
      const uploadsRoot = path.join(__dirname, "..", "uploads");

      if (!abs.startsWith(uploadsRoot)) {
        return res.status(400).json({ error: "invalid_photo_path", message: "Ruta de foto inválida" });
      }
      if (!fs.existsSync(abs)) {
        return res.status(404).json({ error: "file_not_found", message: "Archivo no encontrado" });
      }

      return res.sendFile(abs);
    }

    // Caso 2: URL externa -> proxy server-side para evitar CORS en el frontend
    const upstream = await fetch(raw);
    if (!upstream.ok) {
      return res.status(404).json({ error: "photo_not_found", message: "No se pudo obtener la foto remota" });
    }

    const contentType = upstream.headers.get("content-type") || "application/octet-stream";
    const arrayBuffer = await upstream.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "public, max-age=300");
    return res.send(buffer);
  } catch (e) {
    console.error("[GET /events/:id/photos/:photoId/file] error:", e);
    return res.status(500).json({ error: "server_error", message: "Error obteniendo la foto" });
  }
});

/* ------------------------------------------------------------------
   GALERÍA: POST subir fotos (y alias)
   - Acepta múltiples campos: file/files/files[]/photo/photos/photos[]/image/images/images[]
   - Requiere usuario
------------------------------------------------------------------- */
async function postPhotosHandler(req, res) {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }
    const event = await Event.findById(id);
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    // Recoge archivos subidos, sin importar el nombre del campo
    const files = (req.files && Array.isArray(req.files) ? req.files : [])
      .concat(req.file ? [req.file] : []);

    if (!files.length) {
      return res.status(400).json({ error: "no_files", message: "No se recibieron archivos" });
    }

    // ---- Misión: la decide el SERVIDOR, no el cliente ----
    // Del cuerpo solo se toma el missionId (= missionKey). Tipo, título, objetivo
    // y nivel salen del progreso real. Sin missionId: foto del muro, sin misión.
    const requestedMissionId = extractPhotoMissionMeta(req.body || {}).missionId;
    let missionMeta = {
      missionType: null,
      missionId: null,
      missionTitle: null,
      missionDescription: null,
      missionCurrent: null,
      missionTarget: null,
      levelNumber: null,
    };

    if (requestedMissionId) {
      const resolved = await resolvePhotoMissionForUpload({
        userId: req.user.id,
        event,
        missionKey: requestedMissionId,
      });
      if (!resolved) {
        cleanupUploadedFiles(files);
        return res.status(400).json({
          error: "invalid_mission",
          message: "Esa misión no existe, no es de tu nivel actual, no es de foto o ya está completada",
        });
      }

      // Presencia: escaneo del QR de ESTE evento en las últimas 4 h
      if (!(await hasRecentQrScan(req.user.id, event._id))) {
        cleanupUploadedFiles(files);
        return res.status(403).json({
          error: "scan_required",
          message: "Escanea el QR del local para subir fotos de misión",
        });
      }

      missionMeta = { ...missionMeta, ...resolved };
    }

    // Datos del usuario que sube
    let byUsername = "usuario";
    try {
      const userDoc = await User.findById(req.user.id).lean();
      const u = usernameFromUserDoc(userDoc);
      if (u) byUsername = u;
    } catch (_) {}

    // Carpeta para fotos de evento
    const eventPhotosDir = path.join(ROOT_UPLOADS_DIR, "event-photos");
    ensureDir(eventPhotosDir);

    const savedMeta = [];
    const reviewJobs = []; // revisión con IA en segundo plano, tras responder
    for (const f of files) {
      const base = `event-${id}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const processed = await processImageToJpg(f.path, eventPhotosDir, base);
      const rel = path
        .relative(path.join(__dirname, ".."), processed)
        .replace(/\\/g, "/"); // ej: "uploads/event-photos/event-xxx.jpg"

      const meta = {
        photoId: `evtphoto_${new mongoose.Types.ObjectId().toString()}`,
        url: rel,
        by: req.user.id,
        byUsername,
        uploadedAt: new Date(),

        status: "pending",
        reviewedBy: null,
        reviewedAt: null,
        reviewNote: "",

        missionType: missionMeta.missionType,
        missionId: missionMeta.missionId,
        missionTitle: missionMeta.missionTitle,
        levelNumber: missionMeta.levelNumber,
        missionDescription: missionMeta.missionDescription,
        missionCurrent: missionMeta.missionCurrent,
        missionTarget: missionMeta.missionTarget,
        viaQrScan: req.viaQrScan === true,
        aiStatus: "not_run",
        validatedForMissionType: null,
        validatedForMissionId: null,
        validatedForMissionTitle: null,
        validatedForLevelNumber: null,
        validationResult: null,
        reactions: [],
      };

      event.photos = Array.isArray(event.photos) ? event.photos : [];
      event.photos.push(meta);
      savedMeta.push(meta);
      reviewJobs.push({
        eventId: event._id,
        photoId: meta.photoId,
        imagePath: processed,
        isMissionPhoto: !!missionMeta.missionId,
        photoCriteria: missionMeta.photoCriteria || "",
        photoCriteriaExclude: missionMeta.photoCriteriaExclude || "",
        publicBase: backendBase(req), // para URLs absolutas en las notificaciones
        uploaderId: req.user?.id || null, // idioma de aiReasonUser
      });
    }

    await event.save();
    // NO promociones aquí; solo al aprobar

    // Respuesta: objetos con url absoluta + byUsername
    const uploaded = savedMeta.map((m) => ({
      photoId: m.photoId,
      url: absUrlFromUpload(req, m.url),
      byUsername: publicStoredName(m.byUsername, m.by),
      uploadedAt: m.uploadedAt,
      status: m.status,
      missionType: m.missionType || null,
      missionId: m.missionId || null,
      missionTitle: m.missionTitle || null,
      levelNumber: m.levelNumber ?? null,
      viaQrScan: !!m.viaQrScan,
      validatedForMissionType: m.validatedForMissionType || null,
      validatedForMissionId: m.validatedForMissionId || null,
      validatedForMissionTitle: m.validatedForMissionTitle || null,
      validatedForLevelNumber: m.validatedForLevelNumber ?? null,
      validationResult: m.validationResult || null,
    }));

    const allPhotos = momentsTiles(req, event.photos); // aprobadas + las mías en revisión (las recién subidas)

    // Revisión con IA en SEGUNDO PLANO: el usuario no espera a la IA en la puerta.
    for (const job of reviewJobs) {
      enqueuePhotoReview(() => runPhotoReview(job));
    }

    return res.status(201).json({
      uploaded,        // recién subidas (con autor)
      photos: allPhotos, // estado completo de galería (con autor cuando exista)
      count: uploaded.length,
    });
  } catch (e) {
    console.error("[POST photos] error:", e);
    return res.status(500).json({ message: "Error subiendo fotos", error: e.message });
  }
}

// Acepta cualquier campo / array (evita que Flutter tenga que adivinar)
// requireOnboarding antes de multer: si se bloquea, no se guarda el archivo
router.post("/:id/photos", anyAuth, ensureUserId, requireOnboarding, photoUpload, postPhotosHandler);
router.post("/:id/photos/upload", anyAuth, ensureUserId, requireOnboarding, photoUpload, postPhotosHandler);
router.post("/:id/upload-photo", anyAuth, ensureUserId, requireOnboarding, photoUpload, postPhotosHandler);

/* ------------------------------------------------------------------
   GALERÍA: DELETE foto(s) (solo propietario)
------------------------------------------------------------------- */
router.delete("/:id/photos/:pid?", anyAuth, ensureUserId, async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }

    const event = await Event.findById(id);
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    // Solo el propietario puede borrar fotos
    if (event.createdBy?.toString() !== req.user.id) {
      return res.status(403).json({ error: "forbidden", message: "No tienes permiso para borrar fotos de este evento" });
    }

    // Normalizar parámetros
    const q = { ...req.query, ...req.body };
    const pid = req.params.pid; // opcional
    let idx = q.idx ?? undefined;
    let url = q.url ?? undefined;
    if (typeof idx === "string" && idx.trim() !== "") idx = Number(idx);

    const photos = Array.isArray(event.photos) ? event.photos : [];

    // Resolver índice a borrar
    let targetIndex = -1;

    if (Number.isInteger(idx) && idx >= 0 && idx < photos.length) {
      targetIndex = idx;
    } else {
      // Por URL o photoId (soportar absoluta o relativa)
      const search = (pid && pid !== "undefined") ? pid : url;
      if (!search) {
        return res.status(400).json({ error: "missing_photo_ref", message: "Debes proporcionar idx o url" });
      }
      const toRel = (v) => {
        if (!v) return "";
        if (typeof v !== "string") v = String(v);
        if (v.startsWith("http")) {
          const i = v.indexOf("/uploads/");
          return i !== -1 ? v.substring(i + 1) : v; // quitar leading slash luego
        }
        return v.replace(/^\/+/, "");
      };
      const needle = toRel(search);
      targetIndex = photos.findIndex((p) => {
        // Match by photoId (new schema)
        if (pid && typeof p === "object" && String(p.photoId || "") === String(needle)) {
          return true;
        }
        const cand = typeof p === "string"
          ? toRel(p)
          : toRel(p?.url || p?.path || p?.image || p?.photo);
        return cand === needle;
      });
      if (targetIndex === -1) {
        return res.status(404).json({ error: "photo_not_found", message: "Foto no encontrada" });
      }
    }

    // Extraer info de la foto a borrar
    const removedEntry = photos[targetIndex];
    const relPath = (typeof removedEntry === "string")
      ? removedEntry
      : (removedEntry?.url || removedEntry?.path || removedEntry?.image || removedEntry?.photo || "");

    // Borrar archivo físico si está dentro de /uploads
    try {
      const ROOT = path.join(__dirname, "..");
      const abs = path.join(ROOT, relPath.replace(/^\/+/, ""));
      const uploadsRoot = path.join(ROOT, "uploads");
      if (abs.startsWith(uploadsRoot) && fs.existsSync(abs)) {
        fs.unlinkSync(abs);
      }
      // Foto ocultada por moderación: su archivo está en uploads_quarantine/
      if (removedEntry && removedEntry.hiddenAt) {
        await require("../utils/photoQuarantine").unlinkPhotoFiles(relPath);
      }
    } catch (e) {
      console.warn("[DELETE photo] no se pudo eliminar archivo físico:", e?.message || e);
    }

    // Quitar del array y guardar
    event.photos.splice(targetIndex, 1);
    await event.save();

    // Devolver listado normalizado
    const outPhotos = (event.photos || [])
      .map((p) => toPhotoTileAbs(req, p, req.user?.id || null))
      .filter(Boolean);

    return res.json({
      removed: (typeof removedEntry === "string")
        ? { url: absUrlFromUpload(req, removedEntry) }
        : {
            url: absUrlFromUpload(req, removedEntry?.url || removedEntry?.path || removedEntry?.image || removedEntry?.photo),
            byUsername: publicStoredName(removedEntry?.byUsername, removedEntry?.by),
            uploadedAt: removedEntry?.uploadedAt || null,
          },
      photos: outPhotos,
    });
  } catch (e) {
    console.error("[DELETE /events/:id/photos] error:", e);
    return res.status(500).json({ message: "Error borrando foto", error: e.message });
  }
});

/* ------------------------------------------------------------------
   RESERVA GRATUITA (eventos accessType 'free_limited')
   POST   /api/events/:id/reserve  -> plaza + entrada con QR + email, sin Stripe
   DELETE /api/events/:id/reserve  -> anula la reserva y devuelve la plaza
   Una plaza por persona y evento. El aforo se comprueba de forma atómica
   (sellStockDirect) y se confirma en el acto: no hay pago que esperar.
------------------------------------------------------------------- */
const FREE_RESERVATION_LABEL = "Gratuita · plaza reservada"; // "Entrada:" en el email y el PDF

// Por usuario (va DESPUÉS de la autenticación): reservar y cancelar en bucle
const reserveLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `reserve:${req.user.id}`,
  handler: (_req, res) =>
    res.status(429).json({ error: "rate_limited", message: "Demasiados intentos seguidos, espera unos minutos" }),
});

/** Email utilizable para enviar la entrada (descarta los `<uid>@firebase.local`). */
function usableEmailForTickets(email) {
  const e = typeof email === "string" ? email.trim() : "";
  if (!e || /@firebase\.local$/i.test(e)) return null;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}

// + edad mínima del evento (M1). Cancelar la reserva (DELETE) no la exige.
router.post("/:id/reserve", anyAuth, ensureUserId, requireOnboarding, requireEventAge(), reserveLimiter, async (req, res) => {
  const eventId = String(req.params.id || "");
  try {
    if (!mongoose.isValidObjectId(eventId)) {
      return res.status(400).json({ error: "invalid_event", message: "ID de evento inválido" });
    }
    const event = await Event.findById(eventId).lean();
    if (!event || event.isPublished === false) {
      return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });
    }

    const accessType = accessTypeOf(event);
    if (accessType !== "free_limited") {
      return res.status(400).json({
        error: "not_free_limited",
        accessType,
        message:
          accessType === "paid"
            ? "Este evento es de pago: compra la entrada"
            : "Este evento es de entrada libre: no necesitas reservar",
      });
    }

    const now = Date.now();
    if (event.salesStart && now < new Date(event.salesStart).getTime()) {
      // salesStart (ISO): para que la app lo diga en su idioma (como /api/payments/checkout)
      const salesStartIso = Number.isNaN(new Date(event.salesStart).getTime()) ? null : new Date(event.salesStart).toISOString();
      return res.status(400).json({ error: "sales_not_started", message: "Las reservas todavía no han empezado", salesStart: salesStartIso });
    }
    if (event.salesEnd && now > new Date(event.salesEnd).getTime()) {
      return res.status(400).json({ error: "sales_ended", message: "Las reservas ya han terminado" });
    }
    const { endMs } = eventTimes(event);
    if (endMs !== null && endMs < now) {
      return res.status(400).json({ error: "event_ended", message: "Este evento ya ha terminado" });
    }

    const user = await User.findById(req.user.id).select("_id email firebaseUid language").lean();
    if (!user) return res.status(401).json({ error: "unauthorized", message: "Usuario no encontrado" });
    const userId = String(user._id);
    const ids = [userId, user.firebaseUid].filter(Boolean).map(String);

    // ¿Ya tiene entrada válida para este evento (suya o asignada)?
    const hasTicket = await Ticket.exists({
      eventId: String(event._id),
      status: { $in: ["issued", "checked_in"] },
      $or: [{ ownerUserId: { $in: ids } }, { assignedToUserId: { $in: ids } }],
    });
    if (hasTicket) {
      return res.status(409).json({ error: "already_reserved", message: "Ya tienes una entrada para este evento" });
    }

    const email = usableEmailForTickets(user.email);

    // 1) Orden de importe 0. El índice único (evento + usuario, reserva activa)
    //    para la segunda de dos peticiones simultáneas.
    let order;
    try {
      order = await Order.create({
        freeReservation: true,
        userId,
        // Idioma del email de entradas (perfil o Accept-Language; sin él, español)
        ...(orderLanguage({ user, req }) ? { language: orderLanguage({ user, req }) } : {}),
        eventId: String(event._id),
        clubId: event.club ? String(event.club) : event.clubId || null,
        qty: 1,
        amountEUR: 0,
        currency: "eur",
        email,
        status: "paid",
        paymentMethod: "free",
        reservedQty: 0,
        reservationActive: false,
      });
    } catch (e) {
      if (e?.code === 11000) {
        return res.status(409).json({ error: "already_reserved", message: "Ya tienes una entrada para este evento" });
      }
      throw e;
    }

    // 2) Plaza: comprobación de aforo y venta en UN paso atómico
    const seat = await sellStockDirect(event._id, 1);
    if (!seat) {
      await Order.updateOne({ _id: order._id }, { $set: { status: "failed" } });
      return res.status(409).json({ error: "sold_out", remaining: 0, message: "No quedan plazas" });
    }
    order.stockCommittedAt = new Date();
    await order.save();

    // 3) Entrada con su QR (misma función que el pago). Si falla, se deshace todo.
    let issued;
    try {
      issued = await issueTicketsForOrder({ order, eventId: String(event._id), qty: 1, ownerUserId: userId, email });
    } catch (issueErr) {
      console.error("[reserve] fallo emitiendo la entrada; se devuelve la plaza", {
        eventId,
        orderId: String(order._id),
        error: issueErr?.message || issueErr,
      });
      await Ticket.deleteMany({ orderId: order._id }).catch(() => {});
      await releaseSoldStock(event._id, 1).catch(() => {});
      await Order.updateOne({ _id: order._id }, { $set: { status: "failed" } }).catch(() => {});
      return res.status(500).json({ error: "reserve_failed", message: "No se pudo emitir la entrada, inténtalo de nuevo" });
    }

    const ticket = issued.tickets[0];
    console.log("[reserve] plaza reservada", { eventId, userId, orderId: String(order._id), serial: ticket?.serial });

    // 4) Email en segundo plano: no hace esperar a la app (la entrada ya está en "Mis entradas")
    if (email) {
      setImmediate(() => {
        sendOrderTicketsEmail({
          order,
          event,
          eventId: String(event._id),
          toEmail: email,
          ticketTheme: (typeof event.ticketTheme === "string" && event.ticketTheme.trim()) || "default",
          tickets: issued.tickets,
          seatLabel: FREE_RESERVATION_LABEL,
          logTag: "reserve",
        }).catch(() => {});
      });
    }

    return res.status(201).json({
      ok: true,
      orderId: String(order._id),
      ticket: { ticketId: String(ticket.doc._id), serial: ticket.serial, status: "issued" },
      emailQueued: !!email,
      ...(email ? {} : { emailNote: "Tu cuenta no tiene email: la entrada está en Mis entradas" }),
    });
  } catch (err) {
    console.error("[POST /events/:id/reserve] error:", err);
    return res.status(500).json({ error: "server_error", message: "Error reservando la plaza" });
  }
});

router.delete("/:id/reserve", anyAuth, ensureUserId, reserveLimiter, async (req, res) => {
  const eventId = String(req.params.id || "");
  try {
    if (!mongoose.isValidObjectId(eventId)) {
      return res.status(400).json({ error: "invalid_event", message: "ID de evento inválido" });
    }

    // Solo el dueño: su propia reserva gratuita activa
    const order = await Order.findOne({
      eventId,
      userId: String(req.user.id),
      freeReservation: true,
      status: "paid",
    }).lean();
    if (!order) {
      return res.status(404).json({ error: "no_reservation", message: "No tienes una reserva para este evento" });
    }

    // Entrada: issued -> cancelled, de forma atómica (si se usó en la puerta, no)
    const now = new Date();
    const cancelled = await Ticket.updateMany(
      { orderId: order._id, status: "issued" },
      { $set: { status: "cancelled", cancelledAt: now } }
    );
    const used = await Ticket.exists({ orderId: order._id, status: "checked_in" });
    if (used) {
      return res.status(409).json({ error: "already_used", message: "Esta entrada ya se ha usado en la puerta" });
    }

    // Orden: paid -> cancelled UNA vez; quien la reclama devuelve la plaza
    const claimed = await Order.findOneAndUpdate(
      { _id: order._id, status: "paid" },
      { $set: { status: "cancelled", cancelledAt: now } }
    );
    if (claimed && claimed.stockCommittedAt) {
      await releaseSoldStock(eventId, claimed.qty || 1);
    }

    console.log("[reserve] reserva cancelada", {
      eventId,
      userId: String(req.user.id),
      orderId: String(order._id),
      tickets: cancelled.modifiedCount ?? cancelled.nModified ?? 0,
      released: !!claimed,
    });
    return res.json({ ok: true, released: claimed ? claimed.qty || 1 : 0 });
  } catch (err) {
    console.error("[DELETE /events/:id/reserve] error:", err);
    return res.status(500).json({ error: "server_error", message: "Error cancelando la reserva" });
  }
});

/* ------------------------------------------------------------------
   ALTERNAR ASISTENCIA (requiere usuario)
   - Alterna en Mongo (campo attendees) con operaciones ATÓMICAS: dos toques
     seguidos o varios usuarios a la vez no chocan ni se pisan. (Antes:
     leer -> splice/push -> save(); desmarcar daba VersionError si otra
     petición tocaba el evento, y dos marcados simultáneos metían al usuario
     dos veces.)
   - Escribe/borra doc en Firestore: attendances/{uid}_{eventId}
------------------------------------------------------------------- */
function updateModified(r) {
  return Number(r?.nModified ?? r?.modifiedCount ?? 0) > 0;
}

// /attend alterna marcar y desmarcar: el alta (y la edad mínima del evento, M1)
// solo se exigen para MARCAR. Quien ya está en attendees puede desmarcarse
// siempre (aunque le falte el alta, MIN_AGE haya subido o no llegue a la edad).
async function requireOnboardingToAttend(req, res, next) {
  try {
    const id = String(req.params.id || "");
    if (mongoose.isValidObjectId(id) && mongoose.isValidObjectId(String(req.user?.id || ""))) {
      const already = await Event.exists({ _id: id, attendees: new mongoose.Types.ObjectId(req.user.id) });
      if (already) return next();
    }
  } catch (_) {
    // ante la duda, se aplica el control normal
  }
  // Para MARCAR: el alta y, después, la edad mínima del evento (M1)
  const checkEventAge = requireEventAge();
  return requireOnboarding(req, res, (err) => (err ? next(err) : checkEventAge(req, res, next)));
}

/**
 * ¿Puede MARCAR asistencia a este evento? (desmarcar no pasa por aquí)
 *  - free_open: siempre.
 *  - paid / free_limited: entrada válida (issued o checked_in) para el evento:
 *    comprada, reservada gratis (la reserva emite su entrada), de lista o
 *    asignada; por _id de Mongo, uid de Firebase o email verificado, como
 *    /my-tickets/full (ticketViewerFilter).
 */
async function canMarkAttendance(req, event) {
  const accessType = accessTypeOf(event);
  if (accessType === "free_open") return { ok: true, accessType };
  const owner = ticketOwnerFromRequest(req);
  const me = await User.findById(req.user.id).select("firebaseUid").lean();
  if (me && me.firebaseUid && !owner.ownerIds.includes(String(me.firebaseUid))) owner.ownerIds.push(String(me.firebaseUid));
  const filter = ticketViewerFilter(owner);
  if (!filter) return { ok: false, accessType };
  const has = await Ticket.exists({ eventId: String(event._id), status: { $in: ["issued", "checked_in"] }, ...filter });
  return { ok: !!has, accessType };
}

router.post("/:id/attend", anyAuth, ensureUserId, requireOnboardingToAttend, async (req, res) => {
  const eventId = req.params.id;

  try {
    // 1) Recuperar evento (solo lo que usan Firestore y la clave del club)
    if (!mongoose.isValidObjectId(eventId)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }
    // + tipo de acceso (accessTypeOf necesita precio, tandas y aforo para los eventos antiguos)
    const event = await Event.findById(eventId)
      .select("_id title date image createdBy clubId club accessType price ticketTiers capacity")
      .lean();
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    // 2) Usuario (Mongo id ya garantizado). attendees guarda ObjectId.
    const userId = req.user.id;
    const userObjId = new mongoose.Types.ObjectId(userId);

    // 3) Alternar asistencia, atómico. El resultado sale de QUÉ operación
    //    modificó el documento, no de una lectura previa.
    //    a) Si estaba: desmarcar ($pull quita también duplicados antiguos)
    const pulled = await Event.updateOne(
      { _id: eventId, attendees: userObjId },
      { $pull: { attendees: userObjId } }
    );
    let attendedNow;
    if (updateModified(pulled)) {
      attendedNow = false;
    } else {
      //  b) Si no estaba: marcar. De pago o gratis con aforo: solo con
      //     entrada válida (las asistencias que ya existen no se tocan).
      const gate = await canMarkAttendance(req, event);
      if (!gate.ok) {
        return res.status(403).json({
          error: "ticket_required",
          accessType: gate.accessType,
          message:
            gate.accessType === "paid"
              ? "Necesitas una entrada para marcar que vas a este evento"
              : "Reserva tu plaza para marcar que vas a este evento",
        });
      }
      //     $addToSet: nunca dos veces
      const added = await Event.updateOne(
        { _id: eventId, attendees: { $ne: userObjId } },
        { $addToSet: { attendees: userObjId } }
      );
      attendedNow = updateModified(added) ? true : null; // null: otra petición cambió el estado entre a) y b)
    }

    // Estado final real (para la respuesta, y para el caso de carrera entre a) y b))
    const after = await Event.findById(eventId).select("_id attendees").lean();
    if (!after) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });
    const attendees = Array.isArray(after.attendees) ? after.attendees : [];
    if (attendedNow === null) attendedNow = attendees.some((a) => String(a) === userId);

    // 4) Si viene además como Firebase (teléfono), refleja en Firestore
    const firebaseToken = extractIdToken(req);
    if (firebaseToken) {
      try {
        const decoded = await admin.auth().verifyIdToken(firebaseToken);
        const uid = decoded.uid;

        const db = admin.firestore();
        const docId = `${uid}_${eventId}`;
        const docRef = db.collection("attendances").doc(docId);

        if (attendedNow) {
          await docRef.set(
            {
              userId: uid,
              // Sin teléfono: antes se guardaba userPhone. Con merge, se borra
              // también de los documentos antiguos al volver a escribirlos.
              userPhone: admin.firestore.FieldValue.delete(),
              eventId,
              eventTitle: event.title || "",
              eventDate: event.date ? new Date(event.date) : null,
              eventImageUrl: absUrlFromUpload(req, event.image),
              createdAt: admin.firestore.FieldValue.serverTimestamp(),
            },
            { merge: true }
          );
        } else {
          await docRef.delete().catch(() => {});
        }
      } catch (e) {
        // Con un token que no es de Firebase (p. ej. el JWT propio) aquí sale
        // «no "kid" claim»: ruta, tipo de token y cliente, nunca el token
        console.warn("[attend] No se pudo reflejar en Firestore:", e?.message || e, "·", require("../utils/tokenLog").tokenLogContext(req, firebaseToken));
      }
    }

    // 4.5) Promotions: actualizar progreso por asistencia
    const clubId = promotionClubKeyForEvent(event);
    if (clubId) {
      await syncPromotionAfterAttend({ userId, clubId, eventId });
    }

    // 5) Responder: _id + número de asistentes y si voy (sin la lista de ids: fase B)
    return res.json({
      _id: after._id,
      attendeesCount: attendees.length,
      iAttend: !!attendedNow,
    });
  } catch (error) {
    console.error("Error al alternar asistencia:", error);
    res.status(500).json({ message: "Error interno del servidor", error: error.message });
  }
});

/* ==================================================================
   🚀 UPDATE + IMAGEN PRINCIPAL
================================================================== */

// Lista de promotores: solo se escribe desde PUT /api/events/:id/guest-list-config
// (routes/guestListRoutes.js). Se quita del body general: "guestList" y
// cualquier clave con punto que empiece por "guestList.".
function stripGuestListKeys(body) {
  if (!body || typeof body !== "object") return body;
  for (const k of Object.keys(body)) {
    if (k === "guestList" || k.startsWith("guestList.")) delete body[k];
  }
  return body;
}

// Operadores de Mongo en el body ("$set", "$inc"...): findOneAndUpdate los
// aplicaría tal cual y se saltarían las listas de campos protegidos de abajo.
// Ningún cliente legítimo los envía: se quitan y se deja constancia.
function stripOperatorKeys(body, logTag) {
  if (!body || typeof body !== "object") return body;
  const removed = Object.keys(body).filter((k) => k.startsWith("$"));
  if (removed.length) {
    removed.forEach((k) => delete body[k]);
    console.warn(`[${logTag}] claves con "$" ignoradas en el body`, { keys: removed });
  }
  return body;
}

// Helpers para update
function sanitizeUpdate(payload) {
  const clean = stripOperatorKeys(stripGuestListKeys({ ...payload }), "UPDATE /events/:id");
  [
    "_id",
    "id",
    "createdAt",
    "updatedAt",
    "__v",
    "createdBy",
    "attendees",
    "photos",
    // Contadores de venta: solo los mueve el sistema (stock.js / webhook)
    "ticketsSold",
    "ticketsReserved",
    // Identidad del QR del evento
    "qrToken",
    // Comisión de NightVibe: la fija utils/platformFee.js, nunca el club.
    // club/clubId: a qué club (y cuenta de Stripe) va el dinero; el portal no
    // los envía y se rellenan solos más abajo si faltan.
    "platformFeeEUR",
    "club",
    "clubId",
    // Resultado de la geocodificación: se recalcula más abajo con applyGeo
    "location",
    "geoStatus",
    "geoPrecision",
    "geoProvider",
    "geoFormatted",
    "geoUpdatedAt",
    "geoSourceAddress",
  ].forEach((k) => delete clean[k]);
  return clean;
}

async function updateEventHandler(req, res) {
  try {
    const id = req.params.id;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }

    // 1) Buscar evento y verificar ownership
    const event = await Event.findById(id);
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    if (event.createdBy.toString() !== req.user.id) {
      return res.status(403).json({ error: "forbidden", message: "No tienes permiso para editar este evento" });
    }

    // 2) Construir update
    const update = sanitizeUpdate(req.body);

    // Normalizar fechas
    const startAt = parseDateMaybe(req.body.startAt || req.body.date);
    const endAt   = parseDateMaybe(req.body.endAt);
    if (startAt) {
      update.startAt = startAt;
      // por compat, si alguien en front aún mira "date"
      update.date = startAt;
    }
    if (endAt) update.endAt = endAt;

    // Normalizar categorías
    if (typeof req.body.categories !== "undefined") {
      update.categories = parseCategoriesMaybe(req.body.categories);
    }

    // age/price a número si aplica
    if (typeof req.body.age !== "undefined") {
      const ageNum = parseNumberMaybe(req.body.age);
      update.age = typeof ageNum === "number" ? ageNum : req.body.age;
    }
    if (typeof req.body.price !== "undefined") {
      const priceNum = parseNumberMaybe(req.body.price);
      update.price = typeof priceNum === "number" ? priceNum : req.body.price;
    }
    // Mantener asociacion owner/club si por algun motivo faltaba en eventos antiguos
    if (!event.clubId) update.clubId = event.createdBy;
    if (!event.club) update.club = event.createdBy;

    // 3) Imagen (si viene multipart)
    if (req.file) {
      const processedDir = ROOT_UPLOADS_DIR;
      const processedImagePath = await processCoverToJpg(
        req.file.path,
        processedDir,
        `resized-${Date.now()}-${path.parse(req.file.originalname).name}`
      );
      update.image = path
        .relative(path.join(__dirname, ".."), processedImagePath)
        .replace(/\\/g, "/");
    }

    // Regeocodificar SOLO si la dirección ha cambiado, para no gastar
    // llamadas de más en cada edición.
    const newStreet = update.street !== undefined ? update.street : event.street;
    const newCity   = update.city   !== undefined ? update.city   : event.city;
    const newPostal = update.postalCode !== undefined ? update.postalCode : event.postalCode;
    const newAddress = buildAddress({ street: newStreet, postalCode: newPostal, city: newCity });

    let geocodeFailedNow = false;
    if (newAddress && newAddress !== event.geoSourceAddress) {
      const geo2 = await geocodeAddress({
        street: newStreet, postalCode: newPostal, city: newCity,
        name: update.title !== undefined ? update.title : event.title,
      });
      applyGeo(update, geo2, newAddress);
      geocodeFailedNow = !geo2;
      // Ubicación manual con la dirección cambiada y sin encontrar la nueva:
      // las coordenadas (de la dirección vieja) se conservan, como en cualquier
      // evento, pero ya no cuentan como manuales (si no, ningún script las
      // volvería a geocodificar).
      if (!geo2 && event.geoPrecision === "manual") update.$unset = { geoPrecision: 1 };
    }

    // Tandas: nunca se escribe lo que manda el cliente tal cual (podría
    // traer sold/reserved). Solo la versión saneada y validada.
    const updateFilter = { _id: id };
    const tiersInput = parseTiersInput(req.body.ticketTiers);
    delete update.ticketTiers;
    if (tiersInput.error) {
      return res.status(400).json({ message: tiersInput.error });
    }
    if (tiersInput.value !== undefined) {
      const existingTiers = (event.ticketTiers || []).map((t) =>
        typeof t.toObject === "function" ? t.toObject() : t
      );

      const { tiers, error, errorCode } = sanitizeTiers(tiersInput.value, existingTiers);
      if (error) return res.status(400).json({ ...(errorCode ? { error: errorCode } : {}), message: error });

      const check = validateTierChanges(tiers, existingTiers);
      if (!check.ok) return res.status(400).json({ message: check.error });

      update.ticketTiers = tiers;
      syncEventPrice(update);

      // Bloqueo optimista: los tiers se reescriben enteros con los sold/reserved
      // leídos arriba. Si una compra los ha movido desde entonces, no escribimos
      // (si no, perderíamos esa venta o reserva en los contadores).
      if (existingTiers.length > 0) {
        updateFilter.$and = existingTiers.map((t) => ({
          ticketTiers: {
            $elemMatch: { tierId: t.tierId, sold: t.sold || 0, reserved: t.reserved || 0 },
          },
        }));
      }
    }

    // Aforo: entero >= 0 y nunca por debajo de lo ya comprometido (vendidas +
    // reservadas), como las tandas. Bloqueo optimista: si una compra entra
    // entre la lectura y la escritura y ya no cabe, no se guarda (409).
    delete update.capacity;
    if (req.body.capacity !== undefined) {
      const cap = parseCapacityInput(req.body.capacity);
      if (cap.problem) return res.status(400).json(cap.problem);
      const committed = (event.ticketsSold || 0) + (event.ticketsReserved || 0);
      if (cap.value > 0 && cap.value < committed) {
        return res.status(400).json({
          error: "capacity_below_committed",
          committed,
          message: `El aforo no puede ser menor que las entradas ya vendidas o reservadas (${committed})`,
        });
      }
      update.capacity = cap.value;
      if (cap.value > 0) {
        updateFilter.$expr = {
          $lte: [
            { $add: [{ $ifNull: ["$ticketsSold", 0] }, { $ifNull: ["$ticketsReserved", 0] }] },
            cap.value,
          ],
        };
      }
    }

    // Tipo de acceso, con el precio, las tandas y el aforo como quedarán tras guardar.
    // (findOneAndUpdate no pasa los validadores del esquema: se valida aquí.)
    delete update.accessType;
    const access = resolveAccessTypeForSave(
      req.body.accessType,
      {
        price: update.price !== undefined ? update.price : event.price,
        ticketTiers: update.ticketTiers !== undefined ? update.ticketTiers : event.ticketTiers,
        capacity: update.capacity !== undefined ? update.capacity : event.capacity,
      },
      event.accessType
    );
    if (access.problem) return res.status(400).json(access.problem);
    update.accessType = access.accessType;

    // Edad mínima (M1): 16, 18 o 21. Si SUBE (o una tanda pasa a llevar
    // alcohol) y ya hay entradas válidas de personas que no lo cumplirían,
    // 409 min_age_conflict sin guardar nada.
    delete update.minAge;
    const minAgeInput = eventAge.parseEventMinAgeInput(req.body.minAge);
    if (minAgeInput.problem) return res.status(400).json(minAgeInput.problem);
    if (minAgeInput.value !== undefined) update.minAge = minAgeInput.value;
    {
      const before = typeof event.toObject === "function" ? event.toObject() : event;
      const after = {
        minAge: update.minAge !== undefined ? update.minAge : before.minAge,
        startAt: update.startAt !== undefined ? update.startAt : before.startAt,
        date: update.date !== undefined ? update.date : before.date,
        ticketTiers: update.ticketTiers !== undefined ? update.ticketTiers : before.ticketTiers,
      };
      const minAgeUp = eventAge.eventMinAge(after) > eventAge.eventMinAge(before);
      const beforeAlcohol = new Set((before.ticketTiers || []).filter(eventAge.tierHasAlcohol).map((t) => t.tierId));
      const newlyAlcohol = (after.ticketTiers || [])
        .filter((t) => eventAge.tierHasAlcohol(t) && !beforeAlcohol.has(t.tierId))
        .map((t) => t.tierId);
      if (minAgeUp || newlyAlcohol.length) {
        const count = await eventAge.countAgeConflicts({
          eventId: event._id,
          eventAfter: after,
          tierIds: minAgeUp ? null : newlyAlcohol,
        });
        if (count > 0) {
          return res.status(409).json({
            error: "min_age_conflict",
            count,
            message: `Hay ${count} entrada(s) vendida(s) a personas que no cumplirían la nueva edad mínima`,
          });
        }
      }
    }

    // 4) Actualizar y devolver formateado
    const updated = await Event.findOneAndUpdate(updateFilter, update, { new: true })
      .populate("createdBy", "username phoneNumber profilePicture displayName")
      .lean();

    if (!updated) {
      return res.status(409).json({ error: "event_sales_changed",
        message: "Las ventas de este evento han cambiado mientras editabas. Recarga y vuelve a guardar.",
      });
    }

    const formatted = {
      ...updated,
      imageUrl: absUrlFromUpload(req, updated.image),
      ...accessInfo(updated), // accessType + requiresTicket (la app no interpreta precios)
      ...ageInfo(updated), // minAge (sin el campo = 18)
      ...eventAvailability(updated), // soldOut + spotsLeft (sin consultas extra)
      ...publicGuestListField(updated), // lista de promotores: solo la parte pública
      photos: approvedOnly(updated.photos).map((p) => toPhotoTileAbs(req, p, req.user?.id || null)).filter(Boolean),
      createdBy: updated.createdBy
        ? {
            ...sanitizePublicUser(updated.createdBy), // username público, sin teléfono
            profilePictureUrl: absUrlFromUpload(req, updated.createdBy.profilePicture),
          }
        : null,
      categories: Array.isArray(updated.categories)
        ? updated.categories
        : parseCategoriesMaybe(updated.categories),
      ...geocodeWarning(updated, { failedNow: geocodeFailedNow }), // geocode: "not_found"
    };

    return res.json(formatted);
  } catch (err) {
    console.error("[UPDATE /events/:id] error:", err);
    return res
      .status(500)
      .json({ message: "Error actualizando el evento", error: err.message });
  }
}

// PATCH y PUT -> mismo handler
router.patch("/:id", anyAuth, ensureUserId, eventImageUpload, updateEventHandler);
router.put("/:id",   anyAuth, ensureUserId, eventImageUpload, updateEventHandler);

// Subir/cambiar imagen principal
router.post("/:id/image", anyAuth, ensureUserId, eventImageUpload, async (req, res) => {
  try {
    const id = req.params.id;

    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: "invalid_event_id", message: "ID de evento inválido" });
    }

    const event = await Event.findById(id);
    if (!event) return res.status(404).json({ error: "event_not_found", message: "Evento no encontrado" });

    if (event.createdBy.toString() !== req.user.id) {
      return res.status(403).json({ error: "forbidden", message: "No tienes permiso para cambiar la imagen" });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'Falta el archivo "image"' });
    }

    const processedDir = ROOT_UPLOADS_DIR;
    const processedImagePath = await processCoverToJpg(
      req.file.path,
      processedDir,
      `resized-${Date.now()}-${path.parse(req.file.originalname).name}`
    );

    const rel = path
      .relative(path.join(__dirname, ".."), processedImagePath)
      .replace(/\\/g, "/");

    event.image = rel;
    await event.save();

    return res.json({
      _id: event._id,
      image: rel,
      imageUrl: absUrlFromUpload(req, rel),
    });
  } catch (err) {
    console.error("[POST /events/:id/image] error:", err);
    return res
      .status(500)
      .json({ message: "Error subiendo imagen", error: err.message });
  }
});

module.exports = router;
// Enlace público del acompañante: index.js lo monta en /api/tickets
module.exports.ticketClaimRouter = ticketClaimRouter;
// Misiones de referidos: las usan routes/share.js, el webhook de Stripe y promociones
module.exports.syncReferralForEvent = syncReferralForEvent;
module.exports.syncReferralMissions = syncReferralMissions;
module.exports.syncAccumulatedMissions = syncAccumulatedMissions;
module.exports.resolveMongoUserId = resolveMongoUserId;
// Lista de promotores (routes/guestListRoutes.js y utils/guestList.js): misma
// autenticación que /reserve y la misma sincronización de promociones que /attend
module.exports.anyAuth = anyAuth;
module.exports.ensureUserId = ensureUserId;
module.exports.syncPromotionAfterAttend = syncPromotionAfterAttend;
module.exports.promotionClubKeyForEvent = promotionClubKeyForEvent;
// Notificaciones (para tests): título/cuerpo en el idioma del destinatario
module.exports.notificationHelpers = { createPhotoReactionNotification, createNewEventPhotoNotifications, notifyTicketAssigned };
module.exports.runPhotoReview = runPhotoReview; // revisión con IA en segundo plano (para tests)
module.exports.usableEmailForTickets = usableEmailForTickets;
// Página pública del promotor (routes/publicPromoterRoutes.js)
module.exports.formatEventCard = formatEventCard;
module.exports.absUrlFromUpload = absUrlFromUpload;
// Home y buscador (routes/homeRoutes.js, routes/discoverRoutes.js): mismas reglas
// de entradas (quién las ve), de fin de un evento y de categorías.
module.exports.ticketViewerFilter = ticketViewerFilter;
module.exports.eventTimes = eventTimes;
module.exports.parseCategoriesMaybe = parseCategoriesMaybe;
