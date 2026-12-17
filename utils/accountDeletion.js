// utils/accountDeletion.js
// Borrado de la cuenta de un espectador (POST /api/users/me/delete).
//
// Las COMPRAS no se borran: pedidos y entradas se anonimizan (sin nombre, email
// ni teléfono; buyerRef = huella) para la contabilidad y el club. Las entradas
// de eventos futuros siguen valiendo en la puerta (el QR del email no cambia),
// pero ya no se ven desde la app (sin propietario). Stripe y el check-in no se tocan.
//
// ORDEN (cada paso es idempotente: si algo falla, se repite la petición y
// continúa; los pasos ya hechos no encuentran nada que hacer):
//   1. DeletedAccount { uidHash, startedAt }: desde aquí ese uid de Firebase no
//      puede crear una cuenta nueva (User.findOrCreateSpectatorDetailed).
//   2. Listas de promotores: baja de sus apuntados GRATUITOS de eventos que no
//      han empezado (devuelve cupos y aforo con leaveGuestList).
//   3. Social: fuera de followers/following/solicitudes/bloqueos de los demás,
//      con sus contadores recalculados; misión follow_users de quien le seguía.
//   4. Eventos: fuera de attendees; sus fotos (archivo y luego entrada); sus
//      reacciones y firmas en fotos de otros.
//   5. Notificaciones: las suyas y las que generó (actor).
//   6. Promociones: progreso, canjes y escaneos de QR.
//   7. Entradas y pedidos: anonimizados (primero entradas, luego pedidos).
//   8. Firestore: attendances (userId == uid) y users/{uid}.
//   9. User de Mongo borrado (con él, sus push tokens).
//  10. DeletedAccount.deletedAt.
//  11. Firebase Auth: revocar sesiones y borrar el usuario.
// Si el User ya no existe pero hay DeletedAccount (fallo en 8-11), se repiten 8, 10 y 11.
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const User = require('../models/User');
const Event = require('../models/Event');
const Order = require('../models/Order');
const Ticket = require('../models/Ticket');
const Notification = require('../models/Notification');
const DeletedAccount = require('../models/DeletedAccount');
const { uidHash, buyerRef } = require('./accountHash');

const optionalModel = (name) => {
  try {
    return require(`../models/${name}`);
  } catch (_) {
    return null;
  }
};

const UPLOADS_DIR = path.join(__dirname, '..', 'uploads');
// Sin endAt, un evento dura 12 h (como /reserve, las listas y el check-in)
const EVENT_DEFAULT_DURATION_MS = 12 * 60 * 60 * 1000;

const oid = (v) => new mongoose.Types.ObjectId(String(v));

/** Identificadores con los que pedidos y entradas guardan al usuario. */
function userKeys(user) {
  return [String(user._id), user.firebaseUid].filter(Boolean).map(String);
}

function eventEndMs(ev) {
  const start = ev && (ev.startAt || ev.date);
  const startMs = start ? new Date(start).getTime() : NaN;
  const endMs = ev && ev.endAt ? new Date(ev.endAt).getTime() : NaN;
  if (Number.isFinite(endMs)) return endMs;
  if (Number.isFinite(startMs)) return startMs + EVENT_DEFAULT_DURATION_MS;
  return Infinity; // sin fechas: se trata como futuro (no se pierde una entrada)
}

/** Plazas gratuitas de lista: se dan de baja (no son «entradas» que conservar). */
const isFreeListOrder = (o) => o && o.channel === 'list' && !(Number(o.amountEUR) > 0);

/**
 * Entradas válidas (issued) de eventos que no han terminado, que seguirán
 * valiendo tras el borrado: suyas, asignadas a él o reclamadas por él. No
 * cuenta las plazas gratuitas de lista (esas se dan de baja).
 */
