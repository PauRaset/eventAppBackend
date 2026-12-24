// routes/accountRoutes.js
// Ajustes de cuenta (montado en /api/users, ANTES de userRoutes):
//   POST   /me/delete                  eliminar la cuenta (reautenticación < 5 min)
//   POST   /:id/block · DELETE /:id/block
//   GET    /me/blocked                 paginado (limit, cursor), más reciente primero
//   GET    /me/notification-prefs · PATCH /me/notification-prefs
//   DELETE /me/push-token { token }    quitar el push de este dispositivo (cerrar sesión)
const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();

const User = require('../models/User');
const { ensureFirebaseLinked } = require('../utils/identityLink'); // cuentas antiguas sin firebaseUid
const DeletedAccount = require('../models/DeletedAccount');
const { anyAuth, ensureUserId, extractIdToken, absUrlFromUpload } = require('./userRoutes');
const { deleteAccount, upcomingTickets } = require('../utils/accountDeletion');
const { uidHash } = require('../utils/accountHash');
const { blockUser, unblockUser } = require('../utils/blocks');
const { publicUsername, publicDisplayName } = require('../utils/publicName');
const { NOTIFICATION_PREF_KEYS } = require('../utils/sendPushNotification');

require('../middlewares/firebaseAdmin');
const admin = require('firebase-admin');

const HEX24 = /^[a-fA-F0-9]{24}$/;
const REAUTH_MAX_AGE_S = 5 * 60;
const ipKey = (req) => (rateLimit.ipKeyGenerator ? rateLimit.ipKeyGenerator(req.ip) : req.ip);
const keyOf = (req) => (req.user?.id ? 'u:' + String(req.user.id) : 'ip:' + ipKey(req));

/* ===================== Eliminar cuenta ===================== */
// Pocas peticiones: cada una recorre muchos datos
const deleteLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: () => Number(process.env.ACCOUNT_DELETE_RATE_LIMIT_IP) || 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => 'del:' + (rateLimit.ipKeyGenerator ? rateLimit.ipKeyGenerator(req.ip) : req.ip),
  handler: (_req, res) => res.status(429).json({ ok: false, reason: 'rate_limited' }),
});

/**
 * Token de Firebase verificado y RECIENTE: auth_time de hace menos de 5 min
 * (la app vuelve a pedir el SMS). Sin token de Firebase (JWT del portal), o
 * con uno antiguo -> null.
 */
async function recentFirebaseAuth(req) {
  const token = extractIdToken(req);
  if (!token) return null;
  try {
    const decoded = await admin.auth().verifyIdToken(token);
    const authTime = Number(decoded.auth_time);
    if (!decoded.uid || !Number.isFinite(authTime)) return null;
    if (Date.now() / 1000 - authTime > REAUTH_MAX_AGE_S) return null;
    return decoded;
  } catch (_) {
    return null;
  }
}

// Sin ensureUserId: no debe CREAR la cuenta que se va a borrar
router.post('/me/delete', deleteLimiter, async (req, res) => {
  try {
    const body = req.body || {};
    if (body.confirm !== 'ELIMINAR') {
      return res.status(400).json({ ok: false, reason: 'confirm_required', message: 'Escribe ELIMINAR para confirmar' });
    }

    const decoded = await recentFirebaseAuth(req);
    if (!decoded) {
      return res.status(401).json({ ok: false, reason: 'reauth_required', message: 'Vuelve a verificar tu teléfono' });
    }
    const uid = decoded.uid;
    // Cuenta antigua sin firebaseUid: se vincula por el teléfono del token
    // (nunca a una eliminada) para poder borrarla
    await ensureFirebaseLinked(uid, decoded.phone_number || decoded.phoneNumber, 'POST /api/users/me/delete');

    const user = await User.findOne({ firebaseUid: uid })
      .select('_id firebaseUid role')
      .lean();

    if (!user) {
      // ¿Borrado empezado que falló a medias? Se terminan los pasos pendientes.
      if (await DeletedAccount.exists({ uidHash: uidHash(uid) })) {
        await deleteAccount({ user: null, uid });
        return res.json({ ok: true, deleted: true, resumed: true });
      }
      return res.status(404).json({ ok: false, reason: 'not_found', message: 'No hay ninguna cuenta' });
    }

    // Cuentas de club: baja por soporte (tienen eventos, ventas y Stripe)
    if (user.role === 'club') {
      return res.status(403).json({ ok: false, reason: 'club_account', message: 'Las cuentas de club se dan de baja a través de soporte' });
    }

    const upcoming = await upcomingTickets(user);
    if (upcoming.length && body.acknowledgeUpcomingTickets !== true) {
      return res.status(409).json({
        ok: false,
        reason: 'upcoming_tickets',
        count: upcoming.length,
        message: 'Tienes entradas para eventos próximos. Seguirán valiendo en la puerta con el QR del email, pero no las verás en la app.',
      });
    }

    const result = await deleteAccount({ user, uid });
    console.log('[account] cuenta eliminada', { uidHash: uidHash(uid).slice(0, 12), upcomingTickets: upcoming.length });
    return res.json({ ok: true, deleted: true, resumed: result.resumed, upcomingTickets: upcoming.length });
  } catch (e) {
    // Idempotente: la app puede repetir la petición y se continúa
    console.error('[account] error eliminando la cuenta', { step: e?.step || null, message: e?.message || String(e) });
    return res.status(500).json({ ok: false, reason: 'delete_failed', step: e?.step || null, retry: true });
  }
});

