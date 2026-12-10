const { ejecutar, sql } = require('./db');
const logs = require('./logService');

// Menú de bienvenida (Clientes.menuBienvenida, JSON que arma el sistema del Cliente; hoy AguirreSRL > Configuración WhatsApp).
// Con un mensaje que es solo un saludo ("hola", "buenas tardes", "una consulta"), o cuando escribe MENU, el bot
// manda una lista nativa de WhatsApp (interactive list, hasta 10 opciones) en vez de pasar por Claude. Al tocar una opción:
//   compra     → botón de compra online (perfil pasajes, /linkCompra)        sin compra online → sigue Claude
//   mi_pasaje  → sus pasajes con el botón de Mi pasaje (perfil pasajes)       sin pasajes al número → sigue Claude
//   humano     → revisión humana (tipo: pide_persona | reclamo | accion_equipo) con `respuesta` como mensaje al cliente
//   texto      → `respuesta` fija, sin Claude (ej. "Contame tu consulta")
//   bot        → sigue Claude como siempre (el título de la opción queda como mensaje del cliente)
// Cualquier otro mensaje (una pregunta concreta) lo contesta Claude: el menú nunca frena una venta por chat.
// JSON: { activo, texto, boton, pie, opciones: [{ id, titulo, descripcion, accion, respuesta, tipo }] }. `{saludo}` en el
// texto = "buen día" / "buenas tardes" / "buenas noches" (hora Argentina).

const CACHE_MS = 30 * 1000;
const PREFIJO_ID = 'menu_';
const ACCIONES = new Set(['compra', 'mi_pasaje', 'humano', 'texto', 'bot']);
const TIPOS_HUMANO = new Set(['pide_persona', 'reclamo', 'accion_equipo']);

const corto = (v, max) => String(v ?? '').trim().slice(0, max);

// Lo que llega de la base se limpia acá (límites de Meta): un JSON roto o sin opciones = sin menú (sigue Claude).
function validar(json) {
  let m;
  try { m = JSON.parse(json); } catch { return null; }
  if (!m || m.activo !== true || !Array.isArray(m.opciones)) return null;
  const ids = new Set();
  const opciones = [];
  for (const o of m.opciones.slice(0, 10)) {
    const id = corto(o?.id, 40).replace(/[^\w-]/g, '');
    const titulo = corto(o?.titulo, 24);
    if (!id || !titulo || ids.has(id)) continue;
    ids.add(id);
    opciones.push({
      id,
      titulo,
      descripcion: corto(o.descripcion, 72),
      accion: ACCIONES.has(o.accion) ? o.accion : 'bot',
      respuesta: corto(o.respuesta, 1000),
      tipo: TIPOS_HUMANO.has(o.tipo) ? o.tipo : 'pide_persona',
    });
  }
  const texto = corto(m.texto, 1000);
  if (!opciones.length || !texto) return null;
  return { texto, boton: corto(m.boton, 20) || 'Ver opciones', pie: corto(m.pie, 60), opciones };
}

const menus = new Map(); // clienteId -> { menu, hasta }
let sinProcedure = false;
async function getMenu(clienteId) {
  if (sinProcedure) return null;
  const g = menus.get(clienteId);
  if (g && g.hasta > Date.now()) return g.menu;
  let menu = null;
  try {
    const r = await ejecutar('dbo.usp_Bot_ClienteMenuBienvenida', { clienteId: [sql.Int, clienteId] });
    const json = r.recordset[0]?.menuBienvenida;
    menu = json ? validar(json) : null;
    if (json && !menu) logs.warn('menu_bienvenida_invalido', { clienteId, detalle: String(json).slice(0, 500) });
  } catch (err) {
    if (/Could not find stored procedure/i.test(err.message)) {
      sinProcedure = true;
      console.warn('[menu] Falta dbo.usp_Bot_ClienteMenuBienvenida (correr el SQL nuevo): sin menú de bienvenida');
      return null;
    }
    // Si la base falla justo acá, sigue Claude como siempre.
    console.error(`[menu] No se pudo leer el menú del cliente ${clienteId}:`, err.message);
    return null;
  }
  menus.set(clienteId, { menu, hasta: Date.now() + CACHE_MS });
  if (menus.size > 5000) menus.delete(menus.keys().next().value);
  return menu;
}

