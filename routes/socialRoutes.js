// routes/socialRoutes.js
const express = require('express');
const router = express.Router();

const {
  toggleFollow,
  followUser,
  unfollowUser,
  cancelFollowRequest,
  acceptFollowRequest,
  rejectFollowRequest,
  listFollowRequests,
  getFollowers,
  getFollowing,
  getFollowersPage,
  getFollowingPage,
  removeFollower,
  getUserStats,
} = require('../controllers/socialController');

const rateLimit = require('express-rate-limit');
const { anyAuth, anyAuthWithId } = require('../middlewares/authMiddleware');

// Eliminar seguidores: por usuario (va después de anyAuthWithId)
const removeFollowerLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `rmfollower:${req.user.id}`,
  handler: (_req, res) =>
    res.status(429).json({ error: 'rate_limited', message: 'Demasiadas peticiones, espera un momento' }),
});

/**
 * Compat notes:
 * - El front intenta primero: POST /api/social/follow/toggle  (body: {targetId})
 * - Fallbacks:                POST /api/users/:id/follow
 *                             DELETE /api/users/:id/follow
 *
 * Exponemos:
 *   1) POST   /follow/toggle                 (body.targetId)              ✅ principal
 *   2) POST   /follow/toggle/:id             (usa req.params.id)          ✅ compat
 *   3) POST   /users/:id/follow              (legacy)                      ✅ compat
 *   4) DELETE /users/:id/follow              (legacy)                      ✅ compat
 *   5) GET    /users/:id/followers
 *   6) GET    /users/:id/following
 *   7) GET    /users/:id/stats               (anyAuth para isFollowing)
 */

// ---- Follow / Unfollow (toggle) ----
router.post('/follow/toggle', anyAuthWithId, toggleFollow);

// Variante con parámetro por URL para compatibilidad
router.post('/follow/toggle/:id', anyAuthWithId, (req, res, next) => {
  req.body = req.body || {};
  if (!req.body.targetId && req.params.id) {
    req.body.targetId = req.params.id;
  }
  return toggleFollow(req, res, next);
});

// ---- Endpoints explícitos e IDEMPOTENTES (dos toques seguidos no deshacen nada) ----
// Responden con el estado final: { isFollowing, requestPending, followersCount, ... }
router.post('/users/:id/follow', anyAuthWithId, followUser); // seguir (público) o solicitar (privado)
router.delete('/users/:id/follow', anyAuthWithId, unfollowUser); // dejar de seguir
router.delete('/users/:id/follow-request', anyAuthWithId, cancelFollowRequest); // cancelar mi solicitud

// ---- Follow Requests (private profiles) ----
// Solicitudes recibidas pendientes de quien consulta (paginado: limit, cursor)
router.get('/follow/requests', anyAuthWithId, listFollowRequests);
// Aceptar (idempotente: si ya me sigue, 200) y rechazar (idempotente)
router.post('/follow/requests/:id/accept', anyAuthWithId, acceptFollowRequest);
router.post('/follow/requests/:id/reject', anyAuthWithId, rejectFollowRequest);

// ---- Lists ----
router.get('/users/:id/followers', anyAuthWithId, getFollowers); // auth + respeta isPrivate
router.get('/users/:id/following', anyAuthWithId, getFollowing); // auth + respeta isPrivate

// Paginadas, con búsqueda y orden (pantalla Seguidores/Seguidos). :id = _id o "me"
router.get('/users/:id/followers/page', anyAuthWithId, getFollowersPage);
router.get('/users/:id/following/page', anyAuthWithId, getFollowingPage);

// Quitar a alguien de MIS seguidores
router.delete('/users/me/followers/:id', anyAuthWithId, removeFollowerLimiter, removeFollower);

// ---- Stats ----
router.get('/users/:id/stats', anyAuth, getUserStats);

// --- Preflight CORS ---
router.options('/follow/toggle', (_req, res) => res.sendStatus(200));
router.options('/follow/toggle/:id', (_req, res) => res.sendStatus(200));
router.options('/users/:id/follow', (_req, res) => res.sendStatus(200));
router.options('/users/:id/follow-request', (_req, res) => res.sendStatus(200));

router.options('/follow/requests/:id/accept', (_req, res) => res.sendStatus(200));
router.options('/follow/requests/:id/reject', (_req, res) => res.sendStatus(200));

module.exports = router;
