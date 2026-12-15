const crypto = require('crypto');
const config = require('../config');

// Lee lo que Portal_Mensajeria guarda cifrado (token de WhatsApp de cada Cliente
// conectado con el Embedded Signup, contraseña de su Gmail): AES-256-GCM,
// "iv.tag.ciphertext" en base64. Mismo formato que su cryptoService.cifrar.
// TOKEN_ENC_KEY tiene que ser la MISMA en los dos servicios (32 bytes en hex o base64).
// Sin ella, descifrar devuelve null y el bot usa lo global (WHATSAPP_ACCESS_TOKEN, GMAIL_USER).

let clave;

function claveCifrado() {
  if (clave !== undefined) return clave;
  const raw = config.tokenEncKey;
  if (!raw) {
    clave = null;
  } else {
    const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
    if (key.length !== 32) {
      console.error('[crypto] TOKEN_ENC_KEY inválida: tiene que ser de 32 bytes (64 caracteres hex). Se ignora.');
      clave = null;
    } else {
      clave = key;
    }
  }
  return clave;
}

function descifrar(valor) {
  if (!valor) return null;
  const key = claveCifrado();
  if (!key) return null;
  const [iv, tag, enc] = String(valor).split('.').map(p => Buffer.from(p, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

// Para la cuenta de Gmail vieja (GMAIL_CUENTAS_CLIENTES) que se pasa sola a EmailConfig.
function cifrar(texto) {
  if (texto == null) return null;
  const key = claveCifrado();
  if (!key) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(texto), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), enc].map(b => b.toString('base64')).join('.');
}

// Las direcciones de Gmail van cifradas en EmailConfig; para contar envíos por cuenta
// (EmailEnvios) y cruzar con EmailConfig.cuentaHash se usa este hash, nunca la dirección.
// Igual al hashCuenta del Portal.
const hashCuenta = email => crypto.createHash('sha256').update(String(email || '').trim().toLowerCase()).digest('hex');

module.exports = { cifrar, descifrar, hashCuenta, hayClave: () => Boolean(claveCifrado()) };
