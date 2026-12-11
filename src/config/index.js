module.exports = {
  port: process.env.PORT || 3000,
  meta: {
    appSecret: process.env.META_APP_SECRET,
    verifyToken: process.env.META_VERIFY_TOKEN,
    whatsappToken: process.env.WHATSAPP_ACCESS_TOKEN,
    instagramToken: process.env.INSTAGRAM_ACCESS_TOKEN,
    facebookToken: process.env.FACEBOOK_ACCESS_TOKEN,
    apiVersion: process.env.META_API_VERSION || 'v25.0',
  },
  // Misma clave que TOKEN_ENC_KEY del Portal: para leer el token de WhatsApp de
  // cada Cliente que se conectó solo (Embedded Signup) y su Gmail propio.
  tokenEncKey: process.env.TOKEN_ENC_KEY,
  anthropic: {
    apiKey: process.env.ANTHROPIC_API_KEY,
    // Haiku 5.5: ~20 veces más barato que Sonnet 5 y le sobra para atención por WhatsApp.
    model: process.env.CLAUDE_MODEL || 'claude-haiku-5-5',
    // low | medium | high. En Haiku 5.5 el razonamiento viene prendido; 'low' alcanza
    // para un chat, gasta menos tokens y responde más rápido.
    effort: process.env.CLAUDE_EFFORT || 'low',
    // El razonamiento también cuenta para este tope: con menos de ~2000 se puede cortar la respuesta.
    maxTokens: parseInt(process.env.MAX_TOKENS || '2048', 10),
  },
  // Revisión humana: si el número de alertas no le escribió al bot en 24 hs, WhatsApp
  // solo deja mandarle una plantilla aprobada ({{1}} número del cliente, {{2}} motivo).
  alertas: {
    plantilla: process.env.ALERTA_PLANTILLA || null,
    idioma: process.env.ALERTA_PLANTILLA_IDIOMA || 'es_AR',
  },
  conversation: {
    // Si MAX_HISTORY viene mal escrito, 20 (antes quedaba NaN y el historial salía vacío).
    maxHistory: parseInt(process.env.MAX_HISTORY, 10) > 0 ? parseInt(process.env.MAX_HISTORY, 10) : 20,
    // Horas sin mensajes en el chat a partir de las cuales lo que llega abre una conversación nueva (claudeService.momentoActual).
    horasConversacionNueva: parseFloat(process.env.CONVERSACION_NUEVA_HORAS) > 0 ? parseFloat(process.env.CONVERSACION_NUEVA_HORAS) : 4,
  },
  db: {
    server: process.env.DB_SERVER,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    port: parseInt(process.env.DB_PORT || '1433', 10),
  },
  // Token compartido con Portal_Mensajeria (su BOT_API_TOKEN) para /portal/*.
  // Sin esto configurado, el Portal no puede mandar mensajes.
  // PORTAL_URL (opcional, sin "/" final): para avisarle al Portal en tiempo real
  // cuando hay mensajes, reclamos o pedidos nuevos (usa el mismo token).
  portal: {
    apiToken: process.env.PORTAL_API_TOKEN,
    url: (process.env.PORTAL_URL || '').replace(/\/+$/, ''),
  },
  // Fotos, audios, videos y documentos en los chats (entrantes y /portal/adjunto).
  // Apagado = "Próximamente" (los archivos entrantes se ignoran como antes). Los
  // archivos van a Azure Blob Storage (contenedor privado); la base guarda la ruta.
  adjuntos: {
    activos: process.env.ADJUNTOS_ACTIVOS === '1',
    blobConexion: process.env.AZURE_STORAGE_CONNECTION_STRING || '',
    blobContenedor: process.env.AZURE_STORAGE_CONTENEDOR || 'adjuntos',
  },
  email: {
    gmailUser: process.env.GMAIL_USER,
    gmailAppPassword: process.env.GMAIL_APP_PASSWORD,
    // Tope diario por cuenta de Gmail (Gmail corta en ~500). Pasado esto, los mails de
    // los Clientes (carritos) se frenan hasta mañana; los de la plataforma (invitaciones) salen igual.
    limiteDiario: parseInt(process.env.EMAIL_LIMITE_DIARIO, 10) > 0 ? parseInt(process.env.EMAIL_LIMITE_DIARIO, 10) : 480,
    // GMAIL_CUENTAS_CLIENTES (opcional, viejo): cuenta de Gmail propia por Cliente.
    // Ahora cada Cliente la carga solo en el Portal (tabla EmailConfig); esto queda
    // de respaldo para los que no tienen fila ahí.
    // JSON: {"<clienteId>": {"user": "x@gmail.com", "pass": "<app password>"}}
    cuentasClientes: (() => {
      let cuentas;
      try { cuentas = JSON.parse(process.env.GMAIL_CUENTAS_CLIENTES || '{}'); }
      catch { console.error('[config] GMAIL_CUENTAS_CLIENTES no es un JSON válido, se ignora.'); return {}; }
      for (const [id, c] of Object.entries(cuentas || {})) {
        if (!c?.user || !c?.pass) {
          console.error(`[config] GMAIL_CUENTAS_CLIENTES: la cuenta del Cliente ${id} necesita "user" y "pass" (tiene: ${Object.keys(c || {}).join(', ') || 'nada'}); se usa GMAIL_USER.`);
        }
      }
      return cuentas || {};
    })(),
  },
};
