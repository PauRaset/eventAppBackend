// utils/geocode.js
// Geocodificación sin dependencias externas (módulo https nativo).
// Proveedor: Google si existe GOOGLE_GEOCODING_KEY, si no Nominatim (OSM).
const https = require("https");

function httpsGetJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout: 8000 }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, json: JSON.parse(data) });
        } catch (e) {
          reject(new Error("Respuesta no es JSON válido"));
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

// Comparación sin acentos ni mayúsculas y con los espacios normalizados
const normPart = (s) =>
  String(s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * ¿El trozo `text` ya incluye `part`? Sin acentos ni mayúsculas y con palabras
 * completas («Mar» no está en «Mataró»):
 *  - un código postal (4-5 cifras), en cualquier sitio: «Pg. Marítim 12 08870 Sitges»;
 *  - lo demás (ciudad, país), si es el trozo entero o su final: «08870 Sitges»,
 *    pero no «Carrer de Sitges 5», que es una calle.
 */
function containsPart(text, part) {
  const t = normPart(text);
  const p = normPart(part);
  if (!p || t === p) return true;
  const re = /^\d{4,5}$/.test(p)
    ? new RegExp(`(^|[^a-z0-9])${escapeRe(p)}($|[^a-z0-9])`)
    : new RegExp(`(^|[^a-z0-9])${escapeRe(p)}$`);
  return re.test(t);
}

/** Un trozo de dirección limpio: sin espacios dobles ni comas sobrantes; los trozos internos también. */
function cleanSegments(value) {
  return (value || "")
    .toString()
    .split(",")
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter(Boolean);
}

/**
 * Construye la cadena de búsqueda a partir de los campos sueltos, sin repetir
 * datos: si la calle (u otro campo) ya contiene el código postal, la ciudad o
 * el país, no se añaden otra vez. Sin comas ni espacios duplicados.
 */
const COUNTRY_NAMES = new Set(["espana", "spain", "espanya", "espagne"]);

function buildAddress({ street, postalCode, city, country }) {
  const countryName = cleanSegments(country || process.env.GEOCODE_COUNTRY || "España").join(" ");
  const isCountry = (seg) => COUNTRY_NAMES.has(normPart(seg)) || normPart(seg) === normPart(countryName);
  const parts = [];
  // El país va siempre al final, una vez (aunque la calle ya lo traiga en medio)
  for (const field of [street, postalCode, city]) {
    for (const seg of cleanSegments(field).filter((s) => !isCountry(s))) {
      // Ya está (dentro de otro trozo, o igual): no se repite
      if (parts.some((p) => containsPart(p, seg))) continue;
      // Este trozo contiene uno anterior (p. ej. ciudad «08870 Sitges» y CP «08870»): lo sustituye
      for (let i = parts.length - 1; i >= 0; i--) if (containsPart(seg, parts[i])) parts.splice(i, 1);
      parts.push(seg);
    }
  }
  if (countryName) parts.push(countryName);
  return parts.join(", ");
}

async function geocodeGoogle(address, key) {
  const url =
    "https://maps.googleapis.com/maps/api/geocode/json?address=" +
    encodeURIComponent(address) +
    "&key=" + key +
    "&region=es&language=es";
  const { json } = await httpsGetJson(url);
  if (json.status !== "OK" || !json.results || !json.results.length) return null;
  const r = json.results[0];
  return {
    lat: r.geometry.location.lat,
    lng: r.geometry.location.lng,
    provider: "google",
    formatted: r.formatted_address || "",
  };
}

async function geocodeNominatim(address) {
  const url =
    "https://nominatim.openstreetmap.org/search?format=json&limit=1&q=" +
    encodeURIComponent(address);
  // Nominatim EXIGE identificarse con un User-Agent propio.
  const { json } = await httpsGetJson(url, {
    "User-Agent": process.env.GEOCODE_USER_AGENT || "NightVibe/1.0 (tickets@nightvibe.life)",
    "Accept-Language": "es",
  });
  if (!Array.isArray(json) || !json.length) return null;
  const r = json[0];
  const lat = parseFloat(r.lat);
  const lng = parseFloat(r.lon);
  if (Number.isNaN(lat) || Number.isNaN(lng)) return null;
  return { lat, lng, provider: "nominatim", formatted: r.display_name || "" };
}

/**
 * Geocodifica una dirección. Nunca lanza: devuelve null si falla,
 * para no bloquear nunca el guardado del evento.
 */
async function geocodeAddress(parts) {
  const address = buildAddress(parts);
  // Sin calle NI ciudad no merece la pena intentarlo
  if (!address || address.split(",").length < 2) return null;
  try {
    const key = process.env.GOOGLE_GEOCODING_KEY;
    const out = key ? await geocodeGoogle(address, key) : await geocodeNominatim(address);
    if (!out) return null;
    return { ...out, sourceAddress: address };
  } catch (e) {
    console.error("[geocode] fallo:", e.message, "| dir:", address);
    return null;
  }
}

/** Aplica el resultado sobre un documento/objeto de evento. */
function applyGeo(target, geo, sourceAddressFallback) {
  if (geo) {
    target.location = { type: "Point", coordinates: [geo.lng, geo.lat] };
    target.geoStatus = "ok";
    target.geoProvider = geo.provider;
    target.geoFormatted = geo.formatted;
    target.geoSourceAddress = geo.sourceAddress;
  } else {
    target.geoStatus = "failed";
    target.geoSourceAddress = sourceAddressFallback || "";
  }
  target.geoUpdatedAt = new Date();
  return target;
}

module.exports = { geocodeAddress, applyGeo, buildAddress };
