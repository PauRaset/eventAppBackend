// routes/authRoutes.js
const express = require("express");
const jwt = require("jsonwebtoken");
const router = express.Router();

const User = require("../models/User");
const Event = require("../models/Event"); // <- para /me/attending
const { accessInfo } = require("../utils/accessType");
const { parseBooleanInput, resolveViewer, canSee, isBlocked, withoutAttendees, isClubAccount, effectiveIsPrivate, CLUB_ALWAYS_PUBLIC } = require("../utils/privacy"); // isPrivate en /update; canViewContent en /:userId
const { cleanBio } = require("../utils/bio"); // bio: máx. 150, sin HTML
const { blockedIdSet } = require("../utils/blocks"); // búsqueda: sin bloqueados
const { followState } = require("../utils/followState"); // isFollowing/requestPending/followsMe en /:userId
const { acceptAllPendingFollowRequests } = require("../controllers/socialController"); // privado -> público
const { ageInfo } = require("../utils/eventAge"); // minAge del evento (M1)
const { eventAvailability } = require("../utils/stock");
const { publicGuestListField } = require("../utils/publicGuestList");
const multer = require("../uploads/multerConfig"); // si lo usas así
const authController = require("../controllers/authController");
const {
  authenticateToken,
  anyAuth,
  ensureUserId,
  verifyFirebaseIdToken,
  optionalAnyAuth,
} = require("../middlewares/authMiddleware");

const mongoose = require("mongoose");
// Nombres públicos: nunca nada derivado del teléfono (utils/publicName.js)
const {
  publicUsername,
  publicDisplayName,
  sanitizePublicUser,
  NOT_PHONE_DERIVED_USERNAME,
} = require("../utils/publicName");
// Alta del espectador: estado (needsOnboarding...) y reglas del username
const {
  onboardingFields,
  isUsernameTaken,
  suggestUsernames,
  checkUsernameChange,
  instagramHandle,
  normalizeInstagram,
} = require("../utils/onboarding");

/**
 * Instagram en /ensure y /update: "razz", "@razz" o el enlace -> la misma URL
 * que guarda PATCH /api/users/me (normalizeInstagram). Vacío lo borra. Un
 * valor no válido se IGNORA (sin 400, la app lo envía por aquí: no debe
 * romperse) y se conserva el que hubiera. Otro tipo (o no enviado): nada.
 * Antes, "razz" se guardaba como "https://razz" y no salía el botón.
 */
function applyInstagram(user, raw) {
  if (typeof raw !== "string") return;
  const ig = normalizeInstagram(raw);
  if (!ig) return;
  user.instagram = ig.skip ? "" : ig.value;
}
const { clubUserPublishedEventsCount } = require("../utils/clubEvents");
const { syncOwnedClubName } = require("../utils/clubOwner"); // nombre del Club al cambiar entityName
const { Types: { ObjectId } } = mongoose;

function isValidObjectId(v) {
  return typeof v === "string" && ObjectId.isValid(v) && (new ObjectId(v)).toString() === v;
}

async function resolveUserFromRequest(req) {
  // 1) JWT legacy con ObjectId válido
  if (req.user && req.user.id && isValidObjectId(req.user.id)) {
    const u = await User.findById(req.user.id);
    if (u) return u;
  }
  // 2) Firebase: por firebaseUid o por teléfono
  const fu = req.firebaseUser;
  if (fu && fu.uid) {
    let u = await User.findOne({ firebaseUid: fu.uid });
    if (u) return u;
    if (fu.phone_number) {
      u = await User.findOne({ phoneNumber: fu.phone_number });
      if (u) return u;
    }
  }
  // 3) JWT con id no-ObjectId: probar como firebaseUid
  if (req.user && req.user.id && !isValidObjectId(req.user.id)) {
    const u = await User.findOne({ firebaseUid: req.user.id });
    if (u) return u;
  }
  return null;
}

/* ===================== Helpers ===================== */
const cleanEmail = (e) => (e || "").toLowerCase().trim();

function issueSessionToken(user) {
  return jwt.sign(
    { id: user._id.toString(), role: user.role },
    process.env.JWT_SECRET,
    { expiresIn: "1d" }
  );
}

/* ================= Middlewares base ================= */
const authorizeRole = (roles) => (req, res, next) => {
  if (!roles.includes(req.user.role)) {
    return res.status(403).json({ error: "forbidden", message: "Acceso denegado" });
  }
  next();
};

/* ====================== RUTAS ======================= */

/* -------- Registro manual (RETIRADO) --------
   Creaba cuentas con role "club" sin verificar el email ni pasar por la
   aprobación del admin. Los clubs se registran por el registro verificado del
   portal (/api/registration) y los espectadores por /api/auth/ensure.
   No crea ninguna cuenta. */
