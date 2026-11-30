const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const config = require('../config');
const logs = require('./logService');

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
      from: `"Bot Mensajería" <${config.email.gmailUser}>`,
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
    logs.info('email_pedido_enviado', { detalle: { pedidoId, email, total, items: items.length } });
  } catch (err) {
    console.error('[email] Error al enviar notificación de pedido:', err.message);
  }
}

// Cuentas de Gmail propias por Cliente (GMAIL_CUENTAS_CLIENTES): un transporter
// por cuenta, creado la primera vez que se usa.
const transportersCliente = new Map();
function cuentaDe(clienteId) {
  const c = config.email.cuentasClientes?.[String(clienteId)];
  if (!c?.user || !c?.pass) return { transporter, user: config.email.gmailUser };
  if (!transportersCliente.has(c.user)) {
    transportersCliente.set(c.user, nodemailer.createTransport({ service: 'gmail', auth: { user: c.user, pass: c.pass } }));
  }
  return { transporter: transportersCliente.get(c.user), user: c.user };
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

async function enviarEmail({ clienteId, para, asunto, html, texto, remitente, responderA, imagenes }) {
  const { transporter, user } = cuentaDe(clienteId);
  if (!transporter) return { ok: false, error: 'email_sin_configurar' };
  if (!ES_UN_EMAIL.test(String(para || '').trim())) return { ok: false, error: 'email_invalido' };
  const nombre = String(remitente || 'Bot Mensajería').replace(/["\r\n<>]/g, '').slice(0, 100);
  const replyTo = responderA && ES_UN_EMAIL.test(String(responderA).trim()) ? String(responderA).trim() : undefined;
  try {
    const info = await transporter.sendMail({
      from: `"${nombre}" <${user}>`,
      to: String(para).trim(),
      replyTo,
      subject: String(asunto || '').replace(/[\r\n]/g, ' ').slice(0, 200),
      html,
      text: texto || undefined,
      attachments: adjuntosInline(imagenes),
    });
    return { ok: true, messageId: info.messageId };
  } catch (err) {
    console.error('[email] Error al enviar mail del portal:', err.message);
    return { ok: false, error: 'email_error', detalle: err.message };
  }
}

module.exports = { enviarNotificacionPedido, enviarEmail };