/* ===================== Bloquear ===================== */
const blockLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: keyOf,
  handler: (_req, res) => res.status(429).json({ ok: false, reason: 'rate_limited' }),
});

async function blockTarget(req, res) {
  const targetId = String(req.params.id || '');
  if (!HEX24.test(targetId)) return { error: res.status(404).json({ ok: false, reason: 'not_found', message: 'Usuario no encontrado' }) };
  if (targetId === String(req.user.id)) {
    return { error: res.status(400).json({ ok: false, reason: 'cannot_block_self', message: 'No puedes bloquearte a ti mismo' }) };
  }
  if (!(await User.exists({ _id: targetId }))) {
    return { error: res.status(404).json({ ok: false, reason: 'not_found', message: 'Usuario no encontrado' }) };
  }
  return { targetId };
}

router.post('/:id/block', anyAuth, ensureUserId, blockLimiter, async (req, res) => {
  try {
    const t = await blockTarget(req, res);
    if (t.error) return;
    const { added, followersCount, followingCount } = await blockUser(req.user.id, t.targetId);
    return res.json({ ok: true, blocked: true, changed: added, followersCount, followingCount });
  } catch (e) {
    console.error('[POST /users/:id/block] error:', e?.message || e);
    return res.status(500).json({ ok: false, reason: 'server_error' });
  }
});

router.delete('/:id/block', anyAuth, ensureUserId, blockLimiter, async (req, res) => {
  try {
    const t = await blockTarget(req, res);
    if (t.error) return;
    const { removed, followersCount, followingCount } = await unblockUser(req.user.id, t.targetId);
    return res.json({ ok: true, blocked: false, changed: removed, followersCount, followingCount });
  } catch (e) {
    console.error('[DELETE /users/:id/block] error:', e?.message || e);
    return res.status(500).json({ ok: false, reason: 'server_error' });
  }
});

const BLOCKED_PAGE_DEFAULT = 30;
const BLOCKED_PAGE_MAX = 50;
const encodeCursor = (c) => Buffer.from(JSON.stringify(c)).toString('base64url');
const decodeCursor = (raw) => {
  try {
    const c = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    if (c && Number.isFinite(c.t) && typeof c.id === 'string') return c;
  } catch (_) {}
  return null;
};
// Más reciente primero; empate por id
const cmpBlocked = (a, b) => b.t - a.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

