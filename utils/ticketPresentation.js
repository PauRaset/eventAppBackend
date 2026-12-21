// utils/ticketPresentation.js
// Datos que se ENSEÑAN en el email de entradas y en su PDF (solo presentación):
// sale de la orden, el evento y las entradas ya emitidas, sin tocar nada.
// Todo es opcional: lo que falte no se pinta. Nunca lanza (ante cualquier
// fallo devuelve lo que haya podido sacar).
const { t, formatDate, INTL_LOCALE } = require('./i18n');
const { normalizeLanguage, DEFAULT_LANGUAGE } = require('./userLanguage');

const BRAND_LOGO_FILE = require('path').join(__dirname, '..', 'public', 'brand', 'nightvibe-logo.png');
const SUPPORT_EMAIL = 'tickets@nightvibe.life';
// Botón «Ver mis entradas en la app»: la app aún no tiene un enlace universal
// para sus entradas (el de nightvibe.life solo abre /p/*), así que va a la web.
const APP_TICKETS_URL = 'https://nightvibe.life';

/** URL https absoluta del logo (lo sirve el backend en /brand). */
function brandLogoUrl() {
  const base = String(process.env.BACKEND_URL || 'https://api.nightvibe.life').trim().replace(/\/+$/, '');
  return `${base}/brand/nightvibe-logo.png`;
}

const str = (v) => (v === null || v === undefined ? '' : String(v).trim());

/** «12,50 €» en el idioma; 0 o menos no se usa (se enseña «Gratis»). */
function formatMoney(lang, cents, currency = 'eur') {
  const code = normalizeLanguage(lang) || DEFAULT_LANGUAGE;
  const n = (Number(cents) || 0) / 100;
  try {
    return new Intl.NumberFormat(INTL_LOCALE[code], { style: 'currency', currency: String(currency || 'eur').toUpperCase() }).format(n);
  } catch (_) {
    return `${n.toFixed(2)} €`;
  }
}

/** Dirección del evento: calle y ciudad (o lo que haya). */
function eventAddress(event) {
  if (!event) return '';
  const parts = [str(event.street), str(event.city)].filter(Boolean);
  if (parts.length) return parts.join(', ');
  return str(event.geoFormatted) || str(event.locationName) || str(event.venue);
}

function mapsUrl(address, clubName) {
  const q = [str(clubName), str(address)].filter(Boolean).join(', ');
  return q ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(q)}` : '';
}

/** Resumen del pedido en céntimos: entradas, gastos, descuento y total. */
function orderSummary(order, qty) {
  const o = order || {};
  const items = Array.isArray(o.items) ? o.items : [];
  const itemsCents = items.reduce((a, it) => a + (Number(it.unitAmount) || 0) * (Number(it.qty) || 0), 0);
  const subtotalCents = Number(o.subtotalCents) > 0 ? Number(o.subtotalCents) : itemsCents;
  const feeCents = Math.max(0, Number(o.applicationFeeCents) || 0);
  const discountCents = Math.max(0, Number(o.discountCents) || 0);
  const totalCents = typeof o.amountTotalCents === 'number' && o.amountTotalCents >= 0
    ? o.amountTotalCents
    : Math.max(0, subtotalCents + feeCents - discountCents);
  return {
    qty,
    currency: o.currency || 'eur',
    subtotalCents,
    feeCents,
    discountCents,
    totalCents,
    free: totalCents <= 0 && subtotalCents <= 0,
  };
}

/**
 * Lo que enseñan el email y el PDF.
 *  order    orden (lean o documento)
 *  event    evento (lean)
 *  tickets  [{ serial, doc? }] las entradas del email, en orden
 *  clubName nombre del club ya resuelto (Club.name o el del creador)
 *  minAge   edad mínima del evento (utils/eventAge.eventMinAge)
 */
function buildTicketPresentation({ order, event, tickets = [], language, clubName = '', minAge = null }) {
  const out = { language, tickets: [] };
  try {
    const total = tickets.length;
    const isList = order?.channel === 'list';
    const listCode = isList ? str(order?.promoterCode) : '';
    const entryUntil = isList ? event?.guestList?.entryUntil : null;
    const tierName = str(order?.tierName); // sin tramo: «Entrada general» en el idioma
    const address = eventAddress(event);
    Object.assign(out, {
      eventTitle: str(event?.title),
      eventDateLong: event?.startAt ? formatDate(language, event.startAt, 'long') : '',
      clubName: str(clubName),
      address,
      mapsUrl: mapsUrl(address, clubName),
      minAge: [16, 18, 21].includes(Number(minAge)) ? Number(minAge) : null,
      isList,
      listCode,
      entryUntilTime: entryUntil ? formatDate(language, entryUntil, 'time') : '',
      orderId: order?._id ? String(order._id) : '',
      summary: orderSummary(order, total),
      logoUrl: brandLogoUrl(),
      appUrl: APP_TICKETS_URL,
      supportEmail: SUPPORT_EMAIL,
    });
    out.tickets = tickets.map((tk, i) => ({
      serial: str(tk?.serial),
      tierName: tierName && !/^lista\s·/i.test(tierName) ? tierName : '',
      holderName: str(tk?.doc?.assignedToName) || str(tk?.holderName) || str(order?.buyerName),
      n: i + 1,
      total,
    }));
  } catch (e) {
    console.warn('[ticketPresentation] incompleto:', e?.message || e);
  }
  return out;
}

/** Textos comunes del email y del PDF (ticket.*) en el idioma; sin él, español. */
function ticketText(language, key, params) {
  return t(language, `ticket.${key}`, params);
}

/** Etiqueta de lista: «LISTA · CÓDIGO» (o «LISTA»). */
function listLabel(language, code) {
  return code ? ticketText(language, 'list_code', { code }) : ticketText(language, 'list');
}

module.exports = {
  buildTicketPresentation,
  ticketText,
  listLabel,
  formatMoney,
  brandLogoUrl,
  BRAND_LOGO_FILE,
  SUPPORT_EMAIL,
  APP_TICKETS_URL,
};
