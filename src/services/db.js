const sql = require('mssql');
const config = require('../config');

let poolPromise = null;

// Errores del pool: cuando la base se cae, mssql emite uno por conexión (el 27/11,
// con la base pausada por el tope del plan gratis de Azure, fueron 5000 en un
// segundo y llenaron Logs). Se muestra como mucho uno por minuto, con cuántos hubo.
let ultimoAvisoPool = 0;
let avisosCallados = 0;
function avisarErrorPool(texto, err) {
  if (Date.now() - ultimoAvisoPool < 60 * 1000) { avisosCallados++; return; }
  ultimoAvisoPool = Date.now();
  const extra = avisosCallados ? ` (+${avisosCallados} iguales en el último minuto)` : '';
  avisosCallados = 0;
  console.error(`${texto}${extra}:`, err.message);
}


// Pool explícito: el default de mssql es 10 conexiones; con muchos chats a la vez
// (cola del bot) se agota. DB_POOL_MAX según el tier de Azure SQL.
const POOL_MAX = parseInt(process.env.DB_POOL_MAX, 10) > 0 ? parseInt(process.env.DB_POOL_MAX, 10) : 30;

function getPool() {
  if (!poolPromise) {
    poolPromise = sql
      .connect({
        server: config.db.server,
        database: config.db.database,
        user: config.db.user,
        password: config.db.password,
        port: config.db.port,
        pool: { max: POOL_MAX, min: 0, idleTimeoutMillis: 30000 },
        options: {
          encrypt: true, // requerido por Azure SQL
          trustServerCertificate: false,
        },
      })
      .then(pool => {
        // Si la conexión se cae más tarde (ej: la base se reinicia), que el
        // próximo getPool() reconecte de cero en vez de seguir devolviendo
        // este pool roto.
        pool.on('error', err => {
          avisarErrorPool('[db] Error en el pool de conexión, se reintentará en el próximo uso', err);
          poolPromise = null;
        });
        return pool;
      })
      .catch(err => {
        // Si la conexión inicial falla (ej: la base estaba "dormida" y no
        // respondió a tiempo), no dejamos la promesa rota cacheada para
        // siempre -- si quedara cacheada, todos los mensajes siguientes
        // repetirían el mismo error sin volver a intentar conectar, hasta
        // que alguien reinicie el proceso a mano.
        poolPromise = null;
        throw err;
      });
  }
  return poolPromise;
}

// Errores pasajeros de Azure SQL en los que el procedure NO llegó a ejecutarse
// (base no disponible / reconfigurándose / limitando conexiones), y conexión que no
// se pudo abrir (ConnectionError: al conectar o al tomar una conexión del pool, antes
// de mandar el pedido). Solo esos se reintentan: un timeout o un corte a mitad de un
// procedure (RequestError) podría haber escrito, no se repite.
const SQL_PASAJEROS = new Set([4060, 40501, 40613, 49918, 49919, 49920, 10928, 10929]);
const ESPERAS_MS = [400, 1500];

function esPasajero(err) {
  if (SQL_PASAJEROS.has(err?.number) || SQL_PASAJEROS.has(err?.originalError?.info?.number)) return true;
  return err?.name === 'ConnectionError';
}

/**
 * Ejecuta un stored procedure. Todo el SQL del bot vive en procedures
 * (D:\SQL Scripts\Bot_Mensajeria.sql); acá solo se los llama.
 * @param {string} procedure  ej. 'dbo.usp_Bot_ChatPuedeResponder'
 * @param {Record<string, [any, any]>} params  { nombre: [tipoMssql, valor] }
 * @returns {Promise<import('mssql').IProcedureResult<any>>}
 */
async function ejecutar(procedure, params = {}) {
  for (let intento = 0; ; intento++) {
    try {
      const pool = await getPool();
      const request = pool.request();
      for (const [nombre, [tipo, valor]] of Object.entries(params)) {
        request.input(nombre, tipo, valor === undefined ? null : valor);
      }
      return await request.execute(procedure);
    } catch (err) {
      if (intento >= ESPERAS_MS.length || !esPasajero(err)) throw err;
      console.warn(`[db] ${procedure}: error pasajero (${err.number || err.code}), reintento ${intento + 1}`);
      await new Promise(r => setTimeout(r, ESPERAS_MS[intento]));
    }
  }
}

// Para /readyz: ¿hay conexión con la base? (sin correr SQL: abre el pool si no está).
async function conectada(timeoutMs = 3000) {
  const pool = await Promise.race([
    getPool(),
    new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), timeoutMs).unref()),
  ]);
  return Boolean(pool?.connected);
}

module.exports = { getPool, ejecutar, conectada, sql };
