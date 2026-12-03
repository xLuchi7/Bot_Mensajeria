const { ejecutar, sql } = require('./db');
const portalAviso = require('./portalAvisoService');

// Campañas del Portal (envíos masivos con plantilla). Acá el bot:
//  - junta los estados de WhatsApp (enviado / entregado / leído / falló) y los guarda
//    de a lotes cada 5 s en CampaniaEnvios (un solo procedure, no uno por estado);
//  - cuando alguien escribe, marca "respondió" la última campaña que recibió (3 días)
//    y atiende la baja: BAJA (o el botón "Dejar de recibir") → no recibe más campañas;
//    ALTA → vuelve a recibir. Solo si alguna vez recibió una campaña de ese Cliente:
//    a quien nunca recibió, "baja" le contesta el bot como cualquier mensaje.
// Ver docs/ARQUITECTURA.md › Campañas (y docs/FUNCIONES.md › Campañas en el Portal).

const ESTADOS = { sent: 'enviado', delivered: 'entregado', read: 'leido', failed: 'fallido' };
const CADA_MS = 5000;
const MAX_LOTE = 1000;

let cola = [];
let timer = null;
let sinProcedure = false; // todavía no se corrió el SQL de Campañas
const faltaSql = err => /Could not find stored procedure|Invalid object name/i.test(err.message);

function registrarEstado(st) {
  const estado = ESTADOS[st?.status];
  if (!estado || !st.id || sinProcedure) return;
  const e = st.errors?.[0];
  cola.push({ id: String(st.id), estado, error: e ? `${e.code ?? ''} ${e.title || e.message || ''}`.trim().slice(0, 500) : null });
  if (cola.length >= MAX_LOTE) vaciar();
  else if (!timer) {
    timer = setTimeout(vaciar, CADA_MS);
    timer.unref?.();
  }
}

async function vaciar() {
  clearTimeout(timer);
  timer = null;
  if (!cola.length) return;
  const lote = cola.splice(0, MAX_LOTE);
  try {
    const r = await ejecutar('dbo.usp_Bot_CampaniaEstados', { estados: [sql.NVarChar(sql.MAX), JSON.stringify(lote)] });
    for (const clienteId of new Set(r.recordset.map(f => f.clienteId))) portalAviso.avisar(clienteId, 'campania');
  } catch (err) {
    if (faltaSql(err)) { sinProcedure = true; cola = []; return; }
    console.error('[campanias] No se pudieron guardar los estados de WhatsApp:', err.message);
  }
  if (cola.length) vaciar();
}

// Texto normalizado: minúsculas, sin tildes ni signos.
function normalizar(texto) {
  return String(texto || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9ñ ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

const BAJA = new Set([
  'baja', 'stop', 'darme de baja', 'dar de baja', 'quiero darme de baja', 'no quiero recibir mas', 'no quiero recibir mas mensajes',
  'no quiero recibir mas promociones', 'dejar de recibir', 'no recibir mas', 'desuscribir', 'desuscribirme', 'cancelar suscripcion',
  'detener promociones', 'stop promotions', 'unsubscribe', 'no me manden mas', 'no me envien mas', 'no me escriban mas',
]);
const ALTA = new Set(['alta', 'quiero recibir', 'volver a recibir', 'suscribirme', 'quiero suscribirme', 'darme de alta']);

const esBaja = texto => BAJA.has(normalizar(texto));
const esAlta = texto => ALTA.has(normalizar(texto));

const MENSAJE_BAJA = 'Listo, no te vamos a mandar más promociones. Si algún día querés volver a recibirlas, escribí ALTA.';
const MENSAJE_ALTA = '¡Listo! Vas a volver a recibir nuestras novedades. Si querés dejar de recibirlas, escribí BAJA.';

// Mensaje entrante (ya guardado). Devuelve { respuesta } si fue una baja o un alta
// que hay que confirmar (y no pasa por el bot), o null.
async function entrante(clienteId, userId, texto) {
  if (sinProcedure) return null;
  const baja = esBaja(texto);
  const alta = !baja && esAlta(texto);
  try {
    const r = await ejecutar('dbo.usp_Bot_CampaniaEntrante', {
      clienteId: [sql.Int, clienteId],
      userId: [sql.NVarChar(100), userId],
      baja: [sql.Bit, baja],
      alta: [sql.Bit, alta],
    });
    const f = r.recordset[0] || {};
    if (f.campaniaId) portalAviso.avisar(clienteId, 'campania');
    if (f.bajaAplicada) return { tipo: 'baja', respuesta: MENSAJE_BAJA };
    if (f.altaAplicada) return { tipo: 'alta', respuesta: MENSAJE_ALTA };
    // Ya estaba de baja y lo vuelve a pedir: se le confirma igual (no pasa por el bot).
    if (baja && f.recibio) return { tipo: 'baja', respuesta: MENSAJE_BAJA };
    return null;
  } catch (err) {
    if (faltaSql(err)) { sinProcedure = true; return null; }
    console.error('[campanias] No se pudo registrar el mensaje entrante:', err.message);
    return null;
  }
}

module.exports = { registrarEstado, vaciar, entrante, esBaja, esAlta, normalizar, MENSAJE_BAJA, MENSAJE_ALTA };
