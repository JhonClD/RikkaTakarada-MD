import {
  cleanJid,
  getAlternatePhoneJid,
  getLidForJidAsync,
  isLidJid,
  isPhoneJid,
  jidUser,
  resolveAnyJidDetailed,
} from '../../src/funcion/lid-resolver.js';

const PP_TIMEOUT = 5000;
const SOURCES = {
  direct: 'JID directo',
  key: 'Metadatos del mensaje',
  config: 'Configuración owner',
  cache: 'Caché de Baileys',
  mapping: 'Mapeo de Baileys',
  participants: 'Participantes del grupo',
};

const mono = v => `\`${v}\``;
const normalizeLid = jid => (isLidJid(jid) ? cleanJid(jid) : null);

const withTimeout = async (promise, ms) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise(resolve => { timer = setTimeout(() => resolve(null), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

async function fetchProfilePicture(conn, targets) {
  for (const target of targets) {
    for (const type of ['image', 'preview']) {
      try {
        const url = await withTimeout(conn.profilePictureUrl(target, type), PP_TIMEOUT);
        if (url) return url;
      } catch {}
    }
  }
  return null;
}

function pickTarget(m, args) {
  const mention = m.mentionedJid?.[0];
  if (mention) return { jid: cleanJid(mention) };

  if (args[0]) {
    const digits = args[0].replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15) return { error: true };
    return { jid: `${digits}@s.whatsapp.net` };
  }

  if (m.quoted) return { jid: cleanJid(m.quoted.sender), key: m.quoted.key };

  return { jid: cleanJid(m.sender), key: m.key };
}

const handler = async (m, { conn, args, usedPrefix, command }) => {
  try {
    const target = pickTarget(m, args);

    if (target.error) {
      return conn.sendMessage(
        m.chat,
        { text: `⚠️ Número inválido.\n\nEjemplo: ${mono(`${usedPrefix || '.'}${command || 'jid'} 5491112345678`)}` },
        { quoted: m },
      );
    }

    const { jid: subject, key } = target;
    const keyIds = key && !key.fromMe ? [key.participant, key.remoteJid] : [];

    let lid = [subject, ...keyIds].map(normalizeLid).find(Boolean) || null;

    let phoneJid = null;
    let source = 'none';

    const alt = getAlternatePhoneJid(key);
    const owner = (global.owner || []).find(([, , , ownerLid]) => {
      const ol = normalizeLid(ownerLid);
      return ol && ol === lid;
    });

    if (isPhoneJid(subject)) {
      phoneJid = subject;
      source = 'direct';
    } else if (alt) {
      phoneJid = alt;
      source = 'key';
    } else if (owner) {
      phoneJid = `${owner[0]}@s.whatsapp.net`;
      source = 'config';
    } else if (lid) {
      const r = await resolveAnyJidDetailed(lid, conn, m.chat);
      if (r.phoneJid) {
        phoneJid = r.phoneJid;
        source = r.source;
      }
    }

    if (!lid && phoneJid) {
      try { lid = await getLidForJidAsync(phoneJid, conn, m.chat); } catch {}
    }

    const phone = phoneJid ? jidUser(phoneJid).replace(/\D/g, '') : null;
    const unresolved = !!lid && !phone;

    let name = null;
    try {
      name = await conn.getName?.(phoneJid || lid);
      if (!name || name.replace(/\D/g, '') === phone) name = null;
    } catch {}

    const pp = await fetchProfilePicture(conn, [phoneJid, lid].filter(Boolean));

    const lines = [
      '╔═════✰⋆⋅☆⋅⋆✰═════╗',
      '     ೃ⁀➷  *Info Del Usuario*',
      '╚═════✰⋆⋅☆⋅⋆✰═════╝',
      '',
      ...(name ? ['✧ *Nombre:*', mono(name), ''] : []),
      '✧ *Número de WhatsApp:*',
      mono(phone ? `+${phone}` : 'No disponible (identidad LID)'),
      '',
      '✧ *JID (ID de WhatsApp):*',
      mono(phoneJid || lid || subject || '_(no disponible)_'),
      '',
      '✧ *LID (ID Vinculado):*',
      mono(lid || '_(no disponible)_'),
      ...(phone ? ['', '✧ *Fuente:*', mono(SOURCES[source] || source)] : []),
      ...(unresolved
        ? ['', '⚠️ _LID sin resolver: WhatsApp/Baileys no entregó un mapeo para este usuario._']
        : []),
      '',
      '☆✦・*・✦・*・✦・*・✦・*・✦☆',
    ];

    const caption = lines.join('\n');
    const mentions = phoneJid ? [phoneJid] : [];

    if (pp) await conn.sendMessage(m.chat, { image: { url: pp }, caption, mentions }, { quoted: m });
    else await conn.sendMessage(m.chat, { text: caption, mentions }, { quoted: m });
  } catch (e) {
    console.error('[info-lid]', e);
    await conn.sendMessage(m.chat, { text: '❌ No pude obtener la info de ese usuario.' }, { quoted: m });
  }
};

handler.help = ['jid', 'lid', 'myjid'];
handler.tags = ['info'];
handler.command = /^(jid|lid|myjid|miid|infojid)$/i;
export default handler;
