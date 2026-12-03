# Bot_Mensajeria — architecture detail

Read the section you are touching before changing it.

## Services (`src/services/`)
- `claudeService`: builds the system prompt and runs the tool loop (max 5 turns). Tools: `buscar_articulos`, `ver_productos_disponibles` (in-stock catalog for a generic "pasame info": `usp_Bot_ArticulosBuscar` with empty word, drops 0-stock), `enviar_fotos_articulo` (queues `Articulos.imagenes`; the controller sends them as images right before the text), `escalar_a_humano`, `crear_pedido`, `buscar_pedidos_cliente`.
- `formatoWhatsApp.aWhatsApp()`: Markdown → WhatsApp (`*bold*`, `- ` bullets, links, tables) on every reply before saving/sending.
- `metaService`: `sendWhatsAppMessage` / Instagram / Facebook / `sendTypingIndicator` / `sendWhatsAppCtaUrl` (axios, 15 s timeout).
- `horarioService`: hours per Cliente (`Clientes.horarioBotDesde/Hasta`, Argentina time, NULL = 24 h; `usp_Bot_ClientesHorario`, cache 30 s). Off hours: save, don't answer. Every 30 s (and on startup) it detects an opening and feeds chats with unanswered messages since closing (`usp_Bot_PendientesFueraDeHorario`: after last assistant row, bot active, no human review, max 24 h) into `colaChatService`. When the bot is turned ON (`Clientes.botActivo` false→true, `usp_Bot_ClientesEstadoBot`) or reactivated in a chat (`Chats.botActualizadoEn`), `usp_Bot_PendientesReactivados` + `ultimaRafaga()` answer ONLY the last burst (≤30 min between messages); if closed, waits for opening.
- `colaChatService`: per-chat debounce + batch, serial per chat, global cap, per-number rate limit.
- `conversationService`: `Mensajes` (never trimmed: it's the Portal's audit log). `getHistory()` reads last `MAX_HISTORY` rows (`usp_Bot_MensajesHistorialContexto`, NOT cut at reactivation) with "[vie 28/11 14:32]" marks on customer messages. Only the messages of this reply (pendientes, by id) are to be answered; older unanswered ones go in the last user turn under a "solo contexto" header (`NOTA_HISTORIAL` explains it).
- `clienteService`: Cliente from the receiving number; `getNegocio()` profile.
- `articuloService`: Articulos + Stock search, logs every search to `ConsultasArticulo` (with `stockAlConsultar`, NULL if no stock tracking or no match).
- `pedidoService`: creates Pedido + DetallePedidos in one transaction; `buscarPedidosCliente` + `registrarConsultaPedido` (→ `ConsultasPedido`).
- `escalamientoService` (`Escalamientos`), `emailService` (Gmail/nodemailer, no-op without `GMAIL_USER`), `dedupeService`, `logService`, `db.js` (pool singleton, resets on failure), `pasajesService`, `linkCompraService`, `portalAvisoService`.
- `revisionService` ("revisión humana"): regex before Claude (asks for a person / insults / asks to cancel an order → tipo `accion_equipo`) + tool `pasar_a_revision_humana`. Replies `MENSAJE_ESPERA`, pauses the chat (`Chats.botActivo=0`, `revisionHumana=1`), logs an Escalamiento and WhatsApps `Clientes.telefonoAlertas` (outside the 24 h window: template `WhatsAppConexiones.plantillaAlerta` of that number, created by the Portal on connect, else `ALERTA_PLANTILLA`).

## Webhook flow
1. Meta POSTs `/webhook` with `x-hub-signature-256`.
2. Scoped stream reader captures `req.rawBody` (1 MB cap → 413) and parses JSON.
3. `validateMetaSignature` checks HMAC-SHA256 of the raw body.
4. Controller answers `200` immediately, processes async. Cliente by `phone_number_id` (`usp_Bot_ClienteResolverPorPhoneNumberId`), falling back to the display number the first time. No match → log and drop (new client = a `Clientes` row, no deploy).
5. `procesarMensajeWhatsApp()` saves the message right away, then `colaChatService`: waits 2 s after the last message (max 8 s), answers **once**; never two replies in parallel per chat; max 5 Claude replies in flight; >10 msgs/min or 60/h per number → saved, not answered (`rate_limit`). In memory (single instance).
6. `responderLote()` → `buildReply()`: Claude with history (user msgs >2000 chars trimmed for Claude only), saves reply, sends (>4096 chars split).
7. Dedupe: `dedupeService.yaFueProcesado()` INSERTs the message id into `MensajesWhatsAppProcesados` (UNIQUE); violation = Meta retry, skip. Purged daily (>30 days).