function normalizar(texto) {
  return String(texto || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/(\w)\1{2,}/g, '$1')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// Palabras de un saludo o de "quiero consultar algo" sin decir qué: si el mensaje es solo eso, va el menú.
const PALABRAS_SALUDO = new Set([
  'hola', 'ola', 'holis', 'buenas', 'buenos', 'buen', 'buena', 'dia', 'dias', 'tarde', 'tardes', 'noche', 'noches',
  'que', 'tal', 'como', 'estas', 'esta', 'estan', 'andas', 'anda', 'va', 'todo', 'bien', 'hey', 'ey', 'hi', 'hello',
  'saludos', 'info', 'informacion', 'consulta', 'consultita', 'consultar', 'una', 'un', 'queria', 'quisiera', 'quiero',
  'hacer', 'necesito', 'por', 'favor', 'porfa', 'disculpe', 'disculpa', 'perdon', 'molestia', 'molestar', 'te', 'le',
  'les', 'señor', 'senor', 'senora', 'señora', 'ayuda', 'me', 'podrias', 'podria', 'pueden', 'puede', 'ayudar', 'y', 'a',
]);
const PIDE_MENU = new Set(['menu', 'el menu', 'ver menu', 'menu principal', 'opciones', 'ver opciones', 'inicio', 'volver al menu']);

function esSaludo(texto) {
  const t = normalizar(texto);
  if (!t) return true; // solo un emoji o signos
  // "holaa", "buenass": letras repetidas se cuentan una vez (ninguna palabra de la lista tiene letras dobles)
  return t.split(' ').every(p => PALABRAS_SALUDO.has(p.replace(/(\w)\1+/g, '$1')));
}

function pideMenu(texto) {
  return PIDE_MENU.has(normalizar(texto));
}

function saludoDelMomento() {
  const hora = new Date(Date.now() - 3 * 60 * 60 * 1000).getUTCHours();
  return hora >= 5 && hora < 12 ? 'buen día' : hora >= 12 && hora < 20 ? 'buenas tardes' : 'buenas noches';
}

const NOTA_MENU = '(Se envió el menú de opciones:';

// Va el menú: lo pidió (MENU) o el mensaje es solo un saludo, aunque la charla siga en curso (un "hola" suelto es
// empezar de nuevo). Si lo último que mandó el bot ya fue el menú, el saludo lo contesta Claude (no se repite).
// ultimoDelBot: texto del último turno del bot en el historial ('' si no hay).
async function menuSiCorresponde(clienteId, texto, ultimoDelBot) {
  const yaFueMenu = String(ultimoDelBot || '').split('\n').pop().startsWith(NOTA_MENU);
  if (!pideMenu(texto) && !(esSaludo(texto) && !yaFueMenu)) return null;
  return getMenu(clienteId);
}

// Mensaje interactive list de WhatsApp + la nota que queda en el historial (Claude sabe que ya lo mandó).
function armarLista(menu) {
  const cuerpo = menu.texto.split('{saludo}').join(saludoDelMomento());
  const interactive = {
    type: 'list',
    body: { text: cuerpo },
    action: {
      button: menu.boton,
      sections: [{
        title: 'Opciones',
        rows: menu.opciones.map(o => ({ id: PREFIJO_ID + o.id, title: o.titulo, ...(o.descripcion ? { description: o.descripcion } : {}) })),
      }],
    },
  };
  if (menu.pie) interactive.footer = { text: menu.pie };
  const nota = `${cuerpo}\n${NOTA_MENU} ${menu.opciones.map(o => o.titulo).join(', ')})`;
  // Si Meta rechaza la lista, sale como texto con las opciones (el cliente igual puede escribir lo que necesita).
  const textoPlano = `${cuerpo}\n\n${menu.opciones.map(o => `• ${o.titulo}`).join('\n')}`;
  return { cuerpo, interactive, nota, textoPlano };
}

// Opción tocada (id del list_reply). null = no es del menú o ya no existe (cambiaron el menú): sigue Claude.
async function opcionElegida(clienteId, opcionId) {
  const id = String(opcionId || '');
  if (!id.startsWith(PREFIJO_ID)) return null;
  const menu = await getMenu(clienteId);
  return menu?.opciones.find(o => o.id === id.slice(PREFIJO_ID.length)) || null;
}

module.exports = { menuSiCorresponde, armarLista, opcionElegida, esSaludo, pideMenu, validar };
