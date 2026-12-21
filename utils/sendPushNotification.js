

const admin = require('../middlewares/firebaseAdmin');
const User = require('../models/User');

// Preferencias de push (User.notificationPrefs): qué preferencia decide cada tipo.
// Tipos sin preferencia (entradas, recordatorios y cambios de eventos): siempre.
const PREF_BY_TYPE = {
  follow: 'follows',
  follow_request: 'follows',
  follow_accepted: 'follows',
  photo_reaction: 'photoReactions',
  new_event_photo: 'newEventPhotos',
  promotion_completed: 'promotions',
  promotion_level_up: 'promotions',
  promotion_reward_claimed: 'promotions',
  promotion_reward: 'promotions',
  photo_rejected: 'promotions', // foto de misión no aceptada (la normal: prefKeyFor)
};
const NOTIFICATION_PREF_KEYS = ['follows', 'photoReactions', 'newEventPhotos', 'promotions'];

/**
 * Preferencia que decide el push de esta notificación. Excepción por tipo:
 * photo_rejected de una foto NORMAL (sin misión en meta) -> newEventPhotos
 * («Fotos nuevas de tus eventos»); la de misión sigue en promotions.
 */
function prefKeyFor(type, notification = null) {
  const t = String(type || '');
  if (t === 'photo_rejected' && notification && !(notification.meta && notification.meta.missionId)) return 'newEventPhotos';
  return PREF_BY_TYPE[t];
}

/** ¿Quiere este usuario el push de este tipo? (sin el campo guardado: sí) */
function pushAllowedByPrefs(user, type, notification = null) {
  const key = prefKeyFor(type, notification);
  if (!key) return true;
  return !(user && user.notificationPrefs && user.notificationPrefs[key] === false);
}

function normalizeRouteTarget(routeTarget) {
  return (routeTarget || '').toString().trim();
}

function notificationDataPayload(notification) {
  const routeTarget = normalizeRouteTarget(notification?.routeTarget);

  return {
    notificationId: notification?._id?.toString?.() || '',
    type: (notification?.type || '').toString(),
    routeTarget,
    eventId: notification?.event?.toString?.() || '',
    photoId: (notification?.photoId || '').toString(),
    reactionType: (notification?.reactionType || '').toString(),
  };
}

async function removeInvalidTokens(userId, invalidTokens = []) {
  if (!userId || !invalidTokens.length) return;

  try {
    await User.updateOne(
      { _id: userId },
      {
        $pull: {
          fcmTokens: {
            token: { $in: invalidTokens },
          },
        },
      }
    );
  } catch (e) {
    console.warn('[push] removeInvalidTokens failed:', e?.message || e);
  }
}

async function sendPushNotificationToUser(userId, notification) {
  try {
    if (!userId || !notification) {
      return { ok: false, sent: 0, reason: 'missing_user_or_notification' };
    }

    const user = await User.findById(userId).select('fcmTokens notificationPrefs blockedUsers').lean();

    // La notificación dentro de la app ya está creada; aquí solo se decide el push.
    if (!pushAllowedByPrefs(user, notification.type, notification)) {
      return { ok: true, sent: 0, reason: 'disabled_by_prefs' };
    }
    // Sin push de alguien con quien hay un bloqueo (cualquier dirección)
    const actorId = notification.actor && (notification.actor._id || notification.actor);
    if (actorId && String(actorId) !== String(userId)) {
      const iBlocked = (user?.blockedUsers || []).some((b) => String(b && b.user) === String(actorId));
      const blockedMe = !iBlocked && (await User.exists({ _id: actorId, 'blockedUsers.user': userId }));
      if (iBlocked || blockedMe) return { ok: true, sent: 0, reason: 'blocked' };
    }
    const tokens = Array.isArray(user?.fcmTokens)
      ? user.fcmTokens
          .map((entry) => (entry?.token || '').toString().trim())
          .filter(Boolean)
      : [];

    const uniqueTokens = Array.from(new Set(tokens));

    if (!uniqueTokens.length) {
      return { ok: true, sent: 0, reason: 'no_tokens' };
    }

    const title = notification.title || 'NightVibe';
    const body = notification.body || '';
    const message = {
      tokens: uniqueTokens,
      notification: { title, body },
      data: notificationDataPayload(notification),
      apns: {
        // Entrega inmediata y visible en iOS. Sin estas cabeceras la prioridad la
        // decide FCM/APNs; con 'apns-priority: 5' (o un push "de fondo") iOS
        // agrupa y retrasa la entrega minutos para ahorrar batería.
        // Nunca content-available: eso lo convierte en un push silencioso.
        headers: {
          'apns-priority': '10',
          'apns-push-type': 'alert',
        },
        payload: {
          aps: {
            alert: { title, body },
            sound: 'default',
            badge: 1,
          },
        },
      },
      android: {
        priority: 'high',
        notification: {
          sound: 'default',
          channelId: 'nightvibe_notifications',
        },
      },
    };

    const response = await admin.messaging().sendEachForMulticast(message);

    const invalidTokens = [];
    response.responses.forEach((r, index) => {
      if (!r.success) {
        const code = r.error?.code || '';
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-registration-token' ||
          code === 'messaging/invalid-argument'
        ) {
          invalidTokens.push(uniqueTokens[index]);
        }

        console.warn('[push] token send failed:', code, r.error?.message || '');
      }
    });

    if (invalidTokens.length) {
      await removeInvalidTokens(userId, invalidTokens);
    }

    return {
      ok: true,
      sent: response.successCount || 0,
      failed: response.failureCount || 0,
      removedInvalid: invalidTokens.length,
    };
  } catch (e) {
    console.warn('[push] sendPushNotificationToUser failed:', e?.message || e);
    return { ok: false, sent: 0, error: e?.message || String(e) };
  }
}

module.exports = {
  sendPushNotificationToUser,
  pushAllowedByPrefs,
  prefKeyFor,
  PREF_BY_TYPE,
  NOTIFICATION_PREF_KEYS,
};