async function upcomingTickets(user) {
  const keys = userKeys(user);
  const tickets = await Ticket.find({
    status: 'issued',
    $or: [{ ownerUserId: { $in: keys } }, { assignedToUserId: { $in: keys } }, { claimedByUserId: { $in: keys } }],
  })
    .select('_id eventId orderId')
    .lean();
  if (!tickets.length) return [];

  const eventIds = [...new Set(tickets.map((t) => String(t.eventId)).filter((id) => mongoose.isValidObjectId(id)))];
  const events = await Event.find({ _id: { $in: eventIds } }).select('_id startAt endAt date').lean();
  const endBy = new Map(events.map((e) => [String(e._id), eventEndMs(e)]));
  const orderIds = tickets.map((t) => t.orderId).filter(Boolean);
  const orders = orderIds.length
    ? await Order.find({ _id: { $in: orderIds } }).select('_id channel amountEUR').lean()
    : [];
  const freeList = new Set(orders.filter(isFreeListOrder).map((o) => String(o._id)));

  const now = Date.now();
  return tickets.filter(
    (t) => (endBy.get(String(t.eventId)) ?? Infinity) > now && !(t.orderId && freeList.has(String(t.orderId)))
  );
}

/* ---------------- Pasos ---------------- */

async function stepMarker(uid) {
  await DeletedAccount.updateOne(
    { uidHash: uidHash(uid) },
    { $setOnInsert: { uidHash: uidHash(uid), startedAt: new Date(), deletedAt: null } },
    { upsert: true }
  );
}

async function stepGuestLists(user) {
  const { leaveGuestList } = require('./guestList');
  const orders = await Order.find({ userId: String(user._id), channel: 'list', status: 'paid' })
    .select('_id eventId amountEUR')
    .lean();
  for (const o of orders.filter(isFreeListOrder)) {
    // leaveGuestList decide: evento empezado o entrada usada -> no hay baja (se conserva)
    await leaveGuestList({ eventId: String(o.eventId), userId: String(user._id) });
  }
}

async function stepSocial(user) {
  const { syncFollowedUsersPromotionCounter } = require('../controllers/socialController');
  const me = oid(user._id);
  const affected = await User.find({
    _id: { $ne: me },
    $or: [
      { followers: me },
      { following: me },
      { followRequestsSent: me },
      { followRequestsReceived: me },
      { 'blockedUsers.user': me },
    ],
  })
    .select('_id following')
    .lean();
  if (!affected.length) return;
  const ids = affected.map((u) => u._id);
  const followedMe = affected.filter((u) => (u.following || []).some((x) => String(x) === String(me)));

  await User.updateMany(
    { _id: { $in: ids } },
    {
      $pull: {
        followers: me,
        following: me,
        followRequestsSent: me,
        followRequestsReceived: me,
        blockedUsers: { user: me },
      },
    }
  );
  // Contadores = tamaño real de las listas (los de estas personas)
  await User.collection.updateMany({ _id: { $in: ids } }, [
    {
      $set: {
        followersCount: { $size: { $ifNull: ['$followers', []] } },
        followingCount: { $size: { $ifNull: ['$following', []] } },
      },
    },
  ]);
  for (const u of followedMe) await syncFollowedUsersPromotionCounter(u._id);
}

/** Ruta local dentro de /uploads de una foto, o null (URL externa / fuera de uploads). */
function localUploadPath(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let rel = raw.trim();
  const i = rel.indexOf('/uploads/');
  if (/^https?:\/\//i.test(rel)) {
    if (i === -1) return null;
    rel = rel.slice(i + 1);
  }
  rel = rel.replace(/^\/+/, '');
  if (!rel.startsWith('uploads/')) return null;
  const abs = path.resolve(path.join(__dirname, '..', rel));
  return abs.startsWith(UPLOADS_DIR + path.sep) ? abs : null; // nunca fuera de /uploads
}

async function stepEvents(user) {
  const me = oid(user._id);
  await Event.updateMany({ attendees: me }, { $pull: { attendees: me } });

  // Sus fotos: primero el archivo, después la entrada (si falla a medias, el
  // reintento aún encuentra la entrada y vuelve a intentar el archivo)
  const withPhotos = await Event.find({ 'photos.by': me }).select('_id photos.by photos.url').lean();
  for (const ev of withPhotos) {
    for (const p of ev.photos || []) {
      if (!p || String(p.by) !== String(me)) continue;
      const abs = localUploadPath(p.url);
      if (!abs) continue;
      try {
        await fs.promises.unlink(abs);
      } catch (e) {
        if (e && e.code !== 'ENOENT') throw e;
      }
    }
  }
  if (withPhotos.length) {
    await Event.updateMany({ 'photos.by': me }, { $pull: { photos: { by: me } } });
  }

  // Sus reacciones y firmas en fotos de otros
  await Event.updateMany(
    { 'photos.reactions.userId': me },
    { $pull: { 'photos.$[].reactions': { userId: me } } }
  );
  await Event.updateMany(
    { 'photos.signatures.userId': me },
    { $pull: { 'photos.$[].signatures': { userId: me } } }
  );
}

