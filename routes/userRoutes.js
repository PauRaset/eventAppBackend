// routes/userRoutes.js
const express = require("express");
const router = express.Router();
const path = require("path");
const fs = require("fs");
const multer = require("multer");
const sharp = require("sharp");

const User = require("../models/User");
const Event = require("../models/Event");
const { accessInfo } = require("../utils/accessType");
const { ageInfo } = require("../utils/eventAge"); // minAge del evento (M1)
const { eventAvailability } = require("../utils/stock");
const { resolveViewerId } = require("../utils/privacy");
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
} = require("../utils/onboarding");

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
      // El token ya es válido: un fallo aquí es del servidor (503, no 401)
      console.error("[ensureUserId] error:", err);
      return res.status(503).json({ error: "service_unavailable", message: "No se pudo resolver el usuario. Inténtalo de nuevo" });
    }
  }
  return res.status(401).json({ message: "Usuario no autenticado" });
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
    res.status(500).json({ message: "Error obteniendo tus eventos" });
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
    if (!me) return res.status(404).json({ ok: false, message: "Usuario no encontrado" });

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
      .select("_id username phoneNumber profilePicture")
      .sort({ username: 1 })
      .limit(limit)
      .lean();

    return res.json({
      ok: true,
      users: users.map((u) => ({
        _id: String(u._id),
        username: publicUsername(u),
        profilePictureUrl: absUrlFromUpload(req, u.profilePicture),
      })),
    });
  } catch (err) {
    console.error("[GET /users/me/assignable] error:", err);
    return res.status(500).json({ ok: false, message: "Error obteniendo usuarios" });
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
    if (!me) return res.status(404).json({ message: "Usuario no encontrado" });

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
    const me = await User.findById(req.user.id).lean();
    if (!me) return res.status(404).json({ message: "Usuario no encontrado" });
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
    const u = await User.findById(req.user.id).lean();
    if (!u) return res.status(404).json({ message: "Usuario no encontrado" });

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
      isPrivate: !!u.isPrivate,
      privacySettings: u.privacySettings || {},
      attendancesVisibility: u.attendancesVisibility || u.privacySettings?.attendancesVisibility || "followers",
      momentsVisibility: u.momentsVisibility || u.privacySettings?.momentsVisibility || "followers",
      locationVisibility: u.locationVisibility || u.privacySettings?.locationVisibility || "private",
      createdAt: u.createdAt,
      updatedAt: u.updatedAt,
      // Alta: needsOnboarding, missingOnboarding, underage, birthDate ("YYYY-MM-DD"),
      // termsAcceptedAt, termsVersion, onboardingCompletedAt (solo para el propio usuario)
      ...onboardingFields(u),
    });
  } catch (err) {
    console.error("[GET /api/users/me] error:", err);
    return res.status(500).json({ message: "No se pudo obtener el usuario actual" });
  }
});

/* -------------------------------------------------------------
   PATCH/PUT /api/users/me  (actualiza perfil)
   Campos permitidos: username, entName, wUser, isPrivate y privacidad.
   `role` NO: el rol solo lo fija el backend en sus flujos (alta, aprobación
   de un club desde el admin del registro). Si llega, se ignora en silencio
   (sin error, para no romper clientes antiguos). Antes se aceptaba y
   cualquiera podía ponerse role "club".
------------------------------------------------------------- */
function normalizeVisibility(value, fallback = "followers") {
  const raw = (value || fallback).toString().toLowerCase().trim();
  if (["public", "followers", "private"].includes(raw)) return raw;
  return fallback;
}

function sanitizeProfileUpdate(body) {
  const allowed = ["username", "entName", "wUser", "isPrivate"];
  const out = {};

  for (const k of allowed) {
    if (typeof body[k] !== "undefined") out[k] = body[k];
  }

  const incomingPrivacy = body.privacySettings && typeof body.privacySettings === "object"
    ? body.privacySettings
    : {};

  const attendancesVisibility = normalizeVisibility(
    body.attendancesVisibility || incomingPrivacy.attendancesVisibility,
    "followers"
  );
  const momentsVisibility = normalizeVisibility(
    body.momentsVisibility || incomingPrivacy.momentsVisibility,
    "followers"
  );
  const locationVisibility = normalizeVisibility(
    body.locationVisibility || incomingPrivacy.locationVisibility,
    "private"
  );

  if (
    typeof body.attendancesVisibility !== "undefined" ||
    typeof body.momentsVisibility !== "undefined" ||
    typeof body.locationVisibility !== "undefined" ||
    body.privacySettings
  ) {
    out.attendancesVisibility = attendancesVisibility;
    out.momentsVisibility = momentsVisibility;
    out.locationVisibility = locationVisibility;
    out.privacySettings = {
      attendancesVisibility,
      momentsVisibility,
      locationVisibility,
    };
  }

  return out;
}

