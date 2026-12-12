/*
 ☆ Plugin: Stickers de texto — brat, meme y quote
 ☆ Comandos:
 ☆   .brat <texto>                 → sticker brat (o respondiendo un texto)
 ☆   .meme <arriba> | <abajo>      → meme sobre imagen citada/adjunta
 ☆   .quote / .qc                  → burbuja con el mensaje citado
*/

import {
  bratSticker,
  cleanText,
  memeSticker,
  quoteSticker,
  quotedTextOf,
  textLength,
} from '../../src/libraries/text-sticker.js';

const MAX_BRAT_CHARS = 120;
const MAX_MEME_CHARS = 120;
const MAX_QUOTE_CHARS = 500;

async function react(conn, m, text) {
  try {
    await conn.sendMessage(m.chat, { react: { text, key: m.key } });
  } catch {}
}

async function buildMeta(m, conn) {
  const user = cleanText(m.pushName) || 'Usuario';
  let groupName = 'Chat privado';
  if (m.isGroup) {
    let raw = conn.chats?.[m.chat]?.subject || conn.chats?.[m.chat]?.name;
    if (!raw && typeof conn.groupMetadata === 'function') {
      try {
        raw = (await conn.groupMetadata(m.chat))?.subject;
      } catch {}
    }
    groupName = cleanText(raw) || 'Grupo';
  }
  const now = new Date();
  const date = new Intl.DateTimeFormat('es-PE', {
    timeZone: 'America/Lima',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(now);
  const time = new Intl.DateTimeFormat('es-PE', {
    timeZone: 'America/Lima',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(now);
  return {
    packname: `Rikka Takarada • ${user}`,
    author: `${date} ${time} • ${groupName}`,
  };
}

function quotedRawText(m) {
  return cleanText(
    m.quoted?.text
    || m.quoted?.body
    || m.quoted?.caption
    || (typeof m.quoted?.content === 'string' ? m.quoted.content : '')
    || quotedTextOf(m.quoted?.message)
    || quotedTextOf(m.quoted?.msg),
  );
}

async function sendSticker(conn, m, sticker) {
  await conn.sendMessage(m.chat, { sticker, isAnimated: false }, { quoted: m });
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
  const cmd = String(command || '').toLowerCase();

  try {
    if (cmd === 'brat') {
      const content = cleanText(text) || quotedRawText(m);
      if (!content) {
        return m.reply(
          `✦ *Sticker brat* ✦\n> Uso: *${usedPrefix}brat <texto>*\n> O responde a un mensaje de texto con *${usedPrefix}brat*`,
        );
      }
      if (textLength(content) > MAX_BRAT_CHARS) {
        return m.reply(`✖ El texto es muy largo: máximo *${MAX_BRAT_CHARS}* caracteres.`);
      }
      await react(conn, m, '⏳');
      const sticker = await bratSticker(content, await buildMeta(m, conn));
      await sendSticker(conn, m, sticker);
      await react(conn, m, '✅');
      return;
    }

    if (cmd === 'meme') {
      const raw = cleanText(text);
      const parts = raw.split('|').map((p) => cleanText(p));
      const top = parts.length > 1 ? parts[0] : '';
      const bottom = parts.length > 1 ? parts.slice(1).join(' | ') : parts[0] || '';
      if (!top && !bottom) {
        return m.reply(
          `✦ *Sticker meme* ✦\n> Uso: *${usedPrefix}meme <arriba> | <abajo>* respondiendo o adjuntando una imagen\n> Con un solo texto va abajo: *${usedPrefix}meme <texto>*`,
        );
      }
      if (textLength(top) > MAX_MEME_CHARS || textLength(bottom) > MAX_MEME_CHARS) {
        return m.reply(`✖ Cada texto del meme admite máximo *${MAX_MEME_CHARS}* caracteres.`);
      }

      const selfMime = String(m.msg?.mimetype || m.mimetype || '');
      const quotedMime = String(m.quoted?.msg?.mimetype || m.quoted?.mimetype || '');
      let image = null;
      if (selfMime.startsWith('image/') && typeof m.download === 'function') {
        image = await m.download().catch(() => null);
      } else if (quotedMime.startsWith('image/') && typeof m.quoted?.download === 'function') {
        image = await m.quoted.download().catch(() => null);
      }
      if (!image?.length) {
        return m.reply(
          `✖ Falta la imagen: adjúntala o responde a una con *${usedPrefix}meme <arriba> | <abajo>*.`,
        );
      }

      await react(conn, m, '⏳');
      const sticker = await memeSticker(
        Buffer.from(image),
        { top: top.toUpperCase(), bottom: bottom.toUpperCase() },
        await buildMeta(m, conn),
      );
      await sendSticker(conn, m, sticker);
      await react(conn, m, '✅');
      return;
    }

    if (cmd === 'quote' || cmd === 'qc') {
      const content = quotedRawText(m);
      if (!m.quoted || !content) {
        return m.reply(
          `✦ *Sticker quote* ✦\n> Responde a un mensaje de texto con *${usedPrefix}quote* y lo convierto en burbuja.`,
        );
      }
      if (textLength(content) > MAX_QUOTE_CHARS) {
        return m.reply(`✖ Ese mensaje es muy largo: máximo *${MAX_QUOTE_CHARS}* caracteres.`);
      }

      const sender = m.quoted.sender || m.quoted.participant || '';
      const number = String(sender).split('@')[0].split(':')[0];
      let name = cleanText(
        m.quoted.pushName || m.quoted.name || m.quoted.username
        || (sender && sender === m.sender ? m.pushName : ''),
      );
      if (!name && sender && m.isGroup && typeof conn.groupMetadata === 'function') {
        try {
          const meta = await conn.groupMetadata(m.chat);
          const part = meta?.participants?.find((x) => x.id === sender || x.lid === sender);
          name = cleanText(part?.notify || part?.name || part?.username);
        } catch {}
      }
      if (!name && sender) {
        const contact = conn.contacts?.[sender];
        name = cleanText(contact?.notify || contact?.name || contact?.verifiedName);
      }
      name = name || number || 'Usuario';

      await react(conn, m, '⏳');
      let picture = null;
      if (sender && typeof conn.profilePictureUrl === 'function') {
        const url = await conn.profilePictureUrl(sender, 'image').catch(() => null);
        if (url) {
          picture = await fetch(url, { signal: AbortSignal.timeout(15_000) })
            .then(async (res) => (res.ok ? Buffer.from(await res.arrayBuffer()) : null))
            .catch(() => null);
        }
      }

      const sticker = await quoteSticker(
        { name, text: content, picture, seed: sender || name },
        await buildMeta(m, conn),
      );
      await sendSticker(conn, m, sticker);
      await react(conn, m, '✅');
      return;
    }
  } catch (error) {
    console.error(`[${cmd}] Error en sticker de texto:`, error?.message || error);
    await react(conn, m, '❌');
    return m.reply('❌ No se pudo crear el sticker. Inténtalo de nuevo.');
  }
};

handler.help = ['brat <texto>', 'meme <arriba> | <abajo>', 'quote'];
handler.tags = ['media'];
handler.command = ['brat', 'meme', 'quote', 'qc'];

export default handler;
