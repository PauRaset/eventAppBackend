// routes/doorStaffRoutes.js
// Gestión del equipo de puerta del club (montado en /api/clubs).
// Mismo middleware que /api/clubs/:id/orders (requireClubOwnerOrManager).
// Nunca se devuelve pinHash; el PIN en claro solo se devuelve UNA vez, al
// generarlo (alta sin pin o reset-pin).
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const router = express.Router();

const Club = require('../models/Club');
const DoorStaff = require('../models/DoorStaff');
const { requireClubOwnerOrManager } = require('./clubRoutes');

const HEX24 = /^[a-fA-F0-9]{24}$/;
const PIN_RE = /^\d{6}$/;
const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{1,31}$/;
const BCRYPT_ROUNDS = 10;
const NAME_MAX = 60;

function generatePin() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

/** «Ana López» -> «ana.lopez» (solo a-z0-9 . _ -). */
function baseFromName(s, sep) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, sep)
    .replace(new RegExp(`^\\${sep}+|\\${sep}+$`, 'g'), '');
}

/** Primer libre de base, base-2, base-3… según exists(candidato). */
async function firstFree(base, exists, maxLen) {
  for (let n = 1; n < 1000; n++) {
    const suffix = n === 1 ? '' : `-${n}`;
    const cand = base.slice(0, maxLen - suffix.length) + suffix;
    if (!(await exists(cand))) return cand;
  }
  return `${base.slice(0, maxLen - 7)}-${crypto.randomBytes(3).toString('hex')}`;
}

function staffView(s) {
  const lockedUntil = s.lockedUntil && new Date(s.lockedUntil) > new Date() ? s.lockedUntil : null;
  return {
    _id: String(s._id),
    name: s.name,
    username: s.username,
    active: s.active !== false,
    locked: !!lockedUntil,
    lockedUntil,
    lastLoginAt: s.lastLoginAt || null,
    createdAt: s.createdAt || null,
  };
}

function cleanName(v) {
  return typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
}

/** Staff de ESTE club (o 404). */
async function loadStaff(req, res) {
  const staffId = String(req.params.staffId || '');
  if (!HEX24.test(staffId)) {
    res.status(404).json({ error: 'staff_not_found' });
    return null;
  }
  const staff = await DoorStaff.findOne({ _id: staffId, club: req.club._id }).lean();
  if (!staff) {
    res.status(404).json({ error: 'staff_not_found' });
    return null;
  }
  return staff;
}

/* ---------- GET /api/clubs/:id/door-staff ---------- */
router.get('/:id/door-staff', requireClubOwnerOrManager, async (req, res) => {
  try {
    const list = await DoorStaff.find({ club: req.club._id })
      .select('-pinHash')
      .sort({ createdAt: 1, _id: 1 })
      .lean();
    return res.json({ ok: true, staff: list.map(staffView) });
  } catch (e) {
    console.error('GET door-staff error:', e?.message || e);
    return res.status(500).json({ error: 'server_error' });
  }
});

/* ---------- POST /api/clubs/:id/door-staff { name, username?, pin? } ---------- */
router.post('/:id/door-staff', requireClubOwnerOrManager, async (req, res) => {
  try {
    const body = req.body || {};
    const name = cleanName(body.name);
    if (!name || name.length > NAME_MAX) {
      return res.status(400).json({ error: 'invalid_name', message: `El nombre es obligatorio (máx. ${NAME_MAX} caracteres)` });
    }

    let pin = null;
    let pinGenerated = false;
    if (body.pin !== undefined && body.pin !== null && body.pin !== '') {
      pin = String(body.pin).trim();
      if (!PIN_RE.test(pin)) {
        return res.status(400).json({ error: 'invalid_pin', message: 'El PIN debe tener 6 cifras' });
      }
    } else {
      pin = generatePin();
      pinGenerated = true;
    }

    const clubId = req.club._id;
    const taken = async (u) => !!(await DoorStaff.exists({ club: clubId, username: u }));

    let username;
    if (body.username !== undefined && body.username !== null && String(body.username).trim() !== '') {
      username = String(body.username).trim().toLowerCase();
      if (!USERNAME_RE.test(username)) {
        return res.status(400).json({
          error: 'invalid_username',
          message: 'Usuario: 2-32 caracteres (letras, números, punto, guion o guion bajo)',
        });
      }
      if (await taken(username)) {
        return res.status(409).json({ error: 'username_taken', message: 'Ese usuario ya existe en este club' });
      }
    } else {
      let base = baseFromName(name, '.');
      if (base.length < 2) base = 'puerta';
      username = await firstFree(base.slice(0, 32), taken, 32);
    }

    const pinHash = await bcrypt.hash(pin, BCRYPT_ROUNDS);
    let doc;
    try {
      doc = await DoorStaff.create({ club: clubId, name, username, pinHash });
    } catch (e) {
      if (e && e.code === 11000) {
        return res.status(409).json({ error: 'username_taken', message: 'Ese usuario ya existe en este club' });
      }
      throw e;
    }

    return res.status(201).json({
      ok: true,
      staff: staffView(doc.toObject()),
      ...(pinGenerated ? { pin } : {}), // solo si lo hemos generado: se muestra UNA vez
    });
  } catch (e) {
    console.error('POST door-staff error:', e?.message || e);
    return res.status(500).json({ error: 'server_error' });
  }
});

