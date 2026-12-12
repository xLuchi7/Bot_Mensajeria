const { ejecutar, sql } = require('./db');
const logs = require('./logService');

// Saldo de IA prepago de cada Cliente (tablas SaldoIA / SaldoConsumoDiario; la
// pantalla y las recargas están en el Portal, docs/FUNCIONES.md › Saldo de IA).
//
// - puedeResponder(): antes de llamar a Claude. Solo frena si el Cliente tiene el
//   cobro activo y el saldo llegó a 0. Ante cualquier error deja responder
//   (nunca se corta el bot por una falla nuestra).
// - consumir(): después de cada respuesta, descuenta costoUsd + el margen del
//   Cliente (lo calcula usp_Bot_SaldoConsumir) y lo suma al consumo del día.

const CACHE_MS = 30 * 1000;
const cache = new Map(); // clienteId -> { cobroActivo, saldoUsd, hasta }
let ultimoError = 0;

function avisarError(accion, err) {
  if (Date.now() - ultimoError < 60 * 1000) return;
  ultimoError = Date.now();
  console.warn(`[saldo] No se pudo ${accion}:`, err.message);
}

async function estado(clienteId) {
  const c = cache.get(clienteId);
  if (c && c.hasta > Date.now()) return c;
  const r = await ejecutar('dbo.usp_Bot_SaldoObtener', { clienteId: [sql.Int, clienteId] });
  const f = r.recordset[0] || {};
  const nuevo = { cobroActivo: Boolean(f.cobroActivo), saldoUsd: Number(f.saldoUsd || 0), hasta: Date.now() + CACHE_MS };
  cache.set(clienteId, nuevo);
  return nuevo;
}

async function puedeResponder(clienteId) {
  try {
    const e = await estado(clienteId);
    return !e.cobroActivo || e.saldoUsd > 0;
  } catch (err) {
    avisarError('leer el saldo', err);
    return true;
  }
}

async function consumir(clienteId, costoUsd) {
  if (!Number.isFinite(costoUsd) || costoUsd <= 0) return;
  try {
    const r = await ejecutar('dbo.usp_Bot_SaldoConsumir', {
      clienteId: [sql.Int, clienteId],
      costoUsd: [sql.Decimal(18, 6), Number(costoUsd.toFixed(6))],
    });
    const f = r.recordset[0] || {};
    if (f.cobroActivo) {
      const saldoUsd = Number(f.saldoUsd || 0);
      cache.set(clienteId, { cobroActivo: true, saldoUsd, hasta: Date.now() + CACHE_MS });
      if (saldoUsd <= 0) logs.warn('saldo_agotado', { clienteId, detalle: { saldoUsd } });
    }
  } catch (err) {
    avisarError('descontar el saldo', err);
  }
}


module.exports = { puedeResponder, consumir };
