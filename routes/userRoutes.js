// routes/userRoutes.js
const express = require("express");
const router = express.Router();
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const sharp = require("sharp");
const mongoose = require("mongoose");

const User = require("../models/User");
const { ensureFirebaseLinked } = require("../utils/identityLink"); // cuentas antiguas sin firebaseUid
const Event = require("../models/Event");
const { accessInfo } = require("../utils/accessType");
const { ageInfo } = require("../utils/eventAge"); // minAge del evento (M1)
const { eventAvailability } = require("../utils/stock");
const { resolveViewer, privacyUpdateFromBody, canSee, visibilityOf, isAcceptedFollower, isBlocked, effectiveIsPrivate, clubPublicPrivacyFields, isClubAccount, restrictsPrivacy, isPrivacyKey, CLUB_ALWAYS_PUBLIC } = require("../utils/privacy");
const { normalizeLanguage, languageOf, rememberLanguageFromRequest } = require("../utils/userLanguage");
const { cleanBio } = require("../utils/bio"); // bio: máx. 150, sin HTML
const { followState } = require("../utils/followState"); // isFollowing/requestPending/followsMe del perfil
const { acceptAllPendingFollowRequests } = require("../controllers/socialController");

/**
 * De privado a público: se aceptan las solicitudes pendientes. El cambio de
 * privacidad ya está guardado: si esto falla no se responde con error (las
 * que queden se pueden aceptar a mano y, en un perfil público, seguir es directo).
 */
async function acceptPendingOnPublic(userId) {
  try {
    await acceptAllPendingFollowRequests(userId);
  } catch (e) {
    console.error("[privacy] no se pudieron aceptar las solicitudes pendientes:", e?.message || e);
  }
}
// Nombres públicos: nunca nada derivado del teléfono (utils/publicName.js)
const {
  publicUsername,
  publicDisplayName,
  publicStoredName,
  looksPhoneDerived,
  NOT_PHONE_DERIVED_USERNAME,
} = require("../utils/publicName");
const jwt = require("jsonwebtoken");
const rateLimit = require("express-rate-limit");
const authenticateToken = require("../middlewares/authMiddleware");
const { sessionUser } = require("../middlewares/requireOnboarding");
const { getMinAge, parseBirthDate, meetsMinAge, formatBirthDate } = require("../utils/age");
const {
  USERNAME_RULES,
  DISPLAY_NAME_MAX,
  normalizeUsername,
  usernameProblem,
  isUsernameTaken,
  suggestUsernames,
  invalidUsernameBody,
  takenBody,
  checkUsernameChange,
  cleanDisplayName,
  normalizeInstagram,
  currentTermsVersion,
  missingOnboarding,
  onboardingFields,
  instagramHandle,
} = require("../utils/onboarding");
const { clubUserPublishedEventsCount } = require("../utils/clubEvents");
const { syncOwnedClubName } = require("../utils/clubOwner"); // nombre del Club al cambiar entityName
const { isMinorToday } = require("../utils/eventAge");
const { recalcReservedRewardsAfterBirthDate } = require("../utils/promotionReservations");

// Inicializa firebase-admin (igual que en eventRoutes)
require("../middlewares/firebaseAdmin");
const admin = require("firebase-admin");

/* -------------------------------------------------------------
   Helpers
------------------------------------------------------------- */
function backendBase(req) {
  return process.env.BACKEND_URL || `${req.protocol}://${req.get("host")}`;
}

function absUrlFromUpload(req, p) {
  if (!p) return null;
  const base = backendBase(req);

  if (typeof p !== "string") p = String(p);

  if (p.startsWith("http")) {
    const idx = p.indexOf("/uploads/");
    if (idx !== -1) return `${base}${p.substring(idx)}`;
    return p; // URL externa no /uploads
  }
  const clean = p.startsWith("/") ? p : `/${p}`;
  return `${base}${clean}`;
}

// Saca idToken de headers, si viene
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

/* -------------------------------------------------------------
   AUTH BRIDGE: acepta Firebase O tu JWT propio
------------------------------------------------------------- */
async function anyAuth(req, res, next) {
  const token = extractIdToken(req);
  if (!token) {
    // sin token Firebase -> intenta tu JWT
    return authenticateToken(req, res, next);
  }
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    req.firebaseUser = {
      uid: decoded.uid,
      phone: decoded.phone_number || decoded.phoneNumber || null,
      displayName: decoded.name || null,
      photoURL: decoded.picture || null,
    };
    await ensureFirebaseLinked(decoded.uid, req.firebaseUser.phone, `${req.method} /api/users${req.path}`); // cuenta antigua sin uid
    return next();
  } catch (_) {
    // no era Firebase válido -> usa tu JWT
    return authenticateToken(req, res, next);
  }
}
// Variante "opcional": identifica al usuario si puede, pero NUNCA corta la petición.
// Sin token, token inválido o caducado -> sigue como anónimo (sin req.user).
// (Antes delegaba en authenticateToken, que respondía 401/403 con un token inválido.)
async function optionalAnyAuth(req, res, next) {
  // 1) Firebase ID token
  const token = extractIdToken(req);
  if (token) {
    try {
      const decoded = await admin.auth().verifyIdToken(token);
      req.firebaseUser = {
        uid: decoded.uid,
        phone: decoded.phone_number || decoded.phoneNumber || null,
        displayName: decoded.name || null,
        photoURL: decoded.picture || null,
      };
      await ensureFirebaseLinked(decoded.uid, req.firebaseUser.phone, `${req.method} /api/users${req.path}`); // cuenta antigua sin uid
      return next();
    } catch (_) {
      // no era Firebase válido -> probamos JWT propio
    }
  }

  // 2) JWT propio: mismas fuentes y mismo id que authenticateToken, pero sin responder error
  try {
    const jwtToken = authenticateToken.extractJwtFromRequest(req);
    if (jwtToken && process.env.JWT_SECRET) {
      const decoded = jwt.verify(jwtToken, process.env.JWT_SECRET);
      const id = decoded.id ?? decoded._id ?? decoded.userId ?? decoded.sub ?? decoded.uid;
      if (id) {
        req.user = { ...(req.user || {}), ...decoded, id: String(id) };
        req.userId = String(id);
      }
    }
  } catch (_) {
    // token inválido o caducado: anónimo
  }
  return next();
}

// Garantiza req.user.id (ObjectId string de Mongo)
// - si viene de tu JWT: ya lo pone el middleware
// - si viene de Firebase: crea/encuentra el User y lo setea
async function ensureUserId(req, res, next) {
  if (req.user && req.user.id) return next();
  if (req.firebaseUser && req.firebaseUser.uid) {
    try {
      const user = await User.findOrCreateSpectator(req.firebaseUser.uid, req.firebaseUser.phone);
      req.user = { id: user._id.toString() };
      return next();
    } catch (err) {
      // Cuenta eliminada (o eliminándose): ese uid ya no tiene cuenta
      if (err && err.code === "ACCOUNT_DELETED") {
        return res.status(401).json({ error: "account_deleted", reason: "account_deleted", message: "Esta cuenta se ha eliminado" });
      }
      // El token ya es válido: un fallo aquí es del servidor (503, no 401)
      console.error("[ensureUserId] error:", err);
      return res.status(503).json({ error: "service_unavailable", message: "No se pudo resolver el usuario. Inténtalo de nuevo" });
    }
  }
  return res.status(401).json({ error: "unauthenticated", message: "Usuario no autenticado" });
}

