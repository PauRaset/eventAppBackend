// utils/clubEvents.js
// ¿Qué eventos son de un Club? MISMO criterio que el check-in (index.js:
// _eventBelongsToClub y _clubEventsFilter), copiado aquí para los datos del
// portal sin tocar el check-in:
//  - vínculo explícito: event.club / event.clubId = _id del Club;
//  - eventos antiguos SIN club ni clubId: createdBy es un User que es dueño o
//    manager del club (por _id, firebaseUid o email, sin distinguir mayúsculas).
const mongoose = require('mongoose');
const User = require('../models/User');

const HEX24 = /^[0-9a-f]{24}$/i;
const cleanEmail = (e) => String(e || '').toLowerCase().trim();
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const clubPeople = (club) => [club.ownerUserId, ...(club.managers || [])].filter(Boolean).map(String);

/** ¿El evento (lean, con club/clubId/createdBy) es de este club? */
async function eventBelongsToClub(ev, club) {
  if (!ev || !club) return false;
  const clubId = String(club._id);
  const evClub = ev.club ? String(ev.club) : '';
  const evClubId = String(ev.clubId || '').trim();
  if (evClub || evClubId) return evClub === clubId || evClubId === clubId;

  if (!ev.createdBy) return false;
  const creatorIds = new Set([String(ev.createdBy)]);
  if (mongoose.isValidObjectId(String(ev.createdBy))) {
    const u = await User.findById(ev.createdBy).select('email firebaseUid').lean();
    if (u?.email) creatorIds.add(cleanEmail(u.email));
    if (u?.firebaseUid) creatorIds.add(String(u.firebaseUid));
  }
  return clubPeople(club).some((x) => creatorIds.has(x) || creatorIds.has(cleanEmail(x)));
}

/** Filtro de Mongo con todos los eventos del club. */
async function clubEventsFilter(club) {
  const clubId = String(club._id);
  const or = [{ club: club._id }, { clubId }];

  const people = clubPeople(club);
  const creatorIds = new Set(people.filter((p) => HEX24.test(p)));
  if (people.length) {
    const emails = people.filter((p) => p.includes('@')).map(cleanEmail);
    const users = await User.find({
      $or: [
        { firebaseUid: { $in: people } },
        ...(emails.length ? [{ email: { $in: emails.map((e) => new RegExp(`^${escapeRe(e)}$`, 'i')) } }] : []),
      ],
    })
      .select('_id')
      .lean();
    for (const u of users) creatorIds.add(String(u._id));
  }
  if (creatorIds.size) {
    or.push({
      club: null,
      clubId: { $in: ['', null] },
      createdBy: { $in: [...creatorIds].map((id) => new mongoose.Types.ObjectId(id)) },
    });
  }
  return { $or: or };
}

/**
 * Eventos PUBLICADOS de un usuario con rol club (perfil público). Unión de:
 *  - los que la app y el portal guardan con su _id (createdBy / clubId / club =
 *    _id del User club; criterio de GET /api/events/mine), y
 *  - los de su documento Club, si tiene (clubEventsFilter: el Club cuyo
 *    ownerUserId es su _id, uid o email; el más antiguo, como utils/clubOwner).
 * Consultas fijas: buscar su Club (+ sus personas) y UN countDocuments. Sin N+1.
 * Devuelve null si el usuario no es club.
 */
async function clubUserPublishedEventsCount(user) {
  const filter = await clubUserPublishedEventsFilter(user);
  if (!filter) return null;
  const Event = require('../models/Event');
  return Event.countDocuments(filter);
}

/**
 * Filtro de Mongo de los eventos publicados de un usuario club: el MISMO de
 * clubUserPublishedEventsCount (perfil: eventsCount y GET /api/users/:id/events).
 * null si el usuario no es club.
 */
async function clubUserPublishedEventsFilter(user) {
  if (!user || user.role !== 'club' || !user._id) return null;
  const union = await clubUnionEventsFilter({ user });
  return { isPublished: { $ne: false }, $or: union.$or };
}

