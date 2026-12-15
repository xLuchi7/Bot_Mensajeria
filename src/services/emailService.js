const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const config = require('../config');
const logs = require('./logService');
const { ejecutar, sql } = require('./db');
const { cifrar, descifrar, hashCuenta, hayClave } = require('./cryptoService');

const LOGO_PATH = path.join(__dirname, '../../assets/logo.png');

// Gmail vía nodemailer, con una "Contraseña de aplicación" (no la contraseña
// normal de la cuenta -- Google no deja usar SMTP directo sin eso una vez que
// tenés verificación en 2 pasos activada, que es requisito para generarla).
// Alcanza para el volumen actual; si esto crece, conviene migrar a un servicio
// transaccional (Resend, etc.) por los límites de envío y entregabilidad de Gmail.
const transporter = config.email.gmailUser
  ? nodemailer.createTransport({
      service: 'gmail',
      auth: {
        user: config.email.gmailUser,
        pass: config.email.gmailAppPassword,
      },
    })
  : null;

// Los nombres de artículo vienen del catálogo (o de Shopify): se escapan para que
// no se interpreten como HTML dentro del mail.
function escaparHtml(texto) {
  return String(texto ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Un solo destinatario: Clientes.email se carga a mano y "a@x.com, b@y.com" haría
// que el aviso le llegue a cualquiera que se haya agregado ahí.
const ES_UN_EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

function formatearMoneda(monto) {
  return Number(monto).toLocaleString('es-AR');
}

// Tabla clásica con estilos inline: es lo único que Outlook/Gmail/etc. renderizan
// de forma consistente entre sí, a diferencia de flexbox/grid en el resto de la app.
function armarHtml(pedidoId, items, total) {
  const filas = items
    .map(
      i => `
        <tr>
          <td style="padding: 10px 0; border-bottom: 1px solid #eef0f5; color: #14172b; font-size: 14px;">
            ${i.cantidad}x ${escaparHtml(i.nombre)}
          </td>
          <td style="padding: 10px 0; border-bottom: 1px solid #eef0f5; color: #14172b; font-size: 14px; text-align: right; white-space: nowrap;">
            $${formatearMoneda(i.precio * i.cantidad)}
          </td>
        </tr>`
    )
    .join('');

  return `
<!DOCTYPE html>
<html>
  <body style="margin: 0; padding: 0; background-color: #f4f5f9;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color: #f4f5f9; padding: 32px 16px;">
      <tr>
        <td align="center">
          <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="background-color: #ffffff; border-radius: 14px; overflow: hidden; max-width: 480px;">
            <tr>
              <td style="background-color: #4f46e5; background-image: linear-gradient(135deg, #6a61ee, #4f46e5); padding: 28px 32px;">
                <table role="presentation" cellpadding="0" cellspacing="0">
                  <tr>
                    <td style="vertical-align: middle;">
                      <img src="cid:botlogo" width="40" height="40" alt="" style="display: block; border-radius: 9px;">
                    </td>
                    <td style="vertical-align: middle; padding-left: 12px;">
                      <span style="color: #ffffff; font-family: -apple-system, Segoe UI, Arial, sans-serif; font-size: 17px; font-weight: 700;">Bot Mensajería</span>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding: 32px;">
                <p style="margin: 0 0 4px; font-family: -apple-system, Segoe UI, Arial, sans-serif; font-size: 20px; font-weight: 700; color: #14172b;">
                  Nuevo pedido #${pedidoId}
                </p>
                <p style="margin: 0 0 20px; font-family: -apple-system, Segoe UI, Arial, sans-serif; font-size: 14px; color: #6b7280;">
                  Te llegó un pedido nuevo por WhatsApp.
                </p>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-family: -apple-system, Segoe UI, Arial, sans-serif;">
                  ${filas}
                  <tr>
                    <td style="padding: 16px 0 0; font-size: 15px; font-weight: 700; color: #14172b;">Total</td>
                    <td style="padding: 16px 0 0; font-size: 15px; font-weight: 700; color: #4f46e5; text-align: right;">$${formatearMoneda(total)}</td>
                  </tr>
                </table>
              </td>
            </tr>
            <tr>
              <td style="padding: 16px 32px; background-color: #f4f5f9;">
                <p style="margin: 0; font-family: -apple-system, Segoe UI, Arial, sans-serif; font-size: 12px; color: #9698b8;">
                  Mensaje automático de Bot Mensajería.
                </p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

// No bloquea la creación del pedido si falla el mail -- el pedido ya está
// creado y confirmado por WhatsApp de todas formas, esto es solo un aviso
// adicional. Se llama sin esperar (fire-and-forget) desde claudeService.
async function enviarNotificacionPedido(email, pedidoId, items, total) {
  if (!transporter) {
    console.warn('[email] GMAIL_USER no configurado, se omite la notificación del pedido.');
    return;
  }
  if (!email) { // el Cliente no cargó su email todavía
    logs.info('email_pedido_omitido', { detalle: { pedidoId, motivo: 'El Cliente no tiene email cargado' } });
    return;
  }
  if (!ES_UN_EMAIL.test(String(email).trim())) {
    logs.warn('email_pedido_omitido', { detalle: { pedidoId, motivo: 'El email del Cliente no es una sola dirección válida', email } });
    return;
  }
  email = String(email).trim();

  try {
    await transporter.sendMail({
      from: `"Ryu Hub" <${config.email.gmailUser}>`,
      to: email,
      subject: `Nuevo pedido #${pedidoId}`,
      html: armarHtml(pedidoId, items, total),
      attachments: [
        {
          filename: 'logo.png',
          path: LOGO_PATH,
          cid: 'botlogo',
        },
      ],
    });
    console.log(`[email] Notificación del pedido #${pedidoId} enviada a ${email}`);
    await sumarEnvio(config.email.gmailUser, null);
    logs.info('email_pedido_enviado', { detalle: { pedidoId, email, total, items: items.length } });
  } catch (err) {
    console.error('[email] Error al enviar notificación de pedido:', err.message);
  }
}

