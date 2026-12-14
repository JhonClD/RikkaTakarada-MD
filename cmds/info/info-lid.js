import {
  cleanJid,
  isLidJid,
  isPhoneJid,
  isGroupJid,
  isNewsletterJid,
  isBroadcastJid,
  resolveUserIdentity,
  findUserByQuery,
} from '../../src/funcion/lid-resolver.js';

function isUserJid(jid) {
  return typeof jid === 'string' && jid.includes('@') && !isGroupJid(jid) && !isNewsletterJid(jid) && !isBroadcastJid(jid);
}

function getMessageKeyHints(msgObj) {
  if (!msgObj) return { candidateJids: [], alternateJids: [], pushName: null };

  const key = msgObj.key || msgObj.vM?.key || msgObj.fakeObj?.key || {};
  const ctx = msgObj.msg?.contextInfo || msgObj.message?.extendedTextMessage?.contextInfo || {};

  const candidateJids = [
    msgObj.sender,
    msgObj.participant,
    key.participant,
    isUserJid(key.remoteJid) ? key.remoteJid : null,
    ctx.participant,
  ].filter(isUserJid).map(cleanJid);

  const alternateJids = [
    key.participantAlt,
    isUserJid(key.remoteJidAlt) ? key.remoteJidAlt : null,
    key.senderPn,
    key.participantPn,
    key.peerRecipientPn,
    key.senderLid,
    key.participantLid,
  ].filter(isUserJid).map(cleanJid);

  const pushName =
    msgObj.pushName
    || msgObj.vM?.pushName
    || msgObj.fakeObj?.pushName
    || (msgObj.name && !msgObj.name.includes('@') ? msgObj.name : null)
    || null;

  return {
    candidateJids: [...new Set(candidateJids)],
    alternateJids: [...new Set(alternateJids)],
    pushName,
  };
}

