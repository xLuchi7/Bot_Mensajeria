const crypto = require('crypto');
const config = require('../config');
const conversation = require('../services/conversationService');
const claude = require('../services/claudeService');
const meta = require('../services/metaService');
const cliente = require('../services/clienteService');
const dedupe = require('../services/dedupeService');
const escalamientos = require('../services/escalamientoService');
const revision = require('../services/revisionService');
const logs = require('../services/logService');
const cola = require('../services/colaChatService');
const portalAviso = require('../services/portalAvisoService');
const horario = require('../services/horarioService');
const formularios = require('../services/formularioService');
const campanias = require('../services/campaniaService');
const menus = require('../services/menuService');
const pasajes = require('../services/pasajesService');
const saldo = require('../services/saldoService');
const stickers = require('../services/stickerService');
const cierres = require('../services/cierreService');

// Lo que va a Claude por mensaje: un texto gigante gasta tokens sin sumar nada.
const MAX_TEXTO_CLAUDE = 2000;
// El reclamo automático (PATRON_RECLAMO) se registra como mucho una vez cada 6 h por chat.
const RECLAMO_AUTO_CADA_MS = 6 * 60 * 60 * 1000;
const ultimoReclamoAuto = new Map(); // `${clienteId}:${userId}` -> ms
const ESPERA_DERIVACION_MS = 2500;
// Modo información (pasajes): tocó en el menú una opción de consulta (acción bot / texto / escribir: Horarios y precios, Paradas,
// Preguntame lo que sea...). Hasta que diga que quiere comprar (pasajes.quiereComprar), toque Comprar pasaje o pasen las horas de
// conversación nueva, el link de compra no sale y Claude contesta la información (claudeService / pasajesService).
const ACCIONES_INFORMACION = new Set(['bot', 'texto', 'escribir']);
const modoInformacion = new Map(); // `${clienteId}:${userId}` -> ms

// Red de seguridad: si el modelo no llama a la tool escalar_a_humano pero el
// mensaje suena a reclamo, lo registramos igual — perder un reclamo real cuesta
// más que un falso positivo ocasional. Se salta si Claude ya consultó
// buscar_pedidos_cliente en esta respuesta: si miró los pedidos reales y decidió
// no escalar, confiamos en esa decisión informada en vez de pisarla con el regex
// (frases como "no me llegó" también valen para una simple consulta de estado).
const PATRON_RECLAMO = /reclamo|reclam[oó]|devoluci[oó]n|se rompi[oó]|lleg[oó] roto|lleg[oó] da[ñn]ado|no recib[ií]|no me lleg[oó]|no lleg[oó] (el|mi) pedido|problema con (mi|el) (pedido|compra|producto)/i;

// Igual idea que arriba pero para pedidos: acá NO auto-creamos nada (adivinar mal
// qué compró alguien es peor que no detectarlo), solo dejamos un log visible para
// revisar a mano y afinar el prompt si pasa seguido.
const PATRON_PEDIDO_CONFIRMADO = /pedido.*(confirmad|cread|registrad|list[oa])|#\d+.*(pedido|total)/i;

