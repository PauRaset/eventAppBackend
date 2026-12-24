// utils/geocode.js
// Geocodificación sin dependencias externas (módulo https nativo).
// Proveedor: Google primero si existe GOOGLE_GEOCODING_KEY (region=es,
// language=es, components=country:ES); Nominatim (OSM) si no hay clave o si
// Google falla (error, cuota, clave rechazada) o no encuentra nada con ninguna
// de las consultas. Si Google Geocoding no da un punto exacto (location_type
// distinto de ROOFTOP / RANGE_INTERPOLATED) y se conoce el nombre del evento,
// se prueba Google Places (Text Search, API New) con «nombre + dirección» y se
// usa ese punto si cae dentro del municipio (geoProvider "google_places").
// La clave NUNCA sale en los logs.
const https = require("https");

function httpsGetJson(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers, timeout: 8000 }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        // Un 429 o un 5xx no trae JSON: se devuelve el código para tratarlo aparte
        if (res.statusCode !== 200) return resolve({ status: res.statusCode, json: null });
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

/** POST con cuerpo JSON. -> { status, json } (json también en los errores, si lo trae). */
function httpsPostJson(url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = https.request(
      url,
      { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data), ...headers }, timeout: 8000 },
      (res) => {
        let out = "";
        res.on("data", (c) => (out += c));
        res.on("end", () => {
          let json = null;
          try { json = JSON.parse(out); } catch (_) {}
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
    req.end(data);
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
 * Quita de la calle lo que no ayuda al geocodificador: «s/n», «S/N», «s.n.»,
 * «sin número», «sense número», «sn» al final, y el punto kilométrico («km 3»,
 * «Km. 3,5», «km: 12.4», «kilómetro 3», «PK 3», «p.k. 3»). Sin comas ni
 * guiones sueltos al principio o al final.
 */
const STREET_NOISE = [
  /(^|[\s,(])s\s*\/\s*n(?:[uú]m\.?)?(?=$|[\s,).])\.?/gi, // s/n, S/N, s / n, s/núm.
  /(^|[\s,(])s\.\s*n\.?(?=$|[\s,)])/gi, // s.n.
  /(^|[\s,(])s(?:in|ense)\s+n[uú]m(?:ero|\.)?(?=$|[\s,).])/gi, // sin número, sense número, sin núm.
  /(^|[\s,(])sn\.?(?=\s*(?:,|\)|$))/gi, // «sn» al final de un trozo
  /(^|[\s,(])(?:km|kms|kil[oó]metro|p\.?\s?k)\s*[.:]?\s*\d+(?:[.,]\d+)?(?=$|[\s,).])/gi, // km 3, Km. 3,5, PK 3
];
function cleanStreet(street) {
  let s = String(street || "");
  for (const re of STREET_NOISE) s = s.replace(re, "$1");
  return s
    .replace(/\(\s*\)/g, " ")
    .replace(/\s*,\s*(?=,)/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s,;\-–]+|[\s,;\-–]+$/g, "")
    .trim();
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

/* ------------------------------------------------------------------
   Google Geocoding API
------------------------------------------------------------------- */
const PRECISION_RANK = { city: 1, postal: 2, exact: 3 };
/** La menos precisa de las dos (la consulta puede pedir «exact» y Google dar solo la ciudad). */
const lowerPrecision = (a, b) => (!b ? a : !a ? b : PRECISION_RANK[a] <= PRECISION_RANK[b] ? a : b);

const EXACT_TYPES = new Set([
  "street_address", "premise", "subpremise", "establishment", "point_of_interest",
  "intersection", "route", "night_club", "bar", "restaurant", "plus_code",
]);
/**
 * Precisión del resultado de Google: exact (dirección, local, calle o punto
 * ROOFTOP/RANGE_INTERPOLATED), postal (código postal), city (localidad, barrio,
 * provincia…). null si solo es el país (no sirve para el mapa).
 */
function googlePrecision(r) {
  const types = Array.isArray(r.types) ? r.types : [];
  const lt = r.geometry && r.geometry.location_type;
  if (types.some((t) => EXACT_TYPES.has(t)) || lt === "ROOFTOP" || lt === "RANGE_INTERPOLATED") return "exact";
  if (types.includes("postal_code")) return "postal";
  if (types.length && types.every((t) => t === "country" || t === "political")) return null;
  return "city";
}

/** ¿Punto exacto según Google Geocoding? Solo ROOFTOP o RANGE_INTERPOLATED. */
const isRooftop = (lt) => lt === "ROOFTOP" || lt === "RANGE_INTERPOLATED";

/** Quita la clave de cualquier texto (por si un error la incluyera). */
const redactKey = (text, key) => (key ? String(text).split(key).join("***") : String(text));

/**
 * Una consulta a Google. -> { lat, lng, provider, formatted, googlePrecision } | null (sin resultado).
 * Lanza si Google falla (red, HTTP distinto de 200, OVER_QUERY_LIMIT,
 * REQUEST_DENIED, INVALID_REQUEST, UNKNOWN_ERROR): entonces se prueba Nominatim.
 */
async function geocodeGoogle(address, key) {
  const params = new URLSearchParams({ address, key, region: "es", language: "es", components: "country:ES" });
  const { status, json } = await httpsGetJson(`https://maps.googleapis.com/maps/api/geocode/json?${params}`);
  if (status !== 200 || !json) throw new Error(`google respondió ${status}`);
  if (json.status === "ZERO_RESULTS") return null;
  if (json.status !== "OK") throw new Error(`google: ${json.status}`); // sin error_message: no se registra nada de la petición
  const r = (json.results || [])[0];
  const loc = r && r.geometry && r.geometry.location;
  if (!loc || !Number.isFinite(loc.lat) || !Number.isFinite(loc.lng)) return null;
  const gp = googlePrecision(r);
  if (!gp) return null; // solo «España»
  return {
    lat: loc.lat, lng: loc.lng, provider: "google", formatted: r.formatted_address || "", googlePrecision: gp,
    rooftop: isRooftop(r.geometry && r.geometry.location_type),
  };
}

/* ------------------------------------------------------------------
   Google Places API (New), Text Search: solo si Geocoding no ha dado un
   punto exacto. Una petición por evento como máximo («nombre + dirección»).
   Clave: GOOGLE_PLACES_KEY o, si no hay, GOOGLE_GEOCODING_KEY (tiene que
   tener habilitada «Places API (New)»). GEOCODE_PLACES=0 lo desactiva.
   Si Places rechaza la clave (403) o da otro error, no se le vuelve a
   preguntar en 10 minutos y se usa el resultado de Geocoding.
------------------------------------------------------------------- */
const PLACES_URL = "https://places.googleapis.com/v1/places:searchText";
const PLACES_FIELDS = "places.displayName,places.formattedAddress,places.location,places.types,places.addressComponents";
const PLACES_COOLDOWN_MS = 10 * 60 * 1000;
let placesBlockedUntil = 0;
// Tipos que no sirven: son la zona, no el sitio (lo mismo que ya da Geocoding)
const AREA_TYPES = new Set([
  "locality", "political", "postal_code", "country", "route", "sublocality", "sublocality_level_1",
  "neighborhood", "administrative_area_level_1", "administrative_area_level_2",
  "administrative_area_level_3", "administrative_area_level_4", "postal_town", "colloquial_area", "geocode",
]);
const MUNICIPALITY_TYPES = ["locality", "postal_town", "administrative_area_level_4", "administrative_area_level_3"];

function placesKey() {
  if (String(process.env.GEOCODE_PLACES || "").trim() === "0") return "";
  return String(process.env.GOOGLE_PLACES_KEY || process.env.GOOGLE_GEOCODING_KEY || "").trim();
}

/** El municipio de la dirección, sin códigos postales ni el país. */
function cityName(city) {
  return cleanSegments(city)
    .map((seg) => seg.replace(/\b\d{4,5}\b/g, " ").replace(/\s+/g, " ").trim())
    .filter((seg) => seg && !COUNTRY_NAMES.has(normPart(seg)))
    .join(" ");
}

/**
 * ¿El sitio de Places cae en el municipio? En España (country ES) y con el
 * mismo código postal o el mismo municipio (sin acentos ni mayúsculas).
 */
function placeInMunicipality(place, { postalCode, city }) {
  const comps = Array.isArray(place.addressComponents) ? place.addressComponents : [];
  const of = (type) => comps.filter((c) => Array.isArray(c.types) && c.types.includes(type));
  const country = of("country")[0];
  if (!country || String(country.shortText || "").toUpperCase() !== "ES") return false;
  const pc = String(postalCode || "").trim();
  if (pc && of("postal_code").some((c) => String(c.longText || c.shortText || "").trim() === pc)) return true;
  const name = normPart(cityName(city));
  if (!name) return false;
  return MUNICIPALITY_TYPES.some((t) =>
    of(t).some((c) => [c.longText, c.shortText].some((x) => x && normPart(x) === name))
  );
}

/**
 * Busca el sitio en Places. -> { lat, lng, provider: "google_places", formatted, query } | null.
 * Nunca lanza.
 */
async function geocodePlaces({ name, street, postalCode, city }, near, key) {
  if (Date.now() < placesBlockedUntil) return null;
  const textQuery = [name, cleanStreet(street), postalCode, cityName(city)]
    .map((x) => String(x || "").replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join(", ");
  const body = { textQuery, languageCode: "es", regionCode: "ES" };
  // Cerca del punto (aproximado) que ya ha dado Geocoding: el CP o la ciudad
  if (near) body.locationBias = { circle: { center: { latitude: near.lat, longitude: near.lng }, radius: 10000 } };
  try {
    const { status, json } = await httpsPostJson(PLACES_URL, body, { "X-Goog-Api-Key": key, "X-Goog-FieldMask": PLACES_FIELDS });
    if (status !== 200) {
      placesBlockedUntil = Date.now() + PLACES_COOLDOWN_MS;
      const st = json && json.error && json.error.status ? ` ${json.error.status}` : "";
      console.error(`[geocode] Google Places falló: respondió ${status}${st} — se usa Geocoding (sin Places durante 10 min)`);
      return null;
    }
    for (const p of (json && json.places) || []) {
      const loc = p.location || {};
      if (!Number.isFinite(loc.latitude) || !Number.isFinite(loc.longitude)) continue;
      const types = Array.isArray(p.types) ? p.types : [];
      if (!types.length || types.every((t) => AREA_TYPES.has(t))) continue;
      if (!placeInMunicipality(p, { postalCode, city })) continue;
      const label = p.displayName && p.displayName.text ? p.displayName.text : "";
      return {
        lat: loc.latitude, lng: loc.longitude, provider: "google_places",
        formatted: [label, p.formattedAddress].filter(Boolean).join(" · "), query: textQuery,
      };
    }
    console.warn("[geocode] Google Places sin resultado en el municipio:", textQuery);
    return null;
  } catch (e) {
    placesBlockedUntil = Date.now() + PLACES_COOLDOWN_MS;
    console.error("[geocode] Google Places falló:", redactKey(e.message, key), "— se usa Geocoding (sin Places durante 10 min)");
    return null;
  }
}

/* ------------------------------------------------------------------
   Nominatim: política de uso (https://operations.osmfoundation.org/policies/nominatim/)
   - User-Agent propio que identifica a NightVibe (GEOCODE_USER_AGENT para cambiarlo).
   - Como máximo 1 petición por segundo EN TODO EL PROCESO: las peticiones esperan
     en cola (GEOCODE_MIN_INTERVAL_MS, por defecto 1100; nunca menos de 1000).
   - Resultados en caché 24 h (también los «no encontrado»): repetir una
     consulta no vuelve a preguntar.
   - Si responde 429 o 5xx, no se le pregunta nada durante 60 s.
   El límite es por proceso: el servidor y un script a la vez serían dos.
------------------------------------------------------------------- */
const NOMINATIM_URL = "https://nominatim.openstreetmap.org/search";
const NOMINATIM_COOLDOWN_MS = 60 * 1000;
const CACHE_TTL_MS = 24 * 3600 * 1000;
const CACHE_MAX = 500;
const nominatimCache = new Map(); // url -> { at, value }
let nominatimQueue = Promise.resolve();
let lastNominatimAt = 0;
let nominatimBlockedUntil = 0;

function minIntervalMs() {
  const n = Number(process.env.GEOCODE_MIN_INTERVAL_MS);
  // Por debajo de 1000 solo en los tests (NODE_ENV=test)
  if (Number.isFinite(n) && n >= 0 && (n >= 1000 || process.env.NODE_ENV === "test")) return n;
  return 1100;
}

function nominatimHeaders() {
  return {
    "User-Agent": process.env.GEOCODE_USER_AGENT || "NightVibe/1.0 (tickets@nightvibe.life)",
    "Accept-Language": "es",
  };
}

/** Una petición a Nominatim respetando la cola, la caché y la pausa tras un 429/5xx. */
function nominatimRequest(params) {
  const url = `${NOMINATIM_URL}?${new URLSearchParams({ format: "json", limit: "1", ...params })}`;
  const fromCache = () => {
    const c = nominatimCache.get(url);
    return c && Date.now() - c.at < CACHE_TTL_MS ? c : null;
  };
  const cached = fromCache();
  if (cached) return Promise.resolve(cached.value);

  const run = async () => {
    // Otra petición igual pudo resolverse mientras esta esperaba en la cola
    const again = fromCache();
    if (again) return again.value;
    if (Date.now() < nominatimBlockedUntil) throw new Error("nominatim en pausa tras un 429/5xx");
    const wait = lastNominatimAt + minIntervalMs() - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastNominatimAt = Date.now();
    const { status, json } = await httpsGetJson(url, nominatimHeaders());
    if (status === 429 || status >= 500) {
      nominatimBlockedUntil = Date.now() + NOMINATIM_COOLDOWN_MS;
      throw new Error(`nominatim respondió ${status}`);
    }
    if (status !== 200) throw new Error(`nominatim respondió ${status}`);
    const r = Array.isArray(json) && json.length ? json[0] : null;
    const lat = r ? parseFloat(r.lat) : NaN;
    const lng = r ? parseFloat(r.lon) : NaN;
    const value = Number.isNaN(lat) || Number.isNaN(lng)
      ? null
      : { lat, lng, provider: "nominatim", formatted: r.display_name || "" };
    if (nominatimCache.size >= CACHE_MAX) nominatimCache.delete(nominatimCache.keys().next().value);
    nominatimCache.set(url, { at: Date.now(), value });
    return value;
  };
  // En cola: una detrás de otra, aunque lleguen a la vez
  const p = nominatimQueue.then(run, run);
  nominatimQueue = p.catch(() => {});
  return p;
}

async function geocodeNominatim(address) {
  // Solo resultados de España (GEOCODE_COUNTRYCODES para cambiarlo; vacío = sin filtro)
  const cc = process.env.GEOCODE_COUNTRYCODES !== undefined ? process.env.GEOCODE_COUNTRYCODES.trim() : "es";
  return nominatimRequest(cc ? { q: address, countrycodes: cc } : { q: address });
}

/**
 * Consultas por orden, de la más precisa a la menos, sin repetir ninguna:
 *  1) dirección completa (calle, CP, ciudad)
 *  1b) la misma sin «s/n», «km X»… (cleanStreet), si cambia algo
 *  2) calle (también sin «s/n», «km X»…) + ciudad
 *  3) código postal + ciudad
 *  4) solo ciudad
 * precision: «exact» (con calle), «postal» (CP + ciudad) o «city» (la ciudad).
 */
function geocodeQueries({ street, postalCode, city, country } = {}) {
  const has = (v) => !!String(v || "").trim();
  const precisionOf = (st, pc) => (has(st) ? "exact" : has(pc) ? "postal" : "city");
  const clean = cleanStreet(street);
  const list = [
    { q: buildAddress({ street, postalCode, city, country }), precision: precisionOf(street, postalCode) },
    { q: buildAddress({ street: clean, postalCode, city, country }), precision: precisionOf(clean, postalCode) },
  ];
  if (has(city)) {
    // Calle + ciudad: sin el código postal, aunque venga escrito dentro de la calle
    const pc = String(postalCode || "").trim();
    const streetNoPostal = has(pc)
      ? clean.replace(new RegExp(`(^|[^0-9])${escapeRe(pc)}(?![0-9])`, "g"), "$1")
      : clean;
    if (has(clean)) list.push({ q: buildAddress({ street: streetNoPostal, city, country }), precision: "exact" });
    if (has(postalCode)) list.push({ q: buildAddress({ postalCode, city, country }), precision: "postal" });
    list.push({ q: buildAddress({ city, country }), precision: "city" });
  }
  const seen = new Set();
  // Sin calle NI ciudad (solo el país) no merece la pena intentarlo
  return list.filter((x) => x.q && x.q.split(",").length >= 2 && !seen.has(x.q) && seen.add(x.q));
}

/**
 * Geocodifica una dirección. Nunca lanza: devuelve null si no encuentra nada o
 * falla, para no bloquear nunca el guardado del evento. Si la dirección
 * completa no da resultado, reintenta con menos datos (geocodeQueries). Si el
 * proveedor da un error (red, 429, 5xx), no se sigue reintentando.
 * sourceAddress es siempre la dirección completa: con ella se decide al editar
 * si hay que volver a geocodificar.
 *
 * Con Google: si un resultado no es exacto (ROOFTOP / RANGE_INTERPOLATED) se
 * siguen probando las consultas con calle, y se queda el más preciso. Si
 * ninguno es exacto y viene parts.name (título del evento), se pregunta a
 * Places una vez; si su punto cae en el municipio, se usa ese (precisión
 * exact, geoProvider "google_places"). Si no, el de Geocoding, como antes.
 */
async function geocodeAddress(parts) {
  const queries = geocodeQueries(parts || {});
  if (!queries.length) return null;
  const sourceAddress = queries[0].q;
  const key = String(process.env.GOOGLE_GEOCODING_KEY || "").trim();

  // 1) Google, con los mismos reintentos
  if (key) {
    let failed = false;
    let best = null;
    for (const { q, precision } of queries) {
      // Ya hay un resultado (no exacto): solo se siguen probando las consultas con calle
      if (best && precision !== "exact") break;
      try {
        const out = await geocodeGoogle(q, key);
        if (out) {
          const { googlePrecision: gp, rooftop, ...geo } = out;
          const cand = { ...geo, precision: lowerPrecision(precision, gp), query: q, sourceAddress };
          if (rooftop) return cand;
          if (!best || PRECISION_RANK[cand.precision] > PRECISION_RANK[best.precision]) best = cand;
        }
      } catch (e) {
        console.error("[geocode] Google falló:", redactKey(e.message, key), "| dir:", q, "— se prueba con", best ? "lo que ya había" : "Nominatim");
        failed = true;
        break;
      }
    }
    // Sin punto exacto: Places con el nombre del evento
    const pKey = placesKey();
    if (!failed && pKey && String((parts && parts.name) || "").trim()) {
      const place = await geocodePlaces(parts, best, pKey);
      if (place) return { ...place, precision: "exact", sourceAddress };
    }
    if (best) return best;
    if (!failed) console.warn("[geocode] Google sin resultado:", queries.map((x) => x.q).join(" | "), "— se prueba con Nominatim");
  }

  // 2) Nominatim (sin clave de Google, o si Google ha fallado o no ha encontrado nada)
  for (const { q, precision } of queries) {
    try {
      const out = await geocodeNominatim(q);
      if (out) return { ...out, precision, query: q, sourceAddress };
    } catch (e) {
      console.error("[geocode] fallo:", redactKey(e.message, key), "| dir:", q);
      return null;
    }
  }
  console.warn("[geocode] sin resultado:", queries.map((x) => x.q).join(" | "));
  return null;
}

/** Aplica el resultado sobre un documento/objeto de evento. */
function applyGeo(target, geo, sourceAddressFallback) {
  if (geo) {
    target.location = { type: "Point", coordinates: [geo.lng, geo.lat] };
    target.geoStatus = "ok";
    target.geoPrecision = geo.precision || "exact";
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

module.exports = { geocodeAddress, applyGeo, buildAddress, geocodeQueries, googlePrecision, cleanStreet };
// Para los tests: vaciar la caché y la pausa
Object.defineProperty(module.exports, "_resetNominatim", {
  value: () => { nominatimCache.clear(); nominatimBlockedUntil = 0; lastNominatimAt = 0; placesBlockedUntil = 0; },
  enumerable: false,
});
