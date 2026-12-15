const fs = require('fs');
const path = require('path');
const config = require('../config');
const pasajes = require('./pasajesService');

// Herramientas del negocio (lo que no es el núcleo WhatsApp IA): el bot no sabe de
// catálogos, pedidos ni pasajes. Cada Cliente tiene un proveedor que le dice al bot
// qué herramientas tiene y las ejecuta:
//   - Sistema propio (Clientes.apiExternaUrl + apiExternaToken): su manifiesto en
//     GET {apiExternaUrl}/herramientas y cada llamada en POST {apiExternaUrl}/herramientas/{nombre}.
//   - Clientes de RyuHub (sin sistema propio): lo mismo contra {PORTAL_URL}/api/interno/bot.
//   - Perfil 'pasajes' (AguirreSRL): adaptador local (pasajesService) hasta que su
//     sistema publique el manifiesto.
//   - Sin proveedor (o si no contesta y no hay copia): prompt genérico y solo las tools del núcleo.
//
// Manifiesto: { promptBase?, instrucciones?, herramientas: [{ name, description, input_schema }],
//   contextoFinal?, temas?: { contexto, tools }, stickers?, excluir?: [nombres de tools del núcleo que no van] }
// Una herramienta con el nombre de una del núcleo (escalar_a_humano, pasar_a_revision_humana)
// reemplaza su definición; escalar_a_humano además la ejecuta el proveedor.
// Respuesta de una herramienta: { resultado, fotos?: [{ nombre, urls }], link?: { url },
//   escalamiento?: { motivo, pedidoId }, marcas?: { pedidoCreado, consultoPedidos },
//   evento?: { tipo, clave, detalle }, notificar?: { tipo: 'pedido', pedidoId, items, total },
//   boton?, derivacion? }

const PROMPT_GENERICO = fs.readFileSync(path.join(__dirname, '../../prompts/base.txt'), 'utf8');
const PROMPT_PASAJES = fs.readFileSync(path.join(__dirname, '../../prompts/pasajes.txt'), 'utf8');

const CACHE_MS = 5 * 60 * 1000;
const TIMEOUT_MANIFIESTO_MS = 8000;
const TIMEOUT_HERRAMIENTA_MS = 25000;
const manifiestos = new Map(); // clave -> { datos, hasta }

function proveedorDe(clienteId, negocio) {
  if (negocio.tipoNegocio === 'pasajes') return { tipo: 'pasajes', clave: `pasajes:${clienteId}` };
  if (negocio.apiExternaUrl && negocio.apiExternaToken) {
    return { tipo: 'remoto', base: negocio.apiExternaUrl, token: negocio.apiExternaToken, clave: `ext:${clienteId}:${negocio.apiExternaUrl}` };
  }
  if (config.portal.url && config.portal.apiToken) {
    return { tipo: 'remoto', base: `${config.portal.url}/api/interno/bot`, token: config.portal.apiToken, clave: `ryu:${clienteId}` };
  }
  return null;
}

const MANIFIESTO_GENERICO = { promptBase: PROMPT_GENERICO, instrucciones: '', herramientas: [], contextoFinal: '', temas: { contexto: 'leer la conversación', tools: null }, stickers: false, excluir: [] };

function validarManifiesto(m) {
  if (!m || typeof m !== 'object' || !Array.isArray(m.herramientas)) throw new Error('manifiesto sin herramientas');
  const herramientas = m.herramientas.filter(t => t && typeof t.name === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(t.name) && t.input_schema);
  return {
    promptBase: typeof m.promptBase === 'string' && m.promptBase.trim() ? m.promptBase : PROMPT_GENERICO,
    instrucciones: typeof m.instrucciones === 'string' ? m.instrucciones : '',
    herramientas: herramientas.map(t => ({ name: t.name, description: String(t.description || ''), input_schema: t.input_schema })),
    contextoFinal: typeof m.contextoFinal === 'string' ? m.contextoFinal : '',
    temas: { contexto: m.temas?.contexto || 'leer la conversación', tools: m.temas?.tools || null },
    stickers: Boolean(m.stickers),
    excluir: Array.isArray(m.excluir) ? m.excluir.filter(n => n !== 'pasar_a_revision_humana') : [],
  };
}