## Tools: safety and reliability
- `crear_pedido`: validated in JS (1–30 items, integer qty 1–100, notas ≤500), one order per reply, identical order from same number within 10 min refused. Two-step flow in the prompt (summary + explicit confirmation first). Items re-resolved by exact `nombre` (Claude never sees ids); stock validated **without decrementing** (manual, clients sell elsewhere too); prices snapshotted. After success, `emailService.enviarNotificacionPedido()` fire-and-forget to `Clientes.email`.
- `Pedidos.estado` (enforced in the Portal): `pendiente` → `confirmado` → `entregado` | `cancelado`; stock decremented only on `entregado`. The bot can flip `entregado` → `reclamado` via `escalar_a_humano` with `pedidoId` (only if the order belongs to the sender, `pedidoService.esDelCliente`); Portal allows `reclamado` → `solucionado` (returns stock, resolves matching Escalamientos).
- `buscar_articulos`: max 15 results by relevance (name words first, out of stock last), says when there are more; LIKE wildcards escaped. A prior "no lo tenemos" in the conversation is NOT a fact to stay consistent with: this is said in both `base.txt` and the tool description (both were needed; the tool description had more effect).
- `buscar_pedidos_cliente`: last 10 orders of that customer with items, logged to `ConsultasPedido`. `VConsultas` unions both Consultas tables.
- Tool errors reach Claude as generic text (details only in logs). Tool turns are not persisted: only the final user message and final reply go to `Mensajes`.
- The model sometimes says it escalated/ordered without calling the tool. `generateResponse()` returns `escalado`/`pedidoCreado`/`consultoPedidos`; `buildReply()` cross-checks with `PATRON_RECLAMO` / `PATRON_PEDIDO_CONFIRMADO`: missed escalation → auto `[Auto-detectado]` Escalamiento (only if `consultoPedidos` is false); missed order → only a `Posible pedido "fantasma"` warning (never auto-create).

