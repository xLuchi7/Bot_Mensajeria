const config = require('../config');
const { ejecutar, sql } = require('./db');
const portalAviso = require('./portalAvisoService');

// Historial para Claude: los últimos MAX_HISTORY mensajes de ese número.
// - Se excluyen los mensajes de error (esError = 1): son avisos genéricos que no
//   aportan contexto y antes eran la razón por la que se borraba el historial.
// - Los mensajes que mandó una persona desde el Portal (enviadoPor) se guardan como
//   role 'assistant', así Claude los toma como dichos por el negocio y tiene el
//   contexto completo cuando se reactiva el bot en ese chat.
// - Con el bot pausado entran varios mensajes seguidos del cliente sin respuesta:
//   se unen los consecutivos del mismo role y se descarta lo que quede antes del
//   primer mensaje del cliente, para que la API siempre reciba user/assistant
//   alternados y empezando por user.
// pendientes: textos de los mensajes del cliente que esta respuesta tiene que contestar.
async function getHistory(clienteId, userId, { pendientes = [] } = {}) {
  const result = await ejecutar('dbo.usp_Bot_MensajesHistorial', {
    clienteId: [sql.Int, clienteId],
    userId: [sql.NVarChar(100), userId],
    max: [sql.Int, config.conversation.maxHistory],
  });

  const filas = ponerPendientesAlFinal(result.recordset.filter(f => f.content), pendientes);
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
  const { inputTokens = null, outputTokens = null, esError = false, modelo = null, enviadoPor = null } = meta;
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
  portalAviso.avisar(clienteId, 'mensaje', userId);
  return result.recordset[0]?.id ?? null;
}

module.exports = { getHistory, addMessage, ponerPendientesAlFinal };