router.post("/register", (req, res) => {
  console.warn("[auth] POST /api/auth/register retirada, llamada rechazada", {
    ip: req.ip,
    ua: String(req.get("user-agent") || "").slice(0, 200),
  });
  return res.status(410).json({ error: "gone", message: "Esta forma de registro ya no está disponible" });
});

router.post("/login", async (req, res) => {
  try {
    const { email, password } = req.body;

    const user = await User.findOne({ email: cleanEmail(email) });
    if (!user) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });

    const isPasswordCorrect = await user.matchPassword(password);
    if (!isPasswordCorrect)
      return res.status(401).json({ error: "invalid_credentials", message: "Credenciales inválidas" });

    const token = issueSessionToken(user);

    res.json({
      token,
      user: {
        id: user._id,
        username: user.username,
        email: user.email,
        entityName: user.entityName || user.entName,
        profilePicture: user.profilePicture,
        role: user.role,
      },
    });
  } catch (error) {
    console.error("Error en el login:", error);
    res.status(500).json({ error: "server_error", message: "Error en el servidor" });
  }
});

/* -------- Forgot / Reset password (JWT temporal por email) -------- */
/**
 * POST /api/auth/forgot
 * Envía un enlace de reseteo (también sirve para “primera contraseña”).
 * Crea un JWT corto con { id, kind:'pwdreset' } y 1h de validez.
 */
router.post("/forgot", async (req, res) => {
  try {
    const email = cleanEmail(req.body.email);
    const user = await User.findOne({ email });
    // Para no filtrar si existe o no:
    if (!user) return res.json({ ok: true });

    const token = jwt.sign(
      { id: user._id.toString(), kind: "pwdreset" },
      process.env.JWT_SECRET,
      { expiresIn: "1h" }
    );

    const frontend = (process.env.FRONTEND_URL || "https://clubs.nightvibe.life").replace(/\/+$/,'');
    const link = `${frontend}/login/reset?token=${encodeURIComponent(token)}`;

    await sendSimpleEmail({
      to: email,
      subject: "Restablecer contraseña – NightVibe Clubs",
      html: `
        <p>Hola ${user.username || ""},</p>
        <p>Para establecer o restablecer tu contraseña, haz clic en el siguiente enlace:</p>
        <p><a href="${link}">Establecer contraseña</a></p>
        <p>El enlace caduca en 1 hora. Si tú no lo solicitaste, ignora este mensaje.</p>
      `,
    });

    res.json({ ok: true });
  } catch (e) {
    console.error("forgot error:", e);
    res.status(500).json({ error: "server_error", ok: false, message: "No se pudo enviar el correo" });
  }
});

/**
 * POST /api/auth/reset
 * Body: { token, password }
 * Verifica el JWT y fija la nueva contraseña.
 */
router.post("/reset", async (req, res) => {
  try {
    const { token, password } = req.body || {};
    if (!token || !password) {
      return res.status(400).json({ error: "missing_fields", message: "Faltan datos" });
    }

    let payload;
    try {
      payload = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      return res.status(400).json({ error: "invalid_or_expired_token", message: "Token inválido o expirado" });
    }

    if (payload.kind !== "pwdreset" || !payload.id) {
      return res.status(400).json({ error: "invalid_token", message: "Token inválido" });
    }

    const user = await User.findById(payload.id);
    if (!user) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });

    // Usa helper del modelo para hashear
    await user.setPassword(password);
    await user.save();

    return res.json({ ok: true, message: "Contraseña actualizada" });
  } catch (e) {
    console.error("reset error:", e);
    res.status(500).json({ error: "server_error", message: "Error en el servidor" });
  }
});

/* -------- Intercambio Firebase -> JWT propio -------- */
// Permite a la app intercambiar un Firebase ID token por tu JWT legacy
// Headers: Authorization: Bearer <FirebaseIdToken>

router.post(
  "/exchangeFirebase",
  anyAuth,       // acepta JWT propio o Firebase ID token
  ensureUserId,  // garantiza req.user.id (si viene Firebase, usa uid)
  async (req, res) => {
    try {
      let user = await resolveUserFromRequest(req);
      let isNewUser = false;

      // Si no existe y venimos con Firebase, crea espectador mínimo (único punto
      // de creación: models/User.js findOrCreateSpectator, atómico)
      if (!user && req.firebaseUser && req.firebaseUser.uid) {
        const r = await User.findOrCreateSpectatorDetailed(req.firebaseUser.uid, req.firebaseUser.phone_number);
        user = r.user;
        isNewUser = r.created;
      }

      if (!user) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });

      const token = issueSessionToken(user);
      // needsOnboarding: la app decide justo tras el SMS si muestra el alta.
      // isNewUser: la cuenta se ha creado en esta llamada (una cuenta ya creada
      // por otra ruta puede tener el alta pendiente: manda needsOnboarding).
      const { needsOnboarding } = onboardingFields(user);
      return res.json({ token, needsOnboarding, isNewUser });
    } catch (e) {
      console.error("[POST /api/auth/exchangeFirebase]", e);
      return res.status(500).json({ error: "server_error", message: "Error en el servidor" });
    }
  }
);

