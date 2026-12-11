// Archivos de los chats (MensajeAdjuntos) en Azure Blob Storage: contenedor privado,
// la base guarda solo la ruta. AguirreSRL y el Portal los muestran con un link SAS corto.
const crypto = require('crypto');
const { BlobServiceClient } = require('@azure/storage-blob');
const config = require('../config');

const EXTENSIONES = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif',
  'video/mp4': 'mp4', 'video/3gpp': '3gp',
  'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/aac': 'aac', 'audio/amr': 'amr',
  'application/pdf': 'pdf',
};

let contenedor = null;
function obtenerContenedor() {
  if (!contenedor) {
    if (!config.adjuntos.blobConexion) throw new Error('Falta AZURE_STORAGE_CONNECTION_STRING');
    contenedor = BlobServiceClient.fromConnectionString(config.adjuntos.blobConexion)
      .getContainerClient(config.adjuntos.blobContenedor);
  }
  return contenedor;
}

function extension(mime, nombre) {
  if (EXTENSIONES[mime]) return EXTENSIONES[mime];
  const deNombre = /\.([a-z0-9]{1,8})$/i.exec(nombre || '');
  return deNombre ? deNombre[1].toLowerCase() : 'bin';
}

// Sube el archivo y devuelve la ruta ("4/2026-12/uuid.jpg"). Tira error si falla.
async function subir(clienteId, buffer, mime, nombre) {
  const mes = new Date().toISOString().slice(0, 7);
  const ruta = `${clienteId}/${mes}/${crypto.randomUUID()}.${extension(mime, nombre)}`;
  await obtenerContenedor().getBlockBlobClient(ruta).uploadData(buffer, {
    blobHTTPHeaders: { blobContentType: mime, blobCacheControl: 'private, max-age=31536000, immutable' },
  });
  return ruta;
}

module.exports = { subir };
