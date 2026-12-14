import {
  findUser,
  cleanJid,
  isLidJid,
  isPhoneJid,
} from '../../src/funcion/lid-resolver.js';

const parseInput = text => {
  if (!text) return null;
  if (/@(s\.whatsapp\.net|c\.us|lid|hosted|hosted\.lid)$/i.test(text)) return text.replace(/^\+/, '');
  if (/[a-z]/i.test(text)) return text;
  const digits = text.replace(/\D/g, '');
  return digits ? `${digits}@s.whatsapp.net` : null;
};

const handler = async (m, { conn, args }) => {
  const explicit = m.mentionedJid?.[0]
    || m.msg?.contextInfo?.mentionedJid?.[0]
    || parseInput(args.join(' ').trim());

  const key = explicit ? {} : m.quoted ? m.quoted.key || m.quoted.vM?.key || {} : m.key || {};
  const direct = !key.participant && !key.fromMe;
  const keyLid = [key.participant, direct ? key.remoteJid : null].find(isLidJid);
  const target = explicit || keyLid || m.quoted?.sender || m.sender;

  const found = await findUser(target, conn, m.chat, {
    phone: key.participantAlt || key.participantPn || key.senderPn || (direct ? key.remoteJidAlt : null),
    username: key.participantUsername || (direct ? key.remoteJidUsername : null),
  });

  const owner = found.lid && (global.owner || []).find(([, , , ownerLid]) => ownerLid && cleanJid(ownerLid) === found.lid);
  const realJid = found.phone || (owner ? `${owner[0]}@s.whatsapp.net` : null);
  const lid = found.lid;

  if (!realJid && !lid) {
    return conn.sendMessage(m.chat, { text: `⚠️ No encontré a *${target}* en los contactos ni en los grupos del bot.` }, { quoted: m });
  }

  const hasPhone = isPhoneJid(realJid);
  const phone = hasPhone ? realJid.split('@')[0] : null;
  const displayJid = realJid || lid;
  const warnLine = hasPhone
    ? ''
    : '\n\n⚠️ _WhatsApp no compartió el número de este usuario con el bot._';

  let pp = null;
  for (const target of [...new Set([lid, hasPhone ? realJid : null].filter(Boolean))]) {
    for (const type of ['image', 'preview']) {
      try {
        pp = await conn.profilePictureUrl(target, type);
        if (pp) break;
      } catch {}
    }
    if (pp) break;
  }

  const caption =
`╔═════✰⋆⋅☆⋅⋆✰═════╗
     ೃ⁀➷  *Info Del Usuario*
╚═════✰⋆⋅☆⋅⋆✰═════╝

✧ *Nombre de usuario:*
\`${found.username ? `@${found.username}` : 'No disponible'}\`

✧ *Número de WhatsApp:*
\`${phone ? `+${phone}` : 'No disponible (identidad LID)'}\`

✧ *JID (ID de WhatsApp):*
\`${displayJid}\`

✧ *LID (ID Vinculado):*
\`${lid || '_(no disponible)_'}\`${warnLine}

☆✦・*・✦・*・✦・*・✦・*・✦☆`;
  const mentions = hasPhone ? [realJid] : [];
  if (pp) await conn.sendMessage(m.chat, { image: { url: pp }, caption, mentions }, { quoted: m });
  else await conn.sendMessage(m.chat, { text: caption, mentions }, { quoted: m });
};

handler.help = ['jid', 'lid', 'myjid'];
handler.tags = ['info'];
handler.command = /^(jid|lid|myjid|miid|infojid)$/i;
export default handler;