/* -------------------------------------------------------------
   Multer + Sharp para avatar
------------------------------------------------------------- */
const ROOT_UPLOADS_DIR = path.join(__dirname, "..", "uploads");
function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    ensureDir(ROOT_UPLOADS_DIR);
    cb(null, ROOT_UPLOADS_DIR);
  },
  filename: (req, file, cb) => cb(null, Date.now() + "_" + file.originalname),
});
const upload = multer({ storage });

async function processImageToJpg(srcPath, outDir, baseName) {
  ensureDir(outDir);
  const outPath = path.join(outDir, `${baseName}.jpg`);
  try {
    await sharp(srcPath)
      .rotate()
      .resize(800, 800, { fit: "inside", withoutEnlargement: true })
      .jpeg({ quality: 82 })
      .toFile(outPath);
    return outPath;
  } catch (e) {
    const fallback = path.join(outDir, `${baseName}${path.extname(srcPath) || ""}`);
    fs.copyFileSync(srcPath, fallback);
    return fallback;
  } finally {
    try { fs.unlinkSync(srcPath); } catch {}
  }
}

/* -------------------------------------------------------------
   GET /api/users/me/attending  (ahora con anyAuth)
------------------------------------------------------------- */
router.get("/me/attending", anyAuth, ensureUserId, async (req, res) => {
  try {
    const userId = req.user.id;
    const events = await Event.find({ attendees: userId })
      // accessType/price/aforo/vendidas/tandas: para accessInfo y eventAvailability
      .select("title date image createdBy accessType price capacity ticketsSold ticketsReserved ticketTiers salesStart salesEnd minAge")
      .sort({ date: -1 })
      .lean();

    const out = events.map((e) => ({
      id: e._id.toString(),
      title: e.title,
      date: e.date,
      imageUrl: absUrlFromUpload(req, e.image),
      ...accessInfo(e), // accessType + requiresTicket: qué botón mostrar sin pedir el detalle
      ...ageInfo(e), // minAge (sin el campo = 18)
      ...eventAvailability(e), // soldOut + spotsLeft (sin consultas extra)
    }));

    res.json(out);
  } catch (err) {
    console.error("[/me/attending] error:", err);
    res.status(500).json({ error: "server_error", message: "Error obteniendo tus eventos" });
  }
});

/* -------------------------------------------------------------
   GET /api/users/me/assignable?q=&limit=
   Selector para asignar una entrada: gente a la que sigo, sin clubs
   (no tiene sentido darle una entrada a un local).
   -> { ok, users: [ { _id, username, profilePictureUrl } ] }
------------------------------------------------------------- */
router.get("/me/assignable", anyAuth, ensureUserId, async (req, res) => {
  try {
    const me = await User.findById(req.user.id).select("_id following").lean();
    if (!me) return res.status(404).json({ error: "user_not_found", ok: false, message: "Usuario no encontrado" });

    const followingIds = (Array.isArray(me.following) ? me.following : [])
      .map(String)
      .filter((id) => id !== String(me._id));
    if (!followingIds.length) return res.json({ ok: true, users: [] });

    const limitRaw = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 50;

    const filter = { _id: { $in: followingIds }, role: { $ne: "club" } };
    const q = (req.query.q || "").toString().trim().replace(/^@/, "").slice(0, 50);
    if (q) {
      // Los usernames sacados del teléfono no se buscan (se mostrarían con alias)
      filter.$and = [
        { username: new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") },
        NOT_PHONE_DERIVED_USERNAME,
      ];
    }

    const users = await User.find(filter)
      .select("_id username entityName entName phoneNumber profilePicture")
      .sort({ username: 1 })
      .limit(limit)
      .lean();

    return res.json({
      ok: true,
      users: users.map((u) => ({
        _id: String(u._id),
        username: publicUsername(u),
        displayName: publicDisplayName(u), // nombre visible (entityName / entName; si no, el username)
        profilePictureUrl: absUrlFromUpload(req, u.profilePicture),
      })),
    });
  } catch (err) {
    console.error("[GET /users/me/assignable] error:", err);
    return res.status(500).json({ error: "server_error", ok: false, message: "Error obteniendo usuarios" });
  }
});

/* -------------------------------------------------------------
   ALTA DEL ESPECTADOR (tras el SMS)
   - GET  /api/users/username-available?u=
   - POST /api/users/me/onboarding
   Reglas y estado del alta en utils/onboarding.js; edad en utils/age.js.
------------------------------------------------------------- */
const usernameCheckLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `uname:${req.user.id}`,
  handler: (req, res) => res.status(429).json({ error: "too_many_requests" }),
});

const onboardingLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `onboarding:${req.user.id}`,
  handler: (req, res) => res.status(429).json({ error: "too_many_requests" }),
});

/**
 * GET /api/users/username-available?u=pau.raset
 * 200 { available: true,  username }
 * 200 { available: false, reason: 'taken',          suggestions: [...] }
 * 200 { available: false, reason: 'invalid_format', rules }
 * 200 { available: false, reason: 'reserved',       rules, suggestions: [...] }
 * El username propio cuenta como libre. Nunca dice nada de quien lo tiene.
 */
router.get("/username-available", anyAuth, ensureUserId, usernameCheckLimiter, async (req, res) => {
  try {
    const me = await sessionUser(req);
    if (!me) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });

    const isClub = me.role === "club";
    const raw = typeof req.query.u === "string" ? req.query.u : "";
    const username = isClub ? raw.trim() : normalizeUsername(raw);

    if (!isClub) {
      const problem = usernameProblem(username);
      if (problem === "invalid_format") {
        return res.json({ available: false, reason: "invalid_format", rules: USERNAME_RULES });
      }
      if (problem === "reserved") {
        return res.json({
          available: false,
          reason: "reserved",
          rules: USERNAME_RULES,
          suggestions: await suggestUsernames(username, me._id),
        });
      }
    } else if (!username) {
      return res.json({ available: false, reason: "invalid_format", rules: USERNAME_RULES });
    }

    if (await isUsernameTaken(username, me._id)) {
      return res.json({ available: false, reason: "taken", suggestions: await suggestUsernames(username, me._id) });
    }
    return res.json({ available: true, username });
  } catch (err) {
    console.error("[GET /api/users/username-available] error:", err);
    return res.status(500).json({ error: "server_error" });
  }
});

function onboardingUserView(u) {
  return {
    _id: u._id,
    id: String(u._id),
    username: u.username,
    displayName: u.entityName || u.entName || "",
    instagram: u.instagram || "",
    birthDate: formatBirthDate(u.birthDate),
    termsAcceptedAt: u.termsAcceptedAt || null,
    termsVersion: u.termsVersion || null,
    onboardingCompletedAt: u.onboardingCompletedAt || null,
  };
}

/**
 * POST /api/users/me/onboarding
 * Body: { username, displayName, birthDate: "YYYY-MM-DD", instagram?, acceptTerms: true }
 * Solo son obligatorios los campos que falten (missingOnboarding); los que se
 * envíen se validan igual. Se comprueba en este orden y, si algo falla, no se
 * guarda nada:
 *   400 { error: 'invalid_birth_date' }
 *   403 { error: 'underage', minAge }          (y queda ageGateFailedAt: no puede reintentar)
 *   400 { error: 'terms_not_accepted' }
 *   400 { error: 'invalid_username', reason, rules }
 *   409 { error: 'username_taken', suggestions }
 *   400 { error: 'invalid_display_name', maxLength }
 *   400 { error: 'invalid_instagram' }
 *   409 { error: 'not_spectator' }             (cuentas de club: no tienen alta)
 * 200 { ok, needsOnboarding, missingOnboarding, underage, user }
 * Idempotente. Una birthDate ya guardada no cambia (la nueva se ignora).
 */