/**
 * POST /api/auth/ensure
 * Asegura que el usuario autenticado existe en la BD y actualiza
 * los datos básicos enviados desde el cliente móvil tras el login
 * por teléfono (username, displayName, instagram, bio, etc.).
 *
 * Acepta tanto tu JWT propio como un Firebase ID token (anyAuth).
 */
router.post("/ensure", anyAuth, ensureUserId, async (req, res) => {
  try {
    const {
      username,
      displayName,
      instagram,
      bio,
    } = req.body || {};

    // Intentamos resolver el usuario actual (por JWT legacy o Firebase)
    let user = await resolveUserFromRequest(req);
    let isNewUser = false;

    // Si no existe aún pero venimos con Firebase, lo creamos básico (único punto
    // de creación: models/User.js findOrCreateSpectator, atómico)
    if (!user && req.firebaseUser && req.firebaseUser.uid) {
      const r = await User.findOrCreateSpectatorDetailed(req.firebaseUser.uid, req.firebaseUser.phone_number);
      user = r.user;
      isNewUser = r.created;
    }

    if (!user) {
      return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
    }

    // Username de un ESPECTADOR: formato del alta y único sin distinguir mayúsculas.
    // Si no vale o está ocupado se IGNORA (sin 400: la app actual lo envía por
    // aquí y no debe romperse). La cuenta conserva el que tenía y, si era un
    // alias, needsOnboarding lo seguirá pidiendo. usernameRejected dice por qué.
    let usernameRejected = null;
    if (user.role !== "club") {
      const check = await checkUsernameChange(user, username);
      if (check.ok) user.username = check.value;
      else if (check.ok === false) usernameRejected = check.body.error === "username_taken" ? "taken" : check.body.reason;
    }
    // Clubs: como antes, pero sin distinguir mayúsculas ("Pau" y "pau" son el mismo)
    else if (typeof username === "string" && username.trim()) {
      const normUsername = username.trim();
      if (normUsername !== user.username && (await isUsernameTaken(normUsername, user._id))) {
        return res.status(400).json({
          message: "Ese nombre de usuario ya está en uso",
          error: "username_taken",
          suggestions: await suggestUsernames(normUsername, user._id),
        });
      }
      user.username = normUsername;
    }

    // Para copiar el nombre a su Club si cambia (cuenta club; datos de antes)
    const nameBefore = { _id: user._id, role: user.role, firebaseUid: user.firebaseUid, email: user.email, entityName: user.entityName };

    // displayName -> lo usamos como entityName / entName en spectators
    if (typeof displayName === "string" && displayName.trim()) {
      const val = displayName.trim();
      user.entityName = val;
      user.entName = val;
    }

    // Instagram: mismas reglas que PATCH /api/users/me (applyInstagram)
    applyInstagram(user, instagram);

    // Bio opcional
    if (typeof bio === "string") {
      user.bio = bio;
    }

    // Aseguramos que los spectators creados aquí tienen el rol correcto
    if (!user.role) {
      user.role = "spectator";
    }

    await user.save();
    // Cuenta club con nombre nuevo: también el name de su Club (nunca el slug)
    if (user.entityName !== nameBefore.entityName) await syncOwnedClubName(nameBefore, user.entityName);

    const status = onboardingFields(user);
    return res.json({
      message: "Usuario sincronizado correctamente",
      user,
      isNewUser,
      needsOnboarding: status.needsOnboarding,
      missingOnboarding: status.missingOnboarding,
      // null, o por qué se ignoró el username enviado: 'invalid_format' | 'reserved' | 'taken'
      usernameRejected,
    });
  } catch (err) {
    console.error("[POST /api/auth/ensure] error:", err);
    return res.status(500).json({ error: "server_error", message: "Error en el servidor" });
  }
});

router.post("/firebase", authController.firebaseLogin);

/* -------- Facebook (spectators) mediante Passport --------
 * ⚠️ DESACTIVADO (2026-10-02). Resto de hace dos años: nadie entra por aquí
 * (la app usa Firebase por teléfono y el portal email + contraseña).
 * Riesgo: el callback redirigía a https://event-app-prod.vercel.app/?token=<JWT>
 * y ese proyecto de Vercel se elimina; quien registrara ese nombre recibiría
 * JWTs válidos. Ver también controllers/authController.js.
 * Passport se eliminó del proyecto (2026-10-02): este código ya no funcionaría
 * sin volver a instalarlo y configurar la estrategia.

router.get(
  "/facebook",
  passport.authenticate("facebook", { scope: ["email", "public_profile"] })
);

router.get(
  "/facebook/callback",
  passport.authenticate("facebook", {
    session: false,
    failureRedirect: "https://event-app-prod.vercel.app/login",
  }),
  authController.loginWithFacebook
);
*/

