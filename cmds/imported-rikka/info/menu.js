import { existsSync, readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createJpegPreview, createLinkPreview } from '../../../src/rikka-support/libraries/preview.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BANNER_PATH = join(__dirname, '../../../src/rikka-support/banner.jpg');
// Tarjeta de vista previa del menú (título, texto y enlace al tocarla).
const CARD_TITLE = 'Rikka Takarada';
const CARD_BODY = 'Rikka, By ✨ Jhon 𝗖𝗜𝗗';
const CARD_URL = 'https://chat.whatsapp.com/BxYcmYK8OTMCmWOH5t6UF5?s=cl&p=a&iam=2';
const more = String.fromCharCode(8206);
const readMore = more.repeat(4001);

const clockString = (milliseconds) => {
  const days = Math.floor(milliseconds / 86400000);
  const hours = Math.floor(milliseconds / 3600000) % 24;
  const minutes = Math.floor(milliseconds / 60000) % 60;
  const seconds = Math.floor(milliseconds / 1000) % 60;
  return `${days}d ${hours}h ${minutes}m ${seconds}s`;
};

const handler = async (m, { conn, usedPrefix }) => {
  const settings = global.db?.data?.settings?.[conn.user.jid] || {};
  const bannerUrl = settings.banner?.startsWith('http') ? settings.banner : null;
  const prefix = usedPrefix || '/';
  const command = (name) => `${prefix}${name}`;
  const botName = settings.botname || 'ᖇɩƙƙᥲ Ʈᥲƙᥲɾᥲᑯᥲ°ᙖOƮ';
  const pushname = m.pushName || 'Usuario';
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Lima',
  }).format(new Date());
  const uptime = clockString(process.uptime() * 1000);
  const userData = global.db?.data?.users?.[m.sender] || {};
  const resolveLid = (jid) => {
    if (typeof jid !== 'string' || !jid.endsWith('@lid')) return jid;
    const lidKey = jid.split('@')[0];
    const phone = conn?.signalRepository?.lidMapping?.mappingCache?.get(`lid:${lidKey}`);
    return phone ? `${phone}@s.whatsapp.net` : jid;
  };
  const normalizeLid = (jid) => typeof jid === 'string' && jid.endsWith('@lid')
    ? jid.replace(/:\d+@lid$/, '@lid')
    : jid;
  const phoneOnly = (jid) => typeof jid === 'string'
    ? jid.split('@')[0].replace(/:\d+$/, '').replace(/\D/g, '')
    : '';
  const senderJid = resolveLid(m.sender);
  const senderLid = [m.sender, m.key?.participant, m.key?.remoteJid]
    .map(normalizeLid)
    .find((jid) => typeof jid === 'string' && jid.endsWith('@lid'));
  const ownerJids = (global.owner || [])
    .map(([number]) => `${String(number).replace(/\D/g, '')}@s.whatsapp.net`);
  const ownerLids = (global.owner || [])
    .map(([, , , lid]) => normalizeLid(lid))
    .filter((lid) => typeof lid === 'string' && lid.endsWith('@lid'));
  const senderPhone = phoneOnly(senderJid);
  const isOwner = m.fromMe || ownerLids.includes(senderLid) || ownerJids.some((ownerJid) =>
    ownerJid === senderJid || (
      phoneOnly(ownerJid) && senderPhone && phoneOnly(ownerJid) === senderPhone
    ),
  );
  const isPremium = isOwner
    ? '👑 Owner'
    : userData.premiumTime > Date.now() ? '✅' : '❌';

  let thumbBuffer;
  try {
    if (bannerUrl) {
      const response = await fetch(bannerUrl);
      if (response.ok) thumbBuffer = Buffer.from(await response.arrayBuffer());
    } else if (existsSync(BANNER_PATH)) {
      thumbBuffer = readFileSync(BANNER_PATH);
    }
  } catch {
    if (existsSync(BANNER_PATH)) thumbBuffer = readFileSync(BANNER_PATH);
  }

  // --- Menú automático: se genera desde los comandos registrados ---
  // Un plugin nuevo aparece solo al cargar, sin tocar este archivo.
  // Fuentes: global.comandos (nombre -> datos) y global.comandoRegex (patrones).
  const expandRegexNames = (source) => {
    const splitTop = (s) => {
      const parts = [];
      let depth = 0;
      let cur = '';
      for (const ch of s) {
        if (ch === '(') depth++;
        else if (ch === ')') depth--;
        if (ch === '|' && depth === 0) { parts.push(cur); cur = ''; } else cur += ch;
      }
      parts.push(cur);
      return parts;
    };
    const wrapsWhole = (p) => {
      if (!p.startsWith('(')) return false;
      let depth = 0;
      for (let i = 0; i < p.length; i++) {
        if (p[i] === '(') depth++;
        else if (p[i] === ')') {
          depth--;
          if (depth === 0) return i === p.length - 1;
        }
      }
      return false;
    };
    const expandOne = (p) => {
      p = p.trim();
      if (wrapsWhole(p)) {
        const inner = p.startsWith('(?:') ? p.slice(3, -1) : p.slice(1, -1);
        return splitTop(inner).flatMap(expandOne);
      }
      const optGroup = p.match(/\(([^()]+)\)\?/);
      if (optGroup) {
        const before = p.slice(0, optGroup.index);
        const after = p.slice(optGroup.index + optGroup[0].length);
        return [...expandOne(before + optGroup[1] + after), ...expandOne(before + after)];
      }
      const optChar = p.match(/(?<!\\)([a-zA-Z0-9])\?/);
      if (optChar) {
        const before = p.slice(0, optChar.index);
        const after = p.slice(optChar.index + optChar[0].length);
        return [...expandOne(before + optChar[1] + after), ...expandOne(before + after)];
      }
      if (p.includes('\\d*')) {
        const base = p.replace(/\\d\*/g, '');
        if (!/^[a-z0-9]+$/.test(base)) return [];
        const out = [base];
        for (let i = 1; i <= 13; i++) out.push(`${base}${i}`);
        return out;
      }
      return /^[a-z0-9]+$/.test(p) ? [p] : [];
    };
    const names = [];
    const clean = source.trim().replace(/^\^/, '').replace(/\$$/, '');
    for (const part of splitTop(clean)) names.push(...expandOne(part));
    return [...new Set(names)];
  };

  const SECTION_ORDER = [
    ['anime', '🎐', 'ANIME & MONITORES'],
    ['downloader', '📥', 'DESCARGAS'],
    ['search', '🔍', 'BUSCADORES'],
    ['tools', '🛠️', 'HERRAMIENTAS & CONVERTIDORES'],
    ['group', '🏯', 'GRUPOS'],
    ['info', '💫', 'PERFIL & INFO'],
    ['nsfw', '🔞', 'NSFW'],
    ['ai', '✨', 'IA'],
    ['owner', '💎', 'OWNER'],
  ];
  const SECTION_ALIAS = { buscadores: 'search', internet: 'search', herramientas: 'tools', converter: 'tools' };
  const NAME_OK = /^[a-z0-9_-]+$/;

  const collectMenuPlugins = () => {
    const byPlugin = new Map();
    const getPlugin = (key, category) => {
      if (!byPlugin.has(key)) byPlugin.set(key, { key, category: category || 'general', names: [], help: [] });
      return byPlugin.get(key);
    };
    for (const [name, data] of global.comandos || []) {
      if (!NAME_OK.test(name)) continue;
      const p = getPlugin(data.pluginKey, data.category);
      if (!p.names.includes(name)) p.names.push(name);
    }
    for (const [key, { regex, data }] of global.comandoRegex || []) {
      const p = getPlugin(key, data.category);
      for (const name of expandRegexNames(regex.source)) {
        if (!p.names.includes(name)) p.names.push(name);
      }
    }
    for (const [key, mod] of Object.entries(global.plugins || {})) {
      const cmd = mod?.default;
      const help = cmd?.help;
      const list = Array.isArray(help) ? help.filter(Boolean).map(String) : (help ? [String(help)] : []);
      const p = byPlugin.get(key);
      if (p) {
        p.help = list;
        // Un plugin con hidden: true no se muestra en el menú (sigue funcionando).
        p.hidden = cmd?.hidden === true;
        if (cmd?.customPrefix && !p.names.length) {
          p.names.push(key.split('/').pop().replace(/\.js$/, '').toLowerCase());
        }
      }
    }
    return [...byPlugin.values()].filter((p) => p.names.length > 0 && !p.hidden);
  };

  const menuPlugins = collectMenuPlugins();
  const totalCommands = menuPlugins.reduce((n, p) => n + p.names.length, 0);

  const primaryName = (plugin) => {
    const firstHelp = plugin.help?.[0];
    if (firstHelp) {
      const first = String(firstHelp).trim().split(/\s+/)[0];
      if (first && plugin.names.includes(first)) return first;
    }
    return plugin.names[0];
  };

  const buildPluginLine = (plugin) => {
    const primary = primaryName(plugin);
    const primaryIdx = plugin.help.findIndex((h) => String(h).trim().split(/\s+/)[0] === primary);
    const primaryEntry = primaryIdx >= 0 ? plugin.help[primaryIdx] : null;
    const primaryText = String(primaryEntry || primary).trim().replace(/`/g, '');
    const rest = [];
    plugin.help.forEach((h, i) => {
      if (i === primaryIdx) return;
      rest.push(String(h).trim().replace(/`/g, ''));
    });
    const covered = new Set(plugin.help.map((h) => String(h).trim().split(/\s+/)[0].toLowerCase()));
    const isCovered = (n) => {
      const ln = n.toLowerCase();
      return covered.has(ln)
        || [...covered].some((f) => f && ln.startsWith(f) && /^\d+$/.test(ln.slice(f.length)));
    };
    for (const n of plugin.names) {
      if (n === primary) continue;
      if (!isCovered(n)) rest.push(n);
    }
    let line = `> \`${prefix}${primaryText}\``;
    if (rest.length) line += ` _${rest.join(' • ')}_`;
    return line;
  };

  const buildMenuSections = () => {
    const bySection = new Map();
    for (const p of menuPlugins) {
      const section = SECTION_ALIAS[p.category] || p.category;
      if (!bySection.has(section)) bySection.set(section, []);
      bySection.get(section).push(p);
    }
    const order = SECTION_ORDER.map(([key]) => key);
    const keys = [...bySection.keys()].sort((a, b) => {
      const ia = order.indexOf(a);
      const ib = order.indexOf(b);
      if (ia === -1 && ib === -1) return a.localeCompare(b);
      if (ia === -1) return 1;
      if (ib === -1) return -1;
      return ia - ib;
    });
    const chunks = [];
    for (const key of keys) {
      const found = SECTION_ORDER.find(([k]) => k === key);
      const title = found ? found[2] : key.toUpperCase();
      const emoji = found ? found[1] : '✦';
      const plugins = bySection.get(key)
        .sort((a, b) => primaryName(a).localeCompare(primaryName(b)));
      chunks.push(`── ⟡ ˙🌱 ̟ ${emoji} *${title}*\n${plugins.map(buildPluginLine).join('\n')}`);
    }
    return chunks.join('\n\n');
  };

  const menuTexto = `━━━━━❒「 \`${botName}\` 」⋆｡ﾟ🎐

 ୨୧     ꒰ \`Usuario\`   :  ${pushname}
 ୨୧     ꒰ \`Premium\`   :  ${isPremium}
  ୨୧     ꒰ \`Uptime\`    :  ${uptime}
  ୨୧     ꒰ \`Fecha\`     :  ${date}
  ୨୧     ꒰ \`Prefix\`    :  ${prefix}
  ୨୧     ꒰ \`Comandos\`  :  ${totalCommands}

❐✼❑✼❐✼❑✼❒✼❑✼❐✼❑✼❐✼❑✼❐✼❑✼
${readMore}
${buildMenuSections()}
⏜⃞ ♡
✦ ${CARD_URL}`;


  // Tarjeta del menú como la de otros bots: vista previa nativa con la
  // imagen grande, título, texto y dominio. externalAdReply solo de respaldo.
  const linkPreview = thumbBuffer ? await createLinkPreview(conn, thumbBuffer, {
    url: CARD_URL,
    title: CARD_TITLE,
    description: CARD_BODY,
  }) : null;

  if (linkPreview) {
    return await conn.sendMessage(m.chat, { text: menuTexto, linkPreview }, { quoted: m });
  }

  const cardThumbnail = thumbBuffer ? ((await createJpegPreview(thumbBuffer)) || thumbBuffer) : null;
  const cardContext = {
    contextInfo: {
      externalAdReply: {
        title: CARD_TITLE,
        body: CARD_BODY,
        mediaType: 1,
        ...(cardThumbnail ? { thumbnail: cardThumbnail } : {}),
        mediaUrl: CARD_URL,
        sourceUrl: CARD_URL,
        renderLargerThumbnail: false,
        showAdAttribution: false,
      },
    },
  };

  if (thumbBuffer) {
    try {
      return await conn.sendMessage(m.chat, {
        image: thumbBuffer,
        caption: menuTexto,
        ...cardContext,
      }, { quoted: m });
    } catch (error) {
      console.error('menu.js image send error:', error?.message || error);
    }
  }

  await conn.sendMessage(m.chat, { text: menuTexto, ...cardContext }, { quoted: m });
};

handler.help = ['menu'];
handler.tags = ['info'];
handler.command = /^(menu|ayuda|help)$/i;

export default handler;