router.post("/me/onboarding", anyAuth, ensureUserId, onboardingLimiter, async (req, res) => {
  try {
    await rememberLanguageFromRequest(req, req.user.id); // Accept-Language, solo si cambia
    const me = await User.findById(req.user.id).lean();
    if (!me) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
    if (me.role === "club") {
      return res.status(409).json({ error: "not_spectator", message: "Las cuentas de club no tienen alta de espectador" });
    }

    const body = req.body || {};
    const underage = () => res.status(403).json({ error: "underage", minAge: getMinAge() });

    // 1) Intento de menor ya registrado: no se acepta otra fecha
    if (me.ageGateFailedAt) return underage();

    // 2) Fecha de nacimiento: la guardada manda; si no hay, la del cuerpo
    const storedBirth = me.birthDate || null;
    const birthDate = storedBirth || parseBirthDate(body.birthDate);
    if (!birthDate) {
      return res.status(400).json({ error: "invalid_birth_date", message: "Fecha de nacimiento no válida (YYYY-MM-DD)" });
    }

    // 3) Edad mínima ACTUAL
    if (!meetsMinAge(birthDate)) {
      if (!storedBirth) {
        // Se registra el intento SIN guardar la fecha introducida
        await User.updateOne(
          { _id: me._id, birthDate: null, ageGateFailedAt: null },
          { $set: { ageGateFailedAt: new Date() } }
        );
      }
      return underage();
    }

    const missing = missingOnboarding(me);
    const $set = {};

    // 4) Términos (obligatorio aceptarlos si están pendientes o cambió TERMS_VERSION)
    const termsPending = missing.includes("terms");
    if (termsPending && body.acceptTerms !== true) {
      return res.status(400).json({ error: "terms_not_accepted", message: "Debes aceptar los términos" });
    }

    // 5) Username
    const rawUsername = typeof body.username === "string" ? body.username : "";
    if (rawUsername.trim() && !(rawUsername.trim() === me.username && !missing.includes("username"))) {
      const username = normalizeUsername(rawUsername);
      const problem = usernameProblem(username);
      if (problem) return res.status(400).json(invalidUsernameBody(problem));
      if (await isUsernameTaken(username, me._id)) return res.status(409).json(await takenBody(username, me._id));
      if (username !== me.username) $set.username = username;
    } else if (missing.includes("username")) {
      return res.status(400).json(invalidUsernameBody("invalid_format"));
    }

    // 6) Nombre visible (se guarda en entityName / entName, como /ensure)
    if (typeof body.displayName !== "undefined" || missing.includes("displayName")) {
      const displayName = cleanDisplayName(body.displayName, me.phoneNumber);
      if (!displayName) {
        return res.status(400).json({
          error: "invalid_display_name",
          maxLength: DISPLAY_NAME_MAX,
          message: `El nombre debe tener entre 1 y ${DISPLAY_NAME_MAX} caracteres`,
        });
      }
      $set.entityName = displayName;
      $set.entName = displayName;
    }

    // 7) Instagram (opcional)
    const ig = normalizeInstagram(body.instagram);
    if (!ig) return res.status(400).json({ error: "invalid_instagram", message: "Usuario de Instagram no válido" });
    if (ig.value) $set.instagram = ig.value;

    // Guardar: todo de una vez y condicionado a que nada haya cambiado entretanto
    const now = new Date();
    if (!storedBirth) $set.birthDate = birthDate;
    if (termsPending) {
      $set.termsAcceptedAt = now;
      $set.termsVersion = currentTermsVersion();
    }
    if (!me.onboardingCompletedAt) $set.onboardingCompletedAt = now;

    let updated = me;
    if (Object.keys($set).length) {
      const filter = { _id: me._id, ageGateFailedAt: null };
      if (!storedBirth) filter.birthDate = null;
      updated = await User.findOneAndUpdate(filter, { $set }, { new: true }).lean();
      if (!updated) {
        const fresh = await User.findById(me._id).select("ageGateFailedAt").lean();
        if (fresh?.ageGateFailedAt) return underage();
        return res.status(409).json({ error: "conflict", message: "Tus datos han cambiado, vuelve a intentarlo" });
      }
    }

    const status = onboardingFields(updated);
    return res.json({
      ok: true,
      needsOnboarding: status.needsOnboarding,
      missingOnboarding: status.missingOnboarding,
      underage: status.underage,
      user: onboardingUserView(updated),
    });
  } catch (err) {
    console.error("[POST /api/users/me/onboarding] error:", err);
    return res.status(500).json({ error: "server_error" });
  }
});

/* -------------------------------------------------------------
   GET /api/users/me  (JWT o Firebase)
------------------------------------------------------------- */
router.get("/me", anyAuth, ensureUserId, async (req, res) => {
  try {
    await rememberLanguageFromRequest(req, req.user.id); // Accept-Language, solo si cambia
    const u = await User.findById(req.user.id).lean();
    if (!u) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });

    const avatarRaw = u.profilePicture || u.avatar || null;

    return res.json({
      _id: u._id,
      id: u._id,
      username: u.username,
      email: u.email || null,
      phoneNumber: u.phoneNumber || null,
      role: u.role || null,
      entName: u.entName || "",
      wUser: u.wUser || "",
      profilePicture: u.profilePicture || "",
      profilePictureUrl: absUrlFromUpload(req, avatarRaw),
      bio: u.bio || "",
      instagram: u.instagram || "",
      isPrivate: !!u.isPrivate,
      privacySettings: u.privacySettings || {},
      attendancesVisibility: u.attendancesVisibility || u.privacySettings?.attendancesVisibility || "followers",
      momentsVisibility: u.momentsVisibility || u.privacySettings?.momentsVisibility || "followers",
      locationVisibility: u.locationVisibility || u.privacySettings?.locationVisibility || "private",
      ...clubPublicPrivacyFields(u), // cuenta club: siempre pública
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
      // Alta: needsOnboarding, missingOnboarding, underage, birthDate ("YYYY-MM-DD"),
      // termsAcceptedAt, termsVersion, onboardingCompletedAt (solo para el propio usuario)
      ...onboardingFields(u),
      language: languageOf(u), // campo nuevo: es | ca | en | fr (sin valor = es)
    });
  } catch (err) {
    console.error("[GET /api/users/me] error:", err);
    return res.status(500).json({ error: "server_error", message: "No se pudo obtener el usuario actual" });
  }
});

/* -------------------------------------------------------------
   PATCH/PUT /api/users/me  (actualiza perfil)
   Campos permitidos: username, entName, entityName, wUser, instagram
   (o instagramUrl / instagramId), bio, isPrivate y privacidad, y birthDate
   UNA sola vez (ver birthDateFromBody)
   ($set parcial: solo los que llegan; un valor inválido -> 400 sin tocar nada).
   `role` NO: el rol solo lo fija el backend en sus flujos (alta, aprobación
   de un club desde el admin del registro). Si llega, se ignora en silencio
   (sin error, para no romper clientes antiguos). Antes se aceptaba y
   cualquiera podía ponerse role "club".
------------------------------------------------------------- */
/**
 * Cambios del perfil que llegan en el body, SOLO esos (para un $set parcial):
 * username, entName, wUser, isPrivate y las visibilidades (raíz o
 * privacySettings). Antes, guardar una sola visibilidad devolvía las otras
 * dos a su valor por defecto y cualquier valor raro se convertía en el
 * defecto. Ahora un valor inválido -> 400 y no se toca nada.
 * -> { set } | { error: { status, body } }
 */