## System prompt
- Two blocks: fixed prompt (cache breakpoint) + `momentoActual()` (day, hour range, greeting: buen día 5–12, buenas tardes 12–20, buenas noches 20–5; off-hours note; "conversacion nueva" (first message or `CONVERSACION_NUEVA_HORAS`+ since anyone's last message, `horasDesdeAnterior` in `getHistory`) or "en curso"). A "soy X" presentation in `contextoNegocio` applies only on "nueva"; never ask Claude to compute gaps from the marks. Hour granularity keeps the cache; never put the time in the fixed prompt.
- `prompts/base.txt` (shared behavior) + `Clientes.contextoNegocio`, prefixed by a line giving it priority over the "Estilo" section only (without that framing, style requests were ignored); catalog/order/escalation/tool rules stay non-negotiable. Then `Aprendizajes` (`usp_Bot_AprendizajesActivos`, fixed order by id).

## Checkout links (Shopify)
With Shopify and `ShopifyConexiones.linkCompra = 1` (`linkCompraService.getConfig`, cache 30 s, `usp_Bot_LinkCompraConfig`), `crear_pedido` becomes `enviar_link_compra` and "Cómo tomar pedidos" in `base.txt` is replaced (`seccionPedidosPorLink`). Items → variants (`usp_Bot_LinkCompraArticulos`: exact name, active, stock) → permalink `https://{shop}.myshopify.com/cart/{variant}:{qty},...?attributes[whatsapp]=TOKEN&ref=wa-TOKEN`, saved with `usp_Bot_LinkCompraCrear`. **Claude never writes the URL**: `generateResponse` strips URLs and appends the real link. Same cart/number within 10 min reuses the link. The Portal links the order by token. `buscar_pedidos_cliente` also returns these (`usp_Bot_LinkCompraDeCliente`).

## Profile 'pasajes' (Aguirre SRL, `../AguirreSRL`)
`Clientes.tipoNegocio` = `'articulos'` (default) or `'pasajes'`, via `clienteService.getNegocio()` (cache 30 s; falls back to 'articulos').
- Prompt `prompts/pasajes.txt` + today's date (day only). Tools `pasajesService.tools`: `buscar_viajes`, `ver_asientos`, `reservar_pasajes`, `enviar_link_compra`, `ver_mis_pasajes`, `enviar_link_mi_pasaje` + own `pasar_a_revision_humana` (extra tipo `reclamo`). No promotions (never PROMO EFECTIVO; cash = go to the office). No catalog, Pedidos, `escalar_a_humano` or Escalamientos: complaints → revisión humana (tool or `revisionService.detectar(text, { pasajes: true })`, `PATRON_RECLAMO_PASAJES`); `PATRON_RECLAMO` skipped.
- `/paradas` is not a tool: `paradasParaPrompt()` appends it to EVERY pasajes prompt (last block, cache 10 min per Cliente, last good copy on failure). `/asientos` with `imagenUrl` (https) queues the seat map photo (once per chat + viaje every 20 min).
- Every successful tool → `ConsultasPasaje` (`registrarConsulta`, fire-and-forget): `reservar_pasajes` = 'pedido', rest = 'intencion' (chat state in the Portal). New intent tools must register too.
- Never touches the ERP DB: calls `Clientes.apiExternaUrl` + `/viajes`, `/asientos`, `/reservar`, `/linkCompra`, `/misPasajes`, `/linkMiPasaje` with Bearer `apiExternaToken`.
- `enviar_link_compra` / `enviar_link_mi_pasaje`: ERP returns `url` + texts; loop stops (`turno.boton`), reply is a `cta_url` button (saved in history with a note + url). Payment on the ERP page (Mercado Pago); ERP confirms via `/portal/enviar` (bot not paused). `ver_mis_pasajes` finds all pasajes by WhatsApp number; button body + signed link come from the ERP. Nothing found → ask the número and use `enviar_link_mi_pasaje`. `ok:false` on compra → keep selling by chat (`reservar_pasajes`).
- `reservar_pasajes` OK → loop stops, FIXED derivation message (`pasajesService.mensajeDerivacion`, `Clientes.mensajeDerivacion` or default; vars `{nombre} {destino} {fecha} {horario} {asientos} {usuario}`) after 2.5 s typing; `derivarVenta()` pauses the chat (`usp_Bot_ChatPausar`, NOT revisión humana). The ERP reactivates the bot.
- `portalAvisoService` also posts to `{apiExternaUrl}/eventos`; `/portal/*` accepts the Cliente's `apiExternaToken` scoped to its `clienteId`.

## Adding a platform
Instagram/Facebook just log and skip today (`Clientes` has no page-ID column). To add one: token in `src/config/index.js` + `.env.example`; `sendXxxMessage()` in `metaService`; `processXxx(entry)` in `webhookController`; Cliente resolution in `clienteService` (new ID column).

## Meta webhook registration
Callback `https://<domain>/webhook` (or `/webhook/whatsapp|instagram|facebook`), verify token `META_VERIFY_TOKEN`, fields `messages`, `message_template_status_update` and `flows` (template/Flow status → Logs `plantilla_estado`/`formulario_estado` + Portal event, Cliente resolved by WABA). Instagram uses the **Instagram App Secret** (App Dashboard → Instagram → "Clave secreta de la app de Instagram"), not the main App Secret; the wrong one gives persistent `signature mismatch`.

## Environment variables
`META_APP_SECRET`, `META_VERIFY_TOKEN`, `WHATSAPP_ACCESS_TOKEN` / `INSTAGRAM_ACCESS_TOKEN` / `FACEBOOK_ACCESS_TOKEN`, `ANTHROPIC_API_KEY`, `CLAUDE_MODEL` (default `claude-haiku-5-5`; Sonnet ~20x cost), `CLAUDE_EFFORT` (`low` default; thinking counts against `MAX_TOKENS`, default 2048), `ALERTA_PLANTILLA` / `ALERTA_PLANTILLA_IDIOMA` (`{{1}}` number, `{{2}}` reason), `MAX_HISTORY` (20), `CONVERSACION_NUEVA_HORAS` (4), `DB_SERVER` / `DB_NAME` / `DB_USER` / `DB_PASSWORD` / `DB_PORT`, `GMAIL_USER` / `GMAIL_APP_PASSWORD`, `GMAIL_CUENTAS_CLIENTES` (legacy JSON `{"<clienteId>": {"user","pass"}}`, only for Clientes without an `EmailConfig` row), `EMAIL_LIMITE_DIARIO` (480 per Gmail account/day; Cliente mails stop, platform mails still go), `TOKEN_ENC_KEY` (**same as the Portal**: decrypts per-Cliente WhatsApp tokens and Gmail app passwords; without it everything uses the global token / `GMAIL_USER`), `PORTAL_API_TOKEN` (= Portal's `BOT_API_TOKEN`), `PORTAL_URL` (no trailing `/`; `portalAvisoService` posts `{PORTAL_URL}/api/interno/eventos`, fire-and-forget).
Azure SQL firewall must allow Railway's outbound IP ("Allow Azure services" doesn't cover it).


## Per-Cliente WhatsApp and mail (Portal self-serve)
- `metaService.conexionDe(phoneNumberId)` → `usp_Bot_WhatsAppConexion` (5 min cache, 1 min when missing): the Cliente's own business token (Embedded Signup, encrypted by the Portal) used by `postWhatsApp` and `sendTypingIndicator`. No row / no key / error 190 → global `WHATSAPP_ACCESS_TOKEN` (Tech Provider).
- `emailService.cuentaDe(clienteId)` → `usp_Bot_EmailConfig` (1 min cache, `/portal/email/olvidar` clears it): `gmail` = the Cliente's Gmail + app password (decrypted with `cryptoService`), `ryu` = `GMAIL_USER` with the business name. Rejected own password (EAUTH/535) → `usp_Bot_EmailConfigError` + that mail goes through `GMAIL_USER`. Daily counter `usp_Bot_EmailEnvioSumar` / `usp_Bot_EmailEnviosHoy`. `/portal/email/probar` tests credentials without storing them.

## DB pool and health
- `db.js`: explicit pool (`DB_POOL_MAX`, default 30) and 2 retries only for transient errors where the procedure did not run (`ConnectionError`, Azure 4060/40501/40613/49918-49920/10928/10929). Request timeouts are never retried (the proc may have written).
- `GET /healthz` (process up) and `GET /readyz` (DB connected, 503 otherwise). Railway Healthcheck Path: `/healthz` (`/readyz` would fail deploys while Azure SQL wakes up); `/readyz` for external monitoring.

## Forms (WhatsApp Flows)
- `POST /portal/formulario` sends an interactive `flow` message (Flow created in the Cliente's WABA by the Portal). The completed form arrives as `interactive.nfm_reply`: `formularioService.registrarRespuesta` stores it in `FlowRespuestas` and returns a readable text that is saved as the user's message (Portal event `formulario`).

## Campaigns (Portal → /portal/plantilla)
- The Portal sends campaign messages through `POST /portal/plantilla` with `campania: true` (Portal key only): returns `{ ok, waMessageId }`, no per-send log, `addMessage(..., { sinAviso: true })`.
- Message statuses (`sent/delivered/read/failed`) go to `campaniaService.registrarEstado`, batched every 5 s into `usp_Bot_CampaniaEstados` (forward-only). Only `failed` is logged (`whatsapp_failed`): no more one Logs row per status.
- Opt-out: after saving an incoming message, `campaniaService.entrante` calls `usp_Bot_CampaniaEntrante` (marks the last campaign send within 3 days as `respondido`). BAJA / "Dejar de recibir" (normalized keyword set) → `ContactosBaja` + confirmation; ALTA → removed. Applies only if the user ever received a campaign from that Cliente; then the bot does not call Claude for that message.
