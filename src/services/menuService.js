const { ejecutar, sql } = require('./db');
const logs = require('./logService');

// Menú de bienvenida (Clientes.menuBienvenida, JSON que arma el sistema del Cliente; hoy AguirreSRL > Configuración WhatsApp).
// Cuándo va (cuandoMenu): SIEMPRE que alguien saluda o pide el menú (aunque la charla siga y aunque ya se haya mandado), y en el primer
// mensaje de una conversación nueva aunque sea una pregunta: ahí sale el menú y después Claude contesta la pregunta. No va si arranca queriendo comprar ("quiero un pasaje para el 22"): sigue Claude directo.
// Cómo sale (armarMenu): UN solo mensaje con botones: las 2 primeras opciones (hoy Comprar pasaje y Estado de mi pasaje) + "Ver opciones",
// que abre la lista con todas (con 3 opciones o menos, todas como botones). Al tocar una opción:
//   compra     → botón de compra online (perfil pasajes, /linkCompra)        sin compra online → sigue Claude
//   mi_pasaje  → sus pasajes con el botón de Mi pasaje (perfil pasajes)       sin pasajes al número → sigue Claude
//   humano     → revisión humana (tipo: pide_persona | reclamo | accion_equipo) con `respuesta` como mensaje al cliente
//   texto      → `respuesta` fija, sin Claude
//   escribir   → no se responde nada: el cliente escribe su consulta y la contesta Claude
//   bot        → sigue Claude como siempre (el título de la opción queda como mensaje del cliente)
// JSON: { activo, texto, boton, pie, opciones: [{ id, titulo, descripcion, accion, respuesta, tipo }] }. `{saludo}` en el
// texto = "buen día" / "buenas tardes" / "buenas noches" (hora Argentina).

const CACHE_MS = 30 * 1000;
const PREFIJO_ID = 'menu_';
const ID_LISTA = 'menulista'; // botón que manda la lista completa (no empieza con PREFIJO_ID: no choca con una opción)
const ACCIONES = new Set(['compra', 'mi_pasaje', 'humano', 'texto', 'escribir', 'bot']);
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

// "menu", "y el menu?", "mostrame las opciones": menos de 5 palabras y nombra el menú o las opciones.
function pideMenu(texto) {
  const t = normalizar(texto);
  if (PIDE_MENU.has(t)) return true;
  const p = t.split(' ');
  return p.length <= 5 && p.some(w => w === 'menu' || w === 'opciones');
}

// "hola que onda", "buenas gente": arranca con un saludo, es corto y no trae una consulta.
const ARRANCA_SALUDO = /^(hola|ola|holis|holaa+|buen[a-z]*|hey|ey|hi|hello|que tal|como estas|saludos)\b/;
const TRAE_CONSULTA = /precio|horario|cuant|salida|sale\b|llega|parada|equipaje|mascota|devol|cancel|reclam|cambi|mi pasaje|\d/;
function esSaludoCorto(texto) {
  const t = normalizar(texto);
  return ARRANCA_SALUDO.test(t) && t.split(' ').length <= 4 && !TRAE_CONSULTA.test(t) && !quiereComprar(texto);
}

function saludoDelMomento() {
  const hora = new Date(Date.now() - 3 * 60 * 60 * 1000).getUTCHours();
  return hora >= 5 && hora < 12 ? 'buen día' : hora >= 12 && hora < 20 ? 'buenas tardes' : 'buenas noches';
}

const NOTA_MENU = '(Se envió el menú de opciones:';

// Arranca queriendo comprar: no se le frena la venta con el menú (Claude le manda el link o busca el viaje).
// "mi pasaje", devolución, cambio o reclamo no cuentan (esos los ordena el menú).
function quiereComprar(texto) {
  const t = normalizar(texto);
  if (/\bmis? pasajes?\b|devol|cancel|reclam|cambi/.test(t)) return false;
  return /\b(compr\w*|boletos?|reserv\w*|viajar|disponibilidad|pasajes?|lugar(es)?|asientos?)\b/.test(t);
}

// 'solo' = va el menú en vez de Claude; 'antes' = va el menú y después contesta Claude; null = sin menú.
// conversacionNueva: primer mensaje del chat o pasaron horasConversacionNueva desde lo último que se habló.
function cuandoMenu(texto, { conversacionNueva }) {
  if (pideMenu(texto) || esSaludo(texto) || esSaludoCorto(texto)) return 'solo';
  if (conversacionNueva && !quiereComprar(texto)) return 'antes';
  return null;
}

