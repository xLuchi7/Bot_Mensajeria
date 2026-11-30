# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Node.js/Express server that acts as a Meta webhook receiver and AI-powered messaging bot for WhatsApp Business API, Instagram Messaging API, and Facebook Messenger. Incoming messages are processed by Anthropic Claude and replies are sent back via the Meta Graph API.

## Tech Stack

- **Runtime:** Node.js
- **Framework:** Express 5
- **AI:** `@anthropic-ai/sdk` — Anthropic Claude
- **HTTP client:** Axios — outbound calls to Meta Graph API
- **Database:** Azure SQL (via `mssql`) — conversation history persistence
- **Config:** dotenv

## Commands

```bash
npm run dev      # development with auto-reload (nodemon)
npm start        # production
```

No test runner is configured yet.

## Environment Setup

Copy `.env.example` to `.env` and fill in all values before running. Key variables:

| Variable | Purpose |
|---|---|
| `META_APP_SECRET` | HMAC key for webhook signature validation |
| `META_VERIFY_TOKEN` | Any string — must match what you enter in Meta dashboard |
| `WHATSAPP_ACCESS_TOKEN` / `INSTAGRAM_ACCESS_TOKEN` / `FACEBOOK_ACCESS_TOKEN` | Per-platform Graph API tokens |
| `ANTHROPIC_API_KEY` | Claude API key |
| `CLAUDE_MODEL` | Model ID (default: `claude-haiku-5-5`, the cheapest; Sonnet is ~20x more expensive) |
| `CLAUDE_EFFORT` | `low` (default) / `medium` / `high` — Haiku 5.5 thinks by default; thinking counts against `MAX_TOKENS` (default 2048) |
| `ALERTA_PLANTILLA` / `ALERTA_PLANTILLA_IDIOMA` | Optional Meta-approved template for the human-review alert when the alert number is outside the 24 h window (`{{1}}` customer number, `{{2}}` reason) |
| `MAX_HISTORY` | Messages kept per user session (default: 20) |
| `CONVERSACION_NUEVA_HORAS` | Hours without messages in a chat after which the next one opens a new conversation (default: 4; see momentoActual) |
| `DB_SERVER` / `DB_NAME` / `DB_USER` / `DB_PASSWORD` / `DB_PORT` | Azure SQL connection for conversation history |
| `GMAIL_USER` / `GMAIL_APP_PASSWORD` | Gmail account + App Password used to email a Cliente when a Pedido is created |
| `GMAIL_CUENTAS_CLIENTES` | Optional JSON `{"<clienteId>": {"user", "pass"}}`: per-Cliente Gmail (App Password) for Portal mails (`/portal/email`, abandoned carts) instead of `GMAIL_USER` |
| `PORTAL_API_TOKEN` | Shared secret for `/portal/*` (Portal_Mensajeria sends hand-written replies through `POST /portal/enviar`); must match the Portal's `BOT_API_TOKEN` |
| `PORTAL_URL` | Optional, Portal base URL (no trailing `/`). `portalAvisoService.avisar()` posts to `{PORTAL_URL}/api/interno/eventos` (same token) after writing messages, escalations, orders or human-review flags, so the Portal updates live. Fire-and-forget: never blocks or breaks the bot |

## Architecture

