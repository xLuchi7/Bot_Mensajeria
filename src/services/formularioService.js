const { ejecutar, sql } = require('./db');

// Formularios de WhatsApp (Flows) que arma cada Cliente en el Portal. Cuando la
// persona lo completa llega un mensaje interactive/nfm_reply: se guarda en
// FlowRespuestas y se convierte en un texto legible ("Formulario «X»: Campo: valor")
// que queda en el chat como mensaje del cliente, así el bot y el Portal lo ven.
// La definición (campos y opciones) la guarda el Portal (WhatsAppFlows); la misma
// lectura de las respuestas está en el Portal (flowService.camposRespuesta).

function parsear(json) {
  try { return JSON.parse(json); } catch { return null; }
}

function fechaLegible(v) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) return v.split('-').reverse().join('/');
  if (/^\d{10,13}$/.test(v)) {
    const d = new Date(Number(v.length === 10 ? `${v}000` : v));
    if (!Number.isNaN(d.getTime())) return d.toISOString().slice(0, 10).split('-').reverse().join('/');
  }
  return v;
}

function camposRespuesta(definicion, respuesta) {
  const r = respuesta && typeof respuesta === 'object' ? respuesta : {};
  if (!definicion?.campos) {
    return Object.entries(r).filter(([k]) => k !== 'flow_token').map(([k, v]) => ({ etiqueta: k, valor: Array.isArray(v) ? v.join(', ') : String(v ?? '') }));
  }
  const opcion = (c, id) => {
    const m = /^o(\d+)$/.exec(String(id));
    return (m && c.opciones?.[Number(m[1]) - 1]) || String(id);
  };
  const salida = [];
  definicion.campos.forEach((c, i) => {
    const v = r[`campo_${i + 1}`];
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length)) return;
    let valor;
    if (c.tipo === 'varias') valor = (Array.isArray(v) ? v : [v]).map(x => opcion(c, x)).join(', ');
    else if (c.tipo === 'lista' || c.tipo === 'eleccion') valor = opcion(c, v);
    else if (c.tipo === 'fecha') valor = fechaLegible(String(v));
    else valor = String(v);
    salida.push({ etiqueta: c.etiqueta, valor });
  });
  return salida;
}

// Guarda la respuesta y devuelve el texto para el chat. nfm = msg.interactive.nfm_reply.
async function registrarRespuesta(clienteId, userId, nfm, waMessageId) {
  const respuesta = parsear(nfm?.response_json) || {};
  const token = String(respuesta.flow_token || '');
  const flowId = /^ryu_(\d{5,30})$/.exec(token)?.[1] || null;
  const r = await ejecutar('dbo.usp_Bot_FlowRespuestaGuardar', {
    clienteId: [sql.Int, clienteId],
    flowId: [sql.NVarChar(50), flowId],
    userId: [sql.NVarChar(100), userId],
    respuesta: [sql.NVarChar(sql.MAX), JSON.stringify(respuesta)],
    waMessageId: [sql.NVarChar(200), waMessageId || null],
  });
  const fila = r.recordset[0];
  const campos = camposRespuesta(fila ? parsear(fila.definicion) : null, respuesta);
  const titulo = `📋 Completé el formulario «${fila?.nombre || 'Formulario'}»`;
  return campos.length ? `${titulo}:\n${campos.map(c => `${c.etiqueta}: ${c.valor}`).join('\n')}` : titulo;
}

module.exports = { registrarRespuesta, camposRespuesta };
