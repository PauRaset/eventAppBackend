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
  const Club = require('../models/Club');
  const uid = new mongoose.Types.ObjectId(String(user._id));
  const or = [{ createdBy: uid }, { clubId: String(uid) }, { club: uid }];

  const keys = [String(uid), user.firebaseUid].filter(Boolean).map(String);
  const clubOr = [{ ownerUserId: { $in: keys } }];
  const email = cleanEmail(user.email);
  if (email) clubOr.push({ ownerUserId: new RegExp(`^${escapeRe(email)}$`, 'i') });
  const club = await Club.findOne({ $or: clubOr })
    .sort({ createdAt: 1, _id: 1 })
    .select('_id ownerUserId managers')
    .lean();
  if (club) or.push(...(await clubEventsFilter(club)).$or);

  return { isPublished: { $ne: false }, $or: or };
}

module.exports = { eventBelongsToClub, clubEventsFilter, clubUserPublishedEventsCount, clubUserPublishedEventsFilter };