router.get('/me/blocked', anyAuth, ensureUserId, async (req, res) => {
  try {
    const me = await User.findById(req.user.id).select('blockedUsers').lean();
    if (!me) return res.status(404).json({ ok: false, reason: 'not_found' });

    const limitRaw = parseInt(req.query.limit, 10);
    const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(limitRaw, 1), BLOCKED_PAGE_MAX) : BLOCKED_PAGE_DEFAULT;
    let cursor = null;
    if (req.query.cursor) {
      cursor = decodeCursor(req.query.cursor);
      if (!cursor) return res.status(400).json({ ok: false, reason: 'invalid_cursor' });
    }

    const entries = (me.blockedUsers || [])
      .filter((b) => b && b.user)
      .map((b) => ({ id: String(b.user), t: b.at ? new Date(b.at).getTime() : 0 }));
    const users = entries.length
      ? await User.find({ _id: { $in: entries.map((e) => e.id) } })
          .select('_id username entityName entName phoneNumber profilePicture')
          .lean()
      : [];
    const byId = new Map(users.map((u) => [String(u._id), u]));
    const ordered = entries.filter((e) => byId.has(e.id)).sort(cmpBlocked); // cuentas borradas: fuera

    const start = cursor ? ordered.findIndex((e) => cmpBlocked(cursor, e) < 0) : 0;
    const from = start === -1 ? ordered.length : start;
    const page = ordered.slice(from, from + limit);
    const hasMore = from + limit < ordered.length;
    const last = page[page.length - 1];

    return res.json({
      ok: true,
      items: page.map((e) => {
        const u = byId.get(e.id);
        return {
          id: e.id,
          username: publicUsername(u),
          displayName: publicDisplayName(u),
          avatarUrl: absUrlFromUpload(req, u.profilePicture),
          blockedAt: e.t ? new Date(e.t).toISOString() : null,
        };
      }),
      nextCursor: hasMore && last ? encodeCursor({ t: last.t, id: last.id }) : null,
      total: ordered.length,
    });
  } catch (e) {
    console.error('[GET /users/me/blocked] error:', e?.message || e);
    return res.status(500).json({ ok: false, reason: 'server_error' });
  }
});

/* ===================== Preferencias de notificaciones ===================== */
function prefsView(u) {
  const p = (u && u.notificationPrefs) || {};
  const out = {};
  for (const k of NOTIFICATION_PREF_KEYS) out[k] = p[k] !== false; // sin guardar: true
  return { notificationPrefs: out, alwaysOn: ['tickets'] };
}

router.get('/me/notification-prefs', anyAuth, ensureUserId, async (req, res) => {
  try {
    const u = await User.findById(req.user.id).select('notificationPrefs').lean();
    if (!u) return res.status(404).json({ ok: false, reason: 'not_found' });
    return res.json({ ok: true, ...prefsView(u) });
  } catch (e) {
    console.error('[GET notification-prefs] error:', e?.message || e);
    return res.status(500).json({ ok: false, reason: 'server_error' });
  }
});

router.patch('/me/notification-prefs', anyAuth, ensureUserId, async (req, res) => {
  try {
    // Acepta { follows: false } o { notificationPrefs: { follows: false } }
    const body = req.body && typeof req.body.notificationPrefs === 'object' && req.body.notificationPrefs
      ? req.body.notificationPrefs
      : req.body || {};
    const $set = {};
    for (const [k, v] of Object.entries(body)) {
      if (!NOTIFICATION_PREF_KEYS.includes(k)) {
        return res.status(400).json({ ok: false, reason: 'unknown_pref', field: k, allowed: NOTIFICATION_PREF_KEYS });
      }
      if (typeof v !== 'boolean') {
        return res.status(400).json({ ok: false, reason: 'invalid_boolean', field: k });
      }
      $set[`notificationPrefs.${k}`] = v;
    }
    if (!Object.keys($set).length) return res.status(400).json({ ok: false, reason: 'nothing_to_update' });
    const u = await User.findByIdAndUpdate(req.user.id, { $set }, { new: true }).select('notificationPrefs').lean();
    if (!u) return res.status(404).json({ ok: false, reason: 'not_found' });
    return res.json({ ok: true, ...prefsView(u) });
  } catch (e) {
    console.error('[PATCH notification-prefs] error:', e?.message || e);
    return res.status(500).json({ ok: false, reason: 'server_error' });
  }
});

/* ===================== Push al cerrar sesión ===================== */
router.delete('/me/push-token', anyAuth, ensureUserId, async (req, res) => {
  try {
    const token = String((req.body && req.body.token) || req.query.token || '').trim();
    if (!token) return res.status(400).json({ ok: false, reason: 'token_required' });
    const r = await User.updateOne(
      { _id: req.user.id, 'fcmTokens.token': token },
      { $pull: { fcmTokens: { token } } }
    );
    // Idempotente: si ya no estaba, 200 con removed:false
    return res.json({ ok: true, removed: Number(r?.nModified ?? r?.modifiedCount ?? 0) > 0 });
  } catch (e) {
    console.error('[DELETE /users/me/push-token] error:', e?.message || e);
    return res.status(500).json({ ok: false, reason: 'server_error' });
  }
});

module.exports = router;
