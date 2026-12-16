const logs = require('./logService');
const { ejecutar: ejecutarSql, sql } = require('./db');

// Perfil 'pasajes' (Clientes.tipoNegocio): negocios que venden pasajes de micro y
// ya tienen su propio sistema (hoy Aguirre SRL). El bot NO lee ni escribe la base
// de ese sistema: le pregunta a su API (Clientes.apiExternaUrl, Bearer
// apiExternaToken) y el sistema aplica sus reglas (asientos libres, bloqueo por
// viaje, a quién le toca la venta). Endpoints (todos POST + JSON):
//   /viajes { texto?, fechaDesde?, fechaHasta? }  viajes con lugares libres y precios
//   /asientos { idViaje }                         asientos libres (cama / semicama)
//   /misPasajes { userIdChat }                    pasajes del número de WhatsApp (todos: oficina, bot u online) + link firmado de Mi pasaje
//   /reservar { telefonoWhatsApp, userIdChat, nombreContacto, dniContacto, observaciones, asientos: [...] }  (sin PROMO EFECTIVO: el bot vende sin efectivo)
//   /linkCompra { userIdChat }                     link de compra online (url + textos); ok false = seguir por chat
//   /linkMiPasaje { userIdChat, numeroPasaje }     link de "Mi pasaje" (la página pide el DNI; nunca trae datos del pasaje)
//   /paradas {}                                   recorrido y paradas de cada servicio (va siempre en el system prompt)
// Los dos links salen como un botón de WhatsApp (interactive cta_url) con los textos que arma el sistema: con el link de
// compra el cliente arma su pasaje y lo paga solo con Mercado Pago; el sistema le avisa por este chat cuando queda pago.
// Después de reservar, el código (no Claude) manda MENSAJE_DERIVACION y pausa el
// chat: sigue una persona del negocio (la que el sistema asignó), que cobra y
// carga el pasaje. El sistema reactiva el bot en el chat al vender o liberar.

const TIMEOUT_MS = 12000;
const MAX_RESULTADO = 6000; // lo que se le pasa a Claude de cada respuesta (tokens)

const MENSAJE_DERIVACION = '¡Perfecto, {nombre}! Ya te guardé el lugar para el viaje a {destino} del {fecha} ({asientos}). Ahora te paso con {usuario}, que te arma todo para el pago. En un ratito te escribe 🙌';
// Sin nadie asignado (fuera de horario): no se promete un nombre.
const MENSAJE_DERIVACION_SIN_ASIGNAR = '¡Perfecto, {nombre}! Ya te guardé el lugar para el viaje a {destino} del {fecha} ({asientos}). En un ratito te escribe alguien del equipo para armar todo el pago 🙌';