// ── Cuenta con la que sale el mail de cada Cliente ──────────────────────────
// EmailConfig (la carga el Cliente en Integraciones del Portal): 'ryu' = el Gmail de
// la plataforma (GMAIL_USER) con el nombre del negocio; 'gmail' = su propio Gmail con
// contraseña de aplicación (cifrada con TOKEN_ENC_KEY). Sin fila: GMAIL_CUENTAS_CLIENTES
// (viejo) o el de la plataforma.
const CONFIG_TTL_MS = 60 * 1000;
const configs = new Map(); // clienteId -> { valor, hasta }
const transporters = new Map(); // "usuario|pass" -> transporter

function transporterDe(user, pass) {
  const clave = `${user}|${pass}`;
  if (!transporters.has(clave)) {
    transporters.set(clave, nodemailer.createTransport({ service: 'gmail', auth: { user, pass } }));
  }
  return transporters.get(clave);
}

async function configDe(clienteId) {
  const c = configs.get(clienteId);
  if (c && c.hasta > Date.now()) return c.valor;
  let valor = null;
  try {
    const r = await ejecutar('dbo.usp_Bot_EmailConfig', { clienteId: [sql.Int, clienteId] });
    valor = r.recordset[0] ?? null;
  } catch (err) {
    // Ej. el SQL de EmailConfig todavía no se corrió: sigue como antes.
    console.error('[email] No se pudo leer la configuración de mail:', err.message);
  }
  configs.set(clienteId, { valor, hasta: Date.now() + CONFIG_TTL_MS });
  return valor;
}

// La dirección va cifrada en EmailConfig (las filas de antes, en claro: tienen '@', lo cifrado no).
const leerUsuario = v => (String(v).includes('@') ? String(v) : descifrar(v));

// En lo que queda en la base (Logs) la cuenta va tapada: lu***@gmail.com.
const ocultar = email => String(email || '').replace(/^(.{0,2})[^@]*@/, '$1***@');

const cuentaRyu = (nombreRemitente = null) => ({ transporter, user: config.email.gmailUser, propia: false, nombreRemitente });

async function cuentaDe(clienteId) {
  if (!clienteId) return cuentaRyu();
  const cfg = await configDe(clienteId);
  if (cfg?.modo === 'gmail' && cfg.usuario && cfg.passwordEnc) {
    let pass = null;
    let usuario = null;
    try {
      pass = descifrar(cfg.passwordEnc);
      usuario = leerUsuario(cfg.usuario);
    } catch (err) {
      console.error(`[email] No se pudo descifrar la contraseña del Cliente ${clienteId} (¿TOKEN_ENC_KEY distinta a la del Portal?): ${err.message}`);
    }
    if (pass && usuario) return { transporter: transporterDe(usuario, pass), user: usuario, propia: true, nombreRemitente: cfg.nombreRemitente || null };
    logs.warn('email_cuenta_ilegible', { clienteId, detalle: 'Se usa el Gmail de la plataforma (falta TOKEN_ENC_KEY o es distinta a la del Portal)' });
    return cuentaRyu(cfg.nombreRemitente || null);
  }
  if (cfg) return cuentaRyu(cfg.nombreRemitente || null);
  const viejo = config.email.cuentasClientes?.[String(clienteId)];
  if (viejo?.user && viejo?.pass) return { transporter: transporterDe(viejo.user, viejo.pass), user: viejo.user, propia: true, nombreRemitente: null, legado: true };
  return cuentaRyu();
}

