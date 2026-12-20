// utils/tokenLog.js
// Contexto para los logs de «token no válido» (p. ej. «Firebase ID token has
// no "kid" claim»): la ruta, el tipo de token y de dónde viene la petición.
// NUNCA el token ni nada que identifique a la persona (ni uid, ni id, ni email,
// ni teléfono): solo una clase de token y, para el JWT propio, el rol.
const jwt = require('jsonwebtoken');

// Igual que utils/doorAuth.js (no se importa para no cargar sus modelos aquí)
const DOOR_ROLE = 'door';
const DOOR_AUDIENCE = 'nv-door';
// Audiencia de los custom tokens de Firebase (signInWithCustomToken)
const FIREBASE_CUSTOM_AUDIENCE =
  'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit';

/**
 * Clase del token, sin verificar contra Firebase y sin devolver nada de él:
 *  - firebase_id / firebase_id_expired: ID token de Firebase (kid + iss securetoken)
 *  - firebase_custom: custom token de Firebase (no es un ID token)
 *  - portal_jwt / portal_jwt_expired: JWT propio (JWT_SECRET; portal, /auth/firebase…)
 *  - pwdreset_jwt: JWT propio de restablecer contraseña
 *  - door_jwt: token del equipo de puerta
 *  - jwt_other: JWT que no es de ninguno de los anteriores (otra firma)
 *  - not_jwt: no tiene forma de JWT (texto suelto, "null", "undefined"…)
 *  - none: no hay token
 */
function classifyToken(token) {
  const t = typeof token === 'string' ? token.trim() : '';
  if (!t) return { type: 'none' };
  if (t === 'null' || t === 'undefined') return { type: 'not_jwt', note: t };
  const full = jwt.decode(t, { complete: true });
  if (!full || typeof full !== 'object' || !full.header) return { type: 'not_jwt' };
  const { header } = full;
  const p = full.payload && typeof full.payload === 'object' ? full.payload : {};
  const expired = typeof p.exp === 'number' && p.exp * 1000 < Date.now();
  const aud = Array.isArray(p.aud) ? p.aud : [p.aud];

  if (p.role === DOOR_ROLE || aud.includes(DOOR_AUDIENCE)) return { type: 'door_jwt', expired };
  if (aud.includes(FIREBASE_CUSTOM_AUDIENCE)) return { type: 'firebase_custom' };
  if (header.kid && typeof p.iss === 'string' && p.iss.startsWith('https://securetoken.google.com/')) {
    return { type: expired ? 'firebase_id_expired' : 'firebase_id' };
  }
  const secret = process.env.JWT_SECRET;
  if (secret) {
    try {
      const v = jwt.verify(t, secret, { ignoreExpiration: true });
      const role = v && typeof v.role === 'string' ? v.role : undefined;
      if (v && v.kind === 'pwdreset') return { type: 'pwdreset_jwt', expired };
      return { type: expired ? 'portal_jwt_expired' : 'portal_jwt', role };
    } catch (_) {
      /* otra firma */
    }
  }
  return { type: 'jwt_other', alg: header.alg, expired };
}

/** Navegador / app / otro, a partir del User-Agent (solo la familia, sin versión). */
function clientKind(req) {
  const ua = String((req && req.headers && req.headers['user-agent']) || '');
  if (!ua) return 'sin_ua';
  if (/^Dart\//i.test(ua) || /dart:io/i.test(ua)) return 'app(dart)';
  if (/okhttp|CFNetwork|Darwin/i.test(ua)) return 'app(nativo)';
  if (/Mozilla\//.test(ua)) return 'navegador';
  if (/curl|wget|python|axios|node-fetch|undici|PostmanRuntime/i.test(ua)) return 'script';
  return 'otro';
}

/** "GET /api/x" sin query (la query puede llevar ?token=). */
function routeOf(req) {
  if (!req) return '?';
  const url = String(req.originalUrl || req.url || '').split('?')[0];
  return `${req.method || '?'} ${url}`;
}

/** Texto para añadir al log: «ruta=GET /api/x token=portal_jwt_expired(rol=club) cliente=navegador origen=https://…». */
function tokenLogContext(req, token) {
  const c = classifyToken(token);
  let kind = c.type;
  const extra = [];
  if (c.role) extra.push(`rol=${c.role}`);
  if (c.expired && !/_expired$/.test(kind)) extra.push('caducado');
  if (c.alg && kind === 'jwt_other') extra.push(`alg=${c.alg}`);
  if (c.note) extra.push(c.note);
  if (extra.length) kind += `(${extra.join(',')})`;
  const origin = String((req && req.headers && (req.headers.origin || req.headers.referer)) || '').slice(0, 80);
  // Origen: solo el esquema + host (sin ruta ni query del referer)
  let originHost = '';
  if (origin) {
    try { originHost = new URL(origin).origin; } catch (_) { originHost = 'inválido'; }
  }
  return `ruta=${routeOf(req)} token=${kind} cliente=${clientKind(req)}${originHost ? ` origen=${originHost}` : ''}`;
}

module.exports = { classifyToken, tokenLogContext, routeOf, clientKind };
