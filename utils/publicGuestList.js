// utils/publicGuestList.js
// Lo que la app y la web pueden ver de la lista de promotores de un evento.
// La configuración interna (promotores, cupos por promotor, apuntados) solo
// sale en GET /api/events/:id/guest-list-config (dueño del evento).

/**
 * { enabled, mode, priceEUR, closesAt, isOpen, isFull } o null si el evento
 * no tiene lista habilitada.
 */
function publicGuestList(event, now = new Date()) {
  const gl = event && event.guestList;
  if (!gl || gl.enabled !== true) return null;
  const closesAt = gl.closesAt ? new Date(gl.closesAt) : null;
  const capacity = Number(gl.capacity) || 0;
  const signedUp = Number(gl.signedUp) || 0;
  return {
    enabled: true,
    mode: gl.mode || 'free',
    priceEUR: Number(gl.priceEUR) || 0,
    closesAt: closesAt ? closesAt.toISOString() : null,
    isOpen: !closesAt || now.getTime() < closesAt.getTime(),
    isFull: capacity > 0 && signedUp >= capacity,
  };
}

/**
 * Para hacer spread DESPUÉS del documento del evento en una respuesta:
 *  - evento sin el campo guestList (nunca configurada) -> {} (respuesta idéntica a la de siempre)
 *  - con guestList -> { guestList: publicGuestList(event) } (sustituye a la interna)
 */
function publicGuestListField(event) {
  if (!event || event.guestList === undefined) return {};
  return { guestList: publicGuestList(event) };
}

module.exports = { publicGuestList, publicGuestListField };
