// utils/bio.js
// Bio del perfil: texto plano, máx. 150 caracteres, sin HTML, sin espacios
// sobrantes al principio y al final. Los saltos de línea se conservan (máx. 2
// seguidos). '' o null la borran.
const BIO_MAX = 150;

/** -> { value } | { error: { error, field, message } } */
function cleanBio(raw) {
  if (raw === null) return { value: '' };
  if (typeof raw !== 'string') {
    return { error: { error: 'invalid_bio', field: 'bio', message: 'La bio debe ser texto' } };
  }
  const value = raw
    .replace(/<[^>]*>/g, '') // etiquetas HTML fuera
    .replace(/[<>]/g, '') // y cualquier resto de < >
    .replace(/\r\n?/g, '\n')
    .replace(/[^\S\n]+/g, ' ') // espacios/tabuladores seguidos -> uno
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if ([...value].length > BIO_MAX) {
    return { error: { error: 'bio_too_long', field: 'bio', message: `La bio admite como máximo ${BIO_MAX} caracteres` } };
  }
  return { value };
}

module.exports = { cleanBio, BIO_MAX };
