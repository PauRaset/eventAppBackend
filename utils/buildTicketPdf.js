// utils/buildTicketPdf.js
// PDF de las entradas (adjunto del email): UNA página por entrada, con el
// diseño de la app: fondo oscuro, barra con el degradado, logo, datos del
// evento, separador de ticket y el QR GRANDE sobre un recuadro blanco con
// margen (para que la puerta lo lea bien desde el móvil o impreso).
// Los temas de club (clubX, primeraEvents) mantienen sus colores claros y su logo.
// Textos con t() (pdf.* y ticket.*) en el idioma de la orden; sin él, español.
const fs = require('fs');
const PDFDocument = require('pdfkit');
const { t } = require('./i18n'); // textos en es/ca/en/fr; nunca lanza y vuelve al español
const { ticketText, listLabel, BRAND_LOGO_FILE, SUPPORT_EMAIL } = require('./ticketPresentation');

const PALETTES = {
  default: {
    bg: '#07080D', card: '#11131C', border: '#23263A', dash: '#2E3247',
    text: '#FFFFFF', muted: '#A0A3B1', faint: '#6B6F80', accent: '#3FD0F0',
    pillBg: '#1C1633', pillBorder: '#8A5CFF', pillText: '#D9CCFF',
    gradient: ['#3FD0F0', '#8A5CFF', '#E040C8'], logoPath: '',
  },
  light: {
    bg: '#ffffff', card: '#ffffff', border: '#e5e7eb', dash: '#d1d5db',
    text: '#111827', muted: '#4b5563', faint: '#6b7280', accent: '#C70000',
    pillBg: '#fef2f2', pillBorder: '#C70000', pillText: '#991b1b',
    gradient: null, logoPath: '',
  },
};

function paletteFor(themeName) {
  if (themeName === 'clubX') return { ...PALETTES.light, logoPath: (process.env.CLUBX_TICKET_LOGO_PATH || '').trim() };
  if (themeName === 'primeraEvents') return { ...PALETTES.light, logoPath: (process.env.PRIMERA_TICKET_LOGO_PATH || '').trim() };
  return PALETTES.default;
}

const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