```
index.js                          Entry point — Express setup, mounts /webhook
src/
  config/index.js                 Single source of truth for all env vars
  routes/webhook.js               GET (verification) + POST (messages) routes
  middleware/verifySignature.js   validateMetaSignature (HMAC-SHA256 middleware)
  controllers/webhookController.js  Dispatches by platform object type
                                    (whatsapp_business_account / instagram / page)
  services/
    claudeService.js              Builds the system prompt (prompts/base.txt + Clientes.contextoNegocio) and runs the tool-use loop for buscar_articulos / ver_productos_disponibles (in-stock catalog for a generic "pasame info", reuses usp_Bot_ArticulosBuscar with an empty word, drops 0-stock rows) / enviar_fotos_articulo (queues Articulos.imagenes URLs; the controller sends them as WhatsApp images right before the text reply) / escalar_a_humano / crear_pedido / buscar_pedidos_cliente
    formatoWhatsApp.js            aWhatsApp(): converts Claude's Markdown (**bold**, # headings, tables, [text](url), * bullets) to WhatsApp format (*bold*, "- " bullets); applied to every Claude reply in generateResponse before it is saved and sent
    metaService.js                sendWhatsAppMessage / sendInstagramMessage / sendFacebookMessage / sendTypingIndicator (axios with 15 s timeout)
    horarioService.js             Business hours per Cliente (Clientes.horarioBotDesde/Hasta, Argentina time, NULL = 24 h; usp_Bot_ClientesHorario, cached 30 s). Off hours the message is saved but not answered; every 30 s it checks for a new opening (and once on startup) and feeds the chats with unanswered messages since the closing (usp_Bot_PendientesFueraDeHorario: after the last assistant row, bot active, no human review, max 24 h) into colaChatService, so the reply reads the whole history once. Also when the bot is turned ON (Clientes.botActivo false -> true, seen in memory every 30 s with usp_Bot_ClientesEstadoBot) or reactivated in a chat (Chats.botActualizadoEn), usp_Bot_PendientesReactivados + ultimaRafaga() answer ONLY the last burst of unanswered messages (max 30 min between them); with the business closed it waits for the opening
    colaChatService.js            Per-chat queue: debounce + batch consecutive messages, serial per chat, global concurrency cap, per-number rate limit
    pasajesService.js             Profile 'pasajes': tools that call the Cliente's own API (viajes, asientos, promociones, reservar) + fixed derivation message. If /asientos returns imagenUrl (https), the seat-map photo goes into the reply's photo queue (once per chat + viaje every 20 min, in memory). /paradas (route + stops of every service) is not a tool: paradasParaPrompt() appends it to EVERY pasajes system prompt (last block, after contexto/aprendizajes; cached 10 min per Cliente, last good copy on failure) so stops are never answered from memory
    conversationService.js        Azure SQL-backed history (Mensajes table, never trimmed); getHistory() reads the last MAX_HISTORY rows (usp_Bot_MensajesHistorialContexto: NOT cut at the last reactivation) with "[vie 28/11 14:32]" marks on customer messages. Everything is context; only the messages of this reply (pendientes, by id) are the ones to answer: older unanswered ones go in the last user turn under a "solo contexto" header. NOTA_HISTORIAL (claudeService) explains it in every prompt
    clienteService.js             Resolves ClienteId from the WhatsApp number that received the message
    articuloService.js            Queries Articulos + Stock for a Cliente (buscar_articulos), logs every search to ConsultasArticulo
    pedidoService.js              Validates stock and creates a Pedido + DetallePedidos transactionally (crear_pedido); buscarPedidosCliente + registrarConsultaPedido back buscar_pedidos_cliente, logging to ConsultasPedido
    escalamientoService.js        Logs cases the bot hands off to a human (Escalamientos table)
    emailService.js               Emails the Cliente a summary when a Pedido is created (Gmail via nodemailer)
    dedupeService.js              Claims each inbound WhatsApp message id so Meta's webhook retries don't get processed twice
    revisionService.js            "Revisión humana": regex (asks for a person / insults / asks to cancel an order — tipo accion_equipo, the bot can't do it) checked before Claude + tool pasar_a_revision_humana. Replies MENSAJE_ESPERA, pauses the chat (Chats.botActivo=0, revisionHumana=1), logs an Escalamiento and WhatsApps Clientes.telefonoAlertas
    logService.js                 Logs table (shared with the Portal): buffered batch inserts, mirrors console.warn/error, purges rows older than 7 days
    db.js                         mssql connection pool (singleton via getPool()); resets itself on connect failure or a dropped pool instead of caching a broken connection forever
```

