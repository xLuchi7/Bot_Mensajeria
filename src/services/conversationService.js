const config = require('../config');
const { ejecutar, sql } = require('./db');
const portalAviso = require('./portalAvisoService');
const blob = require('./blobService');

// Historial para Claude: los últimos MAX_HISTORY mensajes de ese número, con la fecha y hora de cada mensaje del cliente.
// - Claude ve TODO como contexto (también lo de antes de que reactivaran el bot en el chat, como en el Portal), pero solo
//   responde los mensajes NUEVOS: los que trae esta respuesta (pendientes, por id). Los mensajes viejos del cliente que
//   quedaron sin respuesta (bot apagado o pausado) van en el último turno marcados como contexto, separados del nuevo.
// - Se excluyen los mensajes de error (esError = 1): son avisos genéricos que no aportan contexto.
// - Los mensajes que mandó una persona desde el Portal / el ERP / el celular (enviadoPor) se guardan como role
//   'assistant', así Claude los toma como dichos por el negocio.
// - La API necesita user/assistant alternados y empezando por user: se unen los consecutivos del mismo role y se
//   descarta lo que quede antes del primer mensaje del cliente.
// pendientes: [{ id, texto }] de los mensajes del cliente que esta respuesta tiene que contestar.
const ENCABEZADO_SIN_RESPUESTA = '(Mensajes anteriores del cliente que quedaron sin respuesta. Son SOLO contexto: no los contestes uno por uno; pueden estar viejos o ya resueltos)';
const ENCABEZADO_NUEVO = '(Mensaje nuevo del cliente: respondé esto)';
// Lo que mandó una persona del negocio (Portal, celular, ERP) o un aviso del sistema del negocio, no el bot: así Claude
// sabe que eso ya lo respondió el equipo (prompts/reglasGenerales.txt). Si Claude la copia, claudeService la saca.
const MARCA_EQUIPO = '[Equipo]';
const DIAS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];

// "[vie 28/11 14:32] " en hora de Argentina (Mensajes.createdAt es UTC)
function marca(fecha) {
  const t = fecha instanceof Date ? fecha.getTime() : Date.parse(fecha);
  if (!Number.isFinite(t)) return '';
  const a = new Date(t - 3 * 60 * 60 * 1000);
  const dos = n => String(n).padStart(2, '0');
  return `[${DIAS[a.getUTCDay()]} ${a.getUTCDate()}/${a.getUTCMonth() + 1} ${dos(a.getUTCHours())}:${dos(a.getUTCMinutes())}] `;
}

let sinProcedureContexto = false;

async function getHistory(clienteId, userId, { pendientes = [] } = {}) {
  if (sinProcedureContexto) return getHistoryAnterior(clienteId, userId, pendientes);
  let result;
  try {
    result = await ejecutar('dbo.usp_Bot_MensajesHistorialContexto', {
      clienteId: [sql.Int, clienteId],
      userId: [sql.NVarChar(100), userId],
      max: [sql.Int, config.conversation.maxHistory],
    });
  } catch (err) {
    // Todavía no se corrió el SQL: historial como antes (sin fechas y cortado en la última reactivación).
    if (!/Could not find stored procedure/i.test(err.message)) throw err;
    sinProcedureContexto = true;
    console.warn('[historial] Falta dbo.usp_Bot_MensajesHistorialContexto: se usa el historial anterior.');
    return getHistoryAnterior(clienteId, userId, pendientes);
  }

  const filas = result.recordset.filter(f => f.content);
  const ids = new Set(pendientes.map(p => Number(p.id)).filter(Boolean));
  const maxId = ids.size ? Math.max(...ids) : 0;
  // Nuevos = los de esta respuesta y los que llegaron mientras tanto (id mayor): también quedan respondidos (marcarLeido).
  const esNuevo = f => f.role === 'user' && (ids.has(Number(f.id)) || (maxId > 0 && Number(f.id) > maxId));
  let nuevos = filas.filter(esNuevo);
  let contexto = filas.filter(f => !esNuevo(f));
  if (!nuevos.length) {
    // Sin ids (no debería pasar): los del cliente que quedaron al final, o los textos que llegaron.
    let corte = contexto.length;
    while (corte > 0 && contexto[corte - 1].role === 'user') corte--;
    if (corte < contexto.length) {
      nuevos = contexto.slice(corte);
      contexto = contexto.slice(0, corte);
    } else {
      nuevos = pendientes.filter(p => p.texto).map(p => ({ role: 'user', content: p.texto, createdAt: null }));
    }
  }

  const turnos = [];
  for (const f of contexto) {
    const texto = f.role === 'user' ? `${marca(f.createdAt)}${f.content}` : f.enviadoPor ? `${MARCA_EQUIPO} ${f.content}` : f.content;
    const ultimo = turnos[turnos.length - 1];
    if (ultimo && ultimo.role === f.role) ultimo.content += `\n${texto}`;
    else if (turnos.length || f.role === 'user') turnos.push({ role: f.role, content: texto });
  }

  // Horas entre lo último que se habló (cliente, bot o una persona) y el primer mensaje nuevo; null = primer mensaje del
  // chat. momentoActual() lo convierte en "conversación nueva / en curso": Claude no tiene que calcularlo con las marcas.
  const anterior = contexto.length ? Date.parse(contexto[contexto.length - 1].createdAt) : NaN;
  const primerNuevo = nuevos.map(f => Date.parse(f.createdAt)).find(Number.isFinite) ?? Date.now();
  const horasDesdeAnterior = !contexto.length ? null : Number.isFinite(anterior) ? Math.max(0, (primerNuevo - anterior) / 3600000) : undefined;

  const textoNuevos = nuevos.map(f => `${marca(f.createdAt)}${f.content}`).join('\n');
  const sinRespuesta = turnos.length && turnos[turnos.length - 1].role === 'user' ? turnos.pop().content : '';
  turnos.push({
    role: 'user',
    content: sinRespuesta ? `${ENCABEZADO_SIN_RESPUESTA}\n${sinRespuesta}\n\n${ENCABEZADO_NUEVO}\n${textoNuevos}` : textoNuevos,
  });
  turnos.horasDesdeAnterior = horasDesdeAnterior;
  return turnos;
}