const handler = async (m, { conn, args }) => {
  const queryText = args.join(' ').trim();
  const mentioned = (
    m.mentionedJid?.length
      ? m.mentionedJid
      : (m.msg?.contextInfo?.mentionedJid || m.quoted?.mentionedJid || [])
  ).filter(j => typeof j === 'string' && j.includes('@')).map(cleanJid);

  let targetJid = null;
  let hints = {};
  let matches = [];

  if (mentioned.length) {
    targetJid = mentioned[0];
    hints = {
      candidateJids: [targetJid],
      sources: ['mencion'],
    };
  } else if (queryText) {
    const found = await findUserByQuery(queryText, conn, m.chat);
    targetJid = found.targetJid;
    hints = found.hints || {};
    matches = found.matches || [];

    if (!targetJid) {
      return conn.sendMessage(m.chat, {
        text: `❌ No encontré ningún usuario, LID o número que coincida con: \`${queryText}\`\n\n💡 _Nota: Si buscabas un @username de WhatsApp que nunca ha interactuado con el bot y tu versión de Baileys no incluye consulta MEX para usernames, pídele que envíe un mensaje o responde a un mensaje suyo._`,
      }, { quoted: m });
    }
  } else if (m.quoted) {
    hints = getMessageKeyHints(m.quoted);
    targetJid = hints.candidateJids[0] || hints.alternateJids[0] || null;
  } else {
    hints = getMessageKeyHints(m);
    targetJid = hints.candidateJids[0] || hints.alternateJids[0] || cleanJid(m.sender);
  }

  const info = await resolveUserIdentity(targetJid, conn, {
    chat: m.chat,
    hints,
    deepGroupScan: true,
  });

  let pp = null;
  const ppTargets = [...new Set([
    info.lidJid,
    info.phoneJid,
    info.otherJid,
    targetJid,
  ].filter(Boolean))];

  for (const target of ppTargets) {
    for (const type of ['image', 'preview']) {
      try {
        pp = await conn.profilePictureUrl(target, type);
        if (pp) break;
      } catch {}
    }
    if (pp) break;
  }

  const displayName = info.names.displayName || '_(no disponible)_';
  const usernameLine = info.names.username ? `@${info.names.username}` : '_(no disponible)_';
  const savedNameLine = info.names.savedName && info.names.savedName !== info.names.pushName
    ? `\n✧ *Nombre en Agenda / Bot:*\n\`${info.names.savedName}\``
    : '';
  const verifiedLine = info.names.verifiedName
    ? `\n✧ *Nombre Empresa (Verificado):*\n\`${info.names.verifiedName}\``
    : '';
  const bioLine = info.bio
    ? `\n✧ *Biografía / Info:*\n_${info.bio}_`
    : '';

  const phoneText = info.phone
    ? `+${info.phone}`
    : (isGroupJid(info.otherJid) || isNewsletterJid(info.otherJid)
      ? 'No aplica (chat grupal o canal)'
      : 'No disponible (oculto por privacidad LID)');

  const displayJid = info.phoneJid || info.primaryJid || targetJid || '_(no disponible)_';
  const lidText = info.lidJid || '_(no disponible)_';
  const lidNumericLine = info.lidId
    ? `\n✧ *ID Numérico del LID:*\n\`${info.lidId}\``
    : '';

  const formatAdminRole = admin => {
    if (!admin) return '';
    if (admin === 'superadmin') return ' (Creador)';
    if (admin === 'admin') return ' (Admin)';
    return ` (${admin})`;
  };

  const isNonUserTarget = isGroupJid(info.otherJid) || isNewsletterJid(info.otherJid);
  const groupsLine = isNonUserTarget
    ? ''
    : info.commonGroups?.length
      ? `\n\n✧ *Grupos en común (${info.commonGroups.length}):*\n${info.commonGroups.slice(0, 12).map(g => `• ${g.subject}${formatAdminRole(g.admin)}`).join('\n')}${info.commonGroups.length > 12 ? `\n_...y ${info.commonGroups.length - 12} más_` : ''}`
      : '\n\n✧ *Grupos en común (0):*\n_Ninguno detectado_';

  const otherMatchesLine = matches.length > 1
    ? `\n\n🔎 *Otras coincidencias (${matches.length - 1}):*\n${matches.slice(1, 5).map(u => `• ${u.pushName || u.savedName || (u.username ? `@${u.username}` : 'Sin nombre')} → \`${u.phoneJid || u.lidJid || u.id}\``).join('\n')}`
    : '';

  const warnLine = info.unresolved
    ? '\n\n⚠️ _LID sin número asociado: WhatsApp ocultó el teléfono y no entregó mapeo en Baileys, contactos ni grupos compartidos._'
    : '';

  const caption =
`╔═════✰⋆⋅☆⋅⋆✰═════╗
     ೃ⁀➷  *Info Del Usuario*
╚═════✰⋆⋅☆⋅⋆✰═════╝

✧ *Nombre / PushName:*
\`${displayName}\`

✧ *Usuario de WhatsApp (@username):*
\`${usernameLine}\`${savedNameLine}${verifiedLine}${bioLine}

✧ *Tipo de Identidad:*
\`${info.type}\`

✧ *Número de WhatsApp:*
\`${phoneText}\`

✧ *JID Principal:*
\`${displayJid}\`

✧ *LID (ID Vinculado):*
\`${lidText}\`${lidNumericLine}${groupsLine}${otherMatchesLine}${warnLine}

☆✦・*・✦・*・✦・*・✦・*・✦☆`;

  const mentionJid = info.phoneJid || info.lidJid;
  const mentions = mentionJid && (isPhoneJid(mentionJid) || isLidJid(mentionJid))
    ? [mentionJid]
    : [];

  if (pp) {
    await conn.sendMessage(m.chat, { image: { url: pp }, caption, mentions }, { quoted: m });
  } else {
    await conn.sendMessage(m.chat, { text: caption, mentions }, { quoted: m });
  }
};

handler.help = ['jid', 'lid', 'myjid'];
handler.tags = ['info'];
handler.command = /^(jid|lid|myjid|miid|infojid)$/i;
export default handler;
