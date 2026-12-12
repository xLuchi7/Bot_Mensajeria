const fs = require('fs');
const path = require('path');
const meta = require('./metaService');
const conversation = require('./conversationService');
const logs = require('./logService');

// Stickers propios del Cliente (perfil pasajes): assets/stickers/aguirre/{nombre}.webp (los mismos que AguirreSRL ofrece en Chats).
// El bot manda "hola" antes del menú de bienvenida cuando solo saludaron, y "gracias" (sin Claude) cuando solo agradecen.
const DIR = path.join(__dirname, '..', '..', 'assets', 'stickers', 'aguirre');
const cache = new Map();

function leer(nombre) {
  if (!/^[a-z-]{1,40}$/.test(nombre)) return null;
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

// Lo manda el bot y queda en el chat como cualquier otro mensaje (sin enviadoPor). Nunca rompe el flujo: si falla, se loguea.
async function enviar(phoneNumberId, clienteId, userId, nombre) {
  const buffer = leer(nombre);
  if (!buffer) return false;
  try {
    const waMediaId = await meta.subirMedia(phoneNumberId, buffer, 'image/webp', `${nombre}.webp`);
    await meta.sendWhatsAppMedia(phoneNumberId, userId, 'sticker', waMediaId);
    await conversation.addAdjunto(clienteId, userId, 'assistant', 'whatsapp', { tipo: 'sticker', mime: 'image/webp', nombre: `${nombre}.webp`, caption: '', waMediaId, buffer });
    return true;
  } catch (err) {
    logs.warn('sticker_no_enviado', { clienteId, userId, detalle: { nombre, error: err.response?.data?.error?.message || err.message } });
    return false;
  }
}

module.exports = { enviar, esGracias };