/* ------------------------------------------------------------------
   CRITERIO ÚNICO (unión) de «eventos de un club», el de eventsCount:
     - los guardados con el _id del usuario club (createdBy / clubId / club),
     - más los de su documento Club (clubEventsFilter: club/clubId = _id del
       Club y, sin club ni clubId, createdBy = dueño o manager).
   Se puede partir del usuario club (se busca su Club: el más antiguo cuyo
   ownerUserId es su _id, uid o email) o del documento Club (se busca su dueño:
   el User con rol club de ownerUserId, por _id, uid o email).
   Lo usan eventsCount / perfil, GET /api/events/mine, /api/clubs/:id
   (?eventId= de pedidos y estadísticas, fotos pendientes) y la comprobación de
   evento de /api/referrals. NO lo usan (a propósito): el check-in (index.js),
   Connect, promotionClubKeyForEvent ni los permisos de edición/borrado.
------------------------------------------------------------------- */

/** Documento Club cuyo DUEÑO es este usuario club (el más antiguo), o null. */
async function ownedClubOf(user) {
  if (!user || user.role !== 'club' || !user._id) return null;
  const Club = require('../models/Club');
  const keys = [String(user._id), user.firebaseUid].filter(Boolean).map(String);
  const clubOr = [{ ownerUserId: { $in: keys } }];
  const email = cleanEmail(user.email);
  if (email) clubOr.push({ ownerUserId: new RegExp(`^${escapeRe(email)}$`, 'i') });
  return Club.findOne({ $or: clubOr }).sort({ createdAt: 1, _id: 1 }).select('_id ownerUserId managers').lean();
}

/** Usuario club dueño de un documento Club (ownerUserId: _id, uid o email), o null. */
async function clubOwnerUserOf(club) {
  const k = String((club && club.ownerUserId) || '').trim();
  if (!k) return null;
  const or = [];
  if (HEX24.test(k)) or.push({ _id: k });
  or.push({ firebaseUid: k });
  if (k.includes('@')) or.push({ email: new RegExp(`^${escapeRe(k)}$`, 'i') });
  return User.findOne({ $or: or, role: 'club' }).select('_id role firebaseUid email').lean();
}

/**
 * Filtro { $or } de los eventos del club con el criterio unión.
 *  { user }: usuario (lean con _id, role, firebaseUid, email). Si no es club,
 *            solo sus propios ids (como siempre en /events/mine).
 *  { club }: documento Club (lean con _id, ownerUserId, managers).
 * -> { $or: [...] } | null si no hay nada con que buscar.
 */
async function clubUnionEventsFilter({ user = null, club = null } = {}) {
  let u = user && user._id ? user : null;
  let c = club && club._id ? club : null;
  if (u && !c) c = await ownedClubOf(u);
  if (c && !u) u = await clubOwnerUserOf(c);
  const or = [];
  if (u) {
    const uid = new mongoose.Types.ObjectId(String(u._id));
    or.push({ createdBy: uid }, { clubId: String(uid) }, { club: uid });
  }
  if (c) or.push(...(await clubEventsFilter(c)).$or);
  return or.length ? { $or: or } : null;
}

/** ¿El evento (_id) es del club con el criterio unión? Una consulta. */
async function eventInClubUnion(eventId, { user = null, club = null } = {}) {
  if (!HEX24.test(String(eventId || ''))) return false;
  const filter = await clubUnionEventsFilter({ user, club });
  if (!filter) return false;
  const Event = require('../models/Event');
  return !!(await Event.exists({ $and: [{ _id: String(eventId) }, filter] }));
}

/**
 * eventsCount de MUCHOS usuarios club a la vez (listas: buscador), con el
 * MISMO criterio que clubUserPublishedEventsFilter (unión) y consultas fijas,
 * sin N+1: sus Club (una), las personas de esos Club (una) y los eventos
 * publicados que tocan a alguno (una agregación). El reparto se hace aquí: un
 * evento cuenta para cada club al que pertenezca (como en su perfil).
 *   users: [{ _id, role, firebaseUid?, email? }]
 * -> Map(_id string -> número). Los que no son club no salen.
 */
