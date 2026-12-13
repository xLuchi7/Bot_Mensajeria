const { ejecutar, sql } = require('./db');
const logs = require('./logService');

// Saldo de IA prepago de cada Cliente (tablas SaldoIA / SaldoConsumoDiario / SaldoConsumos; la
// pantalla y las recargas están en el Portal, docs/FUNCIONES.md › Saldo de IA, y en la gestión
// de Aguirre › WhatsApp IA › Saldo IA).
//
// - puedeResponder(): antes de llamar a Claude. Con el cobro activo y el saldo en 0 o menos el bot
//   SIGUE respondiendo 24 h desde que el saldo cruzó a 0 (el saldo queda negativo y la gestión
//   avisa); pasadas las 24 h sin recargar no responde (usp_Bot_SaldoEstado.botCortado). Ante
//   cualquier error deja responder (nunca se corta el bot por una falla nuestra).
// - consumir(): después de cada respuesta, descuenta costoUsd + el margen del Cliente y guarda el
//   detalle de la consulta (costo real, margen, cobrado, modelo, tokens) con
//   usp_Bot_SaldoConsumirDetalle, que llama a usp_Bot_SaldoConsumir.
// Si los procedures nuevos todavía no están en la base, usa los de antes (sin detalle y cortando
// en 0, como siempre).

const CACHE_MS = 30 * 1000;
const cache = new Map(); // clienteId -> { cobroActivo, saldoUsd, botCortado, hasta }
let ultimoError = 0;
// Si faltan los procedures nuevos se usan los de antes y se vuelve a probar a los 5 min (sin reiniciar el bot).
let sinProceduresHasta = 0;
const sinProceduresNuevos = () => Date.now() < sinProceduresHasta;
const marcarSinProcedures = () => { sinProceduresHasta = Date.now() + 5 * 60 * 1000; };

function avisarError(accion, err) {
  if (Date.now() - ultimoError < 60 * 1000) return;
  ultimoError = Date.now();
  console.warn(`[saldo] No se pudo ${accion}:`, err.message);
}

const faltaProcedure = err => /Could not find stored procedure/i.test(err?.message || '');

async function estado(clienteId) {
  const c = cache.get(clienteId);
  if (c && c.hasta > Date.now()) return c;
  let f;
  if (!sinProceduresNuevos()) {
    try {
      const r = await ejecutar('dbo.usp_Bot_SaldoEstado', { clienteId: [sql.Int, clienteId] });
      f = r.recordset[0] || {};
    } catch (err) {
      if (!faltaProcedure(err)) throw err;
      marcarSinProcedures();
      console.warn('[saldo] Falta usp_Bot_SaldoEstado: se corta en 0 como antes (correr saldoConsumos.sql)');
    }
  }
  if (!f) {
    const r = await ejecutar('dbo.usp_Bot_SaldoObtener', { clienteId: [sql.Int, clienteId] });
    f = r.recordset[0] || {};
    f.botCortado = Boolean(f.cobroActivo) && Number(f.saldoUsd || 0) <= 0;
  }
  const nuevo = { cobroActivo: Boolean(f.cobroActivo), saldoUsd: Number(f.saldoUsd || 0), botCortado: Boolean(f.botCortado), hasta: Date.now() + CACHE_MS };
  cache.set(clienteId, nuevo);
  return nuevo;
}

async function puedeResponder(clienteId) {
  try {
    const e = await estado(clienteId);
    return !e.cobroActivo || e.saldoUsd > 0 || !e.botCortado;
  } catch (err) {
    avisarError('leer el saldo', err);
    return true;
  }
}

// detalle: { origen: 'WhatsApp', uso: { modelo, entrada, salida, cacheEscritura, cacheLectura }, referencia, usuario }
async function consumir(clienteId, costoUsd, detalle = {}) {
  if (!Number.isFinite(costoUsd) || costoUsd <= 0) return;
  const costo = [sql.Decimal(18, 6), Number(costoUsd.toFixed(6))];
  try {
    let r;
    if (!sinProceduresNuevos()) {
      const uso = detalle.uso || {};
      try {
        r = await ejecutar('dbo.usp_Bot_SaldoConsumirDetalle', {
          clienteId: [sql.Int, clienteId],
          costoUsd: costo,
          origen: [sql.NVarChar(30), String(detalle.origen || 'WhatsApp').slice(0, 30)],
          modelo: [sql.NVarChar(80), uso.modelo ? String(uso.modelo).slice(0, 80) : null],
          tokensEntrada: [sql.Int, uso.entrada || 0],
          tokensSalida: [sql.Int, uso.salida || 0],
          tokensCacheEscritura: [sql.Int, uso.cacheEscritura || 0],
          tokensCacheLectura: [sql.Int, uso.cacheLectura || 0],
          referencia: [sql.NVarChar(100), detalle.referencia ? String(detalle.referencia).slice(0, 100) : null],
          usuario: [sql.NVarChar(100), detalle.usuario ? String(detalle.usuario).slice(0, 100) : null],
        });
      } catch (err) {
        if (!faltaProcedure(err)) throw err;
        marcarSinProcedures();
        console.warn('[saldo] Falta usp_Bot_SaldoConsumirDetalle: se descuenta sin detalle (correr saldoConsumos.sql)');
      }
    }
    if (!r) r = await ejecutar('dbo.usp_Bot_SaldoConsumir', { clienteId: [sql.Int, clienteId], costoUsd: costo });
    const f = r.recordset[0] || {};
    if (f.cobroActivo) {
      const saldoUsd = Number(f.saldoUsd || 0);
      // Se borra la cache para que la próxima consulta lea agotadoDesde / botCortado al día.
      cache.delete(clienteId);
      if (saldoUsd <= 0) logs.warn('saldo_agotado', { clienteId, detalle: { saldoUsd } });
    }
  } catch (err) {
    avisarError('descontar el saldo', err);
  }
}


module.exports = { puedeResponder, consumir };
