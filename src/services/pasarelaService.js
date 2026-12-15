const { ejecutar, sql } = require('./db');

// Pasarela de procedures del núcleo WhatsApp IA para RyuHub (solo con PORTAL_API_TOKEN).
// La base del bot la toca solo el bot: RyuHub ya no tiene connection string a
// BotMensajeria y ejecuta acá sus usp_Portal_* de chats, aprendizajes, saldo,
// plantillas, Flows, campañas, alertas, etc. El que llama manda el tipo de cada
// parámetro (lo sabe su código, ej. sql.NVarChar(200)), así no hace falta leer la
// firma del procedure. Detalle: docs/ARQUITECTURA.md › "Pasarela de procedures".

const NOMBRE_VALIDO = /^usp_Portal_[A-Za-z0-9]{1,100}$/;

// Tipos que se aceptan (los que usa el Portal). Cualquier otro → error.
const TIPOS = new Set(['Int', 'BigInt', 'SmallInt', 'TinyInt', 'Bit', 'Decimal', 'Numeric', 'Float', 'Money',
  'NVarChar', 'VarChar', 'NChar', 'Char', 'Date', 'DateTime', 'DateTime2', 'UniqueIdentifier', 'VarBinary']);
const TIPOS_FECHA = new Set(['Date', 'DateTime', 'DateTime2', 'SmallDateTime', 'DateTimeOffset']);

class ErrorPasarela extends Error {}

function tipoDe(t) {
  if (!t || typeof t !== 'object' || !TIPOS.has(t.tipo)) throw new ErrorPasarela(`tipo_invalido:${t?.tipo}`);
  const fn = sql[t.tipo];
  if (t.precision != null) return fn(t.precision, t.escala ?? 0);
  if (t.largo != null) return fn(t.largo);
  return fn;
}

function valorDe(t, v) {
  if (v === null || v === undefined) return null;
  if (TIPOS_FECHA.has(t.tipo) && typeof v === 'string') return new Date(v);
  if (t.tipo === 'VarBinary' && typeof v === 'string') return Buffer.from(v, 'base64');
  return v;
}

// Las fechas viajan como ISO y los binarios en base64: se marcan las columnas para que
// RyuHub las reconstruya (Date / Buffer) y sus servicios no noten la diferencia.
function serializar(r) {
  const recordsets = (r.recordsets || []).map(rs => {
    const fechas = [];
    const binarios = [];
    for (const [nombre, col] of Object.entries(rs.columns || {})) {
      const decl = col.type?.declaration;
      if (/date|time/.test(decl || '')) fechas.push(nombre);
      else if (/binary|image/.test(decl || '')) binarios.push(nombre);
    }
    const filas = binarios.length
      ? rs.map(f => { const o = { ...f }; for (const b of binarios) if (Buffer.isBuffer(o[b])) o[b] = o[b].toString('base64'); return o; })
      : Array.from(rs);
    return { filas, fechas, binarios };
  });
  return { recordsets, rowsAffected: r.rowsAffected, returnValue: r.returnValue };
}

/**
 * @param {string} proc  ej. 'usp_Portal_ChatsListar' (con o sin 'dbo.')
 * @param {Record<string, { tipo: string, largo?: number, precision?: number, escala?: number, valor: any }>} params
 */
async function ejecutarProc(proc, params = {}) {
  const nombre = String(proc || '').replace(/^dbo\./i, '');
  if (!NOMBRE_VALIDO.test(nombre)) throw new ErrorPasarela('procedure_invalido');
  if (!params || typeof params !== 'object' || Array.isArray(params)) throw new ErrorPasarela('parametros_invalidos');
  const entrada = {};
  for (const [p, t] of Object.entries(params)) {
    if (!/^[A-Za-z0-9_]{1,128}$/.test(p)) throw new ErrorPasarela('parametro_invalido');
    entrada[p] = [tipoDe(t), valorDe(t, t.valor)];
  }
  return serializar(await ejecutar(`dbo.${nombre}`, entrada));
}

module.exports = { ejecutarProc, ErrorPasarela };
