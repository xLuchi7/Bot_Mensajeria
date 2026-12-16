// Mensajes que solo cierran la charla ("gracias", "bien gracias", "te agradezco", "ok perfecto gracias", "chau", "👍").
// Regla de TODOS los Clientes (webhookController.responderLote): un cierre nunca pasa a una persona ni dispara tools.
// - Si lo último que se le mandó al cliente lo escribió el equipo (Portal, celular, ERP) o el bot recién se reactivó
//   en el chat: no se responde nada (la persona ya atendió; el bot no tiene que meterse).
// - Si lo último lo dijo el bot: Claude contesta una línea corta, sin tools (perfil pasajes: sticker "de-nada").
// Se decide por las palabras: si aparece cualquier otra cosa (una pregunta, un dato, un pedido), no es un cierre.

// Agradecer o despedirse: tiene que aparecer al menos una de estas.
const NUCLEO = new Set([
  'gracias', 'gracia', 'grasias', 'grax', 'gras', 'thanks', 'thank', 'thx',
  'agradezco', 'agradecemos', 'agradecido', 'agradecida', 'agradecidos', 'agradecidas', 'agradecerte', 'agradecerle',
  'chau', 'chao', 'adios', 'saludos', 'saludo', 'bendiciones', 'abrazo', 'abrazos', 'besos', 'beso', 'igualmente',
]);

// Afirmaciones: después de una pregunta ("¿te lo reservo?" → "dale gracias") son un sí, no un cierre.
const AFIRMACIONES = new Set(['si', 'sip', 'dale', 'ok', 'oka', 'okey', 'okay', 'oki', 'bueno', 'listo', 'perfecto', 'va']);

// Relleno que puede acompañar al agradecimiento sin agregar un pedido.
const RELLENO = new Set([
  ...AFIRMACIONES,
  'genial', 'joya', 'buenisimo', 'buenisima', 'barbaro', 'excelente', 'espectacular', 'impecable', 'perfect', 'bien', 'muy', 'mas', 'super', 're',
  'muchas', 'muchisimas', 'mil', 'infinitas', 'por', 'todo', 'tu', 'su', 'sus', 'la', 'el', 'lo', 'los', 'las', 'info', 'informacion', 'respuesta',
  'atencion', 'ayuda', 'data', 'dato', 'datos', 'paciencia', 'tiempo', 'te', 'le', 'les', 'me', 'nos', 'y', 'e', 'a', 'de', 'del', 'que', 'tan',
  'igual', 'che', 'entonces', 'ya', 'ah', 'ahh', 'aa', 'oh', 'buen', 'buena', 'buenas', 'buenos', 'dia', 'dias', 'tarde', 'tardes', 'noche', 'noches',
  'finde', 'fin', 'semana', 'tengas', 'tenga', 'tengan', 'lindo', 'linda', 'lindos', 'un', 'una', 'amable', 'amables', 'vos', 'ud', 'usted', 'ustedes',
  'gente', 'chicos', 'chicas', 'senor', 'senora', 'senorita', 'seno', 'amigo', 'amiga', 'querida', 'querido', 'genia', 'genio', 'capo', 'capa', 'crack',
  'entendido', 'entendi', 'entiendo', 'claro', 'clarisimo', 'hasta', 'luego', 'pronto', 'nos', 'vemos', 'hablamos', 'exitos', 'feliz', 'felices',
  'fiestas', 'navidad', 'ano', 'nuevo', 'dios', 'bendiga', 'bendigan', 'bendecido', 'bendecida', 'jaja', 'jajaja', 'jeje', 'xd', 'nada', 'disculpa',
  'disculpe', 'perdon', 'molestia', 'mucho', 'mucha', 'cualquier', 'cosa', 'aviso', 'cordiales', 'atte',
]);

function normalizar(texto) {
  return String(texto || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/(\w)\1{2,}/g, '$1');
}

const EMOJI = /\p{Extended_Pictographic}/u;

/**
 * @returns {{ cierre: boolean, afirma: boolean, agradece: boolean }}
 *   cierre: el mensaje solo agradece/se despide. afirma: además tiene un "sí/dale/ok" (puede estar contestando una pregunta).
 */
function analizar(texto) {
  const crudo = String(texto || '').trim();
  const no = { cierre: false, afirma: false, agradece: false };
  // Preguntas, links, números (DNI, fechas, montos) o textos largos: no es solo un cierre.
  if (!crudo || crudo.includes('?') || /https?:|www\./i.test(crudo) || /\d/.test(crudo) || crudo.length > 160) return no;
  const t = normalizar(crudo);
  const palabras = t.replace(/[^a-z\s]/g, ' ').split(/\s+/).filter(Boolean);
  // Solo emojis (👍 🙏 😊): cierre.
  if (!palabras.length) return { cierre: EMOJI.test(crudo), afirma: false, agradece: false };
  if (!palabras.every(p => NUCLEO.has(p) || RELLENO.has(p))) return no;
  if (!palabras.some(p => NUCLEO.has(p))) return no;
  const afirma = palabras.some(p => AFIRMACIONES.has(p));
  const agradece = palabras.some(p => p.startsWith('gra') || p.startsWith('agrade') || p.startsWith('thank') || p === 'thx');
  return { cierre: true, afirma, agradece };
}

module.exports = { analizar, normalizar };
