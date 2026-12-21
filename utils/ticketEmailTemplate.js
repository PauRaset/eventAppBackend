// utils/ticketEmailTemplate.js
// HTML del email de entradas (solo presentación; lo envía utils/sendTicketEmail).
// Maquetación con tablas y CSS en línea, 600 px y adaptable al móvil, pensada
// para Gmail (web y app), Apple Mail y Outlook:
//  - fondo oscuro de la app; los degradados llevan color sólido de respaldo
//    (Outlook de escritorio no pinta linear-gradient)
//  - color-scheme dark: los clientes con modo oscuro no le dan la vuelta
//  - sin imágenes en base64 ni SVG: el logo es un PNG por URL https
//  - el QR va en el PDF adjunto (cada tarjeta dice en qué página)
// Textos con t() (ticket.*), en el idioma de la orden; desconocido -> español.
const { ticketText, listLabel, formatMoney } = require('./ticketPresentation');
const { normalizeLanguage, DEFAULT_LANGUAGE } = require('./userLanguage');

const C = {
  bg: '#07080D',
  card: '#11131C',
  border: '#23263A',
  dash: '#2E3247',
  text: '#FFFFFF',
  muted: '#A0A3B1',
  cyan: '#3FD0F0',
  violet: '#8A5CFF',
  pink: '#E040C8',
};
const GRADIENT = `linear-gradient(90deg,${C.cyan} 0%,${C.violet} 50%,${C.pink} 100%)`;
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO = "'SFMono-Regular',Menlo,Consolas,'Liberation Mono',monospace";