SQL scripts live outside the repo: append every new script (idempotent, dated header, `GO` between blocks) to the end of `D:\SQL Scripts\Bot_Mensajeria.sql`, under `---------------CAMBIOS CLAUDE`. Never create `.sql` files in the repo or run DDL/DML against the database: the user runs it manually in SSMS. The database is shared with `../Portal_Mensajeria`.

**All SQL lives in stored procedures** (`dbo.usp_Bot_*`, plus `dbo.usp_Logs_*` shared with the Portal), defined with `CREATE OR ALTER PROCEDURE` in that same script. Services never build SQL: they call `ejecutar('dbo.usp_...', { param: [sql.Type, value] })` from `src/services/db.js`. Multi-step writes use `SET XACT_ABORT ON` + `BEGIN TRY / BEGIN TRAN ... COMMIT` + `CATCH ROLLBACK; THROW`; lists go in as a JSON parameter read with `OPENJSON`. New dates are stored in Argentina time with `DATEADD(HOUR, -3, GETDATE())`; the older tables (`Mensajes`, `Pedidos`, `Escalamientos`, `Chats`) stay in UTC because the Portal converts them per `Clientes.zonaHoraria`.

**Logs**: `logService` (`logs.info/warn/error/registrar`) batches into `usp_Logs_Insertar`; wrap work in `logs.conContexto({ clienteId, userId }, fn)` so everything logged inside (including `console.error`) gets those ids. Each Claude API call logs `claude_llamada` with model, tokens (incl. cache), `costoUsd` (prices in `src/config/precios.js` — add new models there) and duration.

### Webhook flow

