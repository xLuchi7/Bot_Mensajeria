// Claude escribe en Markdown (**negrita**, ## títulos, [texto](url), tablas), pero
// WhatsApp tiene su propio formato: *negrita*, _cursiva_, ~tachado~, ```monoespaciado```
// y listas con "- ". Sin esto al cliente le llegaban los asteriscos y numerales sueltos.
// Se aplica a la respuesta antes de guardarla y mandarla.

// Marcas en línea (fuera de bloques ``` ```).
function enLinea(linea) {
  return linea
    // ***texto*** → *_texto_* (negrita + cursiva)
    .replace(/\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g, '*_$1_*')
    // **texto** y __texto__ → *texto*
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '*$1*')
    .replace(/(^|[^\w])__(?=\S)(.+?)(?<=\S)__(?!\w)/g, '$1*$2*')
    // ~~texto~~ → ~texto~
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, '~$1~')
    // [texto](url) → texto: url (si el texto ya es la url, queda solo la url)
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, (_, texto, url) => (texto.trim() === url ? url : `${texto.trim()}: ${url}`))
    // Negrita vacía o duplicada que pudo quedar: **  ** → nada
    .replace(/\*{2,}/g, '*');
}

function aWhatsApp(texto) {
  if (!texto) return texto;
  const salida = [];
  let enCodigo = false;
  for (const original of String(texto).split('\n')) {
    if (/^\s*```/.test(original)) {
      enCodigo = !enCodigo;
      salida.push(original);
      continue;
    }
    if (enCodigo) {
      salida.push(original);
      continue;
    }
    let linea = original;

    // Separadores: --- / *** / ___ y la fila |---|---| de las tablas → se sacan.
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(linea) || /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(linea)) continue;

    // Títulos (# a ######) → línea en negrita.
    const titulo = linea.match(/^\s*#{1,6}\s+(.+?)\s*#*\s*$/);
    if (titulo) {
      const limpio = titulo[1].replace(/\*+/g, '').trim();
      salida.push(limpio ? `*${limpio}*` : '');
      continue;
    }

    // Filas de tabla | a | b | → a · b
    if (/^\s*\|.*\|\s*$/.test(linea)) {
      linea = linea.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim()).filter(Boolean).join(' · ');
    }

    // Viñetas "* item" o "+ item" → "- item" (un "*" al principio se confunde con negrita).
    linea = linea.replace(/^(\s*)[*+]\s+/, '$1- ');

    // Citas "> texto": WhatsApp también las usa, quedan igual.
    salida.push(enLinea(linea));
  }
  return salida.join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\s*\n|\s+$/g, '');
}

module.exports = { aWhatsApp };
