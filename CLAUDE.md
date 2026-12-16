# Bot_Mensajeria

Node + Express 5 webhook for Meta (WhatsApp live; Instagram/Facebook not wired yet). Messages go to Claude (`@anthropic-ai/sdk`, tool use) and replies go back via the Graph API (axios). Azure SQL via `mssql`. Multi-tenant: `Clientes` = our business customers, resolved by the receiving WhatsApp number. Own DB `BotMensajeria` = WhatsApp IA core only (chats, messages, `ChatEventos`, aprendizajes, reclamos, saldo, flows, campaigns, logs); `../Portal_Mensajeria` (RyuHub) has its own DB and reaches this one only through `POST /portal/proc`. No business logic here: catalogs/orders/tickets are remote tools from each Cliente's provider (`herramientasService`, docs/ARQUITECTURA.md "Business tools"); Aguirre SRL (`tipoNegocio = 'pasajes'`, `../AguirreSRL`) still uses the local `pasajesService` adapter and reads this DB directly. Deploy on Railway, single instance (queues and caches live in memory). `npm run dev` / `npm start`. No tests.

**Detail (services, webhook flow, tool safety, system prompt, Shopify links, pasajes profile, env vars): `docs/ARQUITECTURA.md`. Read the relevant section before changing that area.**

## Rules
- **SQL**: never create `.sql` files in the repo or run DDL/DML. Append to the end of `D:\SQL Scripts\Bot_Mensajeria.sql` under `---------------CAMBIOS CLAUDE` (dated header, idempotent, `GO` between blocks); the user runs it in SSMS. Warn when it must run before deploying.
- **All SQL in stored procedures** (`dbo.usp_Bot_*`, `dbo.usp_Logs_*` shared), called with `ejecutar('dbo.usp_...', { p: [sql.Type, v] })` from `src/services/db.js`. Multi-step writes: `SET XACT_ABORT ON` + TRY/TRAN/COMMIT + CATCH ROLLBACK; THROW. Lists as JSON + `OPENJSON`.
- **Dates**: new columns in Argentina time `DATEADD(HOUR, -3, GETDATE())`; old tables (`Mensajes`, `Pedidos`, `Escalamientos`, `Chats`) stay UTC.
- `Mensajes` is never deleted (Portal audit log); history is limited at read time (`MAX_HISTORY`).
- **Behavior for one Cliente** ("ante X, decí Y") → `Aprendizajes` row (idempotent INSERT in the SQL file, `creadoPor = N'Configuración inicial'`), not `base.txt` or `contextoNegocio`.
- **Behavior for ALL Clientes** (any profile) → `prompts/reglasGenerales.txt` (always in the fixed prompt, above the business prompt/aprendizajes); deterministic guards in code when the model must not decide.
- Changes to procedures/columns used by the Portal or AguirreSRL: check those repos too.
- Commits only when asked, messages in English.

## Don't break
- **index.js order**: `app.use('/webhook', rawStreamReader)` → `app.use('/webhook', webhookRoutes)` (with `validateMetaSignature`) → `express.json()` for the rest. `express.json`/`express.raw` before the reader breaks HMAC.
- Webhook answers `200` immediately and processes async (Meta retries → `dedupeService`).
- Claude never writes purchase URLs: code strips them and appends the real link.
- `system` = fixed prompt (cache breakpoint) + `momentoActual()` (hour granularity). Never put the time or per-reply data in the fixed block; Aprendizajes in fixed order by id.
- Logs: `logService` (`logs.info/warn/error`), wrap work in `logs.conContexto({ clienteId, userId }, fn)`. Each Claude call logs `claude_llamada` with tokens and `costoUsd` (prices in `src/config/precios.js`: add new models there).
- Default model `claude-haiku-5-5` (cost matters).
- **Saldo de IA** (`saldoService`): before calling Claude, `puedeResponder` (cobro on + saldo ≤ 0 → chat to human review); after each reply, `consumir(costoUsd)` debits cost + the Cliente's margin. Fails open on DB errors. Prices in `precios.js` are what clients pay for: keep them right. Details: Portal `docs/FUNCIONES.md` › Saldo de IA.

## Working
- Read the minimum: `Grep` to locate, `Read` with `offset/limit`.
- Short answers, in Spanish.