/* -------- Perfil del usuario autenticado -------- */
router.get("/profile", authenticateToken, authController.getProfile);

/* -------- Subir/actualizar foto de perfil -------- */
router.post(
  "/uploadProfilePicture",
  anyAuth,
  ensureUserId,
  multer.single("profilePicture"),
  async (req, res) => {
    try {
      if (!req.file)
        return res.status(400).json({ error: "invalid_image", message: "Por favor, sube una imagen válida." });

      const user = await resolveUserFromRequest(req);
      if (!user) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado." });

      user.profilePicture = `/uploads/profilePictures/${req.file.filename}`;
      await user.save();

      res.json({
        message: "Foto de perfil actualizada.",
        profilePicture: user.profilePicture,
      });
    } catch (error) {
      console.error("Error al actualizar la foto de perfil:", error);
      res.status(500).json({ error: "server_error", message: "Error en el servidor." });
    }
  }
);

/* -------- Actualizar datos del usuario autenticado -------- */
router.put("/update", anyAuth, ensureUserId, async (req, res) => {
  try {
    const {
      username,
      email,
      entityName,
      profilePicture,
      instagram,
      bio,
      isPrivate,
    } = req.body || {};

    const user = await resolveUserFromRequest(req);
    if (!user) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
    // Cuenta club: siempre pública. isPrivate true -> 400 sin guardar nada
    if (isClubAccount(user) && parseBooleanInput(isPrivate) === true) {
      return res.status(400).json(CLUB_ALWAYS_PUBLIC);
    }

    // Username: solo si cambia. Espectadores: formato del alta (en minúsculas).
    // Todos: único sin distinguir mayúsculas (409 username_taken).
    const usernameCheck = await checkUsernameChange(user, username);
    if (usernameCheck.ok === false) return res.status(usernameCheck.status).json(usernameCheck.body);
    if (usernameCheck.ok) user.username = usernameCheck.value;

    // Para copiar el nombre a su Club si cambia (cuenta club; email de antes:
    // el Club puede tener como dueño el email anterior)
    const nameBefore = { _id: user._id, role: user.role, firebaseUid: user.firebaseUid, email: user.email, entityName: user.entityName };

    // Campos legacy (clubs)
    if (typeof email === 'string' && email.trim()) user.email = cleanEmail(email);
    if (typeof entityName === 'string' && entityName.trim()) {
      user.entName = entityName.trim();
      user.entityName = entityName.trim();
    }

    // Quitar foto de perfil si viene cadena vacía
    if (typeof profilePicture === 'string' && profilePicture.trim() === '') {
      user.profilePicture = '';
    }

    // Instagram: mismas reglas que PATCH /api/users/me (applyInstagram)
    applyInstagram(user, instagram);

    // Bio: máx. 150 caracteres, sin HTML, sin espacios sobrantes (utils/bio.js)
    if (typeof bio === 'string') {
      const cleaned = cleanBio(bio);
      if (cleaned.error) return res.status(400).json(cleaned.error);
      user.bio = cleaned.value;
    }

    // isPrivate: true/"true" -> true, false/"false" -> false; cualquier otro
    // valor se ignora (como los demás campos de esta ruta con tipo incorrecto).
    // Antes era Boolean(isPrivate): el texto "false" se guardaba como true.
    const isPrivateValue = parseBooleanInput(isPrivate);
    const wasPrivate = !!user.isPrivate;
    if (isPrivateValue !== undefined) {
      user.isPrivate = isPrivateValue;
    }

    await user.save();
    // Cuenta club con nombre nuevo: también el name de su Club (nunca el slug)
    if (user.entityName !== nameBefore.entityName) await syncOwnedClubName(nameBefore, user.entityName);
    // De privado a público: se aceptan sus solicitudes pendientes (sin error si falla:
    // el cambio ya está guardado)
    if (wasPrivate && !user.isPrivate) {
      try {
        await acceptAllPendingFollowRequests(user._id);
      } catch (e) {
        console.error("[privacy] no se pudieron aceptar las solicitudes pendientes:", e?.message || e);
      }
    }
    res.json({ message: "Perfil actualizado correctamente", user });
  } catch (error) {
    console.error("Error al actualizar usuario:", error);
    res.status(500).json({ error: "server_error", message: "Error en el servidor" });
  }
});