const tools = [
  {
    name: 'enviar_link_compra',
    description: 'Le manda al cliente el botón para COMPRAR su pasaje online: elige el viaje, las fechas, los asientos, carga sus datos y paga con Mercado Pago (tarjeta de crédito, débito, dinero en cuenta o QR); al pagar le llega el pasaje y la factura. Llamala cuando el cliente dice que quiere sacar, comprar o reservar un pasaje; no cuando solo pregunta si hay viajes, lugares, horarios o precios (eso se contesta por chat). Después de llamarla no escribas nada: el sistema manda el botón con su texto. Si devuelve que no está disponible, seguí la venta por chat como siempre.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'ver_mis_pasajes',
    description: 'Busca los pasajes que ya compró el cliente por su número de WhatsApp (todos: comprados en la oficina, por este chat u online) y le manda sus datos (pasaje, viaje, fecha, horario y asiento) con un botón para ver el pasaje completo, el PDF y la factura. Usala SIEMPRE primero cuando pregunta por un pasaje que ya compró (cuándo viaja, su horario, su asiento, el PDF, la factura, "mi pasaje"). No necesita datos: el sistema usa el número del chat. Si encuentra, no escribas nada más. Si no encuentra, pedile el número de pasaje y usá enviar_link_mi_pasaje.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'enviar_link_mi_pasaje',
    description: 'Le manda al cliente el botón para VER un pasaje que ya compró (viaje, horario, asiento, paradas, PDF del pasaje y factura). La página le pide su DNI. Usala solo si ver_mis_pasajes no encontró sus pasajes (u otro pasaje que no está a su número) y el cliente pregunta por su asiento, el PDF o la factura de un pasaje comprado (las paradas y terminales contestalas con "Recorridos y paradas", sin esta tool). Necesita el número de pasaje: si no lo dio, pedíselo antes (está en el ticket o en el mensaje de la compra) y no la llames sin él. Después de llamarla no escribas nada.',
    input_schema: {
      type: 'object',
      properties: { numeroPasaje: { type: 'string', description: 'Número de pasaje tal como lo dio el cliente (solo dígitos)' } },
      required: ['numeroPasaje'],
    },
  },
  {
    name: 'buscar_viajes',
    description: 'Busca los viajes disponibles en el sistema (desde hoy) con su fecha, horario, lugares libres y precios. Llamala SIEMPRE antes de hablar de horarios, fechas, disponibilidad o precios: nunca los respondas de memoria. "texto" filtra por destino, origen o nombre del viaje (ej: "salta", "buenos aires"); vacío trae todos. Por defecto busca 7 días: si piden otra fecha, pasá fechaDesde y fechaHasta (AAAA-MM-DD, como mucho 31 días). Cada viaje es UN sentido (Ida o Vuelta): para ida y vuelta buscá los dos.',
    input_schema: {
      type: 'object',
      properties: {
        texto: { type: 'string', description: 'Destino u origen, ej: "salta"' },
        fechaDesde: { type: 'string', description: 'AAAA-MM-DD' },
        fechaHasta: { type: 'string', description: 'AAAA-MM-DD' },
      },
      required: [],
    },
  },
  {
    name: 'ver_asientos',
    description: 'Devuelve los asientos LIBRES de un viaje (número y si es cama o semicama) y sus precios. Usala antes de ofrecer o reservar asientos puntuales.',
    input_schema: {
      type: 'object',
      properties: { idViaje: { type: 'integer', description: 'idViaje tal como lo devolvió buscar_viajes' } },
      required: ['idViaje'],
    },
  },
  {
    name: 'reservar_pasajes',
    description: 'Reserva los asientos en el sistema y le pasa la venta a una persona del equipo, que cobra y emite el pasaje. Llamala ÚNICAMENTE cuando el cliente confirmó explícitamente el resumen (viaje/s, asientos y pasajeros con nombre y DNI) en su último mensaje. Nunca la llames en el mismo mensaje en que proponés el resumen. Después de llamarla no escribas nada: el sistema le manda al cliente el mensaje de que ya tiene el lugar y lo atiende una persona.',
    input_schema: {
      type: 'object',
      properties: {
        nombreContacto: { type: 'string', description: 'Nombre de quien escribe (el que compra)' },
        dniContacto: { type: 'string', description: 'DNI de quien compra, si lo dio' },
        observaciones: { type: 'string', description: 'Algo que el equipo tenga que saber (ej: viaja con un bebé)' },
        asientos: {
          type: 'array',
          description: 'Un elemento por asiento y por viaje (ida y vuelta de una persona = 2 elementos)',
          items: {
            type: 'object',
            properties: {
              idViaje: { type: 'integer' },
              numeroAsiento: { type: 'integer' },
              nombrePasajero: { type: 'string', description: 'Nombre y apellido de quien viaja en ese asiento' },
              dniPasajero: { type: 'string', description: 'DNI de quien viaja' },
            },
            required: ['idViaje', 'numeroAsiento', 'nombrePasajero', 'dniPasajero'],
          },
        },
      },
      required: ['nombreContacto', 'asientos'],
    },
  },
];

const NOMBRES = new Set(tools.map(t => t.name));