// Gmail rechazó usuario/contraseña (la revocaron, cambiaron la clave de la cuenta…).
const esErrorDeCuenta = err => err?.code === 'EAUTH' || [534, 535].includes(err?.responseCode);

async function marcarErrorCuenta(clienteId, mensaje) {
  configs.delete(clienteId);
  await ejecutar('dbo.usp_Bot_EmailConfigError', { clienteId: [sql.Int, clienteId], error: [sql.NVarChar(500), String(mensaje).slice(0, 500)] })
    .catch(err => console.error('[email] No se pudo guardar el error de la cuenta:', err.message));
}

// Contador diario por cuenta (Gmail corta en ~500 por día).
async function enviadosHoy(cuenta) {
  try {
    const r = await ejecutar('dbo.usp_Bot_EmailEnviosHoy', { cuenta: [sql.NVarChar(200), hashCuenta(cuenta)] });
    return r.recordset[0]?.cantidad ?? 0;
  } catch {
    return 0; // sin la tabla todavía: no frena
  }
}

async function sumarEnvio(cuenta, clienteId) {
  try {
    const r = await ejecutar('dbo.usp_Bot_EmailEnvioSumar', { cuenta: [sql.NVarChar(200), hashCuenta(cuenta)] });
    const total = r.recordset[0]?.cantidad ?? 0;
    const aviso = Math.floor(config.email.limiteDiario * 0.8);
    if (total === aviso || total === config.email.limiteDiario) {
      logs.warn('email_cuota_cerca', { clienteId, detalle: { cuenta: ocultar(cuenta), enviadosHoy: total, limite: config.email.limiteDiario, ayuda: 'Con muchos Clientes en el Gmail de Ryu, pasar a un proveedor transaccional (Resend/Brevo)' } });
    }
  } catch (err) {
    console.error('[email] No se pudo sumar el envío:', err.message);
  }
}

// Mail armado por Portal_Mensajeria (ej. recuperación de carritos abandonados de
// Shopify), a nombre del negocio: sale de la cuenta de Gmail del Cliente si tiene
// una en GMAIL_CUENTAS_CLIENTES, si no de la del bot, con el nombre de la tienda
// como remitente, y las respuestas van al email del negocio.
// imagenes: [{ cid, url }] que el HTML usa como <img src="cid:...">: van adjuntas
// inline (Gmail oculta las imágenes externas de remitentes nuevos). Solo del CDN
// de Shopify, para no bajar cualquier URL que llegue.
// Devuelve { ok } o { ok: false, error, detalle }.
const IMAGEN_PERMITIDA = /^https:\/\/cdn\.shopify\.com\//i;
function adjuntosInline(imagenes) {
  if (!Array.isArray(imagenes)) return undefined;
  const lista = imagenes
    .filter(i => i && typeof i.cid === 'string' && /^[\w.-]{1,60}$/.test(i.cid) && typeof i.url === 'string' && IMAGEN_PERMITIDA.test(i.url))
    .slice(0, 10)
    .map((i, n) => ({ filename: `producto-${n + 1}.jpg`, path: i.url, cid: i.cid, contentDisposition: 'inline' }));
  return lista.length ? lista : undefined;
}

