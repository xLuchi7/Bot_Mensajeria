const { ejecutar, sql } = require('./db');

// Clientes.Telefono se guarda solo con dígitos (sin +, espacios ni guiones)
function normalizePhone(phoneNumber) {
  return (phoneNumber || '').replace(/\D/g, '');
}

async function resolveClienteIdByPhone(phoneNumber) {
  const telefono = normalizePhone(phoneNumber);
  if (!telefono) return null;
  const result = await ejecutar('dbo.usp_Bot_ClienteResolverPorTelefono', { telefono: [sql.NVarChar(20), telefono] });
  return result.recordset[0]?.id ?? null;
}

// El Cliente se busca primero por phone_number_id (el id fijo que manda Meta) y,
// si todavía no lo tenemos guardado (primer mensaje), por el número visible, que es
// texto con formato y puede cambiar. Devuelve { clienteId, porTelefono }.
let sinProcedurePorId = false;
// Cada mensaje (y cada estado enviado/entregado/leído) resuelve su Cliente: se
// guarda 1 min por phone_number_id (solo los encontrados).
const porPhoneNumberId = new Map(); // phoneNumberId -> { clienteId, hasta }
async function resolverCliente(phoneNumberId, displayPhoneNumber) {
  const guardado = phoneNumberId ? porPhoneNumberId.get(String(phoneNumberId)) : null;
  if (guardado && guardado.hasta > Date.now()) return { clienteId: guardado.clienteId, porTelefono: false };
  if (phoneNumberId && !sinProcedurePorId) {
    try {
      const r = await ejecutar('dbo.usp_Bot_ClienteResolverPorPhoneNumberId', { phoneNumberId: [sql.NVarChar(50), String(phoneNumberId)] });
      if (r.recordset.length === 1) {
        porPhoneNumberId.set(String(phoneNumberId), { clienteId: r.recordset[0].id, hasta: Date.now() + 60 * 1000 });
        if (porPhoneNumberId.size > 5000) porPhoneNumberId.delete(porPhoneNumberId.keys().next().value);
        return { clienteId: r.recordset[0].id, porTelefono: false };
      }
    } catch (err) {
      // Todavía no se corrió el SQL nuevo: se sigue con el número visible, como antes.
      if (/Could not find stored procedure/i.test(err.message)) sinProcedurePorId = true;
      else throw err;
    }
  }
  const clienteId = await resolveClienteIdByPhone(displayPhoneNumber);
  return { clienteId, porTelefono: Boolean(clienteId) };
}

// Cliente dueño de una cuenta de WhatsApp Business (avisos de Meta sobre
// plantillas y formularios, que llegan por WABA y no por número). Cache 10 min.
const porWaba = new Map(); // wabaId -> { clienteId, hasta }
async function clientePorWaba(wabaId) {
  if (!wabaId) return null;
  const c = porWaba.get(String(wabaId));
  if (c && c.hasta > Date.now()) return c.clienteId;
  const r = await ejecutar('dbo.usp_Bot_ClientePorWaba', { wabaId: [sql.NVarChar(50), String(wabaId)] });
  const clienteId = r.recordset[0]?.clienteId ?? null;
  porWaba.set(String(wabaId), { clienteId, hasta: Date.now() + (clienteId ? 10 : 1) * 60 * 1000 });
  if (porWaba.size > 5000) porWaba.delete(porWaba.keys().next().value);
  return clienteId;
}

// Contexto y aprendizajes se leen en cada respuesta de Claude: se guardan 30 s por
// Cliente (un cambio en el Portal tarda como mucho eso en llegar al bot).
const CONTEXTO_CACHE_MS = 30 * 1000;
function conCache(fn) {
  const guardados = new Map(); // clienteId -> { valor, hasta }
  return async (clienteId) => {
    const g = guardados.get(clienteId);
    if (g && g.hasta > Date.now()) return g.valor;
    const valor = await fn(clienteId);
    guardados.set(clienteId, { valor, hasta: Date.now() + CONTEXTO_CACHE_MS });
    if (guardados.size > 5000) guardados.delete(guardados.keys().next().value);
    return valor;
  };
}

const getContextoNegocio = conCache(async (clienteId) => {
  const result = await ejecutar('dbo.usp_Bot_ClienteContexto', { clienteId: [sql.Int, clienteId] });
  return result.recordset[0]?.contextoNegocio ?? null;
});

// Pares pregunta → respuesta que el negocio cargó desde el portal (Aprendizajes).
const getAprendizajes = conCache(async (clienteId) => {
  const result = await ejecutar('dbo.usp_Bot_AprendizajesActivos', { clienteId: [sql.Int, clienteId] });
  return result.recordset;
});

async function getEmail(clienteId) {
  const result = await ejecutar('dbo.usp_Bot_ClienteEmail', { clienteId: [sql.Int, clienteId] });
  return result.recordset[0]?.email ?? null;
}