async function llamarApi(negocio, ruta, cuerpo) {
  if (!negocio.apiExternaUrl || !negocio.apiExternaToken) throw new Error('El Cliente no tiene configurada la API externa (apiExternaUrl / apiExternaToken)');
  const res = await fetch(`${negocio.apiExternaUrl}${ruta}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${negocio.apiExternaToken}` },
    body: JSON.stringify(cuerpo ?? {}),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const texto = await res.text();
  let datos = null;
  try { datos = JSON.parse(texto); } catch { /* se informa abajo */ }
  if (!res.ok || !datos) throw new Error(`API externa ${ruta}: HTTP ${res.status} ${texto.slice(0, 200)}`);
  return datos;
}

function recortar(texto) {
  return texto.length > MAX_RESULTADO ? `${texto.slice(0, MAX_RESULTADO)}…(recortado: pedí más detalle o una fecha más corta)` : texto;
}

function errorInterno(que, err) {
  console.error(`[pasajes] Error al ${que}:`, err.message);
  return `Error: no se pudo ${que} en este momento. Pedile disculpas al cliente y ofrecele que alguien del equipo lo contacte (si acepta o insiste, pasar_a_revision_humana con tipo accion_equipo).`;
}

const texto = (v, max) => String(v ?? '').trim().slice(0, max);

// Foto del mapa ya mandada a ese chat para ese viaje: Claude vuelve a llamar a ver_asientos para confirmar el asiento
// elegido y la foto no se repite por 20 minutos (en memoria: una sola instancia).
const FOTO_REPETIR_MS = 20 * 60 * 1000;
const fotosEnviadas = new Map();
const claveFoto = (clienteId, userId, idViaje) => `${clienteId}:${userId}:${idViaje}`;
function fotoReciente(clienteId, userId, idViaje) {
  return Date.now() - (fotosEnviadas.get(claveFoto(clienteId, userId, idViaje)) || 0) < FOTO_REPETIR_MS;
}
function anotarFoto(clienteId, userId, idViaje) {
  fotosEnviadas.set(claveFoto(clienteId, userId, idViaje), Date.now());
  if (fotosEnviadas.size > 5000) fotosEnviadas.delete(fotosEnviadas.keys().next().value);
}

// Estado del chat en el Portal / ERP (usp_Portal_ChatsListar): este perfil no usa ConsultasArticulo ni Pedidos, así
// que cada tool que salió bien queda en ConsultasPasaje: reservar_pasajes = "pedido" (Pasaje Reservado), el resto =
// "intencion". Nunca frena ni rompe la respuesta.
function registrarConsulta(clienteId, userId, herramienta, detalle) {
  ejecutarSql('dbo.usp_Bot_ConsultaPasajeRegistrar', {
    clienteId: [sql.Int, clienteId],
    userId: [sql.NVarChar(100), userId],
    herramienta: [sql.NVarChar(40), herramienta],
    detalle: [sql.NVarChar(200), texto(detalle, 200)],
  }).catch(err => {
    if (/Could not find stored procedure/i.test(err.message)) console.warn('[pasajes] Falta usp_Bot_ConsultaPasajeRegistrar (correr el SQL nuevo)');
    else console.error('[pasajes] Error al registrar la consulta:', err.message);
  });
}

