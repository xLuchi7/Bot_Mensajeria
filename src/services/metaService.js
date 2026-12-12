const axios = require('axios');
const config = require('../config');
const logs = require('./logService');
const { ejecutar, sql } = require('./db');
const { descifrar } = require('./cryptoService');

const BASE = `https://graph.facebook.com/${config.meta.apiVersion}`;
// Sin timeout, una llamada colgada a Meta dejaba trabada la respuesta de ese chat.
const http = axios.create({ timeout: 15 * 1000 });
// Tope de WhatsApp para un mensaje de texto.
const MAX_TEXTO = 4096;

// Parte un texto largo en pedazos de hasta MAX_TEXTO, cortando en un salto de
// línea o un espacio cuando se puede (no en el medio de una palabra).
function partirTexto(texto) {
  const partes = [];
  let resto = String(texto);
  while (resto.length > MAX_TEXTO) {
    const ventana = resto.slice(0, MAX_TEXTO);
    let corte = ventana.lastIndexOf('\n');
    if (corte < MAX_TEXTO / 2) corte = ventana.lastIndexOf(' ');
    if (corte < MAX_TEXTO / 2) corte = MAX_TEXTO;
    partes.push(resto.slice(0, corte).trimEnd());
    resto = resto.slice(corte).trimStart();
  }
  if (resto) partes.push(resto);
  return partes;
}

// ── Conexión de WhatsApp de cada Cliente ────────────────────────────────────
// Los Clientes que conectaron su número solos desde el Portal (Embedded Signup)
// tienen su propio token (WhatsAppConexiones.tokenEnc, cifrado con TOKEN_ENC_KEY)
// y su plantilla de alertas. Los conectados antes por Ryu no tienen fila: usan el
// token del Tech Provider (WHATSAPP_ACCESS_TOKEN) y ALERTA_PLANTILLA.
const CONEXION_TTL_MS = 5 * 60 * 1000;
const CONEXION_ERROR_TTL_MS = 60 * 1000;
const conexiones = new Map(); // phoneNumberId -> { valor, hasta }

async function conexionDe(phoneNumberId) {
  const id = String(phoneNumberId || '');
  const c = conexiones.get(id);
  if (c && c.hasta > Date.now()) return c.valor;
  let valor = null;
  let ttl = CONEXION_TTL_MS;
  try {
    const r = await ejecutar('dbo.usp_Bot_WhatsAppConexion', { phoneNumberId: [sql.NVarChar(50), id] });
    const fila = r.recordset[0];
    if (fila) {
      let token = null;
      try {
        token = descifrar(fila.tokenEnc);
      } catch (err) {
        console.error(`[whatsapp] No se pudo descifrar el token del número ${id} (¿TOKEN_ENC_KEY distinta a la del Portal?): ${err.message}`);
      }
      valor = { clienteId: fila.clienteId, token, plantillaAlerta: fila.plantillaAlerta || null, idiomaAlerta: fila.idiomaAlerta || null };
    }
  } catch (err) {
    // Ej. el SQL de WhatsAppConexiones todavía no se corrió: sigue con lo global.
    console.error('[whatsapp] No se pudo leer la conexión del número:', err.message);
    ttl = CONEXION_ERROR_TTL_MS;
  }
  // Sin fila: puede ser un número recién conectado que todavía no se guardó.
  if (!valor) ttl = Math.min(ttl, CONEXION_ERROR_TTL_MS);
  conexiones.set(id, { valor, hasta: Date.now() + ttl });
  return valor;
}

function olvidarConexion(phoneNumberId) {
  if (phoneNumberId) conexiones.delete(String(phoneNumberId));
  else conexiones.clear();
}

async function tokenDe(phoneNumberId) {
  return (await conexionDe(phoneNumberId))?.token || config.meta.whatsappToken;
}

function logApiError(platform, err) {
  const status = err.response?.status;
  const data   = JSON.stringify(err.response?.data ?? {});
  console.error(`[${platform}] API error ${status}: ${data}`);
}

