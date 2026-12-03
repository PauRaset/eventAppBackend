// utils/promoterSlug.js
// publicSlug del promotor: identificador del enlace público nightvibe.life/p/<slug>.
// Único en TODOS los clubs. Se genera desde el code: el code tal cual si nadie
// lo tiene; si no, code + número (MARC2, MARC3...). Robusto a la concurrencia:
// se guarda con un update condicionado y, si el índice único choca (E11000),
// se prueba el siguiente. Una vez fijado no cambia (aunque se edite el code).
const Promoter = require('../models/Promoter');

const SLUG_MAX = 16; // mismo formato que el code: /^[A-Z0-9]{3,16}$/
const SLUG_RE = /^[A-Z0-9]{3,16}$/;

function publicBaseUrl() {
  return (process.env.PUBLIC_WEB_URL || 'https://nightvibe.life').replace(/\/+$/, '');
}

/** URL completa del enlace público, o null si aún no tiene slug. */
function promoterPublicUrl(slug) {
  return slug ? `${publicBaseUrl()}/p/${slug}` : null;
}

/** "marc" -> "MARC"; '' si no tiene formato de slug. */
function normalizeSlug(raw) {
  const s = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  return SLUG_RE.test(s) ? s : '';
}

/** Candidatos: BASE, BASE2, BASE3... (recortando la base para no pasar de 16) */
function slugCandidates(base, from, count) {
  const out = [];
  for (let n = from; n < from + count; n++) {
    out.push(n === 1 ? base.slice(0, SLUG_MAX) : `${base.slice(0, SLUG_MAX - String(n).length)}${n}`);
  }
  return out;
}

/**
 * Asegura que el promotor tiene publicSlug y lo devuelve (null si no se pudo).
 * Idempotente: si ya lo tiene (o otra petición se lo pone a la vez), no lo cambia.
 */
async function ensurePublicSlug(promoter) {
  if (!promoter) return null;
  if (promoter.publicSlug) return promoter.publicSlug;
  const base = String(promoter.code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || 'PROMO';

  for (let from = 1; from < 1000; from += 50) {
    const candidates = slugCandidates(base, from, 50);
    const taken = await Promoter.find({ publicSlug: { $in: candidates } }).select('publicSlug').lean();
    const takenSet = new Set(taken.map((t) => t.publicSlug));
    for (const slug of candidates) {
      if (takenSet.has(slug)) continue;
      try {
        // Solo si sigue sin slug: nunca se sustituye uno ya fijado
        const updated = await Promoter.findOneAndUpdate(
          { _id: promoter._id, publicSlug: null },
          { $set: { publicSlug: slug } },
          { new: true }
        )
          .select('publicSlug')
          .lean();
        const fixed = updated
          ? updated.publicSlug
          : (await Promoter.findById(promoter._id).select('publicSlug').lean())?.publicSlug || null;
        promoter.publicSlug = fixed;
        return fixed;
      } catch (e) {
        if (e?.code !== 11000) throw e;
        // Otro promotor se quedó este slug entre la consulta y el guardado: siguiente
      }
    }
  }
  console.error('[promoters] no se pudo generar publicSlug', { promoterId: String(promoter._id) });
  return null;
}

/** Backfill de los promotores de un club que aún no tienen publicSlug. */
async function ensureClubPublicSlugs(clubUserId) {
  const missing = await Promoter.find({ clubUserId, publicSlug: null }).select('_id code publicSlug').lean();
  for (const p of missing) await ensurePublicSlug(p);
  return missing.length;
}

module.exports = { ensurePublicSlug, ensureClubPublicSlugs, promoterPublicUrl, normalizeSlug };