async function stepNotifications(user) {
  const me = oid(user._id);
  await Notification.deleteMany({ $or: [{ user: me }, { actor: me }] });
}

async function stepPromotions(user) {
  const me = oid(user._id);
  for (const name of ['UserClubPromotionProgress', 'PromotionClaim', 'QrScan']) {
    const M = optionalModel(name);
    if (M) await M.deleteMany({ user: me });
  }
}

async function stepPurchases(user) {
  const keys = userKeys(user);
  const ref = buyerRef(user._id);
  const now = new Date();

  // Entradas: primero (sus pedidos aún se encuentran por userId si esto falla)
  const myOrderIds = (await Order.find({ userId: { $in: keys } }).select('_id').lean()).map((o) => o._id);
  await Ticket.updateMany(
    { $or: [{ ownerUserId: { $in: keys } }, ...(myOrderIds.length ? [{ orderId: { $in: myOrderIds } }] : [])] },
    { $set: { ownerUserId: null, email: null, buyerRef: ref, anonymizedAt: now } }
  );
  // Entradas de otros asignadas a él o reclamadas por él: se quita su rastro
  await Ticket.updateMany(
    { assignedToUserId: { $in: keys } },
    { $set: { assignedToUserId: null, assignedToName: '', assignedToPhone: '', anonymizedAt: now } }
  );
  await Ticket.updateMany({ claimedByUserId: { $in: keys } }, { $set: { claimedByUserId: null } });

  // Pedidos: sin nombre, email, teléfono ni IP; estado, importes y Stripe intactos
  await Order.updateMany(
    { userId: { $in: keys } },
    {
      $set: {
        userId: null,
        buyerName: '',
        email: null,
        phone: null,
        emailLastTo: null,
        clientIp: null,
        buyerRef: ref,
        anonymizedAt: now,
      },
    }
  );
}

async function stepFirestore(uid) {
  const admin = require('firebase-admin');
  const db = admin.firestore();
  // attendances: documentos {uid}_{eventId} con userId == uid
  for (;;) {
    const snap = await db.collection('attendances').where('userId', '==', uid).limit(400).get();
    const docs = (snap && snap.docs) || [];
    if (!docs.length) break;
    await Promise.all(docs.map((d) => d.ref.delete()));
    if (docs.length < 400) break;
  }
  // users/{uid}: lo escribe la app (nombre, foto, privacidad)
  await db.collection('users').doc(uid).delete();
}

async function stepFirebaseAuth(uid) {
  const admin = require('firebase-admin');
  const ignoreNotFound = (e) => {
    if (e && (e.code === 'auth/user-not-found' || e.errorInfo?.code === 'auth/user-not-found')) return;
    throw e;
  };
  await admin.auth().revokeRefreshTokens(uid).catch(ignoreNotFound);
  await admin.auth().deleteUser(uid).catch(ignoreNotFound);
}

/**
 * Ejecuta el borrado. user: documento lean (o null si ya se borró de Mongo).
 * -> { ok: true, resumed } | lanza un Error con .step (qué paso falló)
 */
async function deleteAccount({ user, uid }) {
  const run = async (step, fn) => {
    try {
      await fn();
    } catch (e) {
      e.step = step;
      throw e;
    }
  };

  if (user) {
    await run('marker', () => stepMarker(uid));
    await run('guest_lists', () => stepGuestLists(user));
    await run('social', () => stepSocial(user));
    await run('events_photos', () => stepEvents(user));
    await run('notifications', () => stepNotifications(user));
    await run('promotions', () => stepPromotions(user));
    await run('purchases', () => stepPurchases(user));
  }
  await run('firestore', () => stepFirestore(uid));
  if (user) await run('user', () => User.deleteOne({ _id: user._id }));
  await run('marker_done', () =>
    DeletedAccount.updateOne({ uidHash: uidHash(uid) }, { $set: { deletedAt: new Date() } })
  );
  await run('firebase_auth', () => stepFirebaseAuth(uid));
  return { ok: true, resumed: !user };
}

module.exports = { deleteAccount, upcomingTickets, userKeys, localUploadPath };