function sanitizeProfileUpdate(body = {}) {
  const set = {};
  for (const k of ["username", "entName", "wUser"]) {
    if (typeof body[k] !== "undefined") set[k] = body[k];
  }
  // Nombre visible (portal de clubs): como PUT /api/auth/update, se guarda en
  // entityName y entName; vacío o de otro tipo se ignora.
  if (typeof body.entityName === "string" && body.entityName.trim()) {
    set.entityName = body.entityName.trim();
    set.entName = set.entityName;
  }
  // Instagram: el portal lo envía como instagramId (usuario) e instagramUrl;
  // la app, como instagram. Se usa el primero que llegue (instagram,
  // instagramUrl, instagramId), con las reglas del alta, y se guarda como URL
  // en User.instagram. Vacío (o null) lo borra; no válido -> 400.
  // Nunca se escribe en User.instagramId (índice único, reservado).
  const igKey = ["instagram", "instagramUrl", "instagramId"].find((k) => typeof body[k] !== "undefined");
  if (igKey) {
    const ig = normalizeInstagram(body[igKey]);
    if (!ig) {
      return {
        error: {
          status: 400,
          body: { error: "invalid_instagram", message: "El usuario o enlace de Instagram no es válido." },
        },
      };
    }
    set.instagram = ig.skip ? "" : ig.value;
  }
  if (typeof body.bio !== "undefined") {
    const bio = cleanBio(body.bio);
    if (bio.error) return { error: { status: 400, body: bio.error } };
    set.bio = bio.value;
  }
  // Idioma de la app: es | ca | en | fr (también 'ca-ES'…); otro -> 400
  if (typeof body.language !== "undefined") {
    const lang = normalizeLanguage(body.language);
    if (!lang) {
      return {
        error: {
          status: 400,
          body: { error: "invalid_language", message: "Idioma no válido. Usa es, ca, en o fr." },
        },
      };
    }
    set.language = lang;
  }
  const privacy = privacyUpdateFromBody(body);
  if (privacy.error) return { error: privacy.error };
  return { set: { ...set, ...privacy.set } };
}

/**
 * birthDate en PATCH/PUT /api/users/me: solo si la cuenta NO tiene fecha
 * guardada (una vez), con las validaciones del alta (POST /me/onboarding):
 *   409 { error: 'birthdate_locked' }    ya tiene fecha (no se puede cambiar)
 *   409 { error: 'not_spectator' }       cuentas de club
 *   400 { error: 'invalid_birth_date' }  formato YYYY-MM-DD, fecha real, no futura
 *   403 { error: 'underage', minAge }    por debajo de MIN_AGE: queda ageGateFailedAt
 *                                        (sin guardar la fecha), como en el alta
 * Si algo falla no se guarda nada del cuerpo.
 * -> { birthDate } | { error: { status, body } }
 */
async function birthDateFromBody(userId, raw) {
  const me = await User.findById(userId).select("_id role birthDate ageGateFailedAt").lean();
  if (!me) return { error: { status: 404, body: { error: "user_not_found", message: "Usuario no encontrado" } } };
  if (me.birthDate) {
    return { error: { status: 409, body: { error: "birthdate_locked", message: "La fecha de nacimiento ya está guardada y no se puede cambiar" } } };
  }
  if (me.role === "club") {
    return { error: { status: 409, body: { error: "not_spectator", message: "Las cuentas de club no tienen fecha de nacimiento" } } };
  }
  const underage = { error: { status: 403, body: { error: "underage", minAge: getMinAge() } } };
  if (me.ageGateFailedAt) return underage;
  const birthDate = parseBirthDate(raw);
  if (!birthDate) {
    return { error: { status: 400, body: { error: "invalid_birth_date", message: "Fecha de nacimiento no válida (YYYY-MM-DD)" } } };
  }
  if (!meetsMinAge(birthDate)) {
    await User.updateOne({ _id: me._id, birthDate: null, ageGateFailedAt: null }, { $set: { ageGateFailedAt: new Date() } });
    return underage;
  }
  return { birthDate };
}

// Mismo manejador para PATCH y PUT /api/users/me
async function updateMeHandler(req, res) {
  try {
    const parsed = sanitizeProfileUpdate(req.body || {});
    if (parsed.error) return res.status(parsed.error.status).json(parsed.error.body);
    const update = parsed.set;
    // Cuenta club: siempre pública. Hacerla privada o restringir una
    // visibilidad -> 400 club_always_public sin guardar nada; mandar los
    // valores públicos se acepta (no cambia nada que se vea).
    if (Object.keys(update).some(isPrivacyKey) && restrictsPrivacy(update)) {
      const who = await User.findById(req.user.id).select("_id role").lean();
      if (isClubAccount(who)) return res.status(400).json(CLUB_ALWAYS_PUBLIC);
    }
    // Fecha de nacimiento (una sola vez): se valida antes de tocar nada
    const withBirthDate = typeof (req.body || {}).birthDate !== "undefined";
    if (withBirthDate) {
      const bd = await birthDateFromBody(req.user.id, req.body.birthDate);
      if (bd.error) return res.status(bd.error.status).json(bd.error.body);
      update.birthDate = bd.birthDate;
    }
    // Sin language en el cuerpo: el de Accept-Language (solo si cambia)
    if (typeof update.language === "undefined") await rememberLanguageFromRequest(req, req.user.id);

    // Username: solo si cambia. Espectadores: formato del alta (se guarda en
    // minúsculas). Todos: único sin distinguir mayúsculas (409 username_taken).
    if (typeof update.username !== "undefined") {
      const me = await User.findById(req.user.id).select("_id role username").lean();
      if (!me) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
      const check = await checkUsernameChange(me, update.username);
      if (check.ok === false) return res.status(check.status).json(check.body);
      if (check.unchanged) delete update.username;
      else update.username = check.value;
    }
    // Nombre visible nuevo: datos de antes para copiarlo a su Club (cuenta club)
    const nameBefore = typeof update.entityName !== "undefined"
      ? await User.findById(req.user.id).select("_id role firebaseUid email entityName").lean()
      : null;
    // ¿Pasa de privado a público? (para aceptar después sus solicitudes pendientes)
    const wasPrivate = update.isPrivate === false
      ? !!(await User.findById(req.user.id).select("isPrivate").lean())?.isPrivate
      : false;
    // $set parcial: solo lo que ha llegado (sin nada que cambiar, se lee tal cual).
    // Con birthDate, solo si sigue sin fecha (dos peticiones a la vez: una gana).
    const filter = withBirthDate ? { _id: req.user.id, birthDate: null, ageGateFailedAt: null } : { _id: req.user.id };
    const user = Object.keys(update).length
      ? await User.findOneAndUpdate(filter, { $set: update }, { new: true, runValidators: true }).lean()
      : await User.findById(req.user.id).lean();
    if (!user && withBirthDate) {
      const fresh = await User.findById(req.user.id).select("birthDate ageGateFailedAt").lean();
      if (fresh?.birthDate) return res.status(409).json({ error: "birthdate_locked", message: "La fecha de nacimiento ya está guardada y no se puede cambiar" });
      if (fresh?.ageGateFailedAt) return res.status(403).json({ error: "underage", minAge: getMinAge() });
    }
    if (!user) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
    // Premios reservados por no tener fecha: pasan a canjeables (adulto) o a
    // reservados por ser menor
    if (withBirthDate) await recalcReservedRewardsAfterBirthDate(user);
    if (wasPrivate && !user.isPrivate) await acceptPendingOnPublic(user._id);
    // Cuenta club con nombre nuevo: también el name de su Club (nunca el slug)
    if (nameBefore && nameBefore.entityName !== user.entityName) await syncOwnedClubName(nameBefore, user.entityName);

    return res.json({
      _id: user._id,
      id: user._id,
      username: user.username,
      entName: user.entName || "",
      wUser: user.wUser || "",
      role: user.role || null,
      bio: user.bio || "",
      instagram: user.instagram || "",
      isPrivate: !!user.isPrivate,
      privacySettings: user.privacySettings || {},
      attendancesVisibility: user.attendancesVisibility || user.privacySettings?.attendancesVisibility || "followers",
      momentsVisibility: user.momentsVisibility || user.privacySettings?.momentsVisibility || "followers",
      locationVisibility: user.locationVisibility || user.privacySettings?.locationVisibility || "private",
      ...clubPublicPrivacyFields(user), // cuenta club: siempre pública
      profilePictureUrl: absUrlFromUpload(req, user.profilePicture || user.avatar || null),
      language: languageOf(user), // campo nuevo: es | ca | en | fr (sin valor = es)
      // Solo si se ha enviado birthDate: la fecha guardada, el estado del alta
      // (como GET /me) e isMinor (menor de 18 hoy)
      ...(withBirthDate ? { ...onboardingFields(user), isMinor: isMinorToday(user) === true } : {}),
    });
  } catch (err) {
    console.error(`[${req.method} /api/users/me] error:`, err);
    res.status(500).json({ error: "server_error", message: "No se pudo actualizar el perfil" });
  }
}