async function pedir(prov, ruta, { metodo = 'GET', cuerpo, timeout }) {
  const res = await fetch(`${prov.base}${ruta}`, {
    method: metodo,
    headers: { Authorization: `Bearer ${prov.token}`, ...(cuerpo ? { 'Content-Type': 'application/json' } : {}) },
    body: cuerpo ? JSON.stringify(cuerpo) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// Manifiesto del Cliente, con caché corta. Si el proveedor no contesta se usa la última copia buena;
// sin copia, el genérico (el bot sigue atendiendo, sin las herramientas del negocio).
async function manifiesto(prov, clienteId, negocio) {
  if (!prov) return { ...MANIFIESTO_GENERICO };
  const guardado = manifiestos.get(prov.clave);
  if (guardado && guardado.hasta > Date.now()) return guardado.datos;
  try {
    let datos;
    if (prov.tipo === 'pasajes') {
      const paradas = await pasajes.paradasParaPrompt(negocio, clienteId);
      datos = {
        promptBase: PROMPT_PASAJES,
        instrucciones: '',
        herramientas: [...pasajes.tools, TOOL_REVISION_PASAJES],
        contextoFinal: paradas
          ? `Recorridos y paradas (datos oficiales del sistema, en orden de paso; el horario es el previsto de paso por cada parada). Es la ÚNICA fuente válida de paradas, terminales y recorrido: si el contexto del negocio, los aprendizajes o un mensaje anterior de la conversación dicen otra cosa, vale esto:\n${paradas}`
          : 'Recorridos y paradas: ahora no se pudieron leer del sistema. Si preguntan por paradas, terminales o por dónde pasa el colectivo, no lo contestes de memoria: decile que se lo confirma alguien del equipo y llamá a pasar_a_revision_humana con tipo accion_equipo.',
        temas: { contexto: 'viajes, reservas', tools: 'viajes, asientos y precios' },
        stickers: true,
        excluir: ['escalar_a_humano'], // todo reclamo va por pasar_a_revision_humana
      };
    } else {
      datos = validarManifiesto(await pedir(prov, `/herramientas?clienteId=${clienteId}`, { timeout: TIMEOUT_MANIFIESTO_MS }));
    }
    manifiestos.set(prov.clave, { datos, hasta: Date.now() + CACHE_MS });
    return datos;
  } catch (err) {
    console.warn(`[herramientas] Manifiesto del cliente ${clienteId} (${prov.tipo}):`, err.message);
    if (guardado) {
      guardado.hasta = Date.now() + 60 * 1000; // reintenta en 1 min
      return guardado.datos;
    }
    return { ...MANIFIESTO_GENERICO };
  }
}

// Pasajes: TODO reclamo pasa a una persona con pasar_a_revision_humana (tipo 'reclamo').
const TOOL_REVISION_PASAJES = {
  name: 'pasar_a_revision_humana',
  description: 'Llamala cuando el cliente pida hablar con una persona, un humano, un asesor, el dueño o alguien del equipo; cuando insulte o esté muy agresivo; cuando tenga CUALQUIER reclamo o queja (un viaje que no salió o se demoró, un problema con el chofer, el colectivo o el equipaje, un cobro mal hecho, mala atención, etc.); o cuando pida algo que solo puede hacer el equipo: cancelar, cambiar o devolver un pasaje o una reserva, o un reembolso. Al llamarla el chat pasa a una persona del equipo: no sigas la conversación ni escribas nada más (el sistema le responde al cliente que espere).',
  input_schema: {
    type: 'object',
    properties: {
      tipo: { type: 'string', enum: ['pide_persona', 'agresion', 'reclamo', 'accion_equipo'], description: 'pide_persona: pidió hablar con una persona. agresion: insulta o está muy agresivo. reclamo: cualquier reclamo o queja. accion_equipo: pidió cancelar, cambiar o devolver un pasaje/reserva, un reembolso u otra acción que solo puede hacer el equipo.' },
      motivo: { type: 'string', description: 'Resumen breve de lo que pasó, sin inventar datos' },
    },
    required: ['tipo', 'motivo'],
  },
};

// Tools que ve Claude: las del proveedor (en su orden) + las del núcleo que no reemplazó ni excluyó.
function toolsDe(man, nucleo) {
  const nombres = new Set([...man.herramientas.map(t => t.name), ...(man.excluir || [])]);
  return [...man.herramientas, ...nucleo.filter(t => !nombres.has(t.name))];
}

function esDelProveedor(man, nombre) {
  return man.herramientas.some(t => t.name === nombre) && nombre !== 'pasar_a_revision_humana';
}

// Ejecuta una herramienta del proveedor. Devuelve la respuesta estándar (ver arriba).
async function ejecutar(prov, ctx) {
  const { clienteId, userId, block, turno, fotos, negocio } = ctx;
  if (prov.tipo === 'pasajes') {
    return { resultado: await pasajes.ejecutar(negocio, clienteId, userId, block, turno, fotos) };
  }
  const r = await pedir(prov, `/herramientas/${encodeURIComponent(block.name)}`, {
    metodo: 'POST',
    timeout: TIMEOUT_HERRAMIENTA_MS,
    cuerpo: {
      clienteId, userId, input: block.input || {},
      turno: {
        pedidoCreado: Boolean(turno.pedidoCreado),
        linkEnviado: Boolean(turno.linkCompra),
        opcionMenu: Boolean(turno.opcionMenu),
        fotos: fotos.map(f => ({ nombre: f.nombre, cantidad: f.urls.length })),
      },
    },
  });
  if (!r || typeof r.resultado !== 'string') throw new Error('respuesta sin resultado');
  return r;
}

module.exports = { proveedorDe, manifiesto, toolsDe, esDelProveedor, ejecutar, PROMPT_GENERICO };