// Manda un mensaje por la Cloud API y lo deja en Logs (OK con el id de WhatsApp,
// o el error de Meta con su código). Devuelve el id de WhatsApp del mensaje (wamid).
// Tira el error para que el que llama decida.
async function postWhatsApp(phoneNumberId, to, tipo, cuerpo, detalleLog) {
  const inicio = Date.now();
  const payload = { messaging_product: 'whatsapp', recipient_type: 'individual', to: normalizeArgentinaNumber(to), type: tipo, ...cuerpo };
  try {
    const token = await tokenDe(phoneNumberId);
    let data;
    try {
      ({ data } = await http.post(`${BASE}/${phoneNumberId}/messages`, payload, { headers: { Authorization: `Bearer ${token}` } }));
    } catch (err) {
      // Token propio del Cliente vencido o revocado (190): se reintenta con el del
      // Tech Provider, que también tiene acceso a las WABAs conectadas con Embedded Signup.
      if (err.response?.data?.error?.code !== 190 || !config.meta.whatsappToken || token === config.meta.whatsappToken) throw err;
      logs.warn('whatsapp_token_cliente_invalido', { detalle: { phoneNumberId, mensaje: err.response.data.error.message } });
      ({ data } = await http.post(`${BASE}/${phoneNumberId}/messages`, payload, { headers: { Authorization: `Bearer ${config.meta.whatsappToken}` } }));
    }
    const waMessageId = data?.messages?.[0]?.id ?? null;
    // detalleLog null = envío masivo (campañas): solo se loguean los errores.
    if (detalleLog) logs.info(`whatsapp_envio_${tipo}`, { userId: to, duracionMs: Date.now() - inicio, detalle: { ...detalleLog, waMessageId } });
    return waMessageId;
  } catch (err) {
    const e = err.response?.data?.error;
    logs.error(`whatsapp_envio_${tipo}_error`, {
      userId: to,
      duracionMs: Date.now() - inicio,
      detalle: { ...detalleLog, status: err.response?.status ?? null, codigo: e?.code ?? null, mensaje: e?.message ?? err.message, detalleMeta: e?.error_data ?? null },
    });
    process.stderr.write(`[whatsapp] API error ${err.response?.status}: ${JSON.stringify(err.response?.data ?? {})}\n`);
    throw err;
  }
}

// Los números argentinos llegan en el webhook con un "9" extra tras el código de
// país (549...), pero la Cloud API rechaza ese mismo formato como destinatario de
// envío — hay que sacarle el 9 (54...) o el mensaje no sale.
function normalizeArgentinaNumber(number) {
  if (/^549\d{10}$/.test(number)) {
    return '54' + number.slice(3);
  }
  return number;
}

// Marca el mensaje entrante como leído y muestra "escribiendo..." en el chat del
// usuario mientras armamos la respuesta (dura hasta 25s o hasta que mandemos el mensaje real).
async function sendTypingIndicator(phoneNumberId, messageId) {
  try {
    await http.post(
      `${BASE}/${phoneNumberId}/messages`,
      {
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: messageId,
        typing_indicator: { type: 'text' },
      },
      { headers: { Authorization: `Bearer ${await tokenDe(phoneNumberId)}` } }
    );
  } catch (err) {
    logApiError('whatsapp', err);
  }
}

// Más de 4096 caracteres: se manda en varios mensajes, en orden.
async function sendWhatsAppMessage(phoneNumberId, to, text) {
  for (const parte of partirTexto(text)) {
    await postWhatsApp(phoneNumberId, to, 'text', { text: { body: parte } }, { texto: parte });
  }
}

// Imagen por URL pública: Meta la descarga sola (JPG o PNG, hasta 5 MB).
async function sendWhatsAppImage(phoneNumberId, to, link, caption) {
  await postWhatsApp(phoneNumberId, to, 'image', { image: caption ? { link, caption } : { link } }, { imagen: link, caption: caption ?? null });
}

// ── Archivos (fotos, audios, videos, documentos, stickers) ─────────────────
// Llamada a Meta con el token del número; si el del Cliente venció (190), con el del Tech Provider (como postWhatsApp).
async function conToken(phoneNumberId, llamada) {
  const token = await tokenDe(phoneNumberId);
  try {
    return await llamada(token);
  } catch (err) {
    if (err.response?.data?.error?.code !== 190 || !config.meta.whatsappToken || token === config.meta.whatsappToken) throw err;
    return llamada(config.meta.whatsappToken);
  }
}

// Sube un archivo a WhatsApp y devuelve su id de media (vale 30 días en Meta).
async function subirMedia(phoneNumberId, buffer, mime, nombre) {
  const inicio = Date.now();
  try {
    const id = await conToken(phoneNumberId, async token => {
      // Un FormData nuevo por intento: el body no se puede mandar dos veces.
      const form = new FormData();
      form.append('messaging_product', 'whatsapp');
      form.append('type', mime);
      form.append('file', new Blob([buffer], { type: mime }), nombre || 'archivo');
      const { data } = await http.post(`${BASE}/${phoneNumberId}/media`, form, {
        headers: { Authorization: `Bearer ${token}` }, timeout: 120 * 1000, maxBodyLength: Infinity, maxContentLength: Infinity,
      });
      return data?.id;
    });
    if (!id) throw new Error('Meta no devolvió el id del archivo');
    return id;
  } catch (err) {
    const e = err.response?.data?.error;
    logs.error('whatsapp_media_subir_error', {
      duracionMs: Date.now() - inicio,
      detalle: { mime, tamanio: buffer.length, status: err.response?.status ?? null, codigo: e?.code ?? null, mensaje: e?.message ?? err.message },
    });
    throw err;
  }
}

// Manda un archivo ya subido. tipo de WhatsApp: image | video | audio | document | sticker.
// caption: solo image, video y document; filename: solo document.
async function sendWhatsAppMedia(phoneNumberId, to, tipo, mediaId, { caption, filename } = {}) {
  const cuerpo = { id: mediaId };
  if (caption && ['image', 'video', 'document'].includes(tipo)) cuerpo.caption = String(caption).slice(0, 1024);
  if (filename && tipo === 'document') cuerpo.filename = String(filename).slice(0, 240);
  return postWhatsApp(phoneNumberId, to, tipo, { [tipo]: cuerpo }, { mediaId, caption: cuerpo.caption ?? null, filename: cuerpo.filename ?? null });
}