router.patch("/me", anyAuth, ensureUserId, updateMeHandler);
// Antes reenviaba la petición con router.handle({ ...req }), que perdía las
// cabeceras: siempre respondía 401. Ahora usa la misma función que PATCH.
router.put("/me", anyAuth, ensureUserId, updateMeHandler);

/* -------------------------------------------------------------
   POST /api/users/me/avatar  (subir/cambiar avatar)
------------------------------------------------------------- */

router.post("/me/avatar", anyAuth, ensureUserId, upload.single("avatar"), async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ message: 'Falta el archivo "avatar"' });

    const processedDir = ROOT_UPLOADS_DIR;
    const processedImagePath = await processImageToJpg(
      req.file.path,
      processedDir,
      `avatar-${Date.now()}-${path.parse(req.file.originalname).name}`
    );

    const rel = path
      .relative(path.join(__dirname, ".."), processedImagePath)
      .replace(/\\/g, "/");

    const user = await User.findByIdAndUpdate(
      req.user.id,
      { profilePicture: rel },
      { new: true }
    ).lean();

    return res.json({
      _id: user._id,
      id: user._id,
      profilePicture: rel,
      profilePictureUrl: absUrlFromUpload(req, rel),
    });
  } catch (err) {
    console.error("[POST /api/users/me/avatar] error:", err);
    res.status(500).json({ message: "No se pudo subir el avatar", error: err.message });
  }
});

/* -------------------------------------------------------------
   GET /api/users/:id/moments
   Fotos aprobadas subidas por un usuario en eventos/clubs.
------------------------------------------------------------- */
/**
 * Filtro para buscar un usuario por id público: _id de Mongo, uid de Firebase o username.
 * ⚠️ NUNCA por teléfono ni email: permitiría comprobar si un número tiene cuenta y de quién es.
 */
function userKeyFilter(id) {
  const key = String(id || "");
  const or = [];
  if (/^[a-fA-F0-9]{24}$/.test(key)) or.push({ _id: key });
  or.push({ firebaseUid: key });
  // Un username sacado del teléfono ("user_" + 6 dígitos) no sirve para buscar:
  // permitiría comprobar a quién pertenece un número.
  if (!looksPhoneDerived(key)) or.push({ username: key });
  return { $or: or };
}

async function resolveUserByAnyId(id) {
  return User.findOne(userKeyFilter(id)).lean();
}

// Privacidad de perfiles: TODO pasa por utils/privacy.js (canSee). Quien
// consulta se resuelve siempre a su User de Mongo (resolveViewer), también con
// token de Firebase (antes llegaba vacío y un seguidor no veía lo de "solo
// seguidores": Fallo A). Sin sesión no se ve el contenido de nadie.
function isSameUser(viewer, target) {
  return !!(viewer && target && String(viewer._id) === String(target._id));
}

/**
 * Para quien consulta, este perfil «no existe» (404 como uno inexistente):
 * hay un bloqueo entre los dos (cualquier dirección) o la cuenta está
 * suspendida por moderación. El propio usuario siempre se ve.
 */
function hiddenProfile(viewer, target) {
  if (!target || isSameUser(viewer, target)) return false;
  if (target.suspendedAt) return true;
  return !!viewer && isBlocked(viewer, target);
}

function rawPhotoValue(photo) {
  if (!photo) return '';
  return (
    photo.url ||
    photo.imageUrl ||
    photo.path ||
    photo.src ||
    photo.file ||
    photo.filename ||
    ''
  ).toString();
}

function photoReactionsSummary(photo) {
  const reactions = Array.isArray(photo?.reactions) ? photo.reactions : [];
  const byType = {};

  for (const reaction of reactions) {
    const type = (reaction?.type || '').toString().trim();
    if (!type) continue;
    byType[type] = (byType[type] || 0) + 1;
  }

  return {
    total: reactions.length,
    byType,
  };
}

router.get('/:id/moments', optionalAnyAuth, async (req, res) => {
  try {
    const target = await resolveUserByAnyId(req.params.id);
    if (!target) return res.status(404).json({ error: "user_not_found", message: 'Usuario no encontrado' });

    // Sin sesión: 401. Con sesión: canSee(viewer, target, 'moments') o 403.
    const viewer = await resolveViewer(req);
    if (!viewer) return res.status(401).json({ error: "unauthenticated", message: 'Usuario no autenticado' });
    if (hiddenProfile(viewer, target)) return res.status(404).json({ error: "user_not_found", message: 'Usuario no encontrado' });
    const targetId = String(target._id);
    const isOwner = isSameUser(viewer, target);

    if (!canSee(viewer, target, 'moments')) {
      return res.status(403).json({ error: "moments_private", message: 'Momentos privados' });
    }

    const events = await Event.find({
      'photos.by': target._id,
    })
      .select('title date image createdBy photos')
      .populate('createdBy', 'username displayName entName phoneNumber profilePicture')
      .sort({ date: -1, updatedAt: -1 })
      .lean();

    const moments = [];

    for (const event of events) {
      const eventId = String(event._id);
      const eventTitle = event.title || 'Evento NightVibe';
      const club = event.createdBy || null;

      const photos = Array.isArray(event.photos) ? event.photos : [];
      for (const photo of photos) {
        if (!photo?.by || String(photo.by) !== targetId) continue;
        if (photo.hiddenAt) continue; // oculta por moderación: para todos, también su autor

        const status = (photo.status || '').toString().toLowerCase();
        const validationResult = (photo.validationResult || '').toString().toLowerCase();
        const isApproved =
          status === 'approved' ||
          validationResult === 'approved' ||
          validationResult === 'valid';

        // Para terceros solo mostramos momentos aprobados. El dueño puede ver también pendientes/rechazados.
        if (!isOwner && !isApproved) continue;

        const reactions = photoReactionsSummary(photo);
        const photoUrl = absUrlFromUpload(req, rawPhotoValue(photo));
        if (!photoUrl) continue;

        moments.push({
          id: photo.photoId || `${eventId}:${rawPhotoValue(photo)}`,
          photoId: photo.photoId || '',
          photoUrl,
          uploadedAt: photo.uploadedAt || photo.createdAt || event.date || null,
          status: photo.status || null,
          validationResult: photo.validationResult || null,
          isApproved,
          reactionsTotal: reactions.total,
          reactionsByType: reactions.byType,
          event: {
            id: eventId,
            title: eventTitle,
            imageUrl: absUrlFromUpload(req, event.image),
            date: event.date || null,
          },
          club: club
            ? {
                id: String(club._id || ''),
                username: publicUsername(club),
                displayName: publicDisplayName(club),
                profilePictureUrl: absUrlFromUpload(req, club.profilePicture),
              }
            : null,
        });
      }
    }

    moments.sort((a, b) => {
      const ad = a.uploadedAt ? new Date(a.uploadedAt).getTime() : 0;
      const bd = b.uploadedAt ? new Date(b.uploadedAt).getTime() : 0;
      return bd - ad;
    });

    const limit = Math.min(Math.max(parseInt(req.query.limit || '60', 10) || 60, 1), 120);

    return res.json({
      ok: true,
      userId: targetId,
      count: moments.length,
      moments: moments.slice(0, limit),
    });
  } catch (err) {
    console.error('[GET /users/:id/moments]', err);
    return res.status(500).json({ error: "server_error", message: 'Error obteniendo momentos del usuario' });
  }
});


