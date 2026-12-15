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
    || msgObj.pushname
    || msgObj._data?.notifyName
    || msgObj.vM?.pushName
    || msgObj.fakeObj?.pushName
    || (msgObj.name && !msgObj.name.includes('@') && !/^[+\d\s()-]{6,}$/.test(msgObj.name.trim()) ? msgObj.name : null)
    || null;

  const verifiedName =
    msgObj.verifiedBizName
    || msgObj.vM?.verifiedBizName
    || msgObj.fakeObj?.verifiedBizName
    || null;

  return {
    candidateJids: [...new Set(candidateJids)],
    alternateJids: [...new Set(alternateJids)],
    pushName,
    verifiedName,
    username: msgObj.username || null,
  };
}

function mergeSenderHintsIfMatching(targetJid, hints, msgObj) {
  if (!targetJid || !msgObj) return hints;
  const msgHints = getMessageKeyHints(msgObj);
  const cleanTarget = cleanJid(targetJid);
  const targetUser = cleanTarget.split('@')[0];
  const allMsgJids = [...msgHints.candidateJids, ...msgHints.alternateJids];
  const sameUser = allMsgJids.some(j => j === cleanTarget || (targetUser && j.split('@')[0] === targetUser));
  if (!sameUser) return hints;

  return {
    ...hints,
    candidateJids: [...new Set([...(hints.candidateJids || []), ...msgHints.candidateJids])],
    alternateJids: [...new Set([...(hints.alternateJids || []), ...msgHints.alternateJids])],
    pushName: hints.pushName || msgHints.pushName,
    verifiedName: hints.verifiedName || msgHints.verifiedName,
    username: hints.username || msgHints.username,
  };
}

const handler = async (m, { conn, args, isOwner }) => {
  if (!isOwner) return m.reply('꒰ ✗ ꒱ Solo el *owner* puede usar este comando.');
  const queryText = args.join(' ').trim();
  const mentioned = (
    m.mentionedJid?.length
      ? m.mentionedJid
      : (m.msg?.contextInfo?.mentionedJid || [])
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
        text: hints.error
          ? `> ❌ ${hints.error}`
          : `> ❌ No encontré a \`${queryText}\`.\n> *Revisa el número con código de país o el @username; si nunca escribió al bot, cita un mensaje suyo.*`,
      }, { quoted: m });
    }
  } else if (m.quoted) {
    hints = getMessageKeyHints(m.quoted);
    targetJid = hints.candidateJids[0] || hints.alternateJids[0] || null;
  } else {
    hints = getMessageKeyHints(m);
    targetJid = hints.candidateJids[0] || hints.alternateJids[0] || cleanJid(m.sender);
  }

  hints = mergeSenderHintsIfMatching(targetJid, hints, m);
  if (m.quoted) {
    hints = mergeSenderHintsIfMatching(targetJid, hints, m.quoted);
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
        pp = await Promise.race([conn.profilePictureUrl(target, type), new Promise((_, r) => setTimeout(() => r(new Error('timeout')), 6000))]);
        if (pp) break;
      } catch {}
    }
    if (pp) break;
  }

  const displayName = info.names.displayName || 'No disponible';
  const isNonUserTarget = isGroupJid(info.otherJid) || isNewsletterJid(info.otherJid);
  const phoneText = info.phone
    ? `+${info.phone}`
    : (isNonUserTarget ? 'No aplica' : 'Oculto por privacidad LID');
  const displayJid = info.phoneJid || info.primaryJid || targetJid || 'No disponible';
  const lidText = info.lidJid || 'No disponible';

  const row = (icon, label, value) => `│ ${icon} *${label}*\n│    ╰┈➤ \`${value}\``;
  const mentionJidEarly = info.phoneJid || info.lidJid || null;
  const mentionText = mentionJidEarly ? `@${mentionJidEarly.split('@')[0]}` : null;
  const lines = [
    '╭─「 ✦ *𝗜𝗡𝗙𝗢 𝗗𝗘𝗟 𝗨𝗦𝗨𝗔𝗥𝗜𝗢* 」',
    '│',
    row('❖', 'Nombre', displayName),
  ];
  if (mentionText) lines.push(`│ ✦ *Mención*\n│    ╰┈➤ ${mentionText}`);
  if (info.names.username) lines.push(row('✦', 'Usuario', `@${info.names.username}`));
  if (info.names.savedName && info.names.savedName !== info.names.pushName) lines.push(row('⌗', 'Agenda / Bot', info.names.savedName));
  if (info.names.verifiedName) lines.push(row('✔', 'Verificado', info.names.verifiedName));
  if (!isNonUserTarget) lines.push(row('✧', 'Biografía', info.bio || 'No disponible o privada'));
  lines.push(
    '│',
    '├─「 *IDENTIDAD* 」',
    row('◈', 'Tipo', info.type),
    row('☏', 'Número', phoneText),
    row('⌘', 'JID', displayJid),
    row('⚷', 'LID', lidText),
  );
  if (info.lidId) lines.push(row('#', 'ID del LID', info.lidId));

  const formatAdminRole = admin => {
    if (!admin) return '';
    if (admin === 'superadmin') return ' · Creador';
    if (admin === 'admin') return ' · Admin';
    return ` · ${admin}`;
  };

  if (!isNonUserTarget) {
    lines.push('│', `├─「 *GRUPOS EN COMÚN · ${info.commonGroups?.length || 0}* 」`);
    if (info.commonGroups?.length) {
      for (const g of info.commonGroups.slice(0, 12)) lines.push(`│    ╰┈➤ ${g.subject}${formatAdminRole(g.admin)}`);
      if (info.commonGroups.length > 12) lines.push(`│    ╰┈➤ _…y ${info.commonGroups.length - 12} más_`);
    } else {
      lines.push('│    ╰┈➤ _Ninguno detectado_');
    }
  }

  if (matches.length > 1) {
    lines.push('│', `├─「 *OTRAS COINCIDENCIAS · ${matches.length - 1}* 」`);
    for (const u of matches.slice(1, 5)) {
      lines.push(`│    ╰┈➤ ${u.pushName || u.savedName || (u.username ? `@${u.username}` : 'Sin nombre')} → \`${u.phoneJid || u.lidJid || u.id}\``);
    }
  }

  if (info.unresolved) {
    lines.push('│', '│ > *⚠ LID sin número asociado: WhatsApp ocultó el teléfono.*');
  }
  lines.push('╰─────────────── ✦');
  const caption = lines.join('\n');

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
handler.owner = true;
export default handler;