// Devuelve el texto para Claude. Si la reserva salió, deja los datos en turno.derivacion.
// fotos: la cola de imágenes de la respuesta (claudeService); ver_asientos suma la foto del mapa si la API la manda (imagenUrl).
async function ejecutar(negocio, clienteId, userId, block, turno, fotos = []) {
  const input = block.input || {};

  if (block.name === 'buscar_viajes') {
    try {
      const r = await llamarApi(negocio, '/viajes', { texto: texto(input.texto, 60), fechaDesde: texto(input.fechaDesde, 10), fechaHasta: texto(input.fechaHasta, 10) });
      registrarConsulta(clienteId, userId, 'buscar_viajes', [input.texto, input.fechaDesde, input.fechaHasta].filter(Boolean).join(' '));
      if (!r.viajes?.length) return 'No hay viajes disponibles con ese filtro y en esas fechas. Probá otras fechas o sin filtro.';
      return recortar(JSON.stringify(r.viajes) + (r.hayMas ? '\n(Hay más viajes: estos son los primeros. Si no está el que busca, pedí la fecha o el destino.)' : ''));
    } catch (err) {
      return errorInterno('consultar los viajes', err);
    }
  }

  if (block.name === 'ver_asientos') {
    const idViaje = Number(input.idViaje);
    if (!Number.isInteger(idViaje) || idViaje <= 0) return 'Error: idViaje inválido. Usá el idViaje que devolvió buscar_viajes.';
    try {
      const r = await llamarApi(negocio, '/asientos', { idViaje });
      if (!r.ok) return 'Ese viaje ya no está disponible para reservar. Buscá los viajes de nuevo.';
      registrarConsulta(clienteId, userId, 'ver_asientos', `idViaje ${idViaje}`);
      // Foto del mapa de asientos (la genera el sistema del Cliente): sale por WhatsApp justo antes del texto, una vez por viaje
      const imagenUrl = /^https:\/\//.test(String(r.imagenUrl || '')) ? r.imagenUrl : '';
      const yaEnviada = fotoReciente(clienteId, userId, idViaje);
      const conFoto = Boolean(imagenUrl) && !yaEnviada && !fotos.some(f => f.idViaje === idViaje);
      if (conFoto) {
        fotos.push({ nombre: texto(r.imagenTitulo, 200) || 'Asientos libres', urls: [imagenUrl], idViaje });
        anotarFoto(clienteId, userId, idViaje);
      }
      const notaFoto = conFoto
        ? '\n(La foto del mapa con los asientos libres de este viaje le llega al cliente justo antes de tu mensaje: no le listes todos los números, pedile que elija su asiento mirando la foto.)'
        : (imagenUrl && yaEnviada ? '\n(La foto del mapa de este viaje ya se la mandaste hace un rato: no se la vuelvas a prometer.)' : '');
      return recortar(JSON.stringify({ viaje: r.viaje, libres: r.libres })) + notaFoto;
    } catch (err) {
      return errorInterno('consultar los asientos', err);
    }
  }

  // Pasajes del número del chat: el sistema arma el texto con los datos (Claude no los reescribe) y el link firmado de Mi pasaje.
  if (block.name === 'ver_mis_pasajes') {
    if (turno.boton) return 'El botón ya sale en esta respuesta: no escribas nada más.';
    try {
      const r = await llamarApi(negocio, '/misPasajes', { userIdChat: userId });
      const url = /^https:\/\//.test(String(r.url || '')) ? r.url : '';
      if (!r.ok || !r.encontrados || !url) {
        return 'No hay pasajes guardados con el número de WhatsApp de este chat. Pedile el número de pasaje (está en el ticket o en el mensaje de la compra) y usá enviar_link_mi_pasaje.';
      }
      turno.boton = {
        url,
        encabezado: texto(r.encabezado, 60),
        cuerpo: texto(r.cuerpo, 1024),
        boton: texto(r.boton, 20) || 'Ver mi pasaje',
        tipo: 'mi_pasaje',
      };
      return 'Listo: el sistema le manda sus pasajes con el botón. No escribas nada más.';
    } catch (err) {
      return errorInterno('buscar sus pasajes', err);
    }
  }

  // Opción "Confirmación de fecha" del menú (no es una tool de Claude): botón a /ConfirmarFecha
  if (block.name === 'enviar_link_confirmar_fecha') {
    try {
      const r = await llamarApi(negocio, '/linkConfirmarFecha', { userIdChat: userId });
      const url = /^https:\/\//.test(String(r.url || '')) ? r.url : '';
      if (!r.ok || !url) return 'No se pudo armar el link para confirmar la fecha.';
      turno.boton = { url, encabezado: texto(r.encabezado, 60), cuerpo: texto(r.cuerpo, 1000) || 'Tocá el botón para confirmar la fecha de tu pasaje.', boton: texto(r.boton, 20) || 'Confirmar mi fecha', tipo: 'confirmar_fecha' };
      return 'Botón listo.';
    } catch (err) {
      return errorInterno('armar el link para confirmar la fecha', err);
    }
  }

  if (block.name === 'enviar_link_compra' || block.name === 'enviar_link_mi_pasaje') {
    if (turno.boton) return 'El botón ya sale en esta respuesta: no escribas nada más.';
    const esCompra = block.name === 'enviar_link_compra';
    // Modo información (tocó Horarios y precios, Paradas, Preguntame lo que sea... y no dijo que quiere comprar): sin link.
    // Si en esa misma respuesta ya escribió la información, claudeService la manda tal cual (turno.linkBloqueado).
    if (esCompra && (turno.opcionMenu || turno.modoInformacion)) {
      turno.linkBloqueado = true;
      return 'No mandes el link: el cliente está pidiendo información, no comprar. Contestale por chat lo que preguntó; al final podés preguntarle si quiere que le mandes el link para comprar.';
    }
    const numeroPasaje = String(input.numeroPasaje ?? '').replace(/\D/g, '').slice(0, 10);
    if (!esCompra && !numeroPasaje) return 'Falta el número de pasaje: pedíselo al cliente (está en el ticket o en el mensaje de la compra).';
    try {
      const r = await llamarApi(negocio, esCompra ? '/linkCompra' : '/linkMiPasaje', esCompra ? { userIdChat: userId } : { userIdChat: userId, numeroPasaje });
      // origen 'menu': el cliente tocó Comprar pasaje en el menú de bienvenida, no lo pidió Claude
      if (esCompra) registrarConsulta(clienteId, userId, input.origen === 'menu' ? 'menu_link_compra' : 'enviar_link_compra', r.ok ? 'link enviado' : 'compra online no disponible');
      const url = /^https:\/\//.test(String(r.url || '')) ? r.url : '';
      if (!r.ok || !url) {
        return esCompra
          ? 'La compra online no está disponible ahora: seguí la venta por chat como siempre, sin mencionar el link.'
          : `No se pudo armar el link: ${String(r.error || 'el sistema lo rechazó').replace(/\.+$/, '')}.`;
      }
      turno.boton = {
        url,
        encabezado: texto(r.encabezado, 60),
        cuerpo: texto(r.cuerpo, 1000) || (esCompra ? 'Tocá el botón para comprar tu pasaje.' : 'Tocá el botón para ver tu pasaje.'),
        boton: texto(r.boton, 20) || (esCompra ? 'Comprar pasaje' : 'Ver mi pasaje'),
        tipo: esCompra ? 'compra' : 'mi_pasaje',
      };
      return 'Botón listo: el sistema se lo manda al cliente. No escribas nada más.';
    } catch (err) {
      return errorInterno(esCompra ? 'armar el link de compra' : 'armar el link del pasaje', err);
    }
  }

  if (block.name === 'reservar_pasajes') {
    if (turno.derivacion) return 'Ya reservaste en esta respuesta: no reserves otra vez.';
    const asientos = Array.isArray(input.asientos) ? input.asientos.slice(0, 10) : [];
    const invalidos = asientos.filter(a => !Number.isInteger(Number(a?.idViaje)) || !Number.isInteger(Number(a?.numeroAsiento)) || !texto(a?.nombrePasajero, 150));
    if (!asientos.length || invalidos.length) return 'Error: cada asiento necesita idViaje, numeroAsiento y el nombre del pasajero. Pedile al cliente lo que falte antes de reservar.';
    try {
      const r = await llamarApi(negocio, '/reservar', {
        telefonoWhatsApp: userId,
        userIdChat: userId,
        nombreContacto: texto(input.nombreContacto, 150),
        dniContacto: texto(input.dniContacto, 20),
        observaciones: texto(input.observaciones, 500),
        asientos: asientos.map(a => ({
          idViaje: Number(a.idViaje),
          numeroAsiento: Number(a.numeroAsiento),
          nombrePasajero: texto(a.nombrePasajero, 150),
          dniPasajero: texto(a.dniPasajero, 20),
        })),
      });
      if (!r.ok) return `No se pudo reservar: ${String(r.error || 'el sistema lo rechazó').replace(/\.+$/, '')}. Explicale al cliente y ofrecele otra opción (otro asiento u otro viaje).`;
      turno.derivacion = { ...r, nombreContacto: texto(input.nombreContacto, 150) };
      registrarConsulta(clienteId, userId, 'reservar_pasajes', `Reserva ${r.idReserva}`);
      logs.info('reserva_bot_creada', { clienteId, userId, detalle: { idReserva: r.idReserva, asignadaA: r.asignadaA, estado: r.estado, asientos: r.asientos } });
      return `Reserva N° ${r.idReserva} creada. No escribas nada más: el sistema le avisa al cliente.`;
    } catch (err) {
      return errorInterno('reservar los asientos', err);
    }
  }

  return `Tool desconocida: ${block.name}`;
}

