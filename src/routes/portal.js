const crypto = require('crypto');
const { Router } = require('express');
const config = require('../config');
const meta = require('../services/metaService');
const cliente = require('../services/clienteService');
const conversation = require('../services/conversationService');
const stickers = require('../services/stickerService');
const logs = require('../services/logService');
const email = require('../services/emailService');
const pasarela = require('../services/pasarelaService');

// Endpoints que usa Portal_Mensajeria. El token de WhatsApp vive solo acá: el
// Portal no habla con Meta, le pide al bot que mande el mensaje.
const router = Router();

const VENTANA_HORAS = 24; // WhatsApp solo deja mandar texto libre hasta 24 h después del último mensaje del cliente
const MAX_LARGO = 4096; // límite de la Cloud API para un mensaje de texto

function igualesSeguro(esperado, recibido) {
  if (!esperado || !recibido) return false;
  const a = Buffer.from(esperado);
  const b = Buffer.from(recibido);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Dos llaves: PORTAL_API_TOKEN (el Portal, cualquier Cliente) o el apiExternaToken de
// UN Cliente (su sistema propio, ej. AguirreSRL), que solo sirve para ese clienteId.
// Devuelve 'portal', 'cliente' o null.
async function autorizado(req) {
  const recibido = (req.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (igualesSeguro(config.portal.apiToken, recibido)) return 'portal';
  const clienteId = parseInt(req.body?.clienteId, 10);
  if (!clienteId || !recibido) return null;
  const negocio = await cliente.getNegocio(clienteId);
  return igualesSeguro(negocio.apiExternaToken, recibido) ? 'cliente' : null;
}

router.use(async (req, res, next) => {
  try {
    req.llave = await autorizado(req);
    if (!req.llave) {
      return res.status(config.portal.apiToken ? 401 : 503).json({ ok: false, error: config.portal.apiToken ? 'no_autorizado' : 'sin_configurar' });
    }
  } catch (err) {
    console.error('[portal] Error validando el token:', err.message);
    return res.status(500).json({ ok: false, error: 'error_interno' });
  }
  // Los logs de este pedido del Portal quedan con su Cliente, chat y usuario.
  const clienteId = parseInt(req.body?.clienteId, 10) || null;
  const userId = typeof req.body?.userId === 'string' ? req.body.userId : null;
  const usuario = typeof req.body?.enviadoPor === 'string' ? req.body.enviadoPor : null;
  logs.conContexto({ clienteId, userId, usuario }, next);
});

// POST /portal/proc { proc, params: { nombre: { tipo, largo?, precision?, escala?, valor } } }
// Pasarela de procedures usp_Portal_* para RyuHub (solo PORTAL_API_TOKEN). Errores de SQL
// vuelven como 422 con number/message (RyuHub mira 2627, 50001...). Ver pasarelaService.
router.post('/proc', async (req, res) => {
  if (req.llave !== 'portal') return res.status(403).json({ ok: false, error: 'solo_portal' });
  try {
    res.json({ ok: true, ...(await pasarela.ejecutarProc(req.body?.proc, req.body?.params)) });
  } catch (err) {
    if (err instanceof pasarela.ErrorPasarela) return res.status(400).json({ ok: false, error: err.message });
    const number = err.number ?? err.originalError?.info?.number ?? null;
    if (number != null && err.name === 'RequestError') {
      return res.status(422).json({ ok: false, error: 'sql', number, message: err.message });
    }
    console.error(`[portal] /proc ${req.body?.proc}:`, err.message);
    res.status(500).json({ ok: false, error: 'error_interno', message: err.message });
  }
});

// POST /portal/enviar { clienteId, userId, texto, enviadoPor }
// Manda un mensaje escrito por una persona del negocio y lo guarda en Mensajes
// (role 'assistant' + enviadoPor) para que el bot tenga el contexto si se reactiva.
router.post('/enviar', async (req, res) => {
  const clienteId = parseInt(req.body?.clienteId, 10);
  const userId = typeof req.body?.userId === 'string' ? req.body.userId : '';
  const texto = typeof req.body?.texto === 'string' ? req.body.texto.trim() : '';
  const enviadoPor = typeof req.body?.enviadoPor === 'string' ? req.body.enviadoPor.slice(0, 255) : null;

  if (!clienteId || !userId || !texto || texto.length > MAX_LARGO) {
    return res.status(400).json({ ok: false, error: 'datos_invalidos' });
  }

  try {
    const datos = await cliente.getDatosEnvio(clienteId);
    if (!datos || !datos.activo) return res.status(404).json({ ok: false, error: 'cliente_inexistente' });
    if (!datos.whatsappPhoneNumberId) return res.status(409).json({ ok: false, error: 'sin_numero' });

    // Solo se responde a chats que ya existen: el Portal no puede escribirle a
    // cualquier número. Y de paso se chequea la ventana de 24 h.
    const minutos = await cliente.minutosDesdeCliente(clienteId, userId);
    if (minutos == null) return res.status(404).json({ ok: false, error: 'chat_inexistente' });
    if (minutos >= VENTANA_HORAS * 60) return res.status(409).json({ ok: false, error: 'fuera_de_ventana' });

    try {
      await meta.sendWhatsAppMessage(datos.whatsappPhoneNumberId, userId, texto);
    } catch (err) {
      const codigo = err.response?.data?.error?.code;
      // 131047: pasaron más de 24 h (re-engagement). Por si el reloj de la base y el de Meta no coinciden.
      if (codigo === 131047) return res.status(409).json({ ok: false, error: 'fuera_de_ventana' });
      return res.status(502).json({ ok: false, error: 'whatsapp_error' });
    }

    await conversation.addMessage(clienteId, userId, 'assistant', texto, 'whatsapp', { enviadoPor });
    console.log(`[portal] Mensaje manual enviado a ${userId} (cliente ${clienteId}) por ${enviadoPor || 'desconocido'}`);
    logs.info('mensaje_manual_enviado', { clienteId, userId, usuario: enviadoPor, detalle: texto.slice(0, 1000) });
    res.json({ ok: true });
  } catch (err) {
    console.error('[portal] Error enviando mensaje manual:', err.message);
    res.status(500).json({ ok: false, error: 'error_interno' });
  }
});

// POST /portal/sticker { clienteId, userId, nombre, enviadoPor }
// Un sticker propio (assets/stickers/aguirre, stickerService) debajo de un aviso que mandó el sistema del Cliente
// (AguirreSRL: compra pagada -> pasaje-listo, reserva o fecha confirmada -> confirmado). Como /enviar: solo chats que existen y dentro de las 24 h.
router.post('/sticker', async (req, res) => {
  const clienteId = parseInt(req.body?.clienteId, 10);
  const userId = typeof req.body?.userId === 'string' ? req.body.userId : '';
  const nombre = typeof req.body?.nombre === 'string' ? req.body.nombre : '';
  const enviadoPor = typeof req.body?.enviadoPor === 'string' ? req.body.enviadoPor.slice(0, 255) : null;

  if (!clienteId || !userId || !stickers.NOMBRES.includes(nombre)) {
    return res.status(400).json({ ok: false, error: 'datos_invalidos' });
  }

  try {
    const datos = await cliente.getDatosEnvio(clienteId);
    if (!datos || !datos.activo) return res.status(404).json({ ok: false, error: 'cliente_inexistente' });
    if (!datos.whatsappPhoneNumberId) return res.status(409).json({ ok: false, error: 'sin_numero' });

    const minutos = await cliente.minutosDesdeCliente(clienteId, userId);
    if (minutos == null) return res.status(404).json({ ok: false, error: 'chat_inexistente' });
    if (minutos >= VENTANA_HORAS * 60) return res.status(409).json({ ok: false, error: 'fuera_de_ventana' });

    if (!(await stickers.enviar(datos.whatsappPhoneNumberId, clienteId, userId, nombre, { enviadoPor }))) {
      return res.status(502).json({ ok: false, error: 'whatsapp_error' });
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('[portal] Error enviando sticker:', err.message);
    res.status(500).json({ ok: false, error: 'error_interno' });
  }
});

// Archivos que se pueden mandar, por tipo (límites de la Cloud API; documentos hasta 16 MB por el tamaño del pedido).
const MB = 1024 * 1024;
const ADJUNTOS = {
  imagen: { whatsapp: 'image', max: 5 * MB, mimes: ['image/jpeg', 'image/png'] },
  video: { whatsapp: 'video', max: 16 * MB, mimes: ['video/mp4', 'video/3gpp'] },
  audio: { whatsapp: 'audio', max: 16 * MB, mimes: ['audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr'] },
  documento: { whatsapp: 'document', max: 16 * MB, mimes: null },
  sticker: { whatsapp: 'sticker', max: 500 * 1024, mimes: ['image/webp'] },
};

// POST /portal/adjunto { clienteId, userId, tipo, mime, nombre, datos (base64), texto (epígrafe), notaVoz, enviadoPor }
// Como /enviar pero con un archivo: lo sube a WhatsApp, lo manda y lo guarda en
// MensajeAdjuntos (el Portal y AguirreSRL lo muestran en el chat).
router.post('/adjunto', async (req, res) => {
  if (!config.adjuntos.activos) return res.status(503).json({ ok: false, error: 'adjuntos_proximamente' });
  const b = req.body || {};
  const clienteId = parseInt(b.clienteId, 10);
  const userId = typeof b.userId === 'string' ? b.userId : '';
  const tipo = typeof b.tipo === 'string' ? b.tipo : '';
  const regla = ADJUNTOS[tipo];
  const mime = typeof b.mime === 'string' ? b.mime.split(';')[0].trim().toLowerCase() : '';
  const nombre = typeof b.nombre === 'string' ? b.nombre.replace(/[\\/\r\n]/g, '_').trim().slice(0, 200) : '';
  const caption = typeof b.texto === 'string' ? b.texto.trim() : '';
  const enviadoPor = typeof b.enviadoPor === 'string' ? b.enviadoPor.slice(0, 255) : null;
  const buffer = typeof b.datos === 'string' ? Buffer.from(b.datos, 'base64') : null;

  if (!clienteId || !userId || !regla || !mime || !buffer?.length || caption.length > 1024) {
    return res.status(400).json({ ok: false, error: 'datos_invalidos' });
  }
  if (regla.mimes && !regla.mimes.includes(mime)) return res.status(400).json({ ok: false, error: 'formato_invalido' });
  if (buffer.length > regla.max) return res.status(413).json({ ok: false, error: 'archivo_grande' });

  try {
    const datos = await cliente.getDatosEnvio(clienteId);
    if (!datos || !datos.activo) return res.status(404).json({ ok: false, error: 'cliente_inexistente' });
    if (!datos.whatsappPhoneNumberId) return res.status(409).json({ ok: false, error: 'sin_numero' });

    const minutos = await cliente.minutosDesdeCliente(clienteId, userId);
    if (minutos == null) return res.status(404).json({ ok: false, error: 'chat_inexistente' });
    if (minutos >= VENTANA_HORAS * 60) return res.status(409).json({ ok: false, error: 'fuera_de_ventana' });

    let waMediaId;
    let waMessageId;
    try {
      waMediaId = await meta.subirMedia(datos.whatsappPhoneNumberId, buffer, mime, nombre || `archivo.${mime.split('/')[1] || 'bin'}`);
      waMessageId = await meta.sendWhatsAppMedia(datos.whatsappPhoneNumberId, userId, regla.whatsapp, waMediaId, { caption, filename: nombre });
    } catch (err) {
      const codigo = err.response?.data?.error?.code;
      if (codigo === 131047) return res.status(409).json({ ok: false, error: 'fuera_de_ventana' });
      return res.status(502).json({ ok: false, error: 'whatsapp_error', detalle: err.response?.data?.error?.message || err.message });
    }

    await conversation.addAdjunto(clienteId, userId, 'assistant', 'whatsapp',
      { tipo, mime, nombre: nombre || null, caption, notaVoz: Boolean(b.notaVoz) && tipo === 'audio', waMediaId, buffer },
      { enviadoPor });
    console.log(`[portal] ${tipo} enviado a ${userId} (cliente ${clienteId}) por ${enviadoPor || 'desconocido'}`);
    logs.info('adjunto_manual_enviado', { clienteId, userId, usuario: enviadoPor, detalle: { tipo, mime, tamanio: buffer.length, nombre: nombre || null, caption: caption || null } });
    res.json({ ok: true, waMessageId });
  } catch (err) {
    console.error('[portal] Error enviando adjunto:', err.message);
    res.status(500).json({ ok: false, error: 'error_interno' });
  }
});

// POST /portal/formulario { clienteId, userId, flowId, nombre, mensaje, boton, enviadoPor }
// Formulario de WhatsApp (Flow publicado del Cliente) con un botón que lo abre.
// Como un mensaje escrito a mano: solo a chats que existen y dentro de las 24 h.
// Queda en el chat una nota, así el bot sabe que se lo mandaron.
router.post('/formulario', async (req, res) => {
  const clienteId = parseInt(req.body?.clienteId, 10);
  const userId = typeof req.body?.userId === 'string' ? req.body.userId : '';
  const flowId = String(req.body?.flowId || '');
  const nombre = typeof req.body?.nombre === 'string' ? req.body.nombre.trim().slice(0, 200) : '';
  const mensaje = typeof req.body?.mensaje === 'string' ? req.body.mensaje.trim() : '';
  const boton = typeof req.body?.boton === 'string' ? req.body.boton.trim().slice(0, 20) : '';
  const enviadoPor = typeof req.body?.enviadoPor === 'string' ? req.body.enviadoPor.slice(0, 255) : null;

  if (!clienteId || !userId || !/^\d{5,30}$/.test(flowId) || !mensaje || mensaje.length > 1024) {
    return res.status(400).json({ ok: false, error: 'datos_invalidos' });
  }

  try {
    const datos = await cliente.getDatosEnvio(clienteId);
    if (!datos || !datos.activo) return res.status(404).json({ ok: false, error: 'cliente_inexistente' });
    if (!datos.whatsappPhoneNumberId) return res.status(409).json({ ok: false, error: 'sin_numero' });

    const minutos = await cliente.minutosDesdeCliente(clienteId, userId);
    if (minutos == null) return res.status(404).json({ ok: false, error: 'chat_inexistente' });
    if (minutos >= VENTANA_HORAS * 60) return res.status(409).json({ ok: false, error: 'fuera_de_ventana' });

    try {
      await meta.sendWhatsAppFlow(datos.whatsappPhoneNumberId, userId, { flowId, cuerpo: mensaje, boton });
    } catch (err) {
      const e = err.response?.data?.error;
      if (e?.code === 131047) return res.status(409).json({ ok: false, error: 'fuera_de_ventana' });
      return res.status(502).json({ ok: false, error: 'formulario_error', detalle: e?.message || err.message });
    }

    await conversation.addMessage(clienteId, userId, 'assistant', `${mensaje}\n(Se envió el formulario «${nombre || 'Formulario'}» para completar)`, 'whatsapp', { enviadoPor });
    logs.info('formulario_enviado', { clienteId, userId, usuario: enviadoPor, detalle: { flowId, nombre } });
    res.json({ ok: true });
  } catch (err) {
    console.error('[portal] Error enviando formulario:', err.message);
    res.status(500).json({ ok: false, error: 'error_interno' });
  }
});

// POST /portal/plantilla { clienteId, userId, plantilla, idioma, parametros, texto, enviadoPor, nuevoChat }
// Avisos automáticos del Portal (pedido despachado, pago recibido…) fuera de la
// ventana de 24 h: van como plantilla aprobada por Meta. `texto` es cómo quedó
// el mensaje armado, para guardarlo en Mensajes y que se vea en el chat.
// nuevoChat = true: también a números que nunca le escribieron al negocio, ej. el
// link de un carrito abandonado de Shopify o el pasaje comprado en el sitio de
// ventas de AguirreSRL. Con cualquier llave: la de un Cliente solo sirve para su
// clienteId (sale de su propio número y solo con plantillas aprobadas por Meta).
router.post('/plantilla', async (req, res) => {
  const nuevoChat = req.body?.nuevoChat === true;
  if (nuevoChat && !/^\d{8,15}$/.test(String(req.body?.userId || ''))) {
    return res.status(400).json({ ok: false, error: 'datos_invalidos' });
  }
  const clienteId = parseInt(req.body?.clienteId, 10);
  const userId = typeof req.body?.userId === 'string' ? req.body.userId : '';
  const plantilla = typeof req.body?.plantilla === 'string' ? req.body.plantilla.trim() : '';
  const idioma = typeof req.body?.idioma === 'string' && req.body.idioma.trim() ? req.body.idioma.trim() : 'es_AR';
  const parametros = Array.isArray(req.body?.parametros) ? req.body.parametros.map(p => String(p ?? '').slice(0, 1000)) : [];
  const texto = typeof req.body?.texto === 'string' ? req.body.texto.trim().slice(0, MAX_LARGO) : '';
  const enviadoPor = typeof req.body?.enviadoPor === 'string' ? req.body.enviadoPor.slice(0, 255) : null;
  // Campaña (envío masivo, solo el Portal): sin una fila de Logs por cada envío.
  const campania = req.body?.campania === true && req.llave === 'portal';

  if (!clienteId || !userId || !/^[a-z0-9_]{1,512}$/.test(plantilla) || parametros.length > 10) {
    return res.status(400).json({ ok: false, error: 'datos_invalidos' });
  }

  try {
    const datos = await cliente.getDatosEnvio(clienteId);
    if (!datos || !datos.activo) return res.status(404).json({ ok: false, error: 'cliente_inexistente' });
    if (!datos.whatsappPhoneNumberId) return res.status(409).json({ ok: false, error: 'sin_numero' });

    // Igual que /enviar: solo a personas que ya le escribieron a este Cliente.
    if (!nuevoChat && (await cliente.minutosDesdeCliente(clienteId, userId)) == null) return res.status(404).json({ ok: false, error: 'chat_inexistente' });

    let waMessageId = null;
    try {
      waMessageId = await meta.sendWhatsAppTemplate(datos.whatsappPhoneNumberId, userId, plantilla, idioma, parametros, { silencioso: campania });
    } catch (err) {
      const detalle = err.response?.data?.error?.message || err.message;
      return res.status(502).json({ ok: false, error: 'plantilla_error', detalle });
    }

    await conversation.addMessage(clienteId, userId, 'assistant', texto || `[Plantilla ${plantilla}]`, 'whatsapp', { enviadoPor, sinAviso: campania });
    if (!campania) {
      console.log(`[portal] Plantilla ${plantilla} enviada a ${userId} (cliente ${clienteId})`);
      logs.info('plantilla_enviada', { clienteId, userId, usuario: enviadoPor, detalle: { plantilla, texto: texto.slice(0, 1000) } });
    }
    res.json({ ok: true, waMessageId });
  } catch (err) {
    console.error('[portal] Error enviando plantilla:', err.message);
    res.status(500).json({ ok: false, error: 'error_interno' });
  }
});

// POST /portal/email { clienteId, para, asunto, html, texto, remitente, responderA }
// Mails que arma el Portal (ej. recuperación de carritos abandonados). Sale del
// Gmail propio del Cliente (EmailConfig) o del de Ryu (GMAIL_USER) con el nombre del negocio. Solo el Portal.
router.post('/email', async (req, res) => {
  if (req.llave !== 'portal') return res.status(403).json({ ok: false, error: 'no_autorizado' });
  // Sin clienteId: mail de la plataforma (invitación, recuperar contraseña). Sale
  // siempre de la cuenta de Ryu (GMAIL_USER), nunca de la de un negocio.
  const clienteId = parseInt(req.body?.clienteId, 10) || null;
  const { para, asunto, html, texto, remitente, responderA, imagenes } = req.body || {};
  if (typeof para !== 'string' || typeof asunto !== 'string' || typeof html !== 'string' || html.length > 500000) {
    return res.status(400).json({ ok: false, error: 'datos_invalidos' });
  }
  const r = await email.enviarEmail({ clienteId, para, asunto, html, texto: typeof texto === 'string' ? texto : '', remitente, responderA, imagenes });
  if (!r.ok) {
    logs.warn('email_portal_error', { clienteId, detalle: { para, asunto, error: r.error, mensaje: r.detalle } });
    return res.status(r.error === 'email_sin_configurar' ? 503 : r.error === 'email_invalido' ? 400 : 502).json({ ok: false, error: r.error, detalle: r.detalle });
  }
  logs.info('email_portal_enviado', { clienteId, detalle: { para, asunto } });
  res.json({ ok: true });
});

// POST /portal/email/probar { usuario, password, remitente }
// El Cliente carga su Gmail en el Portal: se prueba entrando y mandándose un mail a
// sí mismo antes de guardarlo. La contraseña no se guarda ni se loguea acá. Solo el Portal.
router.post('/email/probar', async (req, res) => {
  if (req.llave !== 'portal') return res.status(403).json({ ok: false, error: 'no_autorizado' });
  const { usuario, password, remitente } = req.body || {};
  if (typeof usuario !== 'string' || typeof password !== 'string' || !password || password.length > 100) {
    return res.status(400).json({ ok: false, error: 'datos_invalidos' });
  }
  const r = await email.probarCuenta({ usuario, password, remitente });
  if (!r.ok) {
    logs.info('email_prueba_fallida', { detalle: { usuario: email.ocultar(usuario), error: r.error, mensaje: r.detalle } });
    return res.status(r.error === 'email_error' ? 502 : 400).json({ ok: false, error: r.error, detalle: r.detalle });
  }
  logs.info('email_prueba_ok', { detalle: { usuario: email.ocultar(usuario) } });
  res.json({ ok: true });
});

// POST /portal/email/olvidar { clienteId }: el Cliente cambió su mail en el Portal
// (que el próximo envío lea la configuración nueva, sin esperar el cache).
router.post('/email/olvidar', (req, res) => {
  if (req.llave !== 'portal') return res.status(403).json({ ok: false, error: 'no_autorizado' });
  email.olvidarConfig(parseInt(req.body?.clienteId, 10) || null);
  res.json({ ok: true });
});

module.exports = router;