/* -------- Ruta protegida de ejemplo (solo clubs) -------- */
router.get("/protected", authenticateToken, authorizeRole(["club"]), (req, res) => {
  res.json({ message: "Acceso permitido a ruta protegida para clubs" });
});

/* -------- Mis eventos donde asisto (acepta Firebase o tu JWT) -------- */
router.get("/me/attending", anyAuth, ensureUserId, async (req, res) => {
  try {
    const me = await resolveUserFromRequest(req);
    if (!me) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
    const events = await Event.find({ attendees: me._id })
      .sort({ date: 1 })
      .populate("createdBy", "username phoneNumber profilePicture")
      .lean();

    const formatted = events.map((ev) => ({
      // Sin el array attendees (privacidad, fase B): número de asistentes y,
      // como son eventos a los que voy, iAttend siempre true
      ...withoutAttendees(ev),
      attendeesCount: Array.isArray(ev.attendees) ? ev.attendees.length : 0,
      iAttend: true,
      createdBy: sanitizePublicUser(ev.createdBy), // username público, sin teléfono
      ...accessInfo(ev), // accessType + requiresTicket: qué botón mostrar sin pedir el detalle
      ...ageInfo(ev), // minAge (sin el campo = 18)
      ...eventAvailability(ev), // soldOut + spotsLeft (sin consultas extra)
      ...publicGuestListField(ev), // lista de promotores: solo la parte pública
      categories: Array.isArray(ev.categories)
        ? ev.categories
        : typeof ev.categories === "string"
        ? (() => {
            try {
              return JSON.parse(ev.categories);
            } catch {
              return [];
            }
          })()
        : [],
    }));

    res.json(formatted);
  } catch (err) {
    console.error("[GET /me/attending] error:", err);
    res.status(500).json({ error: "server_error", message: "Error al obtener tus eventos" });
  }
});

/* -------- Alias: Mis eventos donde asisto (para cliente móvil) -------- */
router.get("/users/me/attending", anyAuth, ensureUserId, async (req, res) => {
  try {
    const me = await resolveUserFromRequest(req);
    if (!me) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
    const events = await Event.find({ attendees: me._id })
      .sort({ date: 1 })
      .populate("createdBy", "username phoneNumber profilePicture")
      .lean();

    const formatted = events.map((ev) => ({
      // Sin el array attendees (privacidad, fase B): número de asistentes y,
      // como son eventos a los que voy, iAttend siempre true
      ...withoutAttendees(ev),
      attendeesCount: Array.isArray(ev.attendees) ? ev.attendees.length : 0,
      iAttend: true,
      createdBy: sanitizePublicUser(ev.createdBy), // username público, sin teléfono
      ...accessInfo(ev), // accessType + requiresTicket: qué botón mostrar sin pedir el detalle
      ...ageInfo(ev), // minAge (sin el campo = 18)
      ...eventAvailability(ev), // soldOut + spotsLeft (sin consultas extra)
      ...publicGuestListField(ev), // lista de promotores: solo la parte pública
      categories: Array.isArray(ev.categories)
        ? ev.categories
        : typeof ev.categories === "string"
        ? (() => {
            try {
              return JSON.parse(ev.categories);
            } catch {
              return [];
            }
          })()
        : [],
    }));

    res.json(formatted);
  } catch (err) {
    console.error("[GET /users/me/attending] error:", err);
    res.status(500).json({ error: "server_error", message: "Error al obtener tus eventos" });
  }
});


/* -------- Perfil completo del usuario autenticado (incluye following) -------- */
/*router.get("/me", anyAuth, ensureUserId, async (req, res) => {
  try {
    const me = await resolveUserFromRequest(req);
    if (!me) {
      return res.status(404).json({ error: "user_not_found", ok: false, message: "Usuario no encontrado" });
    }

    // Aseguramos que followers/following siempre sean arrays
    const followers = Array.isArray(me.followers) ? me.followers : [];
    const following = Array.isArray(me.following) ? me.following : [];

    return res.json({
      ok: true,
      user: {
        _id: me._id,
        id: me._id, // para compatibilidad con Flutter
        role: me.role,
        username: me.username,
        email: me.email,
        entName: me.entName,
        entityName: me.entityName,
        phoneNumber: me.phoneNumber,
        firebaseUid: me.firebaseUid,
        profilePicture: me.profilePicture,
        instagram: me.instagram,
        bio: me.bio,
        isPrivate: isClubAccount(me) ? false : me.isPrivate, // cuenta club: siempre pública
        followers,
        following,
        followersCount: followers.length,
        followingCount: following.length,
        createdAt: me.createdAt,
        updatedAt: me.updatedAt,
      },
    });
  } catch (err) {
    console.error("[GET /api/auth/me] error:", err);
    return res.status(500).json({ error: "server_error", ok: false, message: "Error en el servidor" });
  }
});*/

