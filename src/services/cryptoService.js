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

module.exports = { descifrar, hayClave: () => Boolean(claveCifrado()) };