/* ---------- PATCH /api/clubs/:id/door-staff/:staffId { name?, active? } ---------- */
router.patch('/:id/door-staff/:staffId', requireClubOwnerOrManager, async (req, res) => {
  try {
    const staff = await loadStaff(req, res);
    if (!staff) return;
    const body = req.body || {};
    const $set = {};
    const update = {};

    if (body.name !== undefined) {
      const name = cleanName(body.name);
      if (!name || name.length > NAME_MAX) {
        return res.status(400).json({ error: 'invalid_name', message: `El nombre es obligatorio (máx. ${NAME_MAX} caracteres)` });
      }
      $set.name = name;
    }
    if (body.active !== undefined) {
      if (typeof body.active !== 'boolean') {
        return res.status(400).json({ error: 'invalid_active', message: 'active debe ser true o false' });
      }
      $set.active = body.active;
      // Desactivar corta al momento las sesiones abiertas
      if (body.active === false && staff.active !== false) update.$inc = { tokenVersion: 1 };
    }
    if (!Object.keys($set).length) {
      return res.status(400).json({ error: 'nothing_to_update' });
    }
    update.$set = $set;

    const doc = await DoorStaff.findOneAndUpdate({ _id: staff._id, club: req.club._id }, update, { new: true })
      .select('-pinHash')
      .lean();
    if (!doc) return res.status(404).json({ error: 'staff_not_found' });
    return res.json({ ok: true, staff: staffView(doc) });
  } catch (e) {
    console.error('PATCH door-staff error:', e?.message || e);
    return res.status(500).json({ error: 'server_error' });
  }
});

/* ---------- POST /api/clubs/:id/door-staff/:staffId/reset-pin ---------- */
router.post('/:id/door-staff/:staffId/reset-pin', requireClubOwnerOrManager, async (req, res) => {
  try {
    const staff = await loadStaff(req, res);
    if (!staff) return;
    const pin = generatePin();
    const pinHash = await bcrypt.hash(pin, BCRYPT_ROUNDS);
    // PIN nuevo: corta las sesiones abiertas y quita el bloqueo por fallos
    const doc = await DoorStaff.findOneAndUpdate(
      { _id: staff._id, club: req.club._id },
      { $set: { pinHash, failedAttempts: 0, lockedUntil: null }, $inc: { tokenVersion: 1 } },
      { new: true }
    )
      .select('-pinHash')
      .lean();
    if (!doc) return res.status(404).json({ error: 'staff_not_found' });
    return res.json({ ok: true, staff: staffView(doc), pin });
  } catch (e) {
    console.error('reset-pin door-staff error:', e?.message || e);
    return res.status(500).json({ error: 'server_error' });
  }
});

/* ---------- DELETE /api/clubs/:id/door-staff/:staffId ---------- */
router.delete('/:id/door-staff/:staffId', requireClubOwnerOrManager, async (req, res) => {
  try {
    const staff = await loadStaff(req, res);
    if (!staff) return;
    // Sin documento, su token deja de valer (doorAuth no lo encuentra)
    await DoorStaff.deleteOne({ _id: staff._id, club: req.club._id });
    return res.json({ ok: true, deleted: String(staff._id) });
  } catch (e) {
    console.error('DELETE door-staff error:', e?.message || e);
    return res.status(500).json({ error: 'server_error' });
  }
});

/* ---------- GET /api/clubs/:id/door-link -> { doorSlug, url } ---------- */
// La puerta usa el slug público que el club YA tiene (Club.slug, único). Solo si
// un club no lo tuviera se le genera uno a partir del nombre («millennium»,
// «millennium-2»…) y se guarda en ese mismo campo.
async function ensureClubSlug(club) {
  if (club.slug) return club.slug;
  let base = baseFromName(club.name, '-');
  if (!base) base = 'club';
  for (let attempt = 0; attempt < 3; attempt++) {
    const slug = await firstFree(base.slice(0, 48), async (s) => !!(await Club.exists({ slug: s })), 48);
    try {
      const r = await Club.updateOne(
        { _id: club._id, $or: [{ slug: { $exists: false } }, { slug: null }, { slug: '' }] },
        { $set: { slug } }
      );
      if (r.nModified || r.modifiedCount) return slug;
      const fresh = await Club.findById(club._id).select('slug').lean(); // otro lo asignó antes
      if (fresh?.slug) return fresh.slug;
    } catch (e) {
      if (!(e && e.code === 11000)) throw e; // carrera con otro club: probar el siguiente
    }
  }
  throw new Error('slug_unavailable');
}

function portalBase() {
  return (process.env.CLUBS_PORTAL_URL || process.env.FRONTEND_URL || 'https://clubs.nightvibe.life').replace(/\/+$/, '');
}

router.get('/:id/door-link', requireClubOwnerOrManager, async (req, res) => {
  try {
    const doorSlug = await ensureClubSlug(req.club);
    return res.json({ doorSlug, url: `${portalBase()}/puerta/${encodeURIComponent(doorSlug)}` });
  } catch (e) {
    console.error('GET door-link error:', e?.message || e);
    return res.status(500).json({ error: 'server_error' });
  }
});

module.exports = router;
module.exports.ensureClubSlug = ensureClubSlug;
