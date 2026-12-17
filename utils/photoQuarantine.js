// utils/photoQuarantine.js
// Archivos de fotos ocultadas por moderación (hide_photo): se mueven de
// uploads/ a uploads_quarantine/ (misma ruta relativa). uploads_quarantine/ NO
// la sirve express.static, así que la URL pública /uploads/... da 404. Al
// des-ocultar, el archivo vuelve a su sitio. Solo la administración de
// NightVibe la puede ver (GET /api/admin/photos/:photoId/file).
//
// Solo archivos locales dentro de uploads/ (las URL externas no se tocan) y
// nunca fuera de esas dos carpetas. Todo es idempotente.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const UPLOADS_DIR = path.join(ROOT, 'uploads');
const QUARANTINE_DIR = path.join(ROOT, 'uploads_quarantine');

/** Ruta local dentro de /uploads de una foto, o null (URL externa / fuera de uploads). */
function localUploadPath(raw) {
  if (!raw || typeof raw !== 'string') return null;
  let rel = raw.trim();
  const i = rel.indexOf('/uploads/');
  if (/^https?:\/\//i.test(rel)) {
    if (i === -1) return null;
    rel = rel.slice(i + 1);
  }
  rel = rel.split(/[?#]/)[0].replace(/^\/+/, '');
  if (!rel.startsWith('uploads/')) return null;
  const abs = path.resolve(path.join(ROOT, rel));
  return abs.startsWith(UPLOADS_DIR + path.sep) ? abs : null; // nunca fuera de /uploads
}

/** Dónde queda en cuarentena el archivo de esa foto (o null si no es local). */
function quarantinePath(raw) {
  const abs = localUploadPath(raw);
  if (!abs) return null;
  const q = path.join(QUARANTINE_DIR, path.relative(UPLOADS_DIR, abs));
  return q.startsWith(QUARANTINE_DIR + path.sep) ? q : null;
}

const exists = (p) => fs.promises.access(p).then(() => true, () => false);

async function move(from, to) {
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.promises.rename(from, to);
  } catch (e) {
    if (!e || e.code !== 'EXDEV') throw e;
    // Otro disco: copiar y borrar
    await fs.promises.copyFile(from, to);
    await fs.promises.unlink(from);
  }
}

/**
 * uploads/ -> uploads_quarantine/.
 * -> 'moved' | 'already' (ya estaba) | 'missing' (no hay archivo) | 'external' (no es local)
 */
async function quarantinePhotoFile(raw) {
  const src = localUploadPath(raw);
  const dst = quarantinePath(raw);
  if (!src || !dst) return 'external';
  if (await exists(src)) {
    if (await exists(dst)) {
      // Ya hay una copia en cuarentena: la pública sobra
      await fs.promises.unlink(src);
      return 'already';
    }
    await move(src, dst);
    return 'moved';
  }
  return (await exists(dst)) ? 'already' : 'missing';
}

/**
 * uploads_quarantine/ -> uploads/ (al des-ocultar).
 * -> 'restored' | 'already' | 'missing' | 'external'
 */
async function restorePhotoFile(raw) {
  const pub = localUploadPath(raw);
  const q = quarantinePath(raw);
  if (!pub || !q) return 'external';
  if (await exists(q)) {
    if (await exists(pub)) {
      await fs.promises.unlink(q);
      return 'already';
    }
    await move(q, pub);
    return 'restored';
  }
  return (await exists(pub)) ? 'already' : 'missing';
}

/** Ruta del archivo donde esté ahora (pública o en cuarentena), o null. */
async function photoFileOnDisk(raw) {
  for (const p of [quarantinePath(raw), localUploadPath(raw)]) {
    if (p && (await exists(p))) return p;
  }
  return null;
}

/** Borra el archivo de la foto en los dos sitios (ENOENT no es error). */
async function unlinkPhotoFiles(raw) {
  for (const p of [localUploadPath(raw), quarantinePath(raw)]) {
    if (!p) continue;
    try {
      await fs.promises.unlink(p);
    } catch (e) {
      if (e && e.code !== 'ENOENT') throw e;
    }
  }
}

module.exports = {
  UPLOADS_DIR,
  QUARANTINE_DIR,
  localUploadPath,
  quarantinePath,
  quarantinePhotoFile,
  restorePhotoFile,
  photoFileOnDisk,
  unlinkPhotoFiles,
};