/* -------------------------------------------------------------
   GET /api/users/:id/club-moments
   Fotos aprobadas subidas por asistentes en eventos creados por un club.
   Sin las de eventos en borrador (isPublished: false), como el resto del
   perfil público del club (eventsCount, /:id/events).
------------------------------------------------------------- */
router.get('/:id/club-moments', optionalAnyAuth, async (req, res) => {
  try {
    const clubUser = await resolveUserByAnyId(req.params.id);
    if (!clubUser) return res.status(404).json({ error: "club_not_found", message: 'Club no encontrado' });

    const clubId = String(clubUser._id);

    const events = await Event.find({
      createdBy: clubUser._id,
      isPublished: { $ne: false }, // borradores fuera (los antiguos sin el campo cuentan como publicados)
      photos: { $exists: true, $ne: [] },
    })
      .select('title date image createdBy photos')
      .populate('createdBy', 'username displayName entName phoneNumber profilePicture')
      .populate('photos.by', 'username displayName phoneNumber profilePicture')
      .sort({ date: -1, updatedAt: -1 })
      .lean();

    const moments = [];

    for (const event of events) {
      const eventId = String(event._id);
      const eventTitle = event.title || 'Evento NightVibe';
      const club = event.createdBy || clubUser;
      const photos = Array.isArray(event.photos) ? event.photos : [];

      for (const photo of photos) {
        if (photo?.hiddenAt) continue; // oculta por moderación
        const status = (photo.status || '').toString().toLowerCase();
        const validationResult = (photo.validationResult || '').toString().toLowerCase();
        const isApproved =
          status === 'approved' ||
          validationResult === 'approved' ||
          validationResult === 'valid';

        // En perfiles de club solo mostramos contenido ya aprobado/validado.
        if (!isApproved) continue;

        const photoUrl = absUrlFromUpload(req, rawPhotoValue(photo));
        if (!photoUrl) continue;

        const uploader = photo.by && typeof photo.by === 'object' ? photo.by : null;
        const reactions = photoReactionsSummary(photo);

        moments.push({
          id: photo.photoId || `${eventId}:${rawPhotoValue(photo)}`,
          photoId: photo.photoId || '',
          photoUrl,
          uploadedAt: photo.uploadedAt || photo.createdAt || event.date || null,
          status: photo.status || null,
          validationResult: photo.validationResult || null,
          isApproved,
          reactionsTotal: reactions.total,
          reactionsByType: reactions.byType,
          event: {
            id: eventId,
            title: eventTitle,
            imageUrl: absUrlFromUpload(req, event.image),
            date: event.date || null,
          },
          club: {
            id: String(club._id || clubId),
            username: publicUsername(club),
            displayName: publicDisplayName(club),
            profilePictureUrl: absUrlFromUpload(req, club.profilePicture),
          },
          uploader: uploader
            ? {
                id: String(uploader._id || ''),
                username: publicUsername(uploader),
                displayName: publicDisplayName(uploader),
                profilePictureUrl: absUrlFromUpload(req, uploader.profilePicture),
              }
            : {
                id: photo.by ? String(photo.by) : '',
                username: publicStoredName(photo.byUsername, photo.by) || '',
                displayName: publicStoredName(photo.byUsername, photo.by) || '',
                profilePictureUrl: null,
              },
        });
      }
    }

    moments.sort((a, b) => {
      const ad = a.uploadedAt ? new Date(a.uploadedAt).getTime() : 0;
      const bd = b.uploadedAt ? new Date(b.uploadedAt).getTime() : 0;
      return bd - ad;
    });

    const limit = Math.min(Math.max(parseInt(req.query.limit || '80', 10) || 80, 1), 160);

    return res.json({
      ok: true,
      clubId,
      count: moments.length,
      moments: moments.slice(0, limit),
    });
  } catch (err) {
    console.error('[GET /users/:id/club-moments]', err);
    return res.status(500).json({ error: "server_error", message: 'Error obteniendo momentos del club' });
  }
});

/* =============================================================
   NUEVOS ENDPOINTS PARA HIDRATAR ASISTENTES (no tocan nada más)
   - GET /api/users/:id
   - GET /api/users?ids=a,b,c
   - POST /api/users/batch
   - GET /api/users/:id/avatar
   (Colocados después de /me* para evitar conflictos de orden)
============================================================= */

// GET /api/users/:id/attending  -> lista de eventos donde el usuario asiste
router.get("/:id/attending", optionalAnyAuth, async (req, res) => {
  try {
    const user = await User.findOne(userKeyFilter(req.params.id))
      .select("_id firebaseUid role isPrivate followers privacySettings attendancesVisibility suspendedAt") // role: un club siempre es público
      .lean();
    if (!user) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });

    // Sin sesión: 401. Con sesión: canSee(viewer, user, 'attendances') o 403.
    const viewer = await resolveViewer(req);
    if (!viewer) return res.status(401).json({ error: "unauthenticated", message: "Usuario no autenticado" });
    if (hiddenProfile(viewer, user)) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
    if (!canSee(viewer, user, "attendances")) {
      return res.status(403).json({ error: "attendances_private", message: "Asistencias privadas" });
    }

    const events = await Event.find({ attendees: user._id })
      // accessType/price/aforo/vendidas/tandas: para accessInfo y eventAvailability
      .select("title date image createdBy accessType price capacity ticketsSold ticketsReserved ticketTiers salesStart salesEnd minAge")
      .sort({ date: -1 })
      .lean();

    const out = events.map((e) => ({
      id: e._id.toString(),
      title: e.title,
      date: e.date,
      imageUrl: absUrlFromUpload(req, e.image),
      ...accessInfo(e), // accessType + requiresTicket: qué botón mostrar sin pedir el detalle
      ...ageInfo(e), // minAge (sin el campo = 18)
      ...eventAvailability(e), // soldOut + spotsLeft (sin consultas extra)
    }));

    return res.json(out);
  } catch (err) {
    console.error("[GET /users/:id/attending]", err);
    return res.status(500).json({ error: "server_error", message: "Error obteniendo eventos asistidos" });
  }
});