async function clubUsersPublishedEventsCounts(users) {
  const Club = require('../models/Club');
  const Event = require('../models/Event');
  const out = new Map();
  const clubs = (users || []).filter((u) => u && u.role === 'club' && u._id);
  if (!clubs.length) return out;
  for (const u of clubs) out.set(String(u._id), 0);

  // 1) Su documento Club: el más antiguo cuyo ownerUserId es su _id, uid o email
  const keys = [];
  const emailRx = [];
  for (const u of clubs) {
    keys.push(String(u._id));
    if (u.firebaseUid) keys.push(String(u.firebaseUid));
    const email = cleanEmail(u.email);
    if (email) emailRx.push(new RegExp(`^${escapeRe(email)}$`, 'i'));
  }
  const clubOr = [{ ownerUserId: { $in: keys } }];
  if (emailRx.length) clubOr.push({ ownerUserId: { $in: emailRx } });
  const docs = await Club.find({ $or: clubOr }).sort({ createdAt: 1, _id: 1 }).select('_id ownerUserId managers').lean();
  const docOf = new Map(); // userId -> Club (el primero = el más antiguo)
  for (const u of clubs) {
    const ks = new Set([String(u._id), u.firebaseUid ? String(u.firebaseUid) : null].filter(Boolean));
    const email = cleanEmail(u.email);
    const doc = docs.find((d) => ks.has(String(d.ownerUserId)) || (email && cleanEmail(d.ownerUserId) === email));
    if (doc) docOf.set(String(u._id), doc);
  }

  // 2) Personas de esos Club (dueño + managers) -> _id de User (como clubEventsFilter)
  const usedDocs = [...new Set(docOf.values())];
  const people = [...new Set(usedDocs.flatMap(clubPeople))];
  const personIdsByKey = new Map(); // persona (id, uid o email) -> Set(_id)
  for (const p of people) if (HEX24.test(p)) personIdsByKey.set(p, new Set([p]));
  if (people.length) {
    const emails = people.filter((p) => p.includes('@')).map(cleanEmail);
    const found = await User.find({
      $or: [
        { firebaseUid: { $in: people } },
        ...(emails.length ? [{ email: { $in: emails.map((e) => new RegExp(`^${escapeRe(e)}$`, 'i')) } }] : []),
      ],
    })
      .select('_id firebaseUid email')
      .lean();
    for (const f of found) {
      for (const k of [f.firebaseUid, cleanEmail(f.email)].filter(Boolean)) {
        for (const p of people) {
          if (p === k || cleanEmail(p) === k) {
            if (!personIdsByKey.has(p)) personIdsByKey.set(p, new Set());
            personIdsByKey.get(p).add(String(f._id));
          }
        }
      }
    }
  }
  const creatorsOf = new Map(); // ClubId -> Set(_id de User) (eventos antiguos sin club)
  for (const d of usedDocs) {
    const s = new Set();
    for (const p of clubPeople(d)) for (const id of personIdsByKey.get(p) || []) s.add(id);
    creatorsOf.set(String(d._id), s);
  }

  // 3) Los eventos publicados que pueden ser de alguno (una agregación, solo los campos del reparto)
  const oid = (id) => new mongoose.Types.ObjectId(String(id));
  const userIds = clubs.map((u) => String(u._id));
  const docIds = usedDocs.map((d) => String(d._id));
  const creatorIds = [...new Set([...creatorsOf.values()].flatMap((s) => [...s]))];
  const or = [
    { createdBy: { $in: userIds.map(oid) } },
    { clubId: { $in: [...userIds, ...docIds] } },
    { club: { $in: [...userIds, ...docIds].map(oid) } },
  ];
  if (creatorIds.length) or.push({ club: null, clubId: { $in: ['', null] }, createdBy: { $in: creatorIds.map(oid) } });
  const events = await Event.aggregate([
    { $match: { isPublished: { $ne: false }, $or: or } },
    { $project: { _id: 0, createdBy: 1, club: 1, clubId: 1 } },
  ]);

  for (const ev of events) {
    const by = ev.createdBy ? String(ev.createdBy) : '';
    const evClub = ev.club ? String(ev.club) : '';
    const evClubId = ev.clubId == null ? '' : String(ev.clubId);
    const noClub = !ev.club && (ev.clubId == null || ev.clubId === '');
    for (const uid of userIds) {
      let belongs = by === uid || evClubId === uid || evClub === uid;
      const doc = docOf.get(uid);
      if (!belongs && doc) {
        const did = String(doc._id);
        belongs = evClub === did || evClubId === did || (noClub && creatorsOf.get(did).has(by));
      }
      if (belongs) out.set(uid, out.get(uid) + 1);
    }
  }
  return out;
}

module.exports = {
  eventBelongsToClub,
  clubEventsFilter,
  clubUserPublishedEventsCount,
  clubUserPublishedEventsFilter,
  clubUsersPublishedEventsCounts,
  clubUnionEventsFilter,
  eventInClubUnion,
  ownedClubOf,
  clubOwnerUserOf,
};
