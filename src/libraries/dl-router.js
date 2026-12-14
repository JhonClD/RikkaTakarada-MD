// dl-router.js — Un solo punto para descargar de todos los servidores.
// Detecta el servidor por el enlace y delega en el plugin que ya existe
// (voe-dl, mp4upload-dl, downloader-mega, ...). Si ningún servidor conocido
// coincide, cae al descargador genérico embed-dl.

const SERVERS = [
  { name: 'voe', file: 'voe-dl.js', hosts: ['voe.'] },
  { name: 'mp4upload', file: 'mp4upload-dl.js', hosts: ['mp4upload'] },
  { name: 'mega', file: 'downloader-mega.js', hosts: [['mega', 'nz'].join('.'), 'mega.io', 'mega.co'] },
  { name: 'mediafire', file: 'downloader-mediafire.js', hosts: ['mediafire'] },
  { name: 'byse', file: 'byse-dl.js', hosts: ['byse'] },
  { name: 'doodstream', file: 'doodstream-dl.js', hosts: ['dood'] },
  { name: 'mixdrop', file: 'mixdrop-dl.js', hosts: ['mixdrop'] },
  { name: 'streamwish', file: 'streamwish-dl.js', hosts: ['streamwish', 'swish'] },
  { name: 'vidhide', file: 'vidhide-dl.js', hosts: ['vidhide'] },
  { name: 'filemoon', file: 'filemoon-dl.js', hosts: ['filemoon'] },
  { name: 'uqload', file: 'uqload-dl.js', hosts: ['uqload'] },
  { name: 'lulustream', file: 'lulustream-dl.js', hosts: ['lulustream', 'lulu'] },
  { name: 'hexload', file: 'hexload-dl.js', hosts: ['hexload'] },
  { name: 'gofile', file: 'gofile-dl.js', hosts: ['gofile'] },
  { name: 'cloudfile', file: 'cloudfile-dl.js', hosts: ['1cloudfile'] },
  { name: '1fichier', file: 'onefichier-dl.js', hosts: ['1fichier'] },
  { name: 'netu', file: 'netu-dl.js', hosts: ['netu', 'hqq'] },
  { name: 'savefiles', file: 'savefiles-dl.js', hosts: ['savefiles'] },
  { name: 'streamtape', file: 'streamtape-dl.js', hosts: ['streamtape'] },
  { name: 'okru', file: 'okru-dl.js', hosts: ['ok.ru'] },
  { name: 'yourupload', file: 'yourupload-dl.js', hosts: ['yourupload'] },
  { name: 'gdrive', file: 'downloader-drive.js', hosts: ['drive.google'] },
  { name: 'transferit', file: 'downloader-transferit.js', hosts: ['transfer.it', 'transferit'] },
];

export const DL_SERVERS = SERVERS.map((s) => s.name);

/** Primer enlace http(s) del texto, o null. */
export function extractDlUrl(text) {
  const match = String(text || '').match(/https?:\/\/[^\s<>"']+/i);
  return match ? match[0].replace(/[),.]+$/, '') : null;
}

/** Servidor que corresponde al enlace; embed genérico si ninguno coincide. */
export function detectDlServer(url) {
  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return null; }
  const found = SERVERS.find((s) => s.hosts.some((h) => host.includes(h)));
  return found || { name: 'embed', file: 'embed-dl.js', hosts: [] };
}

const handlerCache = new Map();

/**
 * Descarga `url` delegando en el plugin del servidor detectado.
 * `ctx` es el contexto normal del handler ({ conn, usedPrefix, ... }).
 * Devuelve el nombre del servidor usado.
 */
export async function downloadWithDl(m, ctx, url) {
  const server = detectDlServer(url);
  if (!server) throw new Error('Enlace no válido.');
  if (!handlerCache.has(server.file)) {
    const mod = await import(`../../cmds/downloads/${server.file}`);
    handlerCache.set(server.file, mod.default);
  }
  const handler = handlerCache.get(server.file);
  await handler(m, { ...ctx, text: url, args: [url], command: server.name });
  return server.name;
}