// GET /webhook — Meta hub verification handshake
function igualesSeguro(a, b) {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function verify(req, res) {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = String(req.query['hub.challenge'] ?? '');

  // Sin META_VERIFY_TOKEN configurado no se verifica nada (antes undefined === undefined pasaba).
  if (!config.meta.verifyToken) {
    console.error('[verify] REJECTED: META_VERIFY_TOKEN no está configurado');
    return res.sendStatus(403);
  }
  const coincide = typeof token === 'string' && igualesSeguro(token, config.meta.verifyToken);
  console.log(`[verify] mode=${mode} token_match=${coincide}`);

  // El challenge de Meta es un número: se devuelve como texto plano (devolverlo
  // como HTML permitía inyectar código en el dominio del bot).
  if (mode === 'subscribe' && coincide && /^\d{1,64}$/.test(challenge)) {
    console.log('[verify] OK — webhook verified by Meta');
    return res.status(200).type('text/plain').send(challenge);
  }

  console.error('[verify] REJECTED: mode or verify_token mismatch');
  res.sendStatus(403);
}

// POST /webhook — incoming messages from Meta
async function handleMessage(req, res) {
  // Acknowledge immediately; Meta requires a 200 within 20 s
  res.sendStatus(200);

  const { object, entry } = req.body;

  if (!object || !Array.isArray(entry)) {
    console.warn('[webhook] Payload missing object or entry array');
    return;
  }

  console.log(`[webhook] Received event: object=${object} entries=${entry.length}`);

  for (const e of entry) {
    try {
      if (object === 'whatsapp_business_account') await processWhatsApp(e);
      else if (object === 'instagram') await processInstagram(e);
      else if (object === 'page') await processFacebook(e);
      else console.warn(`[webhook] Unknown object type: ${object}`);
    } catch (err) {
      console.error(`[webhook] Unhandled error processing ${object} entry:`, err.message);
    }
  }
}

// ── Platform handlers ────────────────────────────────────────────────────────

async function processWhatsApp(entry) {
  for (const change of entry.changes || []) {
    if (change.field === 'smb_message_echoes') {
      await procesarEcos(change.value || {});
      continue;
    }
    if (change.field === 'message_template_status_update' || change.field === 'flows') {
      await procesarAvisoMeta(entry.id, change.field, change.value || {});
      continue;
    }
    if (change.field !== 'messages') continue;

    const { metadata, messages = [], contacts = [], statuses = [] } = change.value || {};
    const phoneNumberId = metadata?.phone_number_id;
    const { clienteId, porTelefono } = await cliente.resolverCliente(phoneNumberId, metadata?.display_phone_number);

    if (!clienteId) {
      console.error(`[whatsapp] No hay Cliente registrado para el número ${metadata?.display_phone_number} — se ignoran sus mensajes`);
      continue;
    }

    // Estados de lo que mandamos (enviado / entregado / leído / falló): las campañas
    // los guardan de a lotes; en Logs solo quedan los que fallaron (los demás eran
    // la mayor parte de la tabla y no se miraban).
    for (const st of statuses) {
      campanias.registrarEstado(st);
      if (st.status !== 'failed') continue;
      logs.registrar('error', 'whatsapp_failed', {
        clienteId,
        userId: st.recipient_id,
        detalle: { waMessageId: st.id, estado: st.status, timestamp: st.timestamp, errores: st.errors, conversacion: st.conversation, precio: st.pricing },
      });
    }

    // Se encontró por el número visible (todavía no teníamos su phone_number_id):
    // se guarda para los próximos mensajes y para los envíos desde el Portal.
    if (messages.length && porTelefono) {
      await cliente.guardarPhoneNumberId(clienteId, phoneNumberId).catch(err =>
        console.error('[whatsapp] No se pudo guardar el phone_number_id:', err.message));
    }

    for (const msg of messages) {
      // Todo lo que se loguee mientras se procesa este mensaje (incluidos los
      // console.error de cualquier servicio) queda con su clienteId y userId.
      // Un error en un mensaje no corta los demás del mismo aviso.
      await logs.conContexto({ clienteId, userId: msg.from }, async () => {
        try {
          await procesarMensajeWhatsApp(clienteId, phoneNumberId, msg, contacts);
        } catch (err) {
          console.error(`[whatsapp] Error procesando el mensaje ${msg.id}:`, err?.stack || err?.message || err);
        }
      });
    }
  }
}

// Coexistencia (número usado a la vez en la app WhatsApp Business y en la API):
// lo que el negocio escribe desde el celular llega como "eco" (campo
// smb_message_echoes; hay que tenerlo suscripto en el webhook de la app de Meta).
// Se guarda en Mensajes como lo que manda una persona desde el Portal (role
// 'assistant' + enviadoPor), así se ve en el chat y el bot tiene el contexto, y si
// ese chat esperaba una persona pasa a "Atendido". El bot sigue pausado.
const ENVIADO_DESDE_CELULAR = 'Celular (WhatsApp Business)';

async function procesarEcos({ metadata, message_echoes: ecos = [] }) {
  if (!ecos.length) return;
  const { clienteId } = await cliente.resolverCliente(metadata?.phone_number_id, metadata?.display_phone_number);
  if (!clienteId) {
    console.error(`[whatsapp] Eco de un número sin Cliente registrado (${metadata?.display_phone_number}) — se ignora`);
    return;
  }

  for (const eco of ecos) {
    const userId = eco.to;
    if (!userId) continue;
    await logs.conContexto({ clienteId, userId }, async () => {
      if (await dedupe.yaFueProcesado(eco.id)) return;

      const texto = eco.type === 'text' ? eco.text?.body : null;
      logs.info('mensaje_desde_celular', { detalle: { waMessageId: eco.id, tipo: eco.type, texto, timestamp: eco.timestamp } });
      if (texto) {
        await conversation.addMessage(clienteId, userId, 'assistant', texto, 'whatsapp', { enviadoPor: ENVIADO_DESDE_CELULAR });
      } else if (config.adjuntos.activos && MEDIA_ENTRANTE[eco.type]) {
        await guardarMedia(clienteId, metadata?.phone_number_id, userId, eco, 'assistant', ENVIADO_DESDE_CELULAR);
      } else if (textoSinArchivo(eco)) {
        await conversation.addMessage(clienteId, userId, 'assistant', textoSinArchivo(eco), 'whatsapp', { enviadoPor: ENVIADO_DESDE_CELULAR });
      }
      await revision.atender(clienteId, userId, ENVIADO_DESDE_CELULAR);
    });
  }
}

// Avisos de Meta por WABA (entry.id): una plantilla o un formulario cambió de
// estado (aprobada, rechazada, pausada…). Hay que tener suscriptos los campos
// message_template_status_update y flows en el webhook de la app de Meta.
// Queda en Logs y la pantalla abierta del Portal se actualiza.
const ESTADOS_MALOS = new Set(['REJECTED', 'DISABLED', 'PAUSED', 'FLAGGED', 'BLOCKED', 'THROTTLED']);

async function procesarAvisoMeta(wabaId, campo, valor) {
  const clienteId = await cliente.clientePorWaba(wabaId).catch(err => {
    console.error('[whatsapp] No se pudo resolver el Cliente de la WABA:', err.message);
    return null;
  });
  if (!clienteId) {
    console.warn(`[whatsapp] Aviso ${campo} de una WABA sin Cliente (${wabaId}) — se ignora`);
    return;
  }
  if (campo === 'flows') {
    const estado = valor.new_status || valor.event || null;
    logs.registrar(ESTADOS_MALOS.has(estado) ? 'warn' : 'info', 'formulario_estado', {
      clienteId,
      detalle: { flowId: valor.flow_id ?? null, evento: valor.event ?? null, antes: valor.old_status ?? null, estado, mensaje: valor.message ?? null },
    });
    portalAviso.avisar(clienteId, 'formulario');
    return;
  }
  logs.registrar(ESTADOS_MALOS.has(valor.event) ? 'warn' : 'info', 'plantilla_estado', {
    clienteId,
    detalle: { nombre: valor.message_template_name ?? null, idioma: valor.message_template_language ?? null, estado: valor.event ?? null, motivo: valor.reason ?? null },
  });
  portalAviso.avisar(clienteId, 'plantilla');
}

// Lo que escribió (o tocó) la persona, como texto. null = tipo que el bot no lee
// (audio, foto, ubicación…). Formulario completado: { formulario } (se guarda aparte).
function entradaDe(msg) {
  if (msg.type === 'text') return msg.text?.body ? { texto: msg.text.body } : null;
  // Botón de respuesta rápida de una plantilla.
  if (msg.type === 'button') return msg.button?.text ? { texto: msg.button.text } : null;
  if (msg.type === 'interactive') {
    const i = msg.interactive || {};
    // opcionId: id de la opción (menú de bienvenida, menuService); el título queda como lo que escribió.
    if (i.type === 'button_reply' && i.button_reply?.title) return { texto: i.button_reply.title, opcionId: i.button_reply.id || null };
    if (i.type === 'list_reply' && i.list_reply?.title) return { texto: i.list_reply.title, opcionId: i.list_reply.id || null };
    if (i.type === 'nfm_reply' && i.nfm_reply) return { formulario: i.nfm_reply };
  }
  return null;
}

// ── Fotos, audios, videos, documentos, stickers, ubicaciones y contactos ────
// Se guardan en el chat (el Portal y AguirreSRL los muestran como en WhatsApp),
// pero el bot no los contesta (no los puede leer): igual que antes, los atiende una persona.
const MEDIA_ENTRANTE = { image: 'imagen', video: 'video', audio: 'audio', document: 'documento', sticker: 'sticker' };
const MAX_MEDIA_GUARDADO = 16 * 1024 * 1024; // más grande: queda el mensaje sin el archivo

function textoSinArchivo(msg) {
  if (msg.type === 'location' && msg.location) {
    const l = msg.location;
    const lugar = [l.name, l.address].filter(Boolean).join(' - ');
    return `[Ubicación] ${lugar ? `${lugar} ` : ''}https://maps.google.com/?q=${l.latitude},${l.longitude}`;
  }
  if (msg.type === 'contacts' && Array.isArray(msg.contacts)) {
    const lista = msg.contacts.map(c => [c.name?.formatted_name, c.phones?.[0]?.phone].filter(Boolean).join(' ')).filter(Boolean);
    return lista.length ? `[Contacto] ${lista.join(', ')}` : null;
  }
  return null;
}

// Guarda un archivo de WhatsApp (de la persona, o un eco del celular del negocio).
async function guardarMedia(clienteId, phoneNumberId, userId, msg, role, enviadoPor = null) {
  const m = msg[msg.type] || {};
  const tipo = MEDIA_ENTRANTE[msg.type];
  let bajado = { buffer: null, mime: m.mime_type, tamanio: null };
  if (m.id) {
    try {
      bajado = await meta.descargarMedia(phoneNumberId, m.id, MAX_MEDIA_GUARDADO);
    } catch (err) {
      logs.warn('media_no_descargada', { detalle: { waMessageId: msg.id, mediaId: m.id, mensaje: err.response?.data?.error?.message || err.message } });
    }
  }
  const mime = String(m.mime_type || bajado.mime || 'application/octet-stream').split(';')[0].trim();
  await conversation.addAdjunto(clienteId, userId, role, 'whatsapp', {
    tipo, mime, nombre: m.filename || null, caption: m.caption || null,
    notaVoz: tipo === 'audio' && Boolean(m.voice), waMediaId: m.id || null, buffer: bajado.buffer, tamanio: bajado.tamanio,
  }, { enviadoPor });
}

async function guardarSinResponder(clienteId, phoneNumberId, msg, nombrePerfil) {
  const userId = msg.from;
  if (await dedupe.yaFueProcesado(msg.id)) return;
  logs.info('mensaje_recibido', { detalle: { waMessageId: msg.id, tipo: msg.type, nombrePerfil, timestamp: msg.timestamp, phoneNumberId, sinRespuesta: true } });
  await cliente.botPuedeResponder(clienteId, userId); // crea su fila en Chats si es la primera vez
  if (nombrePerfil) {
    await cliente.guardarNombrePerfil(clienteId, userId, nombrePerfil).catch(err =>
      console.error('[whatsapp] No se pudo guardar el nombre de perfil:', err.message));
  }
  if (MEDIA_ENTRANTE[msg.type]) await guardarMedia(clienteId, phoneNumberId, userId, msg, 'user');
  else await conversation.addMessage(clienteId, userId, 'user', textoSinArchivo(msg), 'whatsapp');
}

async function procesarMensajeWhatsApp(clienteId, phoneNumberId, msg, contacts) {
  const userId = msg.from;
  const nombrePerfil = contacts.find(c => c.wa_id === userId)?.profile?.name;

  const entrada = entradaDe(msg);
  if (!entrada && ((config.adjuntos.activos && MEDIA_ENTRANTE[msg.type]) || textoSinArchivo(msg))) {
    console.log(`[whatsapp] ${msg.type} de ${userId}: se guarda sin respuesta del bot`);
    return guardarSinResponder(clienteId, phoneNumberId, msg, nombrePerfil);
  }
  if (!entrada) {
    console.log(`[whatsapp] Ignored non-text message type: ${msg.type}`);
    logs.info('mensaje_no_texto', { detalle: { waMessageId: msg.id, tipo: msg.type, nombrePerfil, contenido: msg[msg.type] ?? null } });
    return;
  }

  if (await dedupe.yaFueProcesado(msg.id)) {
    console.log(`[whatsapp] Mensaje duplicado ignorado: ${msg.id}`);
    logs.info('mensaje_duplicado', { detalle: { waMessageId: msg.id } });
    return;
  }

  let text = entrada.texto;
  if (entrada.formulario) {
    text = await formularios.registrarRespuesta(clienteId, userId, entrada.formulario, msg.id);
    logs.info('formulario_respondido', { detalle: { waMessageId: msg.id } });
    portalAviso.avisar(clienteId, 'formulario', userId);
  }
  if (!text) return;

  console.log(`[whatsapp] Message from ${userId}: "${text.slice(0, 60)}"`);
  logs.info('mensaje_recibido', { detalle: { waMessageId: msg.id, tipo: msg.type, texto: text, nombrePerfil, timestamp: msg.timestamp, phoneNumberId } });

  // Bot apagado (general o para este chat): guardamos el mensaje igual para
  // que el Cliente lo vea en el Portal, pero no llamamos a Claude ni respondemos.
  const estadoBot = await cliente.botPuedeResponder(clienteId, userId);

  // Nombre que la persona tiene en su perfil de WhatsApp (la API no da la foto
  // ni cómo la tiene agendada el negocio). botPuedeResponder ya creó la fila en Chats.
  if (nombrePerfil) {
    await cliente.guardarNombrePerfil(clienteId, userId, nombrePerfil).catch(err =>
      console.error('[whatsapp] No se pudo guardar el nombre de perfil:', err.message));
  }

  // El mensaje se guarda siempre al llegar (lo ve el portal), responda o no el bot.
  const mensajeId = await conversation.addMessage(clienteId, userId, 'user', text, 'whatsapp');

  // Campañas: "respondió" y la baja (BAJA / ALTA). La baja se confirma acá, sin pasar por el bot.
  const campania = await campanias.entrante(clienteId, userId, text);
  if (campania) {
    logs.info(campania.tipo === 'baja' ? 'contacto_baja' : 'contacto_alta', { detalle: { waMessageId: msg.id } });
    try {
      await meta.sendWhatsAppMessage(phoneNumberId, userId, campania.respuesta);
      await conversation.addMessage(clienteId, userId, 'assistant', campania.respuesta, 'whatsapp');
    } catch (err) {
      console.error('[whatsapp] No se pudo confirmar la baja/alta:', err.message);
    }
    return;
  }

  if (!estadoBot.puede) {
    console.log(`[whatsapp] Sin respuesta a ${userId}: ${estadoBot.motivo}`);
    logs.info('bot_no_responde', { detalle: { motivo: estadoBot.motivo, waMessageId: msg.id } });
    return;
  }

  // Fuera del horario de atención del Cliente: queda guardado y se responde a la hora de
  // apertura (horarioService levanta de Mensajes todo lo que quedó sin responder).
  if (!(await horario.estaAbierto(clienteId))) {
    console.log(`[whatsapp] Fuera de horario: ${userId} queda para la apertura`);
    logs.info('fuera_de_horario', { detalle: { waMessageId: msg.id } });
    return;
  }

  const clave = `${clienteId}:${userId}`;
  if (!cola.dentroDelLimite(clave)) {
    console.warn(`[whatsapp] ${userId} superó el límite de mensajes: no se responde (el mensaje quedó guardado).`);
    logs.warn('rate_limit', { detalle: { waMessageId: msg.id } });
    return;
  }

  // Se responde después de una pausa corta, juntando los mensajes seguidos (ver colaChatService).
  cola.agendar(clave, { id: mensajeId, texto: text, waMessageId: msg.id, opcionId: entrada.opcionId || null }, (lote, marcarLeido) =>
    logs.conContexto({ clienteId, userId }, () => responderLote(clienteId, phoneNumberId, userId, lote, marcarLeido)));
}

// A la hora de apertura (o al encender el bot): los mensajes que quedaron sin responder entran a la cola
// del chat como si recién llegaran (si en ese momento escribe algo nuevo, se junta todo).
function responderPendientes(clienteId, phoneNumberId, userId, items) {
  const clave = `${clienteId}:${userId}`;
  for (const item of items) {
    cola.agendar(clave, item, (lote, marcarLeido) =>
      logs.conContexto({ clienteId, userId }, () => responderLote(clienteId, phoneNumberId, userId, lote, marcarLeido)));
  }
}

// Menú de bienvenida (menuService.armarMenu): la lista (o botones); si Meta la rechaza, el respaldo; si tampoco, texto con las opciones.
async function enviarMenu(phoneNumberId, userId, armado) {
  for (const interactive of [armado.interactive, armado.respaldo].filter(Boolean)) {
    try {
      await meta.sendWhatsAppList(phoneNumberId, userId, interactive);
      return;
    } catch (err) {
      console.error(`[menu] Meta rechazó el menú (${interactive.type}) para ${userId}:`, err.message);
    }
  }
  await meta.sendWhatsAppMessage(phoneNumberId, userId, armado.textoPlano);
}

// Responde de una vez a los mensajes juntados de un chat.
async function responderLote(clienteId, phoneNumberId, userId, lote, marcarLeido) {
  // Pudieron apagar el bot (o atender el chat a mano) mientras se juntaban.
  const estadoBot = await cliente.botPuedeResponder(clienteId, userId);
  if (!estadoBot.puede) {
    logs.info('bot_no_responde', { detalle: { motivo: estadoBot.motivo, mensajes: lote.length } });
    return;
  }

  const text = lote.map(m => m.texto).join('\n');
  const ultimo = lote.findLast(m => m.waMessageId);
  const fueraDeHorario = lote.some(m => m.fueraDeHorario);
  const reactivado = lote.some(m => m.reactivado);
  const inicio = Date.now();
  // Una opción del menú se resuelve sola si es lo único que llegó (con más mensajes juntos responde Claude).
  const opcionId = lote.length === 1 ? lote[0].opcionId : null;
  const salida = {};
  const esPasajes = (await cliente.getNegocio(clienteId)).tipoNegocio === 'pasajes';
  const pendientes = lote.map(m => ({ id: m.id, texto: m.texto }));

  // Cierre ("gracias", "bien gracias", "chau", 👍), regla de TODOS los Clientes (cierreService): nunca pasa a una persona.
  // Si lo atendió el equipo (lo último se lo mandó una persona) o el bot se acaba de reactivar en el chat: no se responde nada.
  // Si lo último lo dijo el bot: pasajes manda el sticker "de nada"; si no, Claude una línea corta sin tools.
  // Un "dale/ok gracias" que contesta una pregunta no es cierre: sigue el camino normal.
  let soloCierre = false;
  const cierre = opcionId ? null : cierres.analizar(text);
  if (cierre?.cierre) {
    const anterior = await conversation.ultimoEnviado(clienteId, userId, pendientes).catch(err => {
      console.error(`[cierre] No se pudo leer lo último enviado a ${userId}:`, err.message);
      return null;
    });
    if (!(cierre.afirma && anterior?.pregunta)) {
      if (reactivado || anterior?.delEquipo) {
        marcarLeido?.();
        logs.info('cierre_sin_respuesta', { detalle: { motivo: reactivado ? 'bot reactivado en el chat' : 'lo atendió el equipo', mensaje: text.slice(0, 200) } });
        return;
      }
      if (esPasajes && cierre.agradece && await stickers.enviar(phoneNumberId, clienteId, userId, 'de-nada')) {
        marcarLeido?.();
        return;
      }
      soloCierre = true;
    }
  }

  // Los pendientes de la noche o de cuando el bot estaba apagado no tienen el id de WhatsApp (no se guarda en Mensajes).
  if (ultimo) await meta.sendTypingIndicator(phoneNumberId, ultimo.waMessageId);
  const respuesta = await buildReply(clienteId, 'whatsapp', userId, text, { marcarLeido, fueraDeHorario, reactivado, opcionId, salida, soloCierre, pendientes });
  if (respuesta === null) return;
  if (salida.menuAntes) await enviarMenu(phoneNumberId, userId, salida.menuAntes);
  if (respuesta.menu?.stickerSaludo) await stickers.enviar(phoneNumberId, clienteId, userId, 'hola');
  // Derivación de una venta (pasajes): el mensaje es siempre el mismo y sale al instante; se
  // espera un poco con el "escribiendo..." prendido para que no parezca automático.
  if (respuesta.derivacion) await new Promise(r => setTimeout(r, ESPERA_DERIVACION_MS));
  // Falló Claude: no se le manda nada al cliente, solo el aviso al negocio.
  if (!respuesta.text) {
    if (respuesta.revisionHumana) await revision.alertar(phoneNumberId, clienteId, userId, respuesta.revisionHumana, text);
    return;
  }
  await enviarFotos(phoneNumberId, userId, respuesta.fotos);
  if (respuesta.boton) {
    if (respuesta.textoAntes) await meta.sendWhatsAppMessage(phoneNumberId, userId, respuesta.textoAntes);
    await meta.sendWhatsAppCtaUrl(phoneNumberId, userId, respuesta.boton);
  }
  else if (respuesta.menu) {
    await enviarMenu(phoneNumberId, userId, respuesta.menu);
  }
  else {
    await meta.sendWhatsAppMessage(phoneNumberId, userId, respuesta.text);
  }
  // Perfil pasajes: el sticker va DEBAJO del mensaje (reserva hecha, revision humana o el que eligio Claude; stickerService)
  const sticker = esPasajes ? stickers.deRespuesta(respuesta) : null;
  if (sticker) await stickers.enviar(phoneNumberId, clienteId, userId, sticker);
  console.log(`[whatsapp] Reply sent to ${userId}`);
  // Resumen de toda la respuesta: lo que costó en total está acá en el detalle (el
  // costo por llamada, en las filas 'claude_llamada').
  logs.info('respuesta_enviada', {
    duracionMs: Date.now() - inicio,
    detalle: {
      texto: respuesta.text,
      mensajesJuntados: lote.length,
      fueraDeHorario,
      reactivado,
      fotos: respuesta.fotos.reduce((n, f) => n + f.urls.length, 0),
      modelo: respuesta.modelo ?? null,
      inputTokens: respuesta.inputTokens ?? 0,
      outputTokens: respuesta.outputTokens ?? 0,
      costoUsdTotal: respuesta.costoUsd ?? null,
      revisionHumana: respuesta.revisionHumana,
    },
  });

  // El cliente ya recibió "esperame que lo consulto": ahora el aviso al número de alertas.
  if (respuesta.revisionHumana) {
    await revision.alertar(phoneNumberId, clienteId, userId, respuesta.revisionHumana, text);
  }
}

async function processInstagram(entry) {
  // TODO: resolver ClienteId para Instagram (todavía no hay columna para mapear pageId -> Cliente)
  console.warn('[instagram] Soporte multi-cliente pendiente — se ignoran los mensajes por ahora');
}

async function processFacebook(entry) {
  // TODO: resolver ClienteId para Facebook (todavía no hay columna para mapear pageId -> Cliente)
  console.warn('[facebook] Soporte multi-cliente pendiente — se ignoran los mensajes por ahora');
}

// ── Shared core ──────────────────────────────────────────────────────────────

// Claude tarda unos segundos: si en ese rato apagaron el bot desde el Portal, la
// respuesta (o el mensaje de error) se descarta en vez de mandarse.
async function seApagoMientrasTanto(clienteId, userId) {
  const estadoBot = await cliente.botPuedeResponder(clienteId, userId);
  if (estadoBot.puede) return false;
  console.log(`[claude] Respuesta descartada para ${userId}: ${estadoBot.motivo} mientras se generaba`);
  return true;
}

// De a una y en orden (si se mandan en paralelo WhatsApp las puede mezclar). Si
// una falla (ej. URL caída) se sigue con las demás y con el texto igual.
async function enviarFotos(phoneNumberId, userId, fotos = []) {
  for (const { nombre, epigrafe, urls } of fotos) {
    for (const [i, url] of urls.entries()) {
      try {
        await meta.sendWhatsAppImage(phoneNumberId, userId, url, i === 0 ? (epigrafe || nombre) : undefined);
      } catch (err) {
        console.error(`[whatsapp] No se pudo mandar una foto de "${nombre}" a ${userId}:`, err.message);
      }
    }
  }
}

// Nota que queda en el historial (y se ve en el Portal) para que Claude sepa
// qué fotos ya mandó y no las repita.
function notaFotos(fotos) {
  return fotos.map(f => `(Se ${f.urls.length === 1 ? 'envió 1 foto' : `enviaron ${f.urls.length} fotos`} de «${f.nombre}»)`).join('\n');
}

// Mensajes muy largos del cliente: a Claude le llega el principio (en la base y
// en el portal queda completo).
function recortarHistorial(history) {
  return history.map(m => (m.role === 'user' && typeof m.content === 'string' && m.content.length > MAX_TEXTO_CLAUDE
    ? { ...m, content: `${m.content.slice(0, MAX_TEXTO_CLAUDE)}… (mensaje recortado)` }
    : m));
}

// Pasajes: después de la Reserva Bot el chat lo sigue la persona que asignó el sistema
// externo (Derivación de Ventas). Se pausa el bot SIN marcar revisión humana; el sistema
// lo reactiva al vender o liberar la reserva. Nunca tira error: el mensaje sale igual.
async function derivarVenta(clienteId, userId, derivacion) {
  try {
    await cliente.pausarChat(clienteId, userId, `Bot (venta derivada a ${derivacion.asignadaA || 'sin asignar'}, Reserva Bot N° ${derivacion.idReserva})`);
    portalAviso.avisar(clienteId, 'chat', userId);
  } catch (err) {
    console.error(`[pasajes] No se pudo pausar el chat ${userId} después de la reserva:`, err.message);
  }
}

// Opción del menú de bienvenida. null = la contesta Claude (acción 'bot', o compra / mi pasaje que no salieron).
async function responderOpcionMenu(clienteId, platform, userId, negocio, opcion, text) {
  logs.info('menu_opcion', { detalle: { id: opcion.id, accion: opcion.accion } });

  // Botón de la lista completa: la lista, que se abre con un toque.
  if (opcion.accion === 'lista') {
    const armado = menus.armarListaCompleta(opcion.menu);
    await conversation.addMessage(clienteId, userId, 'assistant', armado.nota, platform);
    return { text: armado.cuerpo, fotos: [], revisionHumana: null, menu: armado };
  }

  // Deja escribir: no se le responde nada (lo que escriba después lo contesta Claude). Queda una nota para Claude y el portal.
  if (opcion.accion === 'escribir') {
    await conversation.addMessage(clienteId, userId, 'assistant', `(Eligió «${opcion.titulo}» en el menú: se espera que escriba su consulta)`, platform);
    return { text: '', fotos: [], revisionHumana: null };
  }

  if (opcion.accion === 'humano') {
    const datos = { tipo: opcion.tipo, motivo: `Eligió «${opcion.titulo}» en el menú` };
    const mensaje = opcion.respuesta || revision.MENSAJE_ESPERA;
    await revision.activar(clienteId, userId, datos, text);
    await conversation.addMessage(clienteId, userId, 'assistant', mensaje, platform);
    return { text: mensaje, fotos: [], revisionHumana: datos };
  }

  if (opcion.accion === 'texto' && opcion.respuesta) {
    await conversation.addMessage(clienteId, userId, 'assistant', opcion.respuesta, platform);
    return { text: opcion.respuesta, fotos: [], revisionHumana: null };
  }

  const toolsOpcion = { compra: 'enviar_link_compra', mi_pasaje: 'ver_mis_pasajes', confirmar_fecha: 'enviar_link_confirmar_fecha' };
  if (toolsOpcion[opcion.accion] && negocio.tipoNegocio === 'pasajes') {
    const turno = {};
    await pasajes.ejecutar(negocio, clienteId, userId, { name: toolsOpcion[opcion.accion], input: {} }, turno);
    if (turno.boton) {
      const para = { compra: 'para comprar el pasaje online', confirmar_fecha: 'para confirmar la fecha del pasaje' }[turno.boton.tipo] || 'para ver el pasaje';
      await conversation.addMessage(clienteId, userId, 'assistant', `${turno.boton.cuerpo}
(Se envió el botón ${para}: ${turno.boton.url})`, platform);
      return { text: turno.boton.cuerpo, fotos: [], revisionHumana: null, boton: turno.boton };
    }
  }

  return null;
}

// Opción del menú: una de consulta prende el modo información, Comprar pasaje lo apaga.
function anotarModoInformacion(clienteId, userId, opcion) {
  const clave = `${clienteId}:${userId}`;
  if (ACCIONES_INFORMACION.has(opcion.accion)) {
    modoInformacion.delete(clave);
    modoInformacion.set(clave, Date.now());
    if (modoInformacion.size > 5000) modoInformacion.delete(modoInformacion.keys().next().value);
  } else if (opcion.accion === 'compra') {
    modoInformacion.delete(clave);
  }
}

// ¿Sigue en modo información? Se apaga si ya pasaron las horas de conversación nueva o si este mensaje pide comprar
// (o acepta el link que el bot le ofreció en ultimoDelBot).
function enModoInformacion(clienteId, userId, text, ultimoDelBot) {
  const clave = `${clienteId}:${userId}`;
  const desde = modoInformacion.get(clave);
  if (!desde) return false;
  if (Date.now() - desde > config.conversation.horasConversacionNueva * 60 * 60 * 1000 || pasajes.quiereComprar(text, ultimoDelBot)) {
    modoInformacion.delete(clave);
    return false;
  }
  return true;
}

function reclamoAutoPermitido(clienteId, userId) {
  const clave = `${clienteId}:${userId}`;
  const ultimo = ultimoReclamoAuto.get(clave) || 0;
  if (Date.now() - ultimo < RECLAMO_AUTO_CADA_MS) return false;
  ultimoReclamoAuto.set(clave, Date.now());
  if (ultimoReclamoAuto.size > 5000) ultimoReclamoAuto.delete(ultimoReclamoAuto.keys().next().value);
  return true;
}

// Devuelve { text, fotos, revisionHumana } a enviar, o null si el bot se apagó mientras se generaba.
// El mensaje del cliente ya está guardado (procesarMensajeWhatsApp). `text` son
// los mensajes juntados, para las detecciones; Claude los ve en el historial.
// salida.menuAntes: el menú de bienvenida que hay que mandar antes de la respuesta de Claude (cuandoMenu 'antes').
// soloCierre: el cliente solo agradeció o se despidió (responderLote): sin menú y Claude sin tools.
async function buildReply(clienteId, platform, userId, text, { marcarLeido, fueraDeHorario = false, reactivado = false, pendientes = [], opcionId = null, salida = null, soloCierre = false } = {}) {
  const negocio = await cliente.getNegocio(clienteId);
  const esPasajes = negocio.tipoNegocio === 'pasajes';

  // Tocó una opción del menú de bienvenida: las que no necesitan a Claude se resuelven acá (ver menuService).
  const opcion = opcionId ? await menus.opcionElegida(clienteId, opcionId) : null;
  if (opcion && esPasajes) anotarModoInformacion(clienteId, userId, opcion);
  if (opcion) {
    const respuestaOpcion = await responderOpcionMenu(clienteId, platform, userId, negocio, opcion, text);
    if (respuestaOpcion) {
      marcarLeido?.();
      return respuestaOpcion;
    }
  }

  // Pide una persona o está insultando (y en pasajes, cualquier reclamo): sin pasar por
  // Claude, se pausa el chat y se le pide que espere (ver revisionService).
  const detectado = revision.detectar(text, { pasajes: esPasajes });
  if (detectado) {
    await revision.activar(clienteId, userId, detectado, text);
    await conversation.addMessage(clienteId, userId, 'assistant', revision.MENSAJE_ESPERA, platform);
    return { text: revision.MENSAJE_ESPERA, fotos: [], revisionHumana: detectado };
  }

  try {
    let historial = await conversation.getHistory(clienteId, userId, { pendientes });
    // Menú de bienvenida (menuService.cuandoMenu): 'solo' = en vez de Claude; 'antes' = conversación nueva con una pregunta:
    // sale el menú y Claude contesta después (con la nota del menú en el historial, no vuelve a saludar).
    if (!opcion && !soloCierre) {
      const horas = historial.horasDesdeAnterior;
      const conversacionNueva = horas === null || (typeof horas === 'number' && horas >= config.conversation.horasConversacionNueva);
      const cuando = menus.cuandoMenu(text, { conversacionNueva });
      const menu = cuando ? await menus.getMenu(clienteId) : null;
      if (menu) {
        const armado = menus.armarMenu(menu);
        // Solo saludó: el sticker de hola va antes del menú (perfil pasajes)
        armado.stickerSaludo = esPasajes && cuando === 'solo' && (menus.esSaludo(text) || menus.esSaludoCorto(text));
        await conversation.addMessage(clienteId, userId, 'assistant', armado.nota, platform);
        logs.info('menu_enviado', { detalle: { opciones: menu.opciones.length, cuando } });
        if (cuando === 'solo') {
          marcarLeido?.();
          return { text: armado.cuerpo, fotos: [], revisionHumana: null, menu: armado };
        }
        if (salida) salida.menuAntes = armado;
        historial = await conversation.getHistory(clienteId, userId, { pendientes });
      }
    }

    // Saldo de IA (Portal › Saldo de IA): con el cobro activo y más de 24 h en negativo no se llama a
    // Claude; el chat pasa a Atención Humana como cuando falla el bot.
    if (!await saldo.puedeResponder(clienteId)) {
      logs.warn('saldo_sin_respuesta', { clienteId, userId });
      const datos = { tipo: 'error_bot', motivo: 'Se terminó el saldo de IA (más de 24 h en negativo): recargalo en Saldo de IA para que el asistente vuelva a responder' };
      await revision.activar(clienteId, userId, datos, text);
      return { text: null, fotos: [], revisionHumana: datos };
    }

    const history = recortarHistorial(historial);
    marcarLeido?.();
    console.log(`[claude] Calling API for ${platform} user ${userId} (history: ${history.length} msgs)`);
    const ultimoDelBot = [...historial].reverse().find(m => m.role === 'assistant' && typeof m.content === 'string')?.content || '';
    const modoInfo = esPasajes && !opcion && enModoInformacion(clienteId, userId, text, ultimoDelBot);
    if (modoInfo) logs.info('modo_informacion', { detalle: { mensaje: text.slice(0, 200) } });
    const { text: reply, textoAntes, fotos, inputTokens, outputTokens, costoUsd, uso, escalado, pedidoCreado, consultoPedidos, revisionHumana, derivacion, boton, sticker, sinRespuesta } = await claude.generateResponse(clienteId, userId, history, { fueraDeHorario, reactivado, soloCierre, horasDesdeAnterior: historial.horasDesdeAnterior, opcionMenu: opcion?.accion === 'bot' ? opcion : null, modoInformacion: modoInfo });
    // Lo que costó ya se gastó en Anthropic: se descuenta aunque después no se mande.
    saldo.consumir(clienteId, costoUsd, { origen: 'WhatsApp', uso, referencia: userId });
    // Claude decidió no responder (reglasGenerales: cierre después de que atendió el equipo). Solo se acepta si el cliente
    // no preguntó nada y el chat lo venía atendiendo una persona; si no, sale el texto de respuesta vacía.
    if (sinRespuesta) {
      const anterior = text.includes('?') ? null : reactivado ? { delEquipo: true } : await conversation.ultimoEnviado(clienteId, userId, pendientes).catch(() => null);
      if (anterior?.delEquipo) {
        logs.info('cierre_sin_respuesta', { detalle: { motivo: 'lo decidió Claude', mensaje: text.slice(0, 200) } });
        return null;
      }
      logs.warn('sin_respuesta_rechazado', { detalle: { mensaje: text.slice(0, 200) } });
    }
    // La reserva ya está hecha en el sistema externo: aunque hayan apagado el bot mientras tanto,
    // el cliente tiene que enterarse de que tiene el lugar guardado.
    if (!derivacion && await seApagoMientrasTanto(clienteId, userId)) return null;
    if (revisionHumana) await revision.activar(clienteId, userId, revisionHumana, text);
    if (derivacion) await derivarVenta(clienteId, userId, derivacion);
    if (fotos.length) {
      await conversation.addMessage(clienteId, userId, 'assistant', notaFotos(fotos), platform);
    }
    // El botón queda en el historial con una nota (y el link), para que Claude sepa que ya lo mandó.
    // Lo que escribió antes del botón sale como un mensaje aparte (textoAntes) y queda en el historial.
    if (boton && textoAntes) await conversation.addMessage(clienteId, userId, 'assistant', textoAntes, platform);
    await conversation.addMessage(clienteId, userId, 'assistant', boton ? `${reply}
(Se envió el botón ${boton.tipo === 'compra' ? 'para comprar el pasaje online' : 'para ver el pasaje'}: ${boton.url})` : reply, platform, {
      inputTokens,
      outputTokens,
      modelo: uso?.modelo || config.anthropic.model,
    });
    console.log(`[claude] Response for ${userId}: "${reply.slice(0, 80)}" (tokens in=${inputTokens} out=${outputTokens})`);

    // Pasajes no usa Escalamientos: sus reclamos ya pasaron a revisión humana (regex de arriba o la tool).
    if (!esPasajes && !escalado && !consultoPedidos && !revisionHumana && PATRON_RECLAMO.test(text) && reclamoAutoPermitido(clienteId, userId)) {
      console.warn(`[escalamiento] Fallback disparado — Claude no llamó la tool pero el mensaje parece un reclamo: "${text.slice(0, 80)}"`);
      await escalamientos.registrarEscalamiento(clienteId, userId, `[Auto-detectado] "${text.slice(0, 200)}"`);
      logs.warn('escalamiento_auto', { detalle: { mensaje: text } });
    }

    if (!pedidoCreado && PATRON_PEDIDO_CONFIRMADO.test(reply)) {
      console.warn(`[pedido] Posible pedido "fantasma" — la respuesta suena a confirmación pero no se llamó crear_pedido: "${reply.slice(0, 80)}"`);
    }

    return { text: reply, textoAntes: boton ? textoAntes : '', fotos, revisionHumana, derivacion, boton, sticker, modelo: uso?.modelo || config.anthropic.model, inputTokens, outputTokens, costoUsd };
  } catch (err) {
    // Antes acá se borraba todo el historial del número (DELETE en Mensajes) para
    // "resetear" la conversación, pero Mensajes es también el historial que ve el
    // Portal y se perdía el chat entero. Ya no hace falta: getHistory() deja afuera
    // los mensajes de error y arma un historial válido aunque haya filas raras.
    // Al cliente NUNCA se le manda un mensaje de error: no sale nada, el chat pasa a
    // Atención Humana (bot pausado) y se avisa al número de alertas para que lo
    // responda una persona.
    console.error(`[claude] API error for ${userId}:`, err.message);
    logs.error('claude_error', { clienteId, userId, detalle: err.message });
    if (await seApagoMientrasTanto(clienteId, userId)) return null;
    const datos = { tipo: 'error_bot', motivo: String(err.message || 'Error al generar la respuesta').slice(0, 300) };
    await revision.activar(clienteId, userId, datos, text);
    return { text: null, fotos: [], revisionHumana: datos };
  }
}

module.exports = { verify, handleMessage, responderPendientes };