// Título de botón (WhatsApp: hasta 20): si no entra, sin el emoji del principio.
function tituloBoton(titulo) {
  return (titulo.length > 20 ? titulo.replace(/^[^\p{L}\p{N}]+/u, '') : titulo).slice(0, 20);
}

function listaDe(menu, cuerpo, opciones = menu.opciones) {
  const interactive = {
    type: 'list',
    body: { text: cuerpo },
    action: {
      button: menu.boton,
      sections: [{
        title: 'Opciones',
        rows: opciones.map(o => ({ id: PREFIJO_ID + o.id, title: o.titulo, ...(o.descripcion ? { description: o.descripcion } : {}) })),
      }],
    },
  };
  if (menu.pie) interactive.footer = { text: menu.pie };
  return interactive;
}

// Botones a la vista: hasta 3 opciones todas; si no, las 2 primeras + el botón de la lista completa (respaldo de la lista).
function botonesDe(menu, cuerpo, opciones) {
  const botones = opciones.length <= 3
    ? opciones.map(o => ({ id: PREFIJO_ID + o.id, title: tituloBoton(o.titulo) }))
    : [...opciones.slice(0, 2).map(o => ({ id: PREFIJO_ID + o.id, title: tituloBoton(o.titulo) })), { id: ID_LISTA, title: menu.boton }];
  const interactive = {
    type: 'button',
    body: { text: cuerpo },
    action: { buttons: botones.map(b => ({ type: 'reply', reply: b })) },
  };
  if (menu.pie) interactive.footer = { text: menu.pie };
  return interactive;
}

// Siempre botones a la vista (hasta 3 opciones todas; si no, 2 + "Ver opciones" que abre la lista). Respaldo si Meta los rechaza: la lista.
function menuDe(menu, cuerpo, opciones) {
  const lista = listaDe(menu, cuerpo, opciones);
  const botones = botonesDe(menu, cuerpo, opciones);
  return { interactive: botones, respaldo: lista };
}

// Menú de bienvenida: UN solo mensaje (menuDe: hasta 3 opciones todas como botones; si no, las 2 primeras + "Ver opciones" que abre la
// lista completa) + respaldo por si Meta lo rechaza + texto plano si rechaza todo + la nota que queda en el historial (Claude sabe que ya lo mandó).
function armarMenu(menu) {
  const cuerpo = menu.texto.split('{saludo}').join(saludoDelMomento());
  const nota = `${cuerpo}\n${NOTA_MENU} ${menu.opciones.map(o => o.titulo).join(', ')})`;
  const textoPlano = `${cuerpo}\n\n${menu.opciones.map(o => `• ${o.titulo}`).join('\n')}`;
  return { cuerpo, ...menuDe(menu, cuerpo, menu.opciones), nota, textoPlano };
}

// Tocó el botón de la lista completa (respaldo con botones): la lista sola (se abre con un toque).
function armarListaCompleta(menu) {
  const cuerpo = 'Estas son todas las opciones 👇';
  const lista = listaDe(menu, cuerpo);
  const textoPlano = `${cuerpo}\n\n${menu.opciones.map(o => `• ${o.titulo}`).join('\n')}`;
  return { cuerpo, interactive: lista, respaldo: null, nota: `${cuerpo}\n${NOTA_MENU} ${menu.opciones.map(o => o.titulo).join(', ')})`, textoPlano };
}

// Opción tocada (id del button_reply / list_reply). null = no es del menú o ya no existe (cambiaron el menú): sigue Claude.
// El botón de la lista completa vuelve como { accion: 'lista', menu }.
async function opcionElegida(clienteId, opcionId) {
  const id = String(opcionId || '');
  if (id !== ID_LISTA && !id.startsWith(PREFIJO_ID)) return null;
  const menu = await getMenu(clienteId);
  if (!menu) return null;
  if (id === ID_LISTA) return { id, titulo: menu.boton, accion: 'lista', menu };
  return menu.opciones.find(o => o.id === id.slice(PREFIJO_ID.length)) || null;
}

module.exports = { cuandoMenu, esSaludoCorto, getMenu, armarMenu, armarListaCompleta, opcionElegida, esSaludo, pideMenu, quiereComprar, validar };
