// Horario de atención del bot por Cliente (Clientes.horarioBotTramos "08:00-13:00,16:00-21:00", hasta 5
// tramos; sin esa columna, horarioBotDesde / horarioBotHasta; hora de Argentina; NULL = responde las 24 hs).
// Cada apertura (inicio de un tramo) barre lo que llegó desde el cierre anterior. Fuera de horario el mensaje se guarda igual (lo
// ve el portal) pero no se responde. A la hora de apertura se buscan en la base los chats
// que quedaron con mensajes sin responder desde el cierre y se responden con la cola normal
// (colaChatService), así Claude lee todo el historial y contesta una sola vez a todo junto.
//
// La "cola" nocturna es la propia tabla Mensajes: no se pierde con un deploy o un reinicio.
// Si el bot arranca con el negocio abierto, revisa el cierre anterior apenas levanta.
// También responde lo pendiente cuando encienden el bot (general o en un chat): ver revisarReactivaciones.

const { ejecutar, sql } = require('./db');

const OFFSET_ARGENTINA_MS = -3 * 60 * 60 * 1000; // UTC-3 fijo (Argentina no tiene horario de verano)
const DIA_MIN = 24 * 60;
const CACHE_MS = 30 * 1000;
const REVISAR_CADA_MS = 30 * 1000;

let cache = { hasta: 0, horarios: new Map() }; // clienteId -> { abiertos, phoneNumberId }
let sinProcedure = false;

// Tramos "HH:MM-HH:MM,..." -> [[desdeMin, hastaMin], ...] (los inválidos o vacíos se ignoran).
function leerTramos(texto) {
  const min = hm => {
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hm);
    return m ? Number(m[1]) * 60 + Number(m[2]) : null;
  };
  return String(texto || '').split(',').map(t => t.trim().split('-').map(min))
    .filter(([d, h]) => d != null && h != null && d !== h);
}

// Minutos del día en que el bot responde (Uint8Array de 1440). Un tramo con desde > hasta cruza la medianoche.
// null si no hay tramos o si cubren el día entero (= 24 hs, sin horario).
function minutosAbiertos(tramos) {
  if (!tramos.length) return null;
  const abiertos = new Uint8Array(DIA_MIN);
  for (const [desde, hasta] of tramos) {
    for (let m = desde; m !== hasta; m = (m + 1) % DIA_MIN) abiertos[m] = 1;
  }
  return abiertos.every(Boolean) ? null : abiertos;
}

async function horarios() {
  if (sinProcedure || cache.hasta > Date.now()) return cache.horarios;
  try {
    const r = await ejecutar('dbo.usp_Bot_ClientesHorario', {});
    const mapa = new Map();
    for (const f of r.recordset) {
      const tramos = f.tramos ? leerTramos(f.tramos)
        : (f.desdeMin == null || f.hastaMin == null || f.desdeMin === f.hastaMin ? [] : [[f.desdeMin, f.hastaMin]]);
      const abiertos = minutosAbiertos(tramos);
      if (!abiertos) continue;
      mapa.set(f.id, { abiertos, phoneNumberId: f.whatsappPhoneNumberId || null });
    }
    cache = { hasta: Date.now() + CACHE_MS, horarios: mapa };
  } catch (err) {
    // Todavía no se corrió el SQL: el bot sigue respondiendo las 24 hs, como antes.
    if (/Could not find stored procedure/i.test(err.message)) {
      sinProcedure = true;
      console.warn('[horario] Falta dbo.usp_Bot_ClientesHorario: el bot responde las 24 hs.');
    } else {
      console.error('[horario] No se pudieron leer los horarios:', err.message);
    }
  }
  return cache.horarios;
}

// Estado del horario en un momento dado.
// { abierto, aperturaMs: cuándo abrió el tramo en curso, cierreMs: cuándo cerró el tramo anterior }
// (aperturaMs / cierreMs solo con el bot abierto).
function estado({ abiertos }, ahoraMs = Date.now()) {
  const local = ahoraMs + OFFSET_ARGENTINA_MS;
  const minuto = Math.floor(local / 60000) % DIA_MIN;
  const en = m => abiertos[((m % DIA_MIN) + DIA_MIN) % DIA_MIN] === 1;
  if (!en(minuto)) return { abierto: false };
  let desdeApertura = 0; // minutos abiertos seguidos antes del actual
  while (desdeApertura < DIA_MIN && en(minuto - desdeApertura - 1)) desdeApertura++;
  let cerrado = 0; // cuánto duró el cierre antes de esta apertura
  while (cerrado < DIA_MIN && !en(minuto - desdeApertura - 1 - cerrado)) cerrado++;
  const aperturaMs = ahoraMs - (local % 60000) - desdeApertura * 60000;
  return { abierto: true, aperturaMs, cierreMs: aperturaMs - cerrado * 60000 };
}

// true si el bot le puede responder ahora a este Cliente. Ante cualquier duda, responde.
async function estaAbierto(clienteId) {
  const h = (await horarios()).get(clienteId);
  return !h || estado(h).abierto;
}