// Lo último que se le mandó al cliente antes de estos mensajes nuevos (para los cierres, cierreService):
// { delEquipo: lo mandó una persona o el sistema del negocio (enviadoPor), pregunta: el último texto termina en "?" }.
// null = no hay nada antes. Un sticker o una foto no cuentan como texto.
const ES_ADJUNTO = /^\[(Sticker|Foto|Video|Audio|Nota de voz|Documento|Archivo)[\]:]/;
async function ultimoEnviado(clienteId, userId, pendientes = []) {
  const result = await ejecutar('dbo.usp_Bot_MensajesHistorialContexto', {
    clienteId: [sql.Int, clienteId],
    userId: [sql.NVarChar(100), userId],
    max: [sql.Int, 15],
  });
  const ids = pendientes.map(p => Number(p.id)).filter(Boolean);
  const primero = ids.length ? Math.min(...ids) : Infinity;
  const antes = result.recordset.filter(f => f.role === 'assistant' && f.content && Number(f.id) < primero);
  if (!antes.length) return null;
  const texto = antes.filter(f => !ES_ADJUNTO.test(f.content)).at(-1);
  return {
    delEquipo: Boolean(antes.at(-1).enviadoPor || texto?.enviadoPor),
    pregunta: /\?\s*$/.test(String(texto?.content || '').trim()),
  };
}

// Historial anterior (usp_Bot_MensajesHistorial, sin fechas, cortado en historialDesdeId): solo mientras falte el SQL nuevo.
async function getHistoryAnterior(clienteId, userId, pendientes) {
  const result = await ejecutar('dbo.usp_Bot_MensajesHistorial', {
    clienteId: [sql.Int, clienteId],
    userId: [sql.NVarChar(100), userId],
    max: [sql.Int, config.conversation.maxHistory],
  });

  const filas = ponerPendientesAlFinal(result.recordset.filter(f => f.content), pendientes.map(p => p.texto));
  const historial = [];
  for (const { role, content } of filas) {
    if (!content) continue;
    const ultimo = historial[historial.length - 1];
    if (ultimo && ultimo.role === role) ultimo.content += `\n\n${content}`;
    else if (historial.length || role === 'user') historial.push({ role, content });
  }
  return historial;
}

// Carrera: si el cliente escribe mientras se genera una respuesta, su mensaje se guarda
// ANTES que esa respuesta (que tardó en salir) y el historial termina en 'assistant'.
// Claude rechaza eso ("The conversation must end with a user message") y el chat
// terminaba en Atención Humana por error. Los mensajes pendientes que quedaron antes de
// la última respuesta se mueven al final: la respuesta anterior no los vio.
function ponerPendientesAlFinal(filas, pendientes) {
  if (!filas.length || filas[filas.length - 1].role !== 'assistant' || !pendientes.length) return filas;
  const resultado = [...filas];
  let corte = resultado.length;
  while (corte > 0 && resultado[corte - 1].role === 'assistant') corte--;
  const movidas = [];
  for (const texto of [...pendientes].reverse()) {
    let i = corte - 1;
    while (i >= 0 && !(resultado[i].role === 'user' && resultado[i].content === texto)) i--;
    if (i === -1) continue;
    movidas.unshift(resultado[i]);
    resultado.splice(i, 1);
    corte--;
  }
  // No se encontraron (no debería pasar): igual se suman, para que el último sea del cliente.
  if (!movidas.length) movidas.push(...pendientes.map(content => ({ role: 'user', content })));
  return [...resultado, ...movidas];
}