// Recorrido y paradas de cada servicio (/paradas del sistema del Cliente). Van SIEMPRE en el system prompt (claudeService),
// no en una tool: así Claude nunca contesta paradas o terminales de memoria. Caché en memoria por Cliente (10 min) para no
// pedirlo en cada mensaje y para que el texto no cambie entre mensajes (el prompt se lee de caché). Si la API falla se usa
// la última copia buena; sin ninguna, el prompt lo dice y Claude no inventa.
const PARADAS_CACHE_MS = 10 * 60 * 1000;
const paradasCache = new Map();

const DIAS_PARADA = ['día de salida', 'día siguiente'];
const diaParada = dia => DIAS_PARADA[dia] || `${dia} días después de la salida`;
// "INGRESO A TERMINAL" -> "ingreso a terminal" (el sistema los guarda en mayúsculas o como vengan)
const detalleParada = d => {
  const limpio = String(d || '').trim();
  return limpio && limpio === limpio.toUpperCase() ? limpio.toLowerCase() : limpio;
};

function textoParadas(servicios) {
  return servicios.map(s => {
    const titulo = `${s.servicio} (${s.sentido}): de ${s.origen} a ${s.destino}`;
    if (!s.paradas?.length) return `${titulo}\n- Sin paradas cargadas en el sistema.`;
    const lineas = s.paradas.map((p, i) => {
      const cuando = p.horario ? `${p.horario} hs (${diaParada(p.dia)})` : `sin horario (${diaParada(p.dia)})`;
      const detalle = detalleParada(p.detalle);
      return `${i + 1}. ${p.nombre} - ${cuando}${detalle ? ` - ${detalle}` : ''}`;
    });
    return `${titulo}\n${lineas.join('\n')}`;
  }).join('\n\n');
}