function esc(s) {
  return String(s === null || s === undefined ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Tarjeta (#11131C, borde sutil, esquinas redondeadas). */
function card(inner, { pad = '24px', extra = '' } = {}) {
  return `
          <tr>
            <td style="padding:0 0 16px 0;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${C.card}" style="background:${C.card};border:1px solid ${C.border};border-radius:16px;border-collapse:separate;${extra}">
                <tr><td class="nv-px" style="padding:${pad};">${inner}</td></tr>
              </table>
            </td>
          </tr>`;
}

function ticketCard(L, lang, p, tk) {
  const tier = tk.tierName || L('tier_fallback');
  const pill = p.isList
    ? `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:10px 0 0 0;border-collapse:separate;"><tr>
         <td bgcolor="#1C1633" style="background:#1C1633;border:1px solid ${C.violet};border-radius:999px;padding:4px 12px;font:700 11px/16px ${FONT};letter-spacing:.08em;color:#D9CCFF;">${esc(listLabel(lang, p.listCode))}</td>
       </tr></table>`
    : '';
  const holder = tk.holderName
    ? `<div style="margin:12px 0 0 0;font:400 13px/18px ${FONT};color:${C.muted};">${esc(L('holder'))}</div>
       <div style="font:600 16px/22px ${FONT};color:${C.text};word-break:break-word;overflow-wrap:anywhere;">${esc(tk.holderName)}</div>`
    : '';
  const notes = [];
  if (p.isList && p.entryUntilTime) {
    notes.push(`<div style="margin:12px 0 0 0;font:600 14px/20px ${FONT};color:${C.cyan};">${esc(L('list_until', { time: p.entryUntilTime }))}</div>`);
  }
  if (p.minAge) {
    notes.push(`<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:12px 0 0 0;border-collapse:separate;"><tr>
        <td bgcolor="${C.bg}" style="background:${C.bg};border:1px solid ${C.border};border-radius:8px;padding:3px 8px;font:800 12px/16px ${FONT};color:${C.text};">+${esc(p.minAge)}</td>
        <td style="padding:0 0 0 10px;font:400 13px/18px ${FONT};color:${C.muted};">${esc(L('id_required'))}</td>
      </tr></table>`);
  }
  return card(`
                  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                    <tr>
                      <td valign="top" style="font:700 18px/24px ${FONT};color:${C.text};word-break:break-word;overflow-wrap:anywhere;">${esc(tier)}</td>
                      <td valign="top" align="right" style="padding:3px 0 0 12px;white-space:nowrap;font:600 12px/18px ${FONT};color:${C.muted};">${esc(L('n_of_total', { n: tk.n, total: tk.total }))}</td>
                    </tr>
                  </table>
                  ${pill}
                  ${holder}
                  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:20px 0 18px 0;">
                    <tr><td style="border-top:2px dashed ${C.dash};font-size:0;line-height:0;height:1px;">&nbsp;</td></tr>
                  </table>
                  <div style="font:700 11px/16px ${FONT};letter-spacing:.12em;text-transform:uppercase;color:${C.muted};">${esc(L('serial'))}</div>
                  <div class="nv-serial" style="margin:2px 0 0 0;font:700 22px/30px ${MONO};letter-spacing:.06em;color:${C.text};word-break:break-all;">${esc(tk.serial)}</div>
                  <div style="margin:6px 0 0 0;font:400 13px/18px ${FONT};color:${C.muted};">${esc(L('qr_in_pdf', { page: tk.n }))}</div>
                  ${notes.join('')}`);
}

function summaryCard(L, lang, s) {
  const row = (label, value, strong = false) => `
                    <tr>
                      <td style="padding:${strong ? '12px 0 0 0' : '4px 0'};${strong ? `border-top:1px solid ${C.border};` : ''}font:${strong ? '700 16px/22px' : '400 14px/20px'} ${FONT};color:${strong ? C.text : C.muted};">${esc(label)}</td>
                      <td align="right" style="padding:${strong ? '12px 0 0 12px' : '4px 0 4px 12px'};${strong ? `border-top:1px solid ${C.border};` : ''}white-space:nowrap;font:${strong ? '700 16px/22px' : '600 14px/20px'} ${FONT};color:${C.text};">${esc(value)}</td>
                    </tr>`;
  const money = (c) => formatMoney(lang, c, s.currency);
  const rows = s.free
    ? row(L('summary_tickets', { count: s.qty }), L('free')) + row(L('summary_total'), L('free'), true)
    : row(L('summary_tickets', { count: s.qty }), money(s.subtotalCents)) +
      (s.feeCents > 0 ? row(L('summary_fees'), money(s.feeCents)) : '') +
      (s.discountCents > 0 ? row(L('summary_discount'), `−${money(s.discountCents)}`) : '') +
      row(L('summary_total'), s.totalCents > 0 ? money(s.totalCents) : L('free'), true);
  return card(`
                  <div style="margin:0 0 10px 0;font:700 11px/16px ${FONT};letter-spacing:.12em;text-transform:uppercase;color:${C.muted};">${esc(L('summary'))}</div>
                  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">${rows}
                  </table>`);
}

/**
 * HTML completo.
 *  p        presentación (utils/ticketPresentation.buildTicketPresentation)
 *  subject  asunto (va en <title>)
 *  fileName nombre del PDF adjunto
 */
function buildTicketEmailHtml({ p, language, subject = '', fileName = 'ticket.pdf' }) {
  const lang = normalizeLanguage(language) || DEFAULT_LANGUAGE;
  const L = (key, params) => ticketText(language, key, params);
  const tickets = p.tickets || [];
  const title = p.eventTitle || L('event_fallback');
  const preheader = tickets.length > 1
    ? L('preheader_many', { count: tickets.length, event: title })
    : L('preheader_one', { event: title });

  const meta = [];
  if (p.eventDateLong) {
    meta.push(`<div style="margin:12px 0 0 0;font:600 16px/22px ${FONT};color:${C.text};">${esc(p.eventDateLong)}</div>`);
  }
  if (p.clubName) {
    meta.push(`<div style="margin:6px 0 0 0;font:600 15px/21px ${FONT};color:${C.text};word-break:break-word;">${esc(p.clubName)}</div>`);
  }
  if (p.address) {
    meta.push(p.mapsUrl
      ? `<div style="margin:2px 0 0 0;font:400 14px/20px ${FONT};"><a href="${esc(p.mapsUrl)}" target="_blank" style="color:${C.muted};text-decoration:underline;word-break:break-word;">${esc(p.address)}</a></div>`
      : `<div style="margin:2px 0 0 0;font:400 14px/20px ${FONT};color:${C.muted};word-break:break-word;">${esc(p.address)}</div>`);
  }

  const header = card(`
                  <div style="font:700 13px/18px ${FONT};letter-spacing:.04em;color:${C.cyan};">${esc(L('headline'))}</div>
                  <h1 class="nv-h1" style="margin:8px 0 0 0;font:800 30px/36px ${FONT};color:${C.text};word-break:break-word;overflow-wrap:anywhere;">${esc(title)}</h1>
                  ${meta.join('\n                  ')}`, { pad: '26px 24px' });

  const cta = `
          <tr>
            <td align="center" style="padding:8px 0 8px 0;">
              <table role="presentation" cellspacing="0" cellpadding="0" border="0" style="border-collapse:separate;">
                <tr>
                  <td align="center" bgcolor="${C.violet}" style="border-radius:999px;background:${C.violet};background-image:${GRADIENT};">
                    <a href="${esc(p.appUrl || 'https://nightvibe.life')}" target="_blank" style="display:inline-block;padding:15px 30px;font:700 16px/20px ${FONT};color:#FFFFFF;text-decoration:none;border-radius:999px;">${esc(L('cta'))}</a>
                  </td>
                </tr>
              </table>
              <div style="margin:14px 0 0 0;font:400 14px/20px ${FONT};color:${C.muted};">${esc(L('cta_hint'))}</div>
              <div style="margin:4px 0 0 0;font:400 13px/18px ${FONT};color:${C.muted};">${esc(L('pdf_hint', { file: fileName }))}</div>
            </td>
          </tr>`;

  const support = p.supportEmail || 'tickets@nightvibe.life';
  const footer = `
          <tr>
            <td align="center" style="padding:28px 12px 8px 12px;font:400 13px/20px ${FONT};color:${C.muted};">
              <a href="mailto:${esc(support)}" style="color:${C.muted};text-decoration:underline;">${esc(support)}</a><br>
              <span style="font-weight:700;color:${C.text};">NightVibe</span>
              ${p.orderId ? `<div style="margin:10px 0 0 0;font:400 11px/16px ${FONT};color:#6B6F80;">${esc(L('order', { id: p.orderId }))}</div>` : ''}
            </td>
          </tr>`;

  const logo = p.logoUrl
    ? `<img src="${esc(p.logoUrl)}" width="36" height="36" alt="" style="display:block;width:36px;height:36px;border:0;outline:none;">`
    : '';

  return `<!DOCTYPE html>
<html lang="${lang}" xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="x-apple-disable-message-reformatting">
  <meta name="format-detection" content="telephone=no,date=no,address=no,email=no">
  <meta name="color-scheme" content="dark">
  <meta name="supported-color-schemes" content="dark">
  <title>${esc(subject)}</title>
  <style>
    :root { color-scheme: dark; supported-color-schemes: dark; }
    body { margin:0; padding:0; background:${C.bg}; -webkit-text-size-adjust:100%; }
    table { border-collapse:collapse; }
    img { -ms-interpolation-mode:bicubic; }
    @media (max-width:620px) {
      .nv-wrap { width:100% !important; }
      .nv-px { padding-left:18px !important; padding-right:18px !important; }
      .nv-h1 { font-size:26px !important; line-height:32px !important; }
      .nv-serial { font-size:19px !important; }
    }
    [data-ogsc] .nv-bg, [data-ogsb] .nv-bg { background:${C.bg} !important; }
  </style>
  <!--[if mso]><style>body, table, td, div, a, h1 { font-family: Arial, sans-serif !important; }</style><![endif]-->
</head>
<body class="nv-bg" bgcolor="${C.bg}" style="margin:0;padding:0;background:${C.bg};">
  <div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:${C.bg};">${esc(preheader)}</div>
  <table role="presentation" class="nv-bg" width="100%" cellspacing="0" cellpadding="0" border="0" bgcolor="${C.bg}" style="background:${C.bg};">
    <tr>
      <td align="center" style="padding:24px 12px 32px 12px;">
        <!--[if mso]><table role="presentation" width="600" cellspacing="0" cellpadding="0" border="0"><tr><td><![endif]-->
        <table role="presentation" class="nv-wrap" cellspacing="0" cellpadding="0" border="0" style="width:100%;max-width:600px;">
          <tr>
            <td height="4" bgcolor="${C.violet}" style="height:4px;line-height:4px;font-size:0;background:${C.violet};background-image:${GRADIENT};border-radius:4px;">&nbsp;</td>
          </tr>
          <tr>
            <td style="padding:22px 4px 20px 4px;">
              <table role="presentation" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  ${logo ? `<td valign="middle" style="padding:0 10px 0 0;">${logo}</td>` : ''}
                  <td valign="middle" style="font:800 20px/24px ${FONT};color:${C.text};letter-spacing:-.01em;">NightVibe</td>
                </tr>
              </table>
            </td>
          </tr>
${header}
${tickets.map((tk) => ticketCard(L, lang, p, tk)).join('\n')}
${p.summary ? summaryCard(L, lang, p.summary) : ''}
${cta}
${footer}
        </table>
        <!--[if mso]></td></tr></table><![endif]-->
      </td>
    </tr>
  </table>
</body>
</html>`;
}

module.exports = { buildTicketEmailHtml, esc };