// Baja un archivo que mandó el cliente (o un eco del celular). Devuelve
// { buffer, mime, tamanio } o { buffer: null, ... } si pesa más de maxBytes.
async function descargarMedia(phoneNumberId, mediaId, maxBytes) {
  return conToken(phoneNumberId, async token => {
    const auth = { Authorization: `Bearer ${token}` };
    const { data: info } = await http.get(`${BASE}/${mediaId}`, { headers: auth, params: { phone_number_id: phoneNumberId } });
    const tamanio = Number(info?.file_size) || null;
    const mime = info?.mime_type || 'application/octet-stream';
    if (!info?.url || (tamanio && tamanio > maxBytes)) return { buffer: null, mime, tamanio };
    const { data } = await http.get(info.url, { headers: auth, responseType: 'arraybuffer', timeout: 120 * 1000, maxContentLength: maxBytes });
    const buffer = Buffer.from(data);
    return { buffer, mime, tamanio: buffer.length };
  });
}

// Botón con link (perfil pasajes: compra online / "Mi pasaje"): mensaje interactive cta_url. El texto del botón es de hasta 20
// caracteres; el link lo arma el sistema del Cliente (https).
async function sendWhatsAppCtaUrl(phoneNumberId, to, { url, encabezado, cuerpo, boton, pie }) {
  const interactive = {
    type: 'cta_url',
    body: { text: cuerpo },
    action: { name: 'cta_url', parameters: { display_text: String(boton || 'Abrir').slice(0, 20), url } },
  };
  if (encabezado) interactive.header = { type: 'text', text: encabezado };
  if (pie) interactive.footer = { text: pie };
  await postWhatsApp(phoneNumberId, to, 'interactive', { interactive }, { url, texto: cuerpo });
}

// Menú de bienvenida (menuService.armarMenu): interactive button (botones a la vista) o list (se abre con un toque).
async function sendWhatsAppList(phoneNumberId, to, interactive) {
  const opciones = interactive.action?.buttons?.length ?? interactive.action?.sections?.[0]?.rows?.length ?? 0;
  await postWhatsApp(phoneNumberId, to, 'interactive', { interactive }, { texto: interactive.body?.text, tipo: interactive.type, opciones });
}

// Formulario de WhatsApp (Flow publicado): mensaje con un botón que lo abre.
// flow_token = ryu_<flowId>: vuelve en la respuesta (nfm_reply) y dice de qué formulario es.
async function sendWhatsAppFlow(phoneNumberId, to, { flowId, cuerpo, boton }) {
  const interactive = {
    type: 'flow',
    body: { text: String(cuerpo).slice(0, 1024) },
    action: {
      name: 'flow',
      parameters: {
        flow_message_version: '3',
        flow_token: `ryu_${flowId}`,
        flow_id: String(flowId),
        flow_cta: String(boton || 'Completar').slice(0, 20),
        flow_action: 'navigate',
        flow_action_payload: { screen: 'FORMULARIO' },
      },
    },
  };
  return postWhatsApp(phoneNumberId, to, 'interactive', { interactive }, { formulario: String(flowId), texto: cuerpo });
}

async function sendInstagramMessage(pageId, recipientId, text) {
  try {
    await http.post(
      `${BASE}/${pageId}/messages`,
      { recipient: { id: recipientId }, message: { text } },
      { headers: { Authorization: `Bearer ${config.meta.instagramToken}` } }
    );
  } catch (err) {
    logApiError('instagram', err);
    throw err;
  }
}

async function sendFacebookMessage(pageId, recipientId, text) {
  try {
    await http.post(
      `${BASE}/${pageId}/messages`,
      { recipient: { id: recipientId }, message: { text } },
      { headers: { Authorization: `Bearer ${config.meta.facebookToken}` } }
    );
  } catch (err) {
    logApiError('facebook', err);
    throw err;
  }
}

// Plantilla aprobada por Meta: es lo único que se puede mandar pasadas las 24 h
// desde el último mensaje del cliente. `parametros` llena {{1}}, {{2}}… del cuerpo.
async function sendWhatsAppTemplate(phoneNumberId, to, nombre, idioma, parametros = [], { silencioso = false } = {}) {
  const template = { name: nombre, language: { code: idioma } };
  if (parametros.length) {
    template.components = [{ type: 'body', parameters: parametros.map(p => ({ type: 'text', text: String(p) })) }];
  }
  return postWhatsApp(phoneNumberId, to, 'template', { template }, silencioso ? null : { plantilla: nombre, idioma, parametros });
}

module.exports = { conexionDe, olvidarConexion, sendTypingIndicator, sendWhatsAppMessage, sendWhatsAppImage, subirMedia, sendWhatsAppMedia, descargarMedia,sendWhatsAppCtaUrl, sendWhatsAppList, sendWhatsAppFlow, sendWhatsAppTemplate, sendInstagramMessage, sendFacebookMessage };