/* -------- Perfil completo del usuario autenticado (incluye following) -------- */
router.get("/me", anyAuth, ensureUserId, async (req, res) => {
  try {
    const me = await resolveUserFromRequest(req);
    if (!me) {
      return res
        .status(404)
        .json({ error: "user_not_found", ok: false, message: "Usuario no encontrado" });
    }

    // Recargamos desde BD para asegurarnos de tener followers/following actualizados
    const meFull = await User.findById(me._id).lean();
    if (!meFull) {
      return res
        .status(404)
        .json({ error: "user_not_found", ok: false, message: "Usuario no encontrado" });
    }

    const followers = Array.isArray(meFull.followers) ? meFull.followers : [];
    const rawFollowing = Array.isArray(meFull.following)
      ? meFull.following
      : [];

    // Normalizamos a strings
    const followingIds = rawFollowing.map((v) => v.toString());

    console.log(
      "[GET /api/auth/me] followingIds:",
      followingIds,
      "followers:",
      followers
    );

    return res.json({
      ok: true,
      user: {
        _id: meFull._id,
        id: meFull._id.toString(), // para Flutter
        role: meFull.role,
        username: meFull.username,
        email: meFull.email,
        entName: meFull.entName,
        entityName: meFull.entityName,
        phoneNumber: meFull.phoneNumber,
        firebaseUid: meFull.firebaseUid,
        profilePicture: meFull.profilePicture,
        instagram: meFull.instagram,
        bio: meFull.bio,
        isPrivate: isClubAccount(meFull) ? false : meFull.isPrivate, // cuenta club: siempre pública
        followers,
        following: followingIds, // <- IMPORTANTE
        followingIds,
        followersCount: followers.length,
        followingCount: followingIds.length,
        createdAt: meFull.createdAt,
        updatedAt: meFull.updatedAt,
      },
    });
  } catch (err) {
    console.error("[GET /api/auth/me] error:", err);
    return res
      .status(500)
      .json({ error: "server_error", ok: false, message: "Error en el servidor" });
  }
});

/* -------- Solo IDs de la gente a la que sigo (para cliente móvil) -------- */
router.get("/users/me/following-ids", anyAuth, ensureUserId, async (req, res) => {
  try {
    const me = await resolveUserFromRequest(req);
    if (!me) {
      return res
        .status(404)
        .json({ error: "user_not_found", ok: false, message: "Usuario no encontrado" });
    }

    const meFull = await User.findById(me._id).lean();
    if (!meFull) {
      return res
        .status(404)
        .json({ error: "user_not_found", ok: false, message: "Usuario no encontrado" });
    }

    const rawFollowing = Array.isArray(meFull.following)
      ? meFull.following
      : [];

    const followingIds = rawFollowing.map((v) => v.toString());

    console.log(
      "[GET /api/auth/users/me/following-ids] followingIds:",
      followingIds
    );

    return res.json({
      ok: true,
      followingIds,
      count: followingIds.length,
    });
  } catch (err) {
    console.error(
      "[GET /api/auth/users/me/following-ids] error:",
      err
    );
    return res
      .status(500)
      .json({ error: "server_error", ok: false, message: "Error en el servidor" });
  }
});

/* -------- Perfil completo del usuario autenticado (incluye following) -------- */
/*router.get("/me", anyAuth, ensureUserId, async (req, res) => {
  try {
    const me = await resolveUserFromRequest(req);
    if (!me) {
      return res
        .status(404)
        .json({ error: "user_not_found", ok: false, message: "Usuario no encontrado" });
    }

    // Recargamos desde BD para asegurarnos de tener followers/following actualizados
    const meFull = await User.findById(me._id).lean();
    if (!meFull) {
      return res
        .status(404)
        .json({ error: "user_not_found", ok: false, message: "Usuario no encontrado" });
    }

    const followers = Array.isArray(meFull.followers) ? meFull.followers : [];
    const rawFollowing = Array.isArray(meFull.following)
      ? meFull.following
      : [];

    // Normalizamos a strings
    const followingIds = rawFollowing.map((v) => v.toString());

    console.log(
      "[GET /api/auth/me] followingIds:",
      followingIds,
      "followers:",
      followers
    );

    return res.json({
      ok: true,
      user: {
        _id: meFull._id,
        id: meFull._id.toString(), // para Flutter
        role: meFull.role,
        username: meFull.username,
        email: meFull.email,
        entName: meFull.entName,
        entityName: meFull.entityName,
        phoneNumber: meFull.phoneNumber,
        firebaseUid: meFull.firebaseUid,
        profilePicture: meFull.profilePicture,
        instagram: meFull.instagram,
        bio: meFull.bio,
        isPrivate: isClubAccount(meFull) ? false : meFull.isPrivate, // cuenta club: siempre pública
        followers,
        following: followingIds, // <- IMPORTANTE
        followingIds,
        followersCount: followers.length,
        followingCount: followingIds.length,
        createdAt: meFull.createdAt,
        updatedAt: meFull.updatedAt,
      },
    });
  } catch (err) {
    console.error("[GET /api/auth/me] error:", err);
    return res
      .status(500)
      .json({ error: "server_error", ok: false, message: "Error en el servidor" });
  }
});*/