/* -------------------------------------------------------------
   EVENTOS DE UN CLUB (perfil público)
   GET /api/users/:id/events?limit=&cursor=  -> { items, nextCursor }
   - Solo usuarios con rol club (si no, 404). Bloqueo o suspensión: 404.
   - Eventos PUBLICADOS con el mismo criterio que eventsCount del perfil
     (utils/clubEvents.clubUserPublishedEventsFilter).
   - Orden: primero los próximos (no terminados: endAt o, si falta, la fecha
     >= ahora), del más cercano al más lejano; después los pasados, del más
     reciente al más antiguo. Fecha = startAt o, en eventos antiguos, date.
   - Cada evento: el mismo objeto que GET /api/events (formatEventCard):
     attendeesCount + iAttend, sin attendees ni datos personales.
   - Consultas por página: 1-2 agregaciones (próximos y, si no llenan la
     página, pasados) + 1 para los creadores. Sin N+1.
------------------------------------------------------------- */
const CLUB_EVENTS_PAGE_DEFAULT = 20;
const CLUB_EVENTS_PAGE_MAX = 50;
const encodeEventsCursor = (c) => Buffer.from(JSON.stringify(c)).toString("base64url");
function decodeEventsCursor(raw) {
  try {
    const c = JSON.parse(Buffer.from(String(raw), "base64url").toString("utf8"));
    if (!c || (c.s !== "u" && c.s !== "p")) return null;
    if (!/^[a-fA-F0-9]{24}$/.test(String(c.i || ""))) return null;
    if (c.t !== null && !Number.isFinite(c.t)) return null;
    return c;
  } catch (_) {
    return null;
  }
}

router.get("/:id/events", optionalAnyAuth, async (req, res) => {
  try {
    const user = await User.findOne(userKeyFilter(req.params.id))
      .select("_id role firebaseUid email suspendedAt blockedUsers")
      .lean();
    if (!user || user.role !== "club") return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
    const viewer = await resolveViewer(req);
    if (hiddenProfile(viewer, user)) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });

    const limitRaw = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(limitRaw)
      ? Math.min(Math.max(limitRaw, 1), CLUB_EVENTS_PAGE_MAX)
      : CLUB_EVENTS_PAGE_DEFAULT;
    let cursor = null;
    if (req.query.cursor) {
      cursor = decodeEventsCursor(req.query.cursor);
      if (!cursor) return res.status(400).json({ message: "Cursor no válido", reason: "invalid_cursor" });
    }

    const { clubUserPublishedEventsFilter } = require("../utils/clubEvents");
    const filter = await clubUserPublishedEventsFilter(user);
    const now = new Date();
    const whenExpr = { $ifNull: ["$startAt", "$date"] };

    // Un tramo: s 'u' (próximos, ascendente) o 'p' (pasados, descendente)
    const segment = async (s, after, n) => {
      const upcoming = s === "u";
      const dir = upcoming ? 1 : -1;
      const pipeline = [
        { $match: filter },
        { $project: { qrToken: 0 } }, // secreto del QR: nunca (en find va con select:false)
        { $addFields: { _when: whenExpr } },
        { $addFields: { _end: { $ifNull: ["$endAt", "$_when"] } } },
        { $match: upcoming ? { _end: { $gte: now } } : { $expr: { $not: [{ $gte: ["$_end", now] }] } } },
      ];
      if (after) {
        const t = after.t === null ? null : new Date(after.t);
        const i = new mongoose.Types.ObjectId(after.i);
        const cmp = upcoming ? "$gt" : "$lt";
        pipeline.push({
          $match: {
            $expr: {
              $or: [
                { [cmp]: ["$_when", t] },
                { $and: [{ $eq: ["$_when", t] }, { [cmp]: ["$_id", i] }] },
              ],
            },
          },
        });
      }
      pipeline.push({ $sort: { _when: dir, _id: dir } }, { $limit: n });
      return Event.aggregate(pipeline);
    };

    // Página: sigue en el tramo del cursor; si los próximos no la llenan, pasados
    let rows = [];
    let lastSeg = cursor ? cursor.s : "u";
    if (lastSeg === "u") {
      rows = (await segment("u", cursor, limit + 1)).map((e) => ({ e, s: "u" }));
    }
    if (rows.length <= limit) {
      const pastAfter = cursor && cursor.s === "p" ? cursor : null;
      const need = limit + 1 - rows.length;
      const past = await segment("p", pastAfter, need);
      rows = rows.concat(past.map((e) => ({ e, s: "p" })));
    }
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const nextCursor =
      hasMore && last
        ? encodeEventsCursor({ s: last.s, t: last.e._when ? new Date(last.e._when).getTime() : null, i: String(last.e._id) })
        : null;

    // Creadores (como el populate de GET /api/events): UNA consulta por página
    const creatorIds = [...new Set(page.map((r) => r.e.createdBy && String(r.e.createdBy)).filter(Boolean))];
    const creators = creatorIds.length
      ? await User.find({ _id: { $in: creatorIds } }).select("username phoneNumber profilePicture displayName").lean()
      : [];
    const creatorById = new Map(creators.map((u) => [String(u._id), u]));

    const { formatEventCard } = require("./eventRoutes");
    const viewerId = viewer && viewer._id ? String(viewer._id) : "";
    const items = page.map(({ e }) => {
      const { _when, _end, ...ev } = e; // eslint-disable-line no-unused-vars
      ev.createdBy = ev.createdBy ? creatorById.get(String(ev.createdBy)) || null : null;
      return formatEventCard(req, ev, viewerId);
    });

    return res.json({ items, nextCursor });
  } catch (err) {
    console.error("[GET /users/:id/events]", err);
    return res.status(500).json({ error: "server_error", message: "Error obteniendo los eventos" });
  }
});