// ── Barrido a la hora de apertura ──
const barridos = new Map(); // clienteId -> aperturaMs ya barrida
let corriendo = false;

async function revisar(responder) {
  if (corriendo) return;
  corriendo = true;
  try {
    const mapa = await horarios();
    for (const [clienteId, h] of mapa) {
      const { abierto, aperturaMs, cierreMs } = estado(h);
      if (!abierto || barridos.get(clienteId) === aperturaMs) continue;
      if (!h.phoneNumberId) { barridos.set(clienteId, aperturaMs); continue; }
      try {
        await barrer(clienteId, h.phoneNumberId, cierreMs, responder);
        barridos.set(clienteId, aperturaMs);
      } catch (err) {
        // No se marca: se reintenta en la próxima vuelta.
        console.error(`[horario] No se pudieron levantar los mensajes pendientes del cliente ${clienteId}:`, err.message);
      }
    }
    for (const id of barridos.keys()) if (!mapa.has(id)) barridos.delete(id);
  } finally {
    corriendo = false;
  }
}

async function barrer(clienteId, phoneNumberId, cierreMs, responder) {
  const segundos = Math.max(0, Math.ceil((Date.now() - cierreMs) / 1000));
  const r = await ejecutar('dbo.usp_Bot_PendientesFueraDeHorario', {
    clienteId: [sql.Int, clienteId],
    segundosDesdeCierre: [sql.Int, segundos],
  });
  const porChat = new Map();
  for (const f of r.recordset) {
    if (!porChat.has(f.userId)) porChat.set(f.userId, []);
    porChat.get(f.userId).push({ id: f.id, texto: f.content, waMessageId: null, fueraDeHorario: true });
  }
  if (porChat.size) console.log(`[horario] Cliente ${clienteId}: respondiendo ${porChat.size} chat(s) que escribieron fuera de horario`);
  for (const [userId, items] of porChat) responder(clienteId, phoneNumberId, userId, items);
}


// ── Bot encendido: responder lo que quedó pendiente ──
// Cuando encienden el bot (interruptor general del Cliente, desde el Portal o el ERP) o lo reactivan en un chat
// (Chats.botActualizadoEn), el bot lee la conversación y responde SOLO lo último que escribió el cliente: la ráfaga de
// mensajes seguidos del final (como mucho RAFAGA_MS entre uno y otro). Lo anterior sin responder le llega a Claude como
// contexto (conversationService). Con el negocio cerrado no responde: queda para la apertura (no avanza el "desde").
// El encendido general se detecta en memoria (estado anterior vs actual): al arrancar el proceso no se barre nada.
const RAFAGA_MS = 30 * 60 * 1000;
const SOLAPE_MS = 60 * 1000; // margen entre el reloj de la base y el del proceso (un chat que ya se respondió no vuelve: lo filtra el SP)
const estadoGeneral = new Map(); // clienteId -> botActivo visto la vuelta anterior
const desdeChats = new Map(); // clienteId -> Date desde la que se buscan chats reactivados
const encendidoPendiente = new Set(); // clientes que encendieron el bot y todavía no se barrieron
let sinProcedureReactivacion = false;
let revisandoReactivaciones = false;

async function revisarReactivaciones(responder) {
  if (sinProcedureReactivacion || revisandoReactivaciones) return;
  revisandoReactivaciones = true;
  try {
    await barrerReactivaciones(responder);
  } finally {
    revisandoReactivaciones = false;
  }
}

