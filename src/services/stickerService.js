const fs = require('fs');
const path = require('path');
const meta = require('./metaService');
const conversation = require('./conversationService');
const logs = require('./logService');

// Stickers propios del Cliente (perfil pasajes): assets/stickers/aguirre/{nombre}.webp (los mismos que AguirreSRL ofrece en Chats).
// Cuándo sale cada uno (siempre DEBAJO del mensaje):
//   hola           antes del menú de bienvenida cuando solo saludaron (webhookController)
//   de-nada        cuando solo agradecen, en lugar de una respuesta de Claude
//   confirmado     reserva hecha en el chat (derivación) · AguirreSRL: reserva desde la página y fecha abierta elegida (/portal/sticker)
//   un-momento     pasa a revisión humana ("esperame que lo consulto")
//   pasaje-listo   AguirreSRL: compra pagada (online, mostrador o derivación vendida) (/portal/sticker)
//   el resto       los elige Claude con la marca [sticker:nombre] al final de su respuesta (reglas en el prompt del perfil pasajes)
const DIR = path.join(__dirname, '..', '..', 'assets', 'stickers', 'aguirre');
const cache = new Map();
const NOMBRES = ['hola', 'gracias', 'buen-viaje', 'confirmado', 'un-momento', 'de-nada', 'te-esperamos', 'dale', 'pasaje-listo', 'ya-salimos', 'llegamos', 'felices-fiestas'];
// Marca que Claude escribe al final (o un [Sticker] que copió del historial): se saca del texto antes de mandarlo y guardarlo
const MARCA = /\[\s*sticker\s*(?::\s*([a-z-]+))?\s*\]/gi;

function leer(nombre) {
  if (!NOMBRES.includes(nombre)) return null;
  if (!cache.has(nombre)) {
    try { cache.set(nombre, fs.readFileSync(path.join(DIR, `${nombre}.webp`))); } catch { cache.set(nombre, null); }
  }
  return cache.get(nombre);
}

function normalizar(t) {
  return String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/(\w)\1{2,}/g, '$1').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}

// Solo agradece: "gracias", "muchas gracias!", "ok gracias", "genial gracias"... (sin una pregunta ni otra cosa)
function esGracias(texto) {
  const t = normalizar(texto);
  return t.length <= 30 && /^((ok|oka|dale|listo|perfecto|genial|joya|buenisimo|barbaro|excelente|muchas|muchisimas|mil)\s+)*gracias(\s+(por todo|igual|che|chau))?$/.test(t);
}

// { texto sin la marca, sticker elegido o null }. Solo vale un nombre de la lista; si escribió varios, el último
function extraer(texto) {
  let sticker = null;
  const limpio = String(texto || '').replace(MARCA, (_, nombre) => {
    if (nombre && NOMBRES.includes(nombre.toLowerCase())) sticker = nombre.toLowerCase();
    return '';
  }).replace(/ {2,}/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { texto: limpio, sticker };
}

// El que corresponde a la respuesta armada (los fijos ganan al que eligió Claude)
function deRespuesta(respuesta) {
  if (respuesta.revisionHumana) return 'un-momento';
  if (respuesta.derivacion) return 'confirmado';
  return respuesta.sticker || null;
}

// Lo manda el bot y queda en el chat como cualquier otro mensaje (enviadoPor: el aviso de AguirreSRL que lo pidió). Nunca rompe el
// flujo: si falla, se loguea y devuelve false
async function enviar(phoneNumberId, clienteId, userId, nombre, { enviadoPor = null } = {}) {
  const buffer = leer(nombre);
  if (!buffer) return false;
  try {
    const waMediaId = await meta.subirMedia(phoneNumberId, buffer, 'image/webp', `${nombre}.webp`);
    await meta.sendWhatsAppMedia(phoneNumberId, userId, 'sticker', waMediaId);
    await conversation.addAdjunto(clienteId, userId, 'assistant', 'whatsapp', { tipo: 'sticker', mime: 'image/webp', nombre: `${nombre}.webp`, caption: '', waMediaId, buffer }, { enviadoPor });
    return true;
  } catch (err) {
    logs.warn('sticker_no_enviado', { clienteId, userId, detalle: { nombre, error: err.response?.data?.error?.message || err.message } });
    return false;
  }
}

module.exports = { enviar, esGracias, extraer, deRespuesta, NOMBRES };