// GET /api/users/:id  -> admite _id Mongo, firebaseUid o username (NO teléfono)
router.get("/:id", optionalAnyAuth, async (req, res) => {
  try {
    const id = req.params.id;
    const user = await User.findOne(userKeyFilter(id))
      // Incluimos posibles campos sociales si existen (arrays o counters)
      .select(
        // phoneNumber: solo para detectar usernames sacados del teléfono; nunca se devuelve
        // role/instagram: perfil público; email: solo para encontrar su Club (eventsCount), nunca se devuelve
        "username displayName entityName entName phoneNumber profilePicture bio suspendedAt followers following followersCount followingCount firebaseUid isPrivate privacySettings attendancesVisibility momentsVisibility locationVisibility role instagram email"
      )
      .lean();

    if (!user) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });

    // Quien consulta (null sin sesión): los datos básicos se devuelven igual;
    // el contenido (asistencias, momentos) según canSee (utils/privacy.js).
    const viewer = await resolveViewer(req);
    // Bloqueo (cualquier dirección) o cuenta suspendida: como si no existiera
    if (hiddenProfile(viewer, user)) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
    const isOwner = isSameUser(viewer, user);

    // Followers/Following: soporta dos esquemas comunes
    // - arrays: user.followers / user.following
    // - counters: user.followersCount / user.followingCount
    const followersCount = Array.isArray(user.followers)
      ? user.followers.length
      : Number(user.followersCount || 0);

    const followingCount = Array.isArray(user.following)
      ? user.following.length
      : Number(user.followingCount || 0);

    const attendancesVisibility = visibilityOf(user, "attendancesVisibility");
    const momentsVisibility = visibilityOf(user, "momentsVisibility");
    const locationVisibility = visibilityOf(user, "locationVisibility");
    // canViewContent: false -> la app enseña el aviso de "Perfil privado"
    const canViewContent = canSee(viewer, user, "profile");
    const canSeeAttendances = canSee(viewer, user, "attendances");
    const canSeeMoments = canSee(viewer, user, "moments");
    // "Dónde sales" (locationVisibility): solo el ajuste; no hay datos de ubicación.
    // Mismas reglas que el resto (perfil privado: solo seguidores aceptados).
    const canSeeLocation = isOwner || (canViewContent && (
      locationVisibility === "public" ||
      (locationVisibility === "followers" && isAcceptedFollower(viewer, user))
    ));
    // Estado de seguimiento calculado (sin listas): botón Seguir/Solicitado/Siguiendo
    const rel = await followState(viewer && viewer._id, user._id);

    // Attendances: contamos eventos donde el usuario aparece en `attendees`.
    // El número se ve SIEMPRE (como seguidores/seguidos), también con
    // canSeeAttendances / canViewContent false: solo se oculta el detalle
    // (GET /:id/attending sigue dando 403). Es solo un número: ni ids ni fechas.
    let attendancesCount = 0;
    try {
      attendancesCount = await Event.countDocuments({ attendees: user._id });
    } catch (_) {
      attendancesCount = 0;
    }

    // Clubs: número de eventos publicados (null = no es club -> no se envía)
    let eventsCount = null;
    if (user.role === "club") {
      try {
        eventsCount = await clubUserPublishedEventsCount(user);
      } catch (_) {
        eventsCount = 0;
      }
    }

    return res.json({
      id: String(user._id || id),
      // El dueño ve su username guardado; los demás, el público (nunca del teléfono)
      username: isOwner ? user.username || "" : publicUsername(user),
      // Nombre público real (como GET /api/auth/:userId): club -> entityName o
      // entName; usuario -> su nombre visible (entityName) o, si no, el
      // username público. Nunca algo sacado del teléfono (alias neutro).
      // Antes leía user.displayName, que no existe en el esquema: siempre "".
      displayName: publicDisplayName(user),
      profilePicture: user.profilePicture || null,
      avatarUrl: absUrlFromUpload(req, user.profilePicture),
      // La bio se ve siempre, también en un perfil privado (como en Instagram)
      bio: user.bio || "",
      followersCount,
      followingCount,
      attendancesCount,
      isPrivate: effectiveIsPrivate(user), // cuenta club: siempre false
      canViewContent,
      isFollowing: rel.isFollowing, // relación completa
      requestPending: rel.requestPending, // solicitud mía pendiente (solo perfil privado)
      followsMe: rel.followsMe, // este perfil me sigue
      privacySettings: {
        attendancesVisibility,
        momentsVisibility,
        locationVisibility,
      },
      canSeeAttendances,
      canSeeMoments,
      canSeeLocation,
      // Solo "club" o "spectator" (cualquier otro valor guardado -> "spectator")
      role: user.role === "club" ? "club" : "spectator",
      // Lo decide el usuario: se ve siempre, también en un perfil privado (como la bio)
      instagram: instagramHandle(user.instagram),
      ...(eventsCount !== null ? { eventsCount } : {}),
    });
  } catch (err) {
    console.error("[GET /users/:id]", err);
    return res.status(500).json({ error: "server_error", message: "Error interno" });
  }
});

/* -------------------------------------------------------------
   BATCH DE AVATARES (asistentes de un evento en la app)
   Requieren auth. Solo aceptan _id de Mongo o uid de Firebase: nada de
   teléfono ni username como clave (permitía comprobar si un número tiene
   cuenta y obtener su _id). Solo devuelve lo necesario para pintar un avatar.
------------------------------------------------------------- */
const BATCH_MAX_IDS = 100;

async function findUsersForAvatars(req, rawIds) {
  const ids = [...new Set(rawIds.map((s) => String(s).trim()).filter(Boolean))].slice(0, BATCH_MAX_IDS);
  if (!ids.length) return [];

  const byObjectId = ids.filter((s) => /^[a-fA-F0-9]{24}$/.test(s));
  const users = await User.find({
    $or: [
      { _id: { $in: byObjectId } },
      { firebaseUid: { $in: ids } },
    ],
  })
    .select("username displayName entityName entName phoneNumber profilePicture")
    .lean();

  return users.map((u) => ({
    id: String(u._id),
    username: publicUsername(u),
    // Nombre visible (entityName / entName); "" si no tiene, como antes (la app
    // usa el vacío para saber que falta). Antes solo miraba displayName, que no
    // es un campo del esquema: salía siempre "".
    displayName: u.entityName || u.entName || u.displayName ? publicDisplayName(u) : "",
    profilePicture: u.profilePicture || null,
    avatarUrl: absUrlFromUpload(req, u.profilePicture),
  }));
}

// GET /api/users?ids=a,b,c  -> batch por querystring
router.get("/", anyAuth, ensureUserId, async (req, res) => {
  try {
    const idsRaw = (req.query.ids || "").toString();
    if (!idsRaw) return res.json([]);
    res.json(await findUsersForAvatars(req, idsRaw.split(",")));
  } catch (err) {
    console.error("[GET /users?ids]", err);
    res.status(500).json({ error: "server_error", message: "Error interno" });
  }
});

// POST /api/users/batch  -> { ids: [...] }
router.post("/batch", anyAuth, ensureUserId, async (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
    if (!ids.length) return res.json([]);
    res.json(await findUsersForAvatars(req, ids));
  } catch (err) {
    console.error("[POST /users/batch]", err);
    res.status(500).json({ error: "server_error", message: "Error interno" });
  }
});

/* -------------------------------------------------------------
   GET /api/users/:id/avatar  -> redirige a la imagen real
   ⚠️ SIN auth a propósito: la app la usa directamente como `src` de una
   imagen (no puede mandar cabeceras).
   Usuario inexistente y usuario sin avatar devuelven EXACTAMENTE lo mismo
   (imagen por defecto, 200), para no revelar si una cuenta existe.
   Los avatares subidos tienen nombre único (avatar-<timestamp>-...), así que
   basta con cachear la redirección unos minutos.
------------------------------------------------------------- */
const DEFAULT_AVATAR_PATH = path.join(__dirname, "..", "assets", "default-avatar.png");
const AVATAR_CACHE_CONTROL = "public, max-age=300"; // 5 min

function sendDefaultAvatar(res) {
  res.set("Cache-Control", AVATAR_CACHE_CONTROL);
  return res.sendFile(DEFAULT_AVATAR_PATH, { cacheControl: false });
}

router.get("/:id/avatar", async (req, res) => {
  try {
    const user = await User.findOne(userKeyFilter(req.params.id))
      .select("profilePicture")
      .lean();

    const url = user?.profilePicture ? absUrlFromUpload(req, user.profilePicture) : null;
    if (!url) return sendDefaultAvatar(res);

    res.set("Cache-Control", AVATAR_CACHE_CONTROL);
    return res.redirect(url);
  } catch (err) {
    console.error("[GET /users/:id/avatar]", err);
    // También aquí la imagen por defecto: un error no debe distinguirse de "sin avatar"
    return sendDefaultAvatar(res);
  }
});

module.exports = router;
// Mismos middlewares para routes/accountRoutes.js (ajustes de cuenta)
module.exports.anyAuth = anyAuth;
module.exports.ensureUserId = ensureUserId;
module.exports.extractIdToken = extractIdToken;
module.exports.absUrlFromUpload = absUrlFromUpload;