// Texto listo para el prompt, o '' si nunca se pudo leer.
async function paradasParaPrompt(negocio, clienteId) {
  const guardado = paradasCache.get(clienteId);
  if (guardado && Date.now() - guardado.momento < PARADAS_CACHE_MS) return guardado.texto;
  try {
    const r = await llamarApi(negocio, '/paradas', {});
    if (!r.ok || !Array.isArray(r.servicios)) throw new Error(`respuesta sin servicios: ${JSON.stringify(r).slice(0, 200)}`);
    const nuevo = textoParadas(r.servicios);
    paradasCache.set(clienteId, { texto: nuevo, momento: Date.now() });
    return nuevo;
  } catch (err) {
    console.error('[pasajes] Error al leer las paradas:', err.message);
    // Se reintenta en 1 minuto, no en cada mensaje
    if (guardado) paradasCache.set(clienteId, { texto: guardado.texto, momento: Date.now() - PARADAS_CACHE_MS + 60 * 1000 });
    return guardado?.texto || '';
  }
}

// "5/12/2026" -> "viernes 5/12"
function fechaLinda(ddmmaaaa) {
  const [d, m, a] = String(ddmmaaaa || '').split('/').map(Number);
  if (!d || !m || !a) return ddmmaaaa || '';
  const dia = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'][new Date(Date.UTC(a, m - 1, d)).getUTCDay()];
  return `${dia} ${d}/${m}`;
}