async function barrerReactivaciones(responder) {
  let filas;
  try {
    filas = (await ejecutar('dbo.usp_Bot_ClientesEstadoBot', {})).recordset;
  } catch (err) {
    if (/Could not find stored procedure/i.test(err.message)) {
      sinProcedureReactivacion = true;
      console.warn('[horario] Falta dbo.usp_Bot_ClientesEstadoBot: al encender el bot no se responden los pendientes.');
    } else {
      console.error('[horario] No se pudo leer el estado del bot:', err.message);
    }
    return;
  }

  const mapa = await horarios();
  for (const f of filas) {
    const clienteId = f.id;
    const activo = Boolean(f.botActivo);
    const ahora = new Date(Date.now() - SOLAPE_MS);
    const antes = estadoGeneral.get(clienteId);
    estadoGeneral.set(clienteId, activo);
    if (!desdeChats.has(clienteId)) desdeChats.set(clienteId, ahora);
    if (antes === false && activo) encendidoPendiente.add(clienteId);
    // Apagado (o sin número para mandar): lo que pase mientras tanto lo cubre el próximo encendido general.
    if (!activo || !f.whatsappPhoneNumberId) {
      encendidoPendiente.delete(clienteId);
      desdeChats.set(clienteId, ahora);
      continue;
    }
    const h = mapa.get(clienteId);
    if (h && !estado(h).abierto) continue;

    const todos = encendidoPendiente.has(clienteId);
    // usp_Bot_ClientesEstadoBot trae cuándo se reactivó el último chat del Cliente
    // (fase 4): si nada cambió desde la vuelta anterior no se consulta nada más
    // (antes era una consulta por Cliente cada 30 s). Sin esa columna, como antes.
    if (!todos && 'ultimoChatActivado' in f && (!f.ultimoChatActivado || new Date(f.ultimoChatActivado) < desdeChats.get(clienteId))) {
      desdeChats.set(clienteId, ahora);
      continue;
    }
    try {
      const r = await ejecutar('dbo.usp_Bot_PendientesReactivados', {
        clienteId: [sql.Int, clienteId],
        todos: [sql.Bit, todos],
        desde: [sql.DateTime2, desdeChats.get(clienteId)],
      });
      desdeChats.set(clienteId, ahora);
      encendidoPendiente.delete(clienteId);
      const porChat = new Map();
      for (const m of r.recordset) {
        if (!porChat.has(m.userId)) porChat.set(m.userId, []);
        porChat.get(m.userId).push(m);
      }
      if (porChat.size) console.log(`[horario] Cliente ${clienteId}: bot ${todos ? 'encendido' : 'reactivado en chats'}, respondiendo ${porChat.size} chat(s) con mensajes pendientes`);
      for (const [userId, mensajes] of porChat) {
        responder(clienteId, f.whatsappPhoneNumberId, userId, ultimaRafaga(mensajes).map(m => ({ id: m.id, texto: m.content, waMessageId: null, reactivado: true })));
      }
    } catch (err) {
      // No se avanza: se reintenta en la próxima vuelta.
      console.error(`[horario] No se pudieron levantar los pendientes del bot encendido (cliente ${clienteId}):`, err.message);
    }
  }
}

// Los últimos mensajes seguidos (ordenados por id): desde el último hacia atrás mientras no haya un hueco de más de RAFAGA_MS.
function ultimaRafaga(mensajes) {
  let inicio = mensajes.length - 1;
  while (inicio > 0) {
    const hueco = new Date(mensajes[inicio].createdAt).getTime() - new Date(mensajes[inicio - 1].createdAt).getTime();
    if (!(hueco <= RAFAGA_MS)) break;
    inicio--;
  }
  return mensajes.slice(Math.max(0, inicio));
}

// Al arrancar (deploy o reinicio): lo que llegó y quedó sin responder porque la cola
// vive en memoria. Solo mensajes de los últimos RETOMAR_MINUTOS, con el bot activo
// (Cliente y chat), sin revisión humana y dentro del horario. Se espera un rato al
// arrancar y se dejan afuera los de los últimos segundos: los está respondiendo la
// cola nueva (y el proceso viejo ya terminó).
const RETOMAR_MINUTOS = 15;
const RETOMAR_ESPERA_MS = 45 * 1000;
const RETOMAR_MARGEN_MS = 30 * 1000;
async function retomarAlArrancar(responder) {
  let filas;
  try {
    filas = (await ejecutar('dbo.usp_Bot_PendientesAlArrancar', { minutos: [sql.Int, RETOMAR_MINUTOS] })).recordset;
  } catch (err) {
    if (!/Could not find stored procedure/i.test(err.message)) console.error('[horario] No se pudieron retomar los mensajes pendientes al arrancar:', err.message);
    return;
  }
  const limite = Date.now() - RETOMAR_MARGEN_MS;
  const porChat = new Map(); // `${clienteId}:${userId}` -> { clienteId, userId, phoneNumberId, mensajes }
  for (const f of filas) {
    const clave = `${f.clienteId}:${f.userId}`;
    if (!porChat.has(clave)) porChat.set(clave, { clienteId: f.clienteId, userId: f.userId, phoneNumberId: f.whatsappPhoneNumberId, mensajes: [] });
    porChat.get(clave).mensajes.push(f);
  }
  let retomados = 0;
  for (const c of porChat.values()) {
    // El último mensaje del chat es muy reciente: lo maneja la cola de este proceso.
    if (new Date(c.mensajes.at(-1).createdAt).getTime() > limite) continue;
    if (!(await estaAbierto(c.clienteId))) continue;
    responder(c.clienteId, c.phoneNumberId, c.userId, c.mensajes.map(m => ({ id: m.id, texto: m.content, waMessageId: null })));
    retomados++;
  }
  if (retomados) console.log(`[horario] Al arrancar: respondiendo ${retomados} chat(s) que quedaron sin respuesta`);
}

function iniciar(responder) {
  setTimeout(() => retomarAlArrancar(responder).catch(err => console.error('[horario] Error retomando pendientes:', err.message)), RETOMAR_ESPERA_MS).unref();
  const vuelta = () => revisar(responder)
    .catch(err => console.error('[horario] Error revisando horarios:', err.message))
    .then(() => revisarReactivaciones(responder))
    .catch(err => console.error('[horario] Error revisando el bot encendido:', err.message));
  setTimeout(vuelta, 10 * 1000).unref();
  setInterval(vuelta, REVISAR_CADA_MS).unref();
}

module.exports = { estaAbierto, iniciar, estado, ultimaRafaga, leerTramos, minutosAbiertos };