/* -------- Solo IDs de la gente a la que sigo (para cliente móvil) -------- */
router.get("/users/me/following-ids", anyAuth, ensureUserId, async (req, res) => {
  try {
    const me = await resolveUserFromRequest(req);
    if (!me) {
      return res
        .status(404)
        .json({ error: "user_not_found", ok: false, message: "Usuario no encontrado" });
    }

    const meFull = await User.findById(me._id).lean();
    if (!meFull) {
      return res
        .status(404)
        .json({ error: "user_not_found", ok: false, message: "Usuario no encontrado" });
    }

    const rawFollowing = Array.isArray(meFull.following)
      ? meFull.following
      : [];

    const followingIds = rawFollowing.map((v) => v.toString());

    console.log(
      "[GET /api/auth/users/me/following-ids] followingIds:",
      followingIds
    );

    return res.json({
      ok: true,
      followingIds,
      count: followingIds.length,
    });
  } catch (err) {
    console.error(
      "[GET /api/auth/users/me/following-ids] error:",
      err
    );
    return res
      .status(500)
      .json({ error: "server_error", ok: false, message: "Error en el servidor" });
  }
});

/* -------- Solo IDs de la gente a la que sigo (para cliente móvil) -------- */
/*router.get("/users/me/following-ids", anyAuth, ensureUserId, async (req, res) => {
  try {
    const me = await resolveUserFromRequest(req);
    if (!me) {
      return res.status(404).json({ error: "user_not_found", ok: false, message: "Usuario no encontrado" });
    }

    const following = Array.isArray(me.following) ? me.following : [];
    // Normalizamos a string
    const followingIds = following.map((v) => v.toString());

    return res.json({
      ok: true,
      followingIds,
      count: followingIds.length,
    });
  } catch (err) {
    console.error("[GET /api/auth/users/me/following-ids] error:", err);
    return res.status(500).json({ error: "server_error", ok: false, message: "Error en el servidor" });
  }
});*/

/* -------- Solo IDs de la gente a la que sigo (para cliente móvil) -------- */
router.get(
  "/users/me/following-ids",
  anyAuth,
  ensureUserId,
  async (req, res) => {
    try {
      const me = await resolveUserFromRequest(req);
      if (!me) {
        return res
          .status(404)
          .json({ error: "user_not_found", ok: false, message: "Usuario no encontrado" });
      }

      const meFull = await User.findById(me._id).lean();
      if (!meFull) {
        return res
          .status(404)
          .json({ error: "user_not_found", ok: false, message: "Usuario no encontrado" });
      }

      const rawFollowing = Array.isArray(meFull.following)
        ? meFull.following
        : [];

      const followingIds = rawFollowing.map((v) => v.toString());

      console.log(
        "[GET /api/auth/users/me/following-ids] followingIds:",
        followingIds
      );

      return res.json({
        ok: true,
        followingIds,
        count: followingIds.length,
      });
    } catch (err) {
      console.error(
        "[GET /api/auth/users/me/following-ids] error:",
        err
      );
      return res
        .status(500)
        .json({ error: "server_error", ok: false, message: "Error en el servidor" });
    }
  }
);

