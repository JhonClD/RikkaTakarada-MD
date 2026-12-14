// /dl — descarga de cualquier servidor con un solo comando.
// Detecta el servidor por el enlace (src/libraries/dl-router.js) y delega
// en su plugin: Voe, Mp4Upload, Mega, MediaFire y demás; si no lo conoce,
// usa el descargador genérico embed.
import { extractDlUrl, downloadWithDl, DL_SERVERS } from '../../src/libraries/dl-router.js';

const handler = async (m, ctx) => {
  const { usedPrefix, command } = ctx;
  const url = extractDlUrl(ctx.text)
    || extractDlUrl(m.quoted?.text || m.quoted?.caption || '');
  if (!url) {
    return m.reply(`⚠️ Envía o responde a un enlace.\nEjemplo: *${usedPrefix || '/'}${command || 'dl'} https://voe.sx/e/xxxx*\nServidores: ${DL_SERVERS.join(', ')} y embeds genéricos.`);
  }
  return downloadWithDl(m, ctx, url);
};

handler.help = ['dl <enlace>'];
handler.tags = ['downloads'];
handler.command = /^(dl|download|descargar)$/i;

export default handler;