// Mismo manejador para PATCH y PUT /api/users/me
async function updateMeHandler(req, res) {
  try {
    const update = sanitizeProfileUpdate(req.body);

    // Username: solo si cambia. Espectadores: formato del alta (se guarda en
    // minúsculas). Todos: único sin distinguir mayúsculas (409 username_taken).
    if (typeof update.username !== "undefined") {
      const me = await User.findById(req.user.id).select("_id role username").lean();
      if (!me) return res.status(404).json({ message: "Usuario no encontrado" });
      const check = await checkUsernameChange(me, update.username);
      if (check.ok === false) return res.status(check.status).json(check.body);
      if (check.unchanged) delete update.username;
      else update.username = check.value;
    }
    const user = await User.findByIdAndUpdate(req.user.id, update, { new: true }).lean();
    if (!user) return res.status(404).json({ message: "Usuario no encontrado" });

    return res.json({
      _id: user._id,
      id: user._id,
      username: user.username,
      entName: user.entName || "",
      wUser: user.wUser || "",
      role: user.role || null,
      isPrivate: !!user.isPrivate,
      privacySettings: user.privacySettings || {},
      attendancesVisibility: user.attendancesVisibility || user.privacySettings?.attendancesVisibility || "followers",
      momentsVisibility: user.momentsVisibility || user.privacySettings?.momentsVisibility || "followers",
      locationVisibility: user.locationVisibility || user.privacySettings?.locationVisibility || "private",
      profilePictureUrl: absUrlFromUpload(req, user.profilePicture || user.avatar || null),
    });
  } catch (err) {
    console.error(`[${req.method} /api/users/me] error:`, err);
    res.status(500).json({ message: "No se pudo actualizar el perfil" });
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

// _id de Mongo de quien consulta ('' sin sesión), con token de Firebase o JWT.
// Antes, con Firebase, req.user no existía en estas rutas (optionalAnyAuth
// solo rellena req.firebaseUser) y el viewer llegaba vacío: un seguidor no
// veía el contenido "solo seguidores". Lógica única en utils/privacy.js.
const resolveViewerMongoId = resolveViewerId;

function userFollowsTarget(viewerId, targetUser) {
  if (!viewerId || !targetUser) return false;

  const followers = Array.isArray(targetUser.followers) ? targetUser.followers : [];
  return followers.some((id) => String(id) === String(viewerId));
}

function visibilityFor(targetUser, key, fallback) {
  const nested = targetUser?.privacySettings && typeof targetUser.privacySettings === "object"
    ? targetUser.privacySettings[key]
    : null;
  return normalizeVisibility(targetUser?.[key] || nested, fallback);
}

function canViewByVisibility({ visibility, isOwner, viewerId, targetUser }) {
  if (isOwner) return true;
  if (visibility === "public") return true;
  if (visibility === "followers") return userFollowsTarget(viewerId, targetUser);
  return false;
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
    if (!target) return res.status(404).json({ message: 'Usuario no encontrado' });

    const viewerId = await resolveViewerMongoId(req);
    const targetId = String(target._id);
    const targetUid = target.firebaseUid ? String(target.firebaseUid) : '';
    const viewerUid = req.firebaseUser && req.firebaseUser.uid ? String(req.firebaseUser.uid) : '';
    const isOwner =
      (viewerId && viewerId === targetId) ||
      (viewerUid && targetUid && viewerUid === targetUid);

    const momentsVisibility = visibilityFor(target, "momentsVisibility", target.isPrivate ? "followers" : "public");
    const canSeeMoments = canViewByVisibility({
      visibility: momentsVisibility,
      isOwner,
      viewerId,
      targetUser: target,
    });

    if (!canSeeMoments) {
      return res.status(403).json({ message: 'Momentos privados' });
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
    return res.status(500).json({ message: 'Error obteniendo momentos del usuario' });
  }
});


/* -------------------------------------------------------------
   GET /api/users/:id/club-moments
   Fotos aprobadas subidas por asistentes en eventos creados por un club.
------------------------------------------------------------- */
router.get('/:id/club-moments', optionalAnyAuth, async (req, res) => {
  try {
    const clubUser = await resolveUserByAnyId(req.params.id);
    if (!clubUser) return res.status(404).json({ message: 'Club no encontrado' });

    const clubId = String(clubUser._id);

    const events = await Event.find({
      createdBy: clubUser._id,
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
    return res.status(500).json({ message: 'Error obteniendo momentos del club' });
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
      .select("_id firebaseUid isPrivate followers privacySettings attendancesVisibility")
      .lean();
    if (!user) return res.status(404).json({ message: "Usuario no encontrado" });

    // Privacy gate: si el perfil es privado, solo el dueño puede ver asistencias.
    const viewerMongoId = await resolveViewerId(req); // _id de Mongo también con token de Firebase
    const viewerUid = req.firebaseUser && req.firebaseUser.uid ? String(req.firebaseUser.uid) : "";
    const targetMongoId = String(user._id);
    const targetUid = user.firebaseUid ? String(user.firebaseUid) : "";
    const isOwner = (viewerMongoId && viewerMongoId === targetMongoId) || (viewerUid && targetUid && viewerUid === targetUid);

    const attendancesVisibility = visibilityFor(user, "attendancesVisibility", user.isPrivate ? "followers" : "public");
    const canSeeAttendances = canViewByVisibility({
      visibility: attendancesVisibility,
      isOwner,
      viewerId: viewerMongoId,
      targetUser: user,
    });

    if (!canSeeAttendances) {
      return res.status(403).json({ message: "Asistencias privadas" });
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
    return res.status(500).json({ message: "Error obteniendo eventos asistidos" });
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
        "username displayName phoneNumber profilePicture followers following followersCount followingCount firebaseUid isPrivate privacySettings attendancesVisibility momentsVisibility locationVisibility"
      )
      .lean();

    if (!user) return res.status(404).json({ message: "Usuario no encontrado" });

    const viewerMongoId = await resolveViewerId(req); // _id de Mongo también con token de Firebase
    const viewerUid = req.firebaseUser && req.firebaseUser.uid ? String(req.firebaseUser.uid) : "";
    const targetMongoId = String(user._id);
    const targetUid = user.firebaseUid ? String(user.firebaseUid) : "";
    const isOwner = (viewerMongoId && viewerMongoId === targetMongoId) || (viewerUid && targetUid && viewerUid === targetUid);

    // Followers/Following: soporta dos esquemas comunes
    // - arrays: user.followers / user.following
    // - counters: user.followersCount / user.followingCount
    const followersCount = Array.isArray(user.followers)
      ? user.followers.length
      : Number(user.followersCount || 0);

    const followingCount = Array.isArray(user.following)
      ? user.following.length
      : Number(user.followingCount || 0);

    const attendancesVisibility = visibilityFor(user, "attendancesVisibility", user.isPrivate ? "followers" : "public");
    const momentsVisibility = visibilityFor(user, "momentsVisibility", user.isPrivate ? "followers" : "public");
    const locationVisibility = visibilityFor(user, "locationVisibility", "private");
    const canSeeAttendances = canViewByVisibility({
      visibility: attendancesVisibility,
      isOwner,
      viewerId: viewerMongoId,
      targetUser: user,
    });

    // Attendances: contamos eventos donde el usuario aparece en `attendees`
    let attendancesCount = 0;
    try {
      // Si el perfil es privado, ocultamos el contador a terceros (solo dueño).
      if (canSeeAttendances) {
        attendancesCount = await Event.countDocuments({ attendees: user._id });
      } else {
        attendancesCount = 0;
      }
    } catch (_) {
      attendancesCount = 0;
    }

    return res.json({
      id: String(user._id || id),
      // El dueño ve su username guardado; los demás, el público (nunca del teléfono)
      username: isOwner ? user.username || "" : publicUsername(user),
      displayName: user.displayName ? (isOwner ? user.displayName : publicDisplayName(user)) : "",
      profilePicture: user.profilePicture || null,
      avatarUrl: absUrlFromUpload(req, user.profilePicture),
      followersCount,
      followingCount,
      attendancesCount,
      isPrivate: !!user.isPrivate,
      privacySettings: {
        attendancesVisibility,
        momentsVisibility,
        locationVisibility,
      },
      canSeeAttendances,
      canSeeMoments: canViewByVisibility({
        visibility: momentsVisibility,
        isOwner,
        viewerId: viewerMongoId,
        targetUser: user,
      }),
      canSeeLocation: canViewByVisibility({
        visibility: locationVisibility,
        isOwner,
        viewerId: viewerMongoId,
        targetUser: user,
      }),
    });
  } catch (err) {
    console.error("[GET /users/:id]", err);
    return res.status(500).json({ message: "Error interno" });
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
    .select("username displayName phoneNumber profilePicture")
    .lean();

  return users.map((u) => ({
    id: String(u._id),
    username: publicUsername(u),
    displayName: u.displayName ? publicDisplayName(u) : "",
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
    res.status(500).json({ message: "Error interno" });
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
    res.status(500).json({ message: "Error interno" });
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