// Devuelve el id del mensaje guardado.
async function addMessage(clienteId, userId, role, content, platform, meta = {}) {
  // sinAviso: envíos masivos (campañas): el Portal refresca una vez por lote, no por mensaje.
  const { inputTokens = null, outputTokens = null, esError = false, modelo = null, enviadoPor = null, sinAviso = false } = meta;
  const result = await ejecutar('dbo.usp_Bot_MensajeInsertar', {
    clienteId: [sql.Int, clienteId],
    userId: [sql.NVarChar(100), userId],
    platform: [sql.NVarChar(20), platform],
    role: [sql.NVarChar(20), role],
    content: [sql.NVarChar(sql.MAX), content],
    inputTokens: [sql.Int, inputTokens],
    outputTokens: [sql.Int, outputTokens],
    esError: [sql.Bit, esError],
    modelo: [sql.NVarChar(50), modelo],
    enviadoPor: [sql.NVarChar(255), enviadoPor],
  });
  if (!sinAviso) portalAviso.avisar(clienteId, 'mensaje', userId, { rol: role, texto: String(content ?? '').slice(0, 600), enviadoPor: enviadoPor ?? undefined });
  return result.recordset[0]?.id ?? null;
}

// ── Adjuntos (fotos, audios, videos, documentos, stickers) ──────────────────
// El archivo va en MensajeAdjuntos y Mensajes.content queda con un texto que lo
// describe ("[Foto] epígrafe"): lo lee Claude en el historial y la bandeja del Portal.
const ETIQUETAS = { imagen: 'Foto', video: 'Video', audio: 'Audio', documento: 'Documento', sticker: 'Sticker' };

function textoAdjunto({ tipo, caption, nombre, notaVoz }) {
  let etiqueta = ETIQUETAS[tipo] || 'Archivo';
  if (tipo === 'audio' && notaVoz) etiqueta = 'Nota de voz';
  if (tipo === 'documento' && nombre) etiqueta += `: ${String(nombre).replace(/[[\]]/g, '')}`;
  // Sticker con su nombre: Claude ve cuáles ya salieron (reglas de stickers del perfil pasajes)
  if (tipo === 'sticker' && nombre) etiqueta += `: ${String(nombre).replace(/\.webp$/i, '').replace(/[[\]]/g, '')}`;
  const texto = caption ? String(caption).trim() : '';
  return texto ? `[${etiqueta}] ${texto}` : `[${etiqueta}]`;
}

// adjunto: { tipo, mime, nombre, caption, notaVoz, waMediaId, buffer (null = no se guardó el archivo), tamanio }
// El archivo va a Azure Blob; si falla el mensaje se guarda igual, sin archivo (blobRuta NULL).
async function addAdjunto(clienteId, userId, role, platform, adjunto, { enviadoPor = null } = {}) {
  const { tipo, mime, nombre = null, notaVoz = false, waMediaId = null, buffer = null } = adjunto;
  let blobRuta = null;
  if (buffer?.length) {
    try {
      blobRuta = await blob.subir(clienteId, buffer, String(mime), nombre);
    } catch (err) {
      console.error(`[adjuntos] No se pudo subir a Azure Blob (cliente ${clienteId}):`, err.message);
    }
  }
  const result = await ejecutar('dbo.usp_Bot_MensajeAdjuntoInsertar', {
    clienteId: [sql.Int, clienteId],
    userId: [sql.NVarChar(100), userId],
    platform: [sql.NVarChar(20), platform],
    role: [sql.NVarChar(20), role],
    content: [sql.NVarChar(sql.MAX), textoAdjunto(adjunto)],
    enviadoPor: [sql.NVarChar(255), enviadoPor],
    tipo: [sql.NVarChar(20), tipo],
    mime: [sql.NVarChar(100), String(mime).slice(0, 100)],
    nombre: [sql.NVarChar(255), nombre ? String(nombre).slice(0, 255) : null],
    tamanio: [sql.Int, buffer ? buffer.length : (adjunto.tamanio ?? null)],
    notaVoz: [sql.Bit, Boolean(notaVoz)],
    waMediaId: [sql.NVarChar(100), waMediaId],
    blobRuta: [sql.NVarChar(400), blobRuta],
  });
  portalAviso.avisar(clienteId, 'mensaje', userId);
  return result.recordset[0]?.id ?? null;
}

module.exports = { MARCA_EQUIPO, getHistory, ultimoEnviado, addMessage, addAdjunto, textoAdjunto, ponerPendientesAlFinal };