/* ------------------------------------------------------------------
   BUSCAR USUARIOS (público)
   GET /api/auth/users/search?q=...
   ⚠️ IMPORTANTE: esta ruta debe ir ANTES que /:userId
------------------------------------------------------------------- */
const searchUsersHandler = async (req, res) => {
  try {
    const qRaw = (req.query.q || req.query.query || req.query.search || "").toString();
    let q = qRaw.trim();

    // Soporta búsquedas tipo "@usuario"
    if (q.startsWith("@")) q = q.slice(1).trim();

    if (!q) return res.json([]);

    // Escapar regex
    const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const rx = new RegExp(escapeRegExp(q), "i");

    // URL absoluta para /uploads/...
    const absUrlFromUpload = (req, p) => {
      if (!p || typeof p !== "string") return "";
      if (/^https?:\/\//i.test(p)) return p;
      const origin = `${req.protocol}://${req.get("host")}`;
      return p.startsWith("/") ? `${origin}${p}` : `${origin}/${p}`;
    };

    // Sin bloqueados (cualquier dirección; solo con sesión) ni cuentas suspendidas
    const viewer = await resolveViewer(req);
    const hide = viewer ? [...(await blockedIdSet(viewer._id))].map((id) => new mongoose.Types.ObjectId(id)) : [];
    const users = await User.find({
      $or: [
        // Los usernames sacados del teléfono no se buscan (permitiría buscar por número)
        { $and: [{ username: rx }, NOT_PHONE_DERIVED_USERNAME] },
        { entityName: rx },
        { entName: rx },
        { instagram: rx },
      ],
      ...(hide.length ? { _id: { $nin: hide } } : {}),
      suspendedAt: null,
    })
      .select("username phoneNumber entityName entName role profilePicture instagram bio isPrivate createdAt")
      .sort({ createdAt: -1 })
      .limit(40)
      .lean();

    const formatted = users.map((u) => ({
      id: u._id?.toString?.() || u._id,
      _id: u._id,
      username: publicUsername(u),
      displayName: publicDisplayName(u), // nombre visible (entityName / entName; si no, el username)
      entityName: u.entityName || u.entName || "",
      role: u.role,
      profilePicture: u.profilePicture || "",
      profilePictureUrl: absUrlFromUpload(req, u.profilePicture),
      instagram: u.instagram || "",
      bio: u.bio || "",
      isPrivate: effectiveIsPrivate(u), // cuenta club: siempre false
    }));

    return res.json(formatted);
  } catch (error) {
    console.error("[GET /api/auth/users/search] error:", error);
    return res.status(500).json({
      message: "Error al buscar usuarios",
      error: error.message || String(error),
    });
  }
};

// optionalAnyAuth: sigue siendo pública; con sesión se quitan los bloqueados
router.get("/users/search", optionalAnyAuth, searchUsersHandler);
// Alias opcional por comodidad
router.get("/searchUsers", optionalAnyAuth, searchUsersHandler);

/* -------- Obtener usuario por id (pública) — al final -------- */
// Antes: pública y sin sesión, devolvía el documento entero (teléfono, email,
// firebaseUid, seguidores, solicitudes...). Ahora exige sesión y, salvo para
// el propio usuario, devuelve solo lo público (lo mismo que GET /api/users/:id).
router.get("/:userId", anyAuth, ensureUserId, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(String(req.params.userId || ""))) {
      return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
    }
    const user = await User.findById(req.params.userId);
    if (!user)
      return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });

    // El propio usuario: sus datos completos (sin contraseña ni tokens: toJSON)
    const viewer = await resolveUserFromRequest(req);
    if (viewer && String(viewer._id) === String(user._id)) {
      return res.json(user.toJSON());
    }

    // Cualquier otro: solo lo público. Nunca email, teléfono, firebaseUid,
    // listas de seguidores/seguidos ni solicitudes. Sí los campos CALCULADOS
    // de privacidad y seguimiento (los mismos que GET /api/users/:id).
    const privacyViewer = await resolveViewer(req);
    // Bloqueo (cualquier dirección) o cuenta suspendida: como si no existiera
    if (user.suspendedAt || (privacyViewer && isBlocked(privacyViewer, user))) {
      return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
    }
    const rel = await followState(privacyViewer && privacyViewer._id, user._id);
    const base = process.env.BACKEND_URL || `${req.protocol}://${req.get("host")}`;
    const pic = user.profilePicture || null;
    const avatarUrl = !pic
      ? null
      : String(pic).startsWith("http")
        ? String(pic)
        : `${base}${String(pic).startsWith("/") ? pic : `/${pic}`}`;
    // Clubs: eventos publicados (mismo cálculo que GET /api/users/:id)
    let eventsCount = null;
    if (user.role === "club") {
      try {
        eventsCount = await clubUserPublishedEventsCount(user);
      } catch (_) {
        eventsCount = 0;
      }
    }
    res.json({
      _id: user._id,
      id: String(user._id),
      username: publicUsername(user),
      displayName: publicDisplayName(user),
      profilePicture: pic,
      avatarUrl,
      bio: user.bio || "", // se ve siempre, también en un perfil privado
      followersCount: user.followersCount ?? (user.followers || []).length,
      followingCount: user.followingCount ?? (user.following || []).length,
      isPrivate: effectiveIsPrivate(user), // cuenta club: siempre false
      canViewContent: canSee(privacyViewer, user, "profile"),
      isFollowing: rel.isFollowing,
      requestPending: rel.requestPending,
      followsMe: rel.followsMe,
      // Como GET /api/users/:id
      role: user.role === "club" ? "club" : "spectator",
      instagram: instagramHandle(user.instagram),
      ...(eventsCount !== null ? { eventsCount } : {}),
    });
  } catch (error) {
    res.status(500).json({ error: "server_error", message: "Error al obtener el usuario" });
  }
});

module.exports = router;