function buildTicketPdf({
  eventTitle,
  clubName,
  eventDate,
  venue,

  // legacy (1 ticket)
  serial,
  qrPngBuffer,
  seatLabel,

  // nuevo (N tickets) => 1 página por entrada
  tickets,

  buyerName,
  ticketTheme,
  // Logo opcional (para branding por cuenta)
  brandLogoPath,
  brandLogoPngBuffer,
  // Idioma de los textos (Order.language). Sin él o desconocido: español
  language,
  // Lo que se enseña (utils/ticketPresentation). Sin él, con los datos sueltos.
  presentation = null,
}) {
  const P = (key, params) => t(language, `pdf.${key}`, params);
  const L = (key, params) => ticketText(language, key, params);
  return new Promise((resolve, reject) => {
    try {
      // margin 0: se dibuja todo con coordenadas (sin saltos de página automáticos)
      const doc = new PDFDocument({ size: 'A4', margin: 0, info: { Title: String(eventTitle || 'NightVibe'), Author: 'NightVibe' } });
      const bufs = [];
      doc.on('data', (d) => bufs.push(d));
      doc.on('end', () => resolve(Buffer.concat(bufs)));

      const themeName = (typeof ticketTheme === 'string' && ticketTheme.trim()) ? ticketTheme.trim() : 'default';
      const isClubTheme = themeName === 'clubX' || themeName === 'primeraEvents';
      const C = paletteFor(themeName);

      // Normalizar tickets (retrocompatible)
      let normalizedTickets = Array.isArray(tickets) ? tickets.filter(Boolean) : [];
      if (normalizedTickets.length === 0) {
        normalizedTickets = [{ serial, qrPngBuffer, seatLabel }];
      }
      normalizedTickets = normalizedTickets.filter((x) => x && x.serial && x.qrPngBuffer);
      if (normalizedTickets.length === 0) {
        throw new Error('[buildTicketPdf] Falta tickets válidos (serial + qrPngBuffer)');
      }
      const totalTickets = normalizedTickets.length;

      // Datos de la página (presentación o, si no hay, los sueltos)
      const p = presentation && typeof presentation === 'object' ? presentation : {};
      const title = String(p.eventTitle || eventTitle || P('event_fallback'));
      const dateLine = String(p.eventDateLong || eventDate || '');
      const club = String(p.clubName || clubName || '');
      const address = String(p.address || venue || '');
      const ptk = (i) => (Array.isArray(p.tickets) && p.tickets[i]) || {};

      // Logo: el del tema / el pasado; si no, el de NightVibe
      const themeLogo = brandLogoPngBuffer || brandLogoPath || C.logoPath;
      const nvLogo = !isClubTheme && fs.existsSync(BRAND_LOGO_FILE) ? BRAND_LOGO_FILE : null;

      const W = num(doc.page && doc.page.width, 595.28);
      const H = num(doc.page && doc.page.height, 841.89);

      const fitTitle = (text, width, maxLines) => {
        // Tamaño que cabe en maxLines (de 26 a 16 pt); si ni así, se corta con «…»
        for (let size = 26; size >= 16; size -= 2) {
          doc.font('Helvetica-Bold').fontSize(size);
          const raw = doc.heightOfString(text, { width });
          const h = typeof raw === 'number' ? raw : NaN;
          if (!Number.isFinite(h) || h <= size * 1.2 * maxLines + 1) return size;
        }
        return 16;
      };

      const renderTicketPage = (tk, index) => {
        const info = ptk(index);
        const pad = 28;
        const cardX = 40;
        const cardY = 84;
        const cardW = W - 80;
        const cardH = H - cardY - 56;
        const x0 = cardX + pad;
        const wIn = cardW - pad * 2;

        // Fondo
        doc.rect(0, 0, W, H).fill(C.bg);

        // Barra fina con el degradado (o el acento del tema)
        if (C.gradient) {
          const g = doc.linearGradient(0, 0, W, 0);
          g.stop(0, C.gradient[0]).stop(0.5, C.gradient[1]).stop(1, C.gradient[2]);
          doc.rect(0, 0, W, 6).fill(g);
        } else {
          doc.rect(0, 0, W, 6).fill(C.accent);
        }

        // Cabecera: logo + NightVibe (o el del club) y «Entrada n de N»
        let hx = cardX;
        try {
          if (themeLogo) {
            doc.image(themeLogo, cardX, 26, { fit: [140, 40], valign: 'center' });
            hx = null;
          } else if (nvLogo) {
            doc.image(nvLogo, cardX, 30, { width: 32, height: 32 });
            hx = cardX + 42;
          }
        } catch (_) { /* sin logo, sin romper el PDF */ }
        if (hx !== null) {
          doc.font('Helvetica-Bold').fontSize(18).fillColor(C.text)
            .text(isClubTheme ? P('header_club') : 'NightVibe', hx, 37, { lineBreak: false });
        }
        doc.font('Helvetica-Bold').fontSize(10).fillColor(C.muted)
          .text(L('n_of_total', { n: index + 1, total: totalTickets }), W - 40 - 200, 42, { width: 200, align: 'right', lineBreak: false });

        // Tarjeta
        doc.roundedRect(cardX, cardY, cardW, cardH, 18).lineWidth(1).fillAndStroke(C.card, C.border);

        // Evento
        let y = cardY + pad;
        const tSize = fitTitle(title, wIn, 2);
        doc.font('Helvetica-Bold').fontSize(tSize).fillColor(C.text)
          .text(title, x0, y, { width: wIn, height: tSize * 1.2 * 2 + 2, ellipsis: true });
        y = doc.y + 8;
        if (dateLine) {
          doc.font('Helvetica-Bold').fontSize(13).fillColor(C.text).text(dateLine, x0, y, { width: wIn, height: 18, ellipsis: true });
          y = doc.y + 4;
        }
        if (club) {
          doc.font('Helvetica-Bold').fontSize(12).fillColor(C.text).text(club, x0, y, { width: wIn, height: 16, ellipsis: true });
          y = doc.y + 2;
        }
        if (address) {
          doc.font('Helvetica').fontSize(11).fillColor(C.muted)
            .text(address, x0, y, { width: wIn, height: 30, ellipsis: true, ...(p.mapsUrl ? { link: p.mapsUrl, underline: false } : {}) });
          y = doc.y;
        }

        // Separador de ticket: línea punteada con muescas a los lados
        const sepY = Math.max(y + 18, cardY + 150);
        doc.save().circle(cardX, sepY, 11).fill(C.bg).restore();
        doc.save().circle(cardX + cardW, sepY, 11).fill(C.bg).restore();
        doc.save().moveTo(cardX + 18, sepY).lineTo(cardX + cardW - 18, sepY)
          .lineWidth(1.5).dash(5, { space: 5 }).strokeColor(C.dash).stroke().undash().restore();

        // QR GRANDE sobre blanco con margen. Tamaño: hasta 290 pt, lo que quepa
        // sin pisar el pie de la tarjeta según las líneas de datos que lleve.
        const holderPre = info.holderName || (presentation ? '' : buyerName || '');
        const infoH = 22 + 46
          + (p.isList ? 28 : 0)
          + (holderPre ? 18 : 0)
          + (p.isList && p.entryUntilTime ? 17 : 0)
          + (p.minAge ? 15 : 0);
        const quiet = 18;
        const boxY = sepY + 24;
        const footTop = cardY + cardH - pad - 22 - 10;
        const qrSize = Math.max(200, Math.min(290, footTop - boxY - 18 - infoH - quiet * 2));
        const box = qrSize + quiet * 2;
        const boxX = cardX + (cardW - box) / 2;
        doc.roundedRect(boxX, boxY, box, box, 14).fill('#FFFFFF');
        try {
          doc.image(tk.qrPngBuffer, boxX + quiet, boxY + quiet, { width: qrSize, height: qrSize });
        } catch (_) { /* sin QR no se rompe el PDF */ }
        y = boxY + box + 18;

        // Datos de la entrada, centrados
        const center = { width: wIn, align: 'center' };
        const tier = info.tierName || tk.seatLabel || L('tier_fallback');
        doc.font('Helvetica-Bold').fontSize(16).fillColor(C.text).text(tier, x0, y, { ...center, height: 20, ellipsis: true });
        y = doc.y + 2;
        if (p.isList) {
          const label = listLabel(language, p.listCode);
          doc.font('Helvetica-Bold').fontSize(9);
          const lw = Math.min(wIn, num(doc.widthOfString(label), 60) + 24);
          const lx = cardX + (cardW - lw) / 2;
          doc.roundedRect(lx, y + 4, lw, 18, 9).lineWidth(1).fillAndStroke(C.pillBg, C.pillBorder);
          doc.fillColor(C.pillText).text(label, lx, y + 9, { width: lw, align: 'center', lineBreak: false });
          y += 28;
        }
        doc.font('Helvetica-Bold').fontSize(8).fillColor(C.muted).text(L('serial').toUpperCase(), x0, y + 6, { ...center, characterSpacing: 1.2 });
        doc.font('Courier-Bold').fontSize(20).fillColor(C.text).text(tk.serial || '—', x0, doc.y + 2, { ...center, height: 24, ellipsis: true });
        y = doc.y + 4;
        const holder = info.holderName || (presentation ? '' : buyerName || '');
        if (holder) {
          doc.font('Helvetica-Bold').fontSize(12).fillColor(C.text).text(`${L('holder')}: ${holder}`, x0, y, { ...center, height: 16, ellipsis: true });
          y = doc.y + 2;
        }
        if (p.isList && p.entryUntilTime) {
          doc.font('Helvetica-Bold').fontSize(11).fillColor(C.accent).text(L('list_until', { time: p.entryUntilTime }), x0, y + 2, center);
          y = doc.y + 2;
        }
        if (p.minAge) {
          doc.font('Helvetica').fontSize(10).fillColor(C.muted).text(`+${p.minAge} · ${L('id_required')}`, x0, y + 2, center);
          y = doc.y;
        }

        // Pie de la tarjeta
        const footY = cardY + cardH - pad - 22;
        doc.font('Helvetica').fontSize(9).fillColor(C.muted)
          .text(L('cta_hint'), x0, footY, { ...center, lineBreak: false })
          .text(L('resale'), x0, footY + 12, { ...center, lineBreak: false });

        // Pie de página
        doc.font('Helvetica').fontSize(8).fillColor(C.faint)
          .text(`NightVibe · ${SUPPORT_EMAIL}`, cardX, H - 36, { width: cardW / 2, lineBreak: false })
          .text(p.orderId ? L('order', { id: p.orderId }) : '', cardX + cardW / 2, H - 36, { width: cardW / 2, align: 'right', lineBreak: false });
      };

      // Render: 1 página por ticket
      normalizedTickets.forEach((tk, i) => {
        if (i > 0) doc.addPage({ size: 'A4', margin: 0 });
        renderTicketPage(tk, i);
      });

      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

module.exports = { buildTicketPdf };

/*// utils/buildTicketPdf.js
const PDFDocument = require('pdfkit');

function buildTicketPdf({
  eventTitle,
  clubName,
  eventDate,
  venue,
  serial,
  qrPngBuffer,
  buyerName,
  seatLabel,
  ticketTheme,
  // Logo opcional (para branding por cuenta)
  brandLogoPath,
  brandLogoPngBuffer,
}) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 48 });
      const bufs = [];

      // Temas (estética) para entradas. Mantiene "default" idéntico a lo actual.
      const THEMES = {
        default: {
          bg: '#0b0f19',
          card: '#0d1220',
          stroke: '#1e293b',
          text: '#e5e7eb',
          muted: '#93a4bf',
          accent: '#00e5ff',
          headerStroke: '#082032',
          innerStroke: '#053a44',
          title: '#f1f5f9',
          sub: '#cbd5e1',
          venue: '#9fb0c9',
          logoPath: '',
          logoBg: '#ffffff',
        },
        clubX: {
          // Estética CLUB: fondo blanco + acento rojo (logo rojo)
          bg: '#ffffff',
          card: '#ffffff',
          stroke: '#e5e7eb',
          text: '#111827',
          muted: '#6b7280',
          accent: '#C70000',
          headerStroke: '#C70000',
          innerStroke: '#f3f4f6',
          title: '#111827',
          sub: '#374151',
          venue: '#4b5563',
          // Ruta opcional al logo para este tema (mejor en PNG transparente)
          logoPath: (process.env.CLUBX_TICKET_LOGO_PATH || '').trim(),
          logoBg: '#ffffff',
        },
        primeraEvents: {
          // Estética CLUB: fondo blanco + acento rojo (logo rojo)
          bg: '#ffffff',
          card: '#ffffff',
          stroke: '#e5e7eb',
          text: '#111827',
          muted: '#6b7280',
          accent: '#C70000',
          headerStroke: '#C70000',
          innerStroke: '#f3f4f6',
          title: '#111827',
          sub: '#374151',
          venue: '#4b5563',
          // Ruta opcional al logo para este tema (mejor en PNG transparente)
          logoPath: (process.env.PRIMERA_TICKET_LOGO_PATH || '').trim(),
          logoBg: '#ffffff',
        },
      };

      const themeName = (typeof ticketTheme === 'string' && ticketTheme.trim()) ? ticketTheme.trim() : 'default';
      const T = THEMES[themeName] || THEMES.default;

      const COLOR_BG = T.bg;           // fondo general
      const COLOR_CARD = T.card;       // tarjeta
      const COLOR_STROKE = T.stroke;   // bordes
      const COLOR_TEXT = T.text;       // texto base
      const COLOR_MUTED = T.muted;     // texto suave
      const COLOR_ACCENT = T.accent;   // acento

      doc.on('data', (d) => bufs.push(d));
      doc.on('end', () => resolve(Buffer.concat(bufs)));

      // Fondo
      doc.rect(0, 0, doc.page.width, doc.page.height).fill(COLOR_BG);

      // Tarjeta principal
      const cardX = 36;
      const cardY = 36;
      const cardW = doc.page.width - 72;
      const cardH = doc.page.height - 72;

      // Glow exterior (marco doble sutil)
      doc.save()
        .roundedRect(cardX - 2, cardY - 2, cardW + 4, cardH + 4, 16)
        .lineWidth(1)
        .strokeColor(T.headerStroke)
        .stroke()
        .restore();

      // Tarjeta con borde
      doc.save()
        .roundedRect(cardX, cardY, cardW, cardH, 14)
        .lineWidth(1.6)
        .fillAndStroke(COLOR_CARD, COLOR_STROKE)
        .restore();

      // Bordes interiores con acento muy fino
      doc.save()
        .roundedRect(cardX + 1.5, cardY + 1.5, cardW - 3, cardH - 3, 12)
        .lineWidth(0.6)
        .strokeColor(T.innerStroke)
        .stroke()
        .restore();

      // Encabezado
      const headerY = cardY + 18;
      const headerLabel = themeName === 'clubX'
        ? 'COMISSIÓ DE FESTES — ENTRADA'
        : 'NIGHTVIBE — DIGITAL TICKET';
      doc.fillColor(COLOR_MUTED).fontSize(10).text(headerLabel, cardX + 22, headerY);

      // Logo de marca (por tema) — opcional
      // Prioridad: buffer > path pasado por parámetro > path del tema
      const logoInput = brandLogoPngBuffer || brandLogoPath || T.logoPath;
      if (logoInput) {
        try {
          const logoMaxW = 160;
          const logoMaxH = 50;
          const logoX = cardX + cardW - 22 - logoMaxW;
          const logoY = headerY - 10;

          // Fondo suave (para que el logo se lea bien en modo oscuro)
          doc.save();
          doc.roundedRect(logoX - 8, logoY - 6, logoMaxW + 16, logoMaxH + 12, 10)
            .fillOpacity(0.10)
            .fill(T.logoBg || '#ffffff')
            .restore();

          doc.image(logoInput, logoX, logoY, { fit: [logoMaxW, logoMaxH], align: 'right', valign: 'center' });
        } catch (_) {
          // si falla el logo, no rompemos el PDF
        }
      }

      // Club pill
      if (clubName) {
        const pillX = cardX + 22;
        const pillY = headerY + 18;
        const pillH = 22;
        const pillPad = 12;
        const pillText = String(clubName).toUpperCase();
        const pillW = doc.widthOfString(pillText) + pillPad * 2;
        doc.save()
          .roundedRect(pillX, pillY, pillW, pillH, 11)
          .fillOpacity(0.12)
          .fill(COLOR_ACCENT)
          .restore();
        doc.fillColor(COLOR_ACCENT).fontSize(11).text(pillText, pillX + pillPad, pillY + 5, { width: pillW - pillPad * 2, align: 'left' });
      }

      // Evento — tipografía grande
      const titleY = headerY + (clubName ? 50 : 30);
      doc.fillColor(T.title).fontSize(28).text(eventTitle || 'Evento', cardX + 22, titleY, { width: cardW - 44 });

      // Subinfo (fecha + venue)
      let subY = titleY + 34;
      if (eventDate) {
        doc.fillColor(T.sub).fontSize(12).text(eventDate, cardX + 22, subY, { width: cardW - 44 });
        subY += 16;
      }
      if (venue) {
        doc.fillColor(T.venue).fontSize(12).text(venue, cardX + 22, subY, { width: cardW - 44 });
        subY += 12;
      }

      // Línea divisoria
      const sepY = (cardY + 110);
      doc.moveTo(cardX + 14, sepY).lineTo(cardX + cardW - 14, sepY).lineWidth(1).stroke(COLOR_STROKE);

      // Bloque datos + QR
      const leftX = cardX + 22;

      // --- QR centrado (horizontal + vertical) dentro de la tarjeta ---
      const qrSize = 220;
      const qrLabelH = 18; // espacio para el texto "SCAN ME"
      const qrBlockH = qrSize + qrLabelH;

      // Área de contenido: desde debajo del separador hasta antes del footer
      const contentTop = sepY + 24;
      const contentBottom = cardY + cardH - 110;

      const qrX = cardX + (cardW - qrSize) / 2;
      const qrY = contentTop + Math.max(0, ((contentBottom - contentTop) - qrBlockH) / 2);

      // Datos debajo del QR (evita solapamientos y mantiene el diseño limpio)
      const topY = qrY + qrBlockH + 18;

      // Datos
      doc.fillColor(COLOR_TEXT).fontSize(12);
      const lineH = 18;
      let y = topY;

      if (buyerName) {
        doc.text('Comprador', leftX, y);
        doc.fillColor(T.sub).text(buyerName, leftX + 100, y);
        y += lineH;
        doc.fillColor(COLOR_TEXT);
      }

      if (seatLabel) {
        doc.text('Entrada', leftX, y);
        doc.fillColor(T.sub).text(seatLabel, leftX + 100, y);
        y += lineH;
        doc.fillColor(COLOR_TEXT);
      }

      doc.text('Serial', leftX, y);
      doc.fillColor(T.sub).text(serial || '—', leftX + 100, y);
      y += lineH;

      doc.fillColor(COLOR_MUTED).fontSize(10)
        .text('Muestra este QR en la entrada. La reventa o alteración invalida la entrada.', leftX, y + 6, { width: cardW - 44 });

      // QR (posición ya calculada arriba para centrarlo)

      try {
        doc.save();
        // Marco doble
        doc.roundedRect(qrX - 10, qrY - 10, qrSize + 20, qrSize + 20, 12).lineWidth(1).stroke(COLOR_STROKE);
        doc.roundedRect(qrX - 6, qrY - 6, qrSize + 12, qrSize + 12, 10).lineWidth(1).stroke(COLOR_ACCENT);
        doc.image(qrPngBuffer, qrX, qrY, { width: qrSize, height: qrSize });
        doc.restore();
        doc.fillColor(COLOR_MUTED).fontSize(9).text('SCAN ME', qrX, qrY + qrSize + 8, { width: qrSize, align: 'center' });
      } catch (_) {
        // omit QR if fails
      }

      // Footer
      const footerY = cardY + cardH - 40;
      doc.moveTo(cardX + 14, footerY - 10).lineTo(cardX + cardW - 14, footerY - 10).lineWidth(0.6).stroke(COLOR_STROKE);
      doc.fillColor(COLOR_MUTED).fontSize(9);
      doc.text('NightVibe • nightvibe.life', cardX + 22, footerY);
      doc.fillColor(COLOR_ACCENT).text(`Ticket: ${serial || '—'}`, cardX + cardW - 200, footerY, { width: 180, align: 'right' });

      doc.end();
    } catch (e) {
      reject(e);
    }
  });
}

module.exports = { buildTicketPdf };*/