// "SAN SALVADOR DE JUJUY" -> "San Salvador de Jujuy" (los destinos vienen en mayúsculas del sistema)
function nombrePropio(texto) {
  const chicas = new Set(['de', 'del', 'la', 'las', 'los', 'y']);
  return String(texto || '').toLowerCase().split(/\s+/).filter(Boolean)
    .map((p, i) => (i > 0 && chicas.has(p) ? p : p[0].toUpperCase() + p.slice(1))).join(' ');
}

function listaAsientos(numeros) {
  if (numeros.length === 1) return `asiento ${numeros[0]}`;
  return `asientos ${numeros.slice(0, -1).join(', ')} y ${numeros[numeros.length - 1]}`;
}

// Mensaje fijo de derivación con los datos reales de la reserva (lo arma el código, no Claude).
function mensajeDerivacion(negocio, derivacion) {
  const asientos = derivacion.asientos || [];
  const ida = asientos.find(a => a.tipoPasaje === 'Ida') || asientos[0] || {};
  const tramos = [...new Set(asientos.map(a => a.tipoPasaje))];
  const numeros = asientos.filter(a => a.tipoPasaje === (ida.tipoPasaje || 'Ida')).map(a => a.numeroAsiento);
  const textoAsientos = tramos.length > 1 ? `${listaAsientos(numeros)}, ida y vuelta` : listaAsientos(numeros);
  const nombre = String(derivacion.nombreContacto || '').trim().split(/\s+/)[0] || '';
  const asignada = Boolean(derivacion.asignadaA);
  const plantilla = negocio.mensajeDerivacion || (asignada ? MENSAJE_DERIVACION : MENSAJE_DERIVACION_SIN_ASIGNAR);
  const valores = {
    '{nombre}': nombre,
    '{destino}': nombrePropio(ida.destino),
    '{fecha}': fechaLinda(ida.fecha),
    '{horario}': ida.horario || '',
    '{asientos}': textoAsientos,
    '{usuario}': asignada ? derivacion.asignadaA : 'alguien del equipo',
  };
  let mensaje = plantilla;
  for (const [variable, valor] of Object.entries(valores)) mensaje = mensaje.split(variable).join(valor);
  // Sin nombre no queda "¡Perfecto, !".
  return mensaje.replace(/,\s*!/g, '!').replace(/\s{2,}/g, ' ').trim();
}

// El cliente dice que quiere comprar / reservar / el link (no una pregunta de horarios, precios o lugares): sale del modo información.
const QUIERE_COMPRAR = /\b(compr(o|ar|arlo|arla|arlos|arlas|amos|emos)|reserv(o|ar|ame|amelo|amelos|enme|alo|alos)|sac(a|o|ar|arlo|arlos|ame|amelo|amelos|arme)|quiero (el|ese|un|una|los|esos|las|dos|tres|cuatro|\d+) ?(pasajes?|boletos?|lugar(es)?|asientos?)|me (lo|los|la|las) llevo|(link|enlace|boton) (de|para) (compra|comprar|pagar)|pasame el (link|enlace|boton))\b/;
// También acepta el link que el bot le ofreció en su último mensaje ("¿Querés que te mande el link?" -> "sí", "dale").
const ACEPTA = /^\W*(si+|sip|dale|ok|oka|okey|bueno|listo|de una|obvio|claro|perfecto|genial|por favor|porfa|mand(a|ame|amelo|alo)|pas(ame|amelo|alo))\b/;
const normalizar = texto => String(texto || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const quiereComprar = (texto, ultimoDelBot = '') => {
  const t = normalizar(texto);
  return QUIERE_COMPRAR.test(t) || (/\b(link|enlace|boton)\b[^?]*\?/.test(normalizar(ultimoDelBot)) && ACEPTA.test(t));
};

module.exports = { tools, NOMBRES, ejecutar, mensajeDerivacion, llamarApi, paradasParaPrompt, quiereComprar, MENSAJE_DERIVACION };