// Interruptores que maneja el Cliente desde el Portal: Clientes.botActivo apaga el
// bot para todos sus chats y Chats.botActivo lo pausa para un número puntual. Se
// lee en cada mensaje, sin caché, para que apagarlo desde el Portal corte las
// respuestas al instante. La primera vez que escribe un número el procedure le
// crea su fila en Chats (ver usp_Bot_ChatPuedeResponder).
async function botPuedeResponder(clienteId, userId) {
  const result = await ejecutar('dbo.usp_Bot_ChatPuedeResponder', {
    clienteId: [sql.Int, clienteId],
    userId: [sql.NVarChar(100), userId],
  });
  const fila = result.recordset[0];
  if (!fila) return { puede: false, motivo: 'Cliente inexistente' };
  if (!fila.general) return { puede: false, motivo: 'bot apagado para todo el Cliente' };
  if (!fila.chat) return { puede: false, motivo: 'bot pausado para este chat' };
  return { puede: true };
}

// El phone_number_id (lo que pide la Cloud API para enviar) solo llega en el
// webhook: lo guardamos para poder mandar mensajes iniciados desde el Portal.
async function guardarPhoneNumberId(clienteId, phoneNumberId) {
  if (!phoneNumberId) return;
  await ejecutar('dbo.usp_Bot_ClienteGuardarPhoneNumberId', {
    clienteId: [sql.Int, clienteId],
    phoneNumberId: [sql.NVarChar(50), String(phoneNumberId)],
  });
}

async function getDatosEnvio(clienteId) {
  const result = await ejecutar('dbo.usp_Bot_ClienteDatosEnvio', { clienteId: [sql.Int, clienteId] });
  return result.recordset[0] ?? null;
}

async function guardarNombrePerfil(clienteId, userId, nombrePerfil) {
  await ejecutar('dbo.usp_Bot_ChatGuardarNombrePerfil', {
    clienteId: [sql.Int, clienteId],
    userId: [sql.NVarChar(100), userId],
    nombrePerfil: [sql.NVarChar(200), String(nombrePerfil).slice(0, 200)],
  });
}

// Minutos desde el último mensaje del cliente (null si nunca escribió): ventana de 24 hs de WhatsApp.
async function minutosDesdeCliente(clienteId, userId) {
  const result = await ejecutar('dbo.usp_Bot_ChatMinutosDesdeCliente', {
    clienteId: [sql.Int, clienteId],
    userId: [sql.NVarChar(100), userId],
  });
  return result.recordset[0]?.minutos ?? null;
}

// Perfil del negocio: tipoNegocio 'articulos' (catálogo de Articulos, el de siempre) o
// 'pasajes' (vende pasajes consultando la API de un sistema externo, ver pasajesService).
// Se lee en cada respuesta: se guarda 30 s por Cliente para no ir a la base cada vez.
// Si todavía no se corrió el SQL nuevo (no existe el procedure), queda 'articulos'.
const NEGOCIO_CACHE_MS = 30 * 1000;
const negocios = new Map(); // clienteId -> { datos, hasta }
const NEGOCIO_POR_DEFECTO = { tipoNegocio: 'articulos', apiExternaUrl: null, apiExternaToken: null, mensajeDerivacion: null };
async function getNegocio(clienteId) {
  const guardado = negocios.get(clienteId);
  if (guardado && guardado.hasta > Date.now()) return guardado.datos;
  let datos = NEGOCIO_POR_DEFECTO;
  try {
    const result = await ejecutar('dbo.usp_Bot_ClienteNegocio', { clienteId: [sql.Int, clienteId] });
    const fila = result.recordset[0];
    if (fila) {
      datos = {
        tipoNegocio: fila.tipoNegocio === 'pasajes' ? 'pasajes' : 'articulos',
        apiExternaUrl: fila.apiExternaUrl ? String(fila.apiExternaUrl).replace(/\/+$/, '') : null,
        apiExternaToken: fila.apiExternaToken || null,
        mensajeDerivacion: fila.mensajeDerivacion || null,
      };
    }
  } catch (err) {
    if (!/Could not find stored procedure/i.test(err.message)) throw err;
  }
  negocios.set(clienteId, { datos, hasta: Date.now() + NEGOCIO_CACHE_MS });
  return datos;
}

// Modelo de Claude que eligió el negocio en Configuración IA (Clientes.modeloIA). null = el de
// CLAUDE_MODEL. Misma caché de 30 s que el contexto. Sin el SQL nuevo todavía, null.
let sinProcedureModelo = false;
const getModeloIA = conCache(async (clienteId) => {
  if (sinProcedureModelo) return null;
  try {
    const result = await ejecutar('dbo.usp_Bot_ClienteModeloIA', { clienteId: [sql.Int, clienteId] });
    return result.recordset[0]?.modeloIA || null;
  } catch (err) {
    if (/Could not find stored procedure/i.test(err.message)) { sinProcedureModelo = true; return null; }
    throw err;
  }
});

// Pausa el bot en un chat sin marcarlo como revisión humana (ej. derivación de una venta a una persona).
async function pausarChat(clienteId, userId, por) {
  await ejecutar('dbo.usp_Bot_ChatPausar', {
    clienteId: [sql.Int, clienteId],
    userId: [sql.NVarChar(100), userId],
    por: [sql.NVarChar(255), String(por).slice(0, 255)],
  });
}

module.exports = { resolveClienteIdByPhone, resolverCliente, clientePorWaba, getContextoNegocio, getAprendizajes, getEmail, botPuedeResponder, guardarPhoneNumberId, getDatosEnvio, guardarNombrePerfil, minutosDesdeCliente, getNegocio, pausarChat, getModeloIA };