const limpiarNombre = n => String(n || 'Ryu Hub').replace(/["\r\n<>]/g, '').slice(0, 100);

async function enviarEmail({ clienteId, para, asunto, html, texto, remitente, responderA, imagenes }) {
  let cuenta = await cuentaDe(clienteId);
  if (!cuenta.transporter) return { ok: false, error: 'email_sin_configurar' };
  if (!ES_UN_EMAIL.test(String(para || '').trim())) return { ok: false, error: 'email_invalido' };
  // Tope diario: solo para los mails de los Clientes (los de la plataforma, como una
  // invitación, salen igual).
  if (clienteId && await enviadosHoy(cuenta.user) >= config.email.limiteDiario) {
    return { ok: false, error: 'email_cupo_diario', detalle: `${ocultar(cuenta.user)} ya mandó ${config.email.limiteDiario} mails hoy` };
  }
  const replyTo = responderA && ES_UN_EMAIL.test(String(responderA).trim()) ? String(responderA).trim() : undefined;
  const mail = c => ({
    from: `"${limpiarNombre(c.nombreRemitente || remitente)}" <${c.user}>`,
    to: String(para).trim(),
    replyTo,
    subject: String(asunto || '').replace(/[\r\n]/g, ' ').slice(0, 200),
    html,
    text: texto || undefined,
    attachments: adjuntosInline(imagenes),
  });
  try {
    let info;
    try {
      info = await cuenta.transporter.sendMail(mail(cuenta));
    } catch (err) {
      // Su Gmail rechazó la contraseña: se avisa en el Portal y este mail sale igual por el de la plataforma.
      if (!cuenta.propia || !esErrorDeCuenta(err) || !transporter) throw err;
      logs.warn('email_cuenta_rechazada', { clienteId, detalle: { cuenta: ocultar(cuenta.user), error: err.message } });
      if (!cuenta.legado) await marcarErrorCuenta(clienteId, 'Gmail rechazó la contraseña de aplicación: generá una nueva y volvé a cargarla.');
      cuenta = cuentaRyu(cuenta.nombreRemitente);
      info = await cuenta.transporter.sendMail(mail(cuenta));
    }
    await sumarEnvio(cuenta.user, clienteId);
    return { ok: true, messageId: info.messageId, cuenta: ocultar(cuenta.user) };
  } catch (err) {
    console.error('[email] Error al enviar mail del portal:', err.message);
    return { ok: false, error: 'email_error', detalle: err.message };
  }
}

// Prueba una cuenta de Gmail antes de que el Portal la guarde: entra con esa
// contraseña de aplicación y se manda un mail a sí misma. No guarda nada.
// Devuelve { ok } o { ok: false, error: 'email_auth' | 'email_error' | 'email_invalido', detalle }.
async function probarCuenta({ usuario, password, remitente }) {
  if (!ES_UN_EMAIL.test(String(usuario || '').trim())) return { ok: false, error: 'email_invalido' };
  const user = String(usuario).trim();
  const prueba = nodemailer.createTransport({ service: 'gmail', auth: { user, pass: String(password || '') } });
  try {
    await prueba.sendMail({
      from: `"${limpiarNombre(remitente)}" <${user}>`,
      to: user,
      subject: 'Tu Gmail quedó conectado',
      text: 'Este es un mail de prueba de Ryu Hub. Desde ahora, los mails de tu negocio (como los de carritos abandonados) salen desde esta cuenta.',
      html: '<p style="font-family:Arial,sans-serif;font-size:15px;color:#14172b">Este es un mail de prueba de <strong>Ryu Hub</strong>.</p><p style="font-family:Arial,sans-serif;font-size:14px;color:#4b5063">Desde ahora, los mails de tu negocio (como los de carritos abandonados) salen desde esta cuenta.</p>',
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: esErrorDeCuenta(err) ? 'email_auth' : 'email_error', detalle: err.message };
  } finally {
    prueba.close();
  }
}

// Las cuentas de GMAIL_CUENTAS_CLIENTES (viejo, ej. Luma) se pasan solas a EmailConfig al
// arrancar: cifradas, y solo si el Cliente no tiene fila (si ya eligió algo en el Portal, manda
// eso). Después se puede borrar la variable. Sin TOKEN_ENC_KEY no hace nada.
async function migrarCuentasViejas() {
  const cuentas = Object.entries(config.email.cuentasClientes || {});
  if (!cuentas.length || !hayClave()) return;
  for (const [id, c] of cuentas) {
    const clienteId = parseInt(id, 10);
    const user = String(c?.user || '').trim().toLowerCase();
    const pass = String(c?.pass || '').replace(/\s+/g, '');
    if (!clienteId || !ES_UN_EMAIL.test(user) || !pass) continue;
    try {
      const r = await ejecutar('dbo.usp_Bot_EmailConfigMigrar', {
        clienteId: [sql.Int, clienteId],
        usuario: [sql.NVarChar(500), cifrar(user)],
        passwordEnc: [sql.NVarChar(500), cifrar(pass)],
        cuentaHash: [sql.NVarChar(64), hashCuenta(user)],
      });
      if (r.recordset[0]?.migrada) {
        configs.delete(clienteId);
        logs.info('email_cuenta_migrada', { clienteId, detalle: { cuenta: ocultar(user), ayuda: 'Ya está en EmailConfig: se puede sacar de GMAIL_CUENTAS_CLIENTES' } });
      }
    } catch (err) {
      console.error(`[email] No se pudo pasar la cuenta vieja del Cliente ${clienteId} a EmailConfig: ${err.message}`);
    }
  }
}

function olvidarConfig(clienteId) {
  if (clienteId) configs.delete(Number(clienteId));
  else configs.clear();
}

module.exports = { enviarNotificacionPedido, enviarEmail, probarCuenta, olvidarConfig, migrarCuentasViejas, ocultar };
