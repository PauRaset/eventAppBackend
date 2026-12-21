const User = require("../models/User");
const jwt = require("jsonwebtoken");
const admin = require("../middlewares/firebaseAdmin"); // asegura inicialización
const { onboardingFields } = require("../utils/onboarding");
const { tokenLogContext } = require("../utils/tokenLog"); // ruta + tipo de token, nunca el token

// =============== LOGIN CON FACEBOOK (lo que ya tenías) ===============
/*
 * ⚠️ DESACTIVADO (2026-10-02) junto con las rutas /api/auth/facebook y
 * /api/auth/facebook/callback (routes/authRoutes.js). Nadie entra por Facebook,
 * y redirigía con el JWT en la URL a https://event-app-prod.vercel.app, un
 * proyecto de Vercel que se elimina: quien registrara ese nombre recibiría
 * JWTs válidos.

exports.loginWithFacebook = async (req, res) => {
  try {
    const { id, name, email, picture } = req.user; // venía de passport (eliminado 2026-10-02)

    let user = await User.findOne({ facebookId: id });
    if (!user) {
    
      user = new User({
        facebookId: id,
        username: name || "user",
        email,
        profilePicture: picture?.data?.url || "",
        role: "spectator",
      });
      await user.save();
    }

    const token = jwt.sign(
      { id: user._id, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: "1d" }
    );

    // redirige a tu frontend con el token
    res.redirect(`https://event-app-prod.vercel.app/?token=${token}`);
  } catch (error) {
    console.error("Error en login con Facebook:", error);
    res.status(500).json({ error: "server_error", message: "Error en autenticación con Facebook" });
  }
};
*/

// =============== PERFIL DEL USUARIO AUTENTICADO ===============
exports.getProfile = async (req, res) => {
  try {
    const user = await User.findById(req.user.id).select("-password");
    if (!user) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });
    res.json(user);
  } catch (error) {
    console.error("Error al obtener el perfil:", error);
    res.status(500).json({ error: "server_error", message: "Error en el servidor" });
  }
};

// =============== ACTUALIZAR USUARIO ===============
exports.updateUser = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, username, bio, profilePicture } = req.body;

    const user = await User.findById(id);
    if (!user) return res.status(404).json({ error: "user_not_found", message: "Usuario no encontrado" });

    user.username = username || user.username;
    user.name = name || user.name;
    user.bio = bio || user.bio;
    user.profilePicture = profilePicture || user.profilePicture;

    const updatedUser = await user.save();
    res.json(updatedUser);
  } catch (error) {
    console.error("Error actualizando usuario:", error);
    res.status(500).json({ error: "server_error", message: "Error del servidor" });
  }
};

// =============== INTERCAMBIO: Firebase ID Token -> JWT propio ===============
exports.firebaseLogin = async (req, res) => {
  try {
    // ID token puede venir en body o en Authorization: Bearer <idToken>
    const authHeader = req.headers.authorization || "";
    const headerToken =
      authHeader.startsWith("Bearer ") || authHeader.startsWith("Firebase ")
        ? authHeader.split(" ")[1]
        : null;

    const idToken = req.body?.idToken || headerToken;
    if (!idToken) return res.status(400).json({ error: "missing_id_token", message: "Falta idToken" });

    let decoded;
    try {
      decoded = await admin.auth().verifyIdToken(idToken);
    } catch (err) {
      console.error("[firebaseLogin] token no válido:", err?.message || err, "·", tokenLogContext(req, idToken));
      return res.status(401).json({ error: "invalid_firebase_token", message: "Token de Firebase no válido" });
    }

    // Único punto de creación (models/User.js). Un fallo aquí es del servidor,
    // no del token: 503 (el cliente no debe cerrar la sesión).
    let user;
    try {
      user = await User.findOrCreateSpectator(decoded.uid, decoded.phone_number || decoded.phoneNumber || null);
    } catch (err) {
      console.error("[firebaseLogin] error resolviendo el usuario:", err?.message || err);
      return res.status(503).json({ error: "service_unavailable", message: "No se pudo resolver el usuario. Inténtalo de nuevo" });
    }

    // Idioma de la app (Accept-Language), solo si cambia; nunca falla el login
    await require("../utils/userLanguage").rememberLanguageFromRequest(req, user._id);

    const token = jwt.sign(
      { id: user._id, role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: "7d" }
    );
    const { needsOnboarding, missingOnboarding } = onboardingFields(user);

    res.json({
      token,
      user: {
        id: user._id,
        username: user.username,
        email: user.email,
        role: user.role,
        profilePicture: user.profilePicture || "",
      },
      // Como /exchangeFirebase: la app decide si muestra el alta
      needsOnboarding,
      missingOnboarding,
    });
  } catch (err) {
    console.error("[firebaseLogin] error:", err?.message || err);
    res.status(503).json({ error: "service_unavailable", message: "No se pudo iniciar sesión. Inténtalo de nuevo" });
  }
};