1. Meta sends POST to `/webhook` with `x-hub-signature-256` header.
2. A scoped stream-reader middleware on `/webhook` captures raw bytes directly from the HTTP socket into `req.rawBody` (capped at 1 MB → 413, since it runs before the signature check), then manually parses JSON into `req.body`.
3. `validateMetaSignature` verifies HMAC-SHA256 of `req.rawBody` against the header.
4. Controller responds `200` immediately (Meta requires < 20 s), then processes async. The Cliente is resolved by `phone_number_id` (`usp_Bot_ClienteResolverPorPhoneNumberId`), falling back to the display number the first time.
5. `procesarMensajeWhatsApp()` saves the user message right away (the Portal sees it even if the bot won't answer) and hands it to `colaChatService`: per chat it waits 2 s after the last message (max 8 s), then answers **once** for all of them; never two replies in parallel for the same chat; max 5 Claude replies in flight overall; more than 10 msgs/min or 60/hour from one number → saved but not answered (`rate_limit` log). All of this is in memory (single instance).
6. `responderLote()` → `buildReply()` calls Claude with the history (user messages >2000 chars are trimmed for Claude only), saves the assistant reply and returns the text; `metaService` sends it (texts >4096 chars are split).
7. Tool safety: `crear_pedido` input is validated in JS (1–30 items, integer qty 1–100, notas ≤500), only one order per reply, and an identical order from the same number within 10 min is refused; `escalar_a_humano` only uses `pedidoId` if that order belongs to the sender (`pedidoService.esDelCliente`). Tool errors reach Claude as a generic text (details only in the log). `buscar_articulos` returns at most 15 results ordered by relevance (words in the name first, out-of-stock last) and tells Claude when there are more; LIKE wildcards in the search words are escaped. `MensajesWhatsAppProcesados` is purged daily (>30 days, `dedupeService.iniciarPurga`).

### Critical: middleware order in index.js

The raw body capture for `/webhook` **must** be registered before any `express.json()` global middleware. `express.json()` consumes the request stream; if it runs first the raw bytes are gone and HMAC validation will always fail.

```
app.use('/webhook', rawStreamReader)   // 1st — captures req.rawBody
app.use('/webhook', webhookRoutes)     // 2nd — routes with validateMetaSignature
app.use(express.json())                // 3rd — for all other routes only
```

`express.raw({ type: 'application/json' })` was tried but caused the same mismatch — it applies globally and may transform the body before HMAC validation. The direct stream reader is the reliable solution.

### Multi-tenant model (Clientes)

`Bot_Mensajeria` serves multiple business clients from one deployment — `Clientes` is *our* customers (e.g. a company using the bot), not the end users texting them. Each `Cliente` row has a `telefono` (their WhatsApp Business number, digits only, no `+`/spaces/dashes).

On every inbound WhatsApp message, `clienteService.resolveClienteIdByPhone()` looks up the `Cliente` by matching `metadata.display_phone_number` from the webhook payload against `Clientes.telefono`. If no match is found, the message is logged and dropped — **adding a new client only requires inserting a row in `Clientes`, no code changes or redeploy.**

Instagram and Facebook don't have this resolution wired up yet (`Clientes` has no page-ID column) — `processInstagram`/`processFacebook` currently just log and skip. WhatsApp is the only platform live for now; Instagram and Facebook are next.

### Duplicate webhook deliveries

Meta retries the webhook if it doesn't get a fast `200`, which would otherwise process (and reply to) the same inbound message twice. `dedupeService.yaFueProcesado()` tries to `INSERT` the WhatsApp message's `id` into `MensajesWhatsAppProcesados` (`UNIQUE` constraint); a unique-violation means it's a retry, so `processWhatsApp` skips it silently.

### Conversation history

Stored in Azure SQL, table `Mensajes`, scoped by `clienteId` + `userId`. Rows are never deleted on write — `Mensajes` is also the audit log the client Portal reads, so it has to keep everything. `getHistory()` limits what gets sent to Claude to the last `MAX_HISTORY` rows via `TOP (@max) ... ORDER BY id DESC`; that's a read-time limit, not a storage limit. (An earlier version also deleted older rows to bound table growth — that was removed once the Portal needed full history; it was silently destroying the audit trail it was supposed to be part of.) `db.js` holds a single lazily-created `mssql` connection pool for the process.

### Product lookups (tool use)

`claudeService.generateResponse(clienteId, userId, messages)` runs an agentic loop (up to 5 turns) with four tools defined inline:

- `buscar_articulos` — `articuloService.buscarArticulos()` does a `LIKE` search over `Articulos.nombre/descripcion/codigo` scoped to that `clienteId`, left-joined with `Stock`. Every lookup (found or not) is logged to `ConsultasArticulo` for demand analysis, including a `stockAlConsultar` snapshot (NULL if the item doesn't use stock, or if nothing matched) so the Portal can surface "searched while out of stock" cases separately from a plain miss. Testing surfaced a specific reliability gap: once Claude says something like "no vendemos celulares" in one turn (e.g. because `contextoNegocio` describes the business narrowly, or an earlier search for a generic term found nothing), it tends to treat that as settled and skip the tool entirely on a later, more specific question — even though the catalog may have exactly that item. Both `base.txt` and this tool's own description now explicitly call out that a prior "no lo tenemos" in the conversation is not a fact to stay consistent with; both needed reinforcing (base.txt alone got it to call the tool ~2/3 of the time replaying a real contaminated conversation, the tool description got it to 8/8) since the model weighs the two texts differently.
- `escalar_a_humano` — for complaints, returns, or anything outside the bot's scope. Logs to `Escalamientos` (`clienteId`, `userId`, `motivo`, optional `pedidoId`) so the business can follow up; the bot just tells the customer someone from the team will reach out. If Claude identified the order with certainty (usually via `buscar_pedidos_cliente`), it also passes `pedidoId`, and `pedidoService.marcarComoReclamado()` flips that `Pedido` to `estado = 'reclamado'` — but only if it's currently `entregado`, since the Portal's stock-return-on-resolve logic (see "Orders") only makes sense once stock was actually decremented.
- `crear_pedido` — see "Orders" below.
- `buscar_pedidos_cliente` — `pedidoService.buscarPedidosCliente()` returns this specific end-customer's last 10 `Pedidos` with items, so Claude can answer status questions ("¿llegó mi pedido?") directly instead of escalating, and can identify which order a complaint refers to instead of guessing a `Pedido` number. Every call is logged to `ConsultasPedido` (one row per order returned, or one row with a NULL `pedidoId` if the customer has none) for the same "did we forget to follow up" review in the Portal.

Tool-use turns are not persisted to `Mensajes` — only the final user message and final assistant text go into history — so each reply re-queries the catalog fresh rather than remembering past lookups.

`ConsultasArticulo` and `ConsultasPedido` are unioned by a SQL view, `VConsultas` (`tipo` = `'articulo'`/`'pedido'`), so the Portal can list both kinds of consultas in one screen instead of building two separate pages.

### Orders (Pedidos)

The prompt requires a two-step flow: Claude must summarize the order and ask for explicit confirmation in plain text first, and only call `crear_pedido` on the customer's next message once they confirm. `pedidoService.crearPedido()` re-resolves each item by exact `nombre` match (Claude never sees internal `articuloId`s), validates stock is sufficient for every line **without decrementing it** (stock adjustment is manual, left to the client via the future portal — some clients sell through other channels too, so auto-decrementing could desync), and inserts `Pedidos` + `DetallePedidos` inside a single transaction — if any line fails validation, nothing is created. `precioUnitario`/`subtotal` are snapshotted at order time so later price changes don't retroactively alter past orders.

**State machine** (`Pedidos.estado`, enforced in `Portal_Mensajeria`'s `pedidoService.actualizarEstado()`): `pendiente` → `confirmado` → `entregado` | `cancelado` (both final under normal flow; stock is decremented only on the transition to `entregado`, never at creation). Outside that normal flow, this bot can flip an `entregado` order straight to `reclamado` (see `escalar_a_humano` above) — the Portal then only allows `reclamado` → `solucionado`, which reverses the stock decrement and auto-resolves any `Escalamientos` row with a matching `pedidoId`, and is itself final.

**Email notification**: right after a successful `crear_pedido`, `emailService.enviarNotificacionPedido()` sends the Cliente (their `Clientes.email`, if set) a summary of the new order — fire-and-forget (not awaited), so a slow or failing send never delays or breaks the WhatsApp confirmation the customer already got. Uses Gmail via `nodemailer` with an App Password (`GMAIL_USER`/`GMAIL_APP_PASSWORD`) rather than a transactional provider — fine at current volume, but Gmail's sending limits and deliverability make it worth revisiting (e.g. Resend, which needs a verified sending domain the business doesn't have yet) if this scales up. With no `GMAIL_USER` configured, it logs a warning and no-ops instead of failing.

Neither `escalar_a_humano` nor `crear_pedido` are reliably called by the model just because the prompt says to — testing showed Claude will sometimes produce the confirmation-sounding text without invoking the tool, since nothing forces it the way missing catalog data forces `buscar_articulos`. `generateResponse()` returns `escalado`/`pedidoCreado`/`consultoPedidos` booleans reflecting whether each tool actually fired; `webhookController.buildReply()` cross-checks those against simple regexes over the message/reply text (`PATRON_RECLAMO`, `PATRON_PEDIDO_CONFIRMADO`). For escalations, a false negative auto-inserts an `[Auto-detectado]` row into `Escalamientos` (losing a real complaint is worse than a false positive) — but only if `consultoPedidos` is also false, since `PATRON_RECLAMO` matches phrasing ("no me llegó") that's also valid for a plain status question Claude already answered correctly via `buscar_pedidos_cliente`; overriding that informed decision with the regex would create a duplicate, misleading `Escalamiento` for a case that wasn't actually a complaint. For orders, a mismatch only logs a `[pedido] Posible pedido "fantasma"` warning — auto-creating an order from a regex guess of which items/quantities were involved is worse than not creating one.

### System prompt (base + per-Cliente context)

`system` is two blocks: the fixed prompt (explicit cache breakpoint) and `momentoActual()` (day, hour range and the greeting to use — buen día 5–12, buenas tardes 12–20, buenas noches 20–5 — plus a note when answering off-hours messages, plus "conversacion nueva" (first message, or `CONVERSACION_NUEVA_HORAS`+ since the last message of anyone, computed in `getHistory` as `horasDesdeAnterior`) or "en curso" (same text for the whole chat, so the cache holds). A Cliente presentation ("soy X") in `contextoNegocio` only applies on "nueva": never ask Claude to compute the gap from the marks). Hour-level granularity keeps the conversation cache valid within the hour; never put the time inside the fixed prompt.

The prompt is no longer a single env var. `prompts/base.txt` holds the general, versioned behavior (tone, WhatsApp formatting, how to interpret `buscar_articulos` results) and is shared by every Cliente. `claudeService.buildSystemPrompt()` appends `Clientes.contextoNegocio` (business name, hours, policies, etc.) to that base before each call — so a client's personality is a DB update, not a redeploy. `Portal_Mensajeria` exposes this as a "Mi Negocio" page (free-text `<textarea>`) so each Cliente edits their own context directly instead of needing someone to run SQL.

The append isn't a bare concatenation — it's prefixed with a line that explicitly gives `contextoNegocio` priority over the base prompt's "Estilo" section specifically (so a Cliente can ask for emojis, a different tone, a fixed sign-off, etc., overriding that section) while every other instruction (catalog handling, order flow, escalation, tool-calling rules) stays non-negotiable. Testing showed this framing matters: without a clear section break telling the model these are instructions to weigh (not just background text), even style requests that didn't conflict with anything (e.g. "terminate every message with '!!!'") were silently ignored.

Azure SQL requires the connecting IP to be allow-listed in the server's firewall (Networking blade in the Azure portal). Since the bot runs on Railway (not Azure), the "Allow Azure services" toggle doesn't help — Railway's outbound IP (or an open range, if Railway has no static IP on the current plan) needs to be added explicitly.

### Checkout link sales (Shopify)

When the Cliente has Shopify connected and `ShopifyConexiones.linkCompra = 1` (`linkCompraService.getConfig`, cached 30 s; `usp_Bot_LinkCompraConfig`), `crear_pedido` is swapped for `enviar_link_compra` and the "Cómo tomar pedidos" section of `base.txt` is replaced (`seccionPedidosPorLink`). The tool resolves the confirmed items to Shopify variants (`usp_Bot_LinkCompraArticulos`: exact name, active, stock), builds a cart permalink `https://{shop}.myshopify.com/cart/{variant}:{qty},...?attributes[whatsapp]=TOKEN&ref=wa-TOKEN` and saves it in `LinksCompra` (`usp_Bot_LinkCompraCrear`). **Claude never writes the URL**: `generateResponse` strips any URL from the reply and appends the real link on its own line. Same cart from the same number within 10 min reuses the link. The Portal links the Shopify order back by the token (orders webhooks). `buscar_pedidos_cliente` also returns these purchases (`usp_Bot_LinkCompraDeCliente`).

### Business profile 'pasajes' (Aguirre SRL)

`Clientes.tipoNegocio` = `'articulos'` (default, everything above) or `'pasajes'`: a bus-ticket company with its own ERP (`../AguirreSRL`). Read per reply via `clienteService.getNegocio()` (cached 30 s; falls back to 'articulos' if the SQL wasn't run).

- `claudeService` swaps the base prompt (`prompts/pasajes.txt` + today's date in Argentina, day only so the cache survives) and the tools: `pasajesService.tools` (`buscar_viajes`, `ver_asientos`, `reservar_pasajes`, `enviar_link_compra`, `ver_mis_pasajes`, `enviar_link_mi_pasaje`; NO promotions: the bot sells without cash, never PROMO EFECTIVO, cash = go to the office) + its own `pasar_a_revision_humana` (extra tipo `reclamo`). No catalog, no Pedidos, NO `escalar_a_humano`/Escalamientos: every complaint goes to a person (revision humana), both from the tool and from `revisionService.detectar(text, { pasajes: true })` (`PATRON_RECLAMO_PASAJES`, before Claude). `PATRON_RECLAMO` (auto Escalamiento) is skipped for pasajes.
- Chat state (`usp_Portal_ChatsListar` / `ChatObtener`): this profile has no ConsultasArticulo/Pedidos, so every successful pasajes tool is saved in `ConsultasPasaje` (`pasajesService.registrarConsulta`, fire-and-forget): `reservar_pasajes` = 'pedido', the rest = 'intencion'. A new tool that means intent must register too.
- The bot never touches the ERP database: tools call its API (`Clientes.apiExternaUrl` + `/viajes`, `/asientos`, `/reservar`, `/linkCompra`, `/misPasajes`, `/linkMiPasaje`, Bearer `Clientes.apiExternaToken`). The ERP applies its seat rules and assigns the sale to a person by turn (Reserva Bot / Derivacion de Ventas).
- `enviar_link_compra` (`/linkCompra`) and `enviar_link_mi_pasaje` (`/linkMiPasaje` with `numeroPasaje`): the ERP returns `url` + texts; the loop stops (`turno.boton`) and the reply is an interactive `cta_url` button (`metaService.sendWhatsAppCtaUrl`, saved in history with a note + the url). The customer buys and pays alone on the ERP page (Mercado Pago); the ERP sends the confirmation to the chat through `/portal/enviar` (the bot is NOT paused). `ver_mis_pasajes` (`/misPasajes` with the chat number) finds ALL the customer's pasajes by his WhatsApp number in the ERP and the button body (pasaje data) + signed link come from the ERP, never from Claude; nothing found = ask the numero and `enviar_link_mi_pasaje` (the page asks the DNI). `ok:false` on the compra = keep selling by chat (`reservar_pasajes`). WhatsApp Flows (menu de reserva) was dropped.
- When `reservar_pasajes` succeeds the loop stops (like `pasar_a_revision_humana`): the reply is the FIXED derivation message built by code (`pasajesService.mensajeDerivacion`, `Clientes.mensajeDerivacion` or the default, variables `{nombre} {destino} {fecha} {horario} {asientos} {usuario}`), sent after 2.5 s of typing indicator; `derivarVenta()` pauses the chat (`usp_Bot_ChatPausar`, NOT revision humana). The ERP reactivates the bot when the reservation is sold, released or expires.
- `portalAvisoService` also posts events to `{apiExternaUrl}/eventos` (live updates of the ERP's WhatsApp IA module), and `/portal/*` accepts the Cliente's `apiExternaToken` besides `PORTAL_API_TOKEN`, scoped to that `clienteId` (so the ERP can send manual replies without the global token).

### Adding a new platform

1. Add its access token to `src/config/index.js` and `.env.example`.
2. Add a `sendXxxMessage()` function to `metaService.js`.
3. Add a `processXxx(entry)` handler in `webhookController.js` and dispatch on `object` value.
4. Wire up `clienteId` resolution for that platform (extend `Clientes` with a platform-specific ID column and resolve it in `clienteService.js`, same pattern as WhatsApp's phone lookup).

## Meta Webhook Registration

- **Callback URL:** `https://<your-domain>/webhook` or `/webhook/instagram`, `/webhook/whatsapp`, `/webhook/facebook`
- **Verify token:** value of `META_VERIFY_TOKEN`
- **Subscribed fields:** `messages` (WhatsApp), `messages` (Instagram), `messages` (Messenger)
- **App Secret (Instagram):** the correct secret is **NOT** the main Meta App Secret (Settings → Basic). For Instagram webhooks, use the **Instagram App Secret**: Meta App Dashboard → Instagram → panel left → "Clave secreta de la app de Instagram". Using the wrong secret causes persistent HMAC `signature mismatch` errors even though the body and code are correct.
