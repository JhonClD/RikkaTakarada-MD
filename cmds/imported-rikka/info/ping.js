import os from "os";
import { execSync } from "child_process";
import { performance } from "perf_hooks";
import { prepareWAMessageMedia } from "baileys";
import db from "../../../lib/system/database.js";
import { createJpegPreview } from "../../../src/rikka-support/libraries/preview.js";

async function createPingLinkPreview(conn, input, metadata) {
  if (!conn?.waUploadToServer || !Buffer.isBuffer(input) || input.length === 0) return null;
  try {
    const { imageMessage } = await prepareWAMessageMedia(
      { image: input },
      { upload: conn.waUploadToServer, mediaTypeOverride: 'thumbnail-link' },
    );
    if (!imageMessage) return null;
    return {
      'canonical-url': metadata.url,
      'matched-text': metadata.url,
      title: metadata.title,
      description: metadata.description,
      jpegThumbnail: imageMessage.jpegThumbnail
        ? Buffer.from(imageMessage.jpegThumbnail)
        : undefined,
      highQualityThumbnail: imageMessage,
    };
  } catch (error) {
    console.warn('[ping-preview] no se pudo preparar thumbnail-link:', error?.message || error);
    return null;
  }
}

async function getPingImage(conn) {
  if (Buffer.isBuffer(global.imagen1) && global.imagen1.length > 0) return global.imagen1;

  const owners = Array.isArray(global.owner) ? global.owner : global.owner ? [global.owner] : [];
  const targets = [];
  for (const owner of owners) {
    const phone = Array.isArray(owner) ? owner[0] : owner;
    const lid = Array.isArray(owner) ? owner[3] : null;
    const digits = String(phone || '').replace(/\D/g, '');
    if (digits) targets.push(`${digits}@s.whatsapp.net`);
    if (typeof lid === 'string' && lid.endsWith('@lid')) targets.push(lid);
  }
  targets.push(conn?.user?.id, conn?.user?.lid);

  for (const target of [...new Set(targets.filter(Boolean))]) {
    for (const type of ['image', 'preview']) {
      try {
        const url = await conn.profilePictureUrl(target, type);
        if (!url) continue;
        const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!response.ok) continue;
        const image = Buffer.from(await response.arrayBuffer());
        if (image.length > 0) return image;
      } catch {}
    }
  }
  return Buffer.alloc(0);
}

function formatBytes(bytes) {
  if (bytes >= 1_073_741_824) return (bytes / 1_073_741_824).toFixed(2) + " GB";
  if (bytes >= 1_048_576)     return (bytes / 1_048_576).toFixed(2) + " MB";
  return (bytes / 1_024).toFixed(2) + " KB";
}

function getDiskInfo() {
  const targets = ["/sdcard", "/data", "/storage/emulated/0", "/"];
  for (const target of targets) {
    try {
      const out = execSync(`df -k "${target}" 2>/dev/null`).toString().trim().split("\n");
      if (out.length < 2) continue;
      const parts = out[1].trim().split(/\s+/);
      const total = parseInt(parts[1]) * 1024;
      const used  = parseInt(parts[2]) * 1024;
      const free  = parseInt(parts[3]) * 1024;
      if (total < 10_485_760) continue;
      return { total, used, free };
    } catch { continue; }
  }
  return { total: 0, used: 0, free: 0 };
}

function getCpuUsage() {
  const sample = () => {
    const cpus = os.cpus();
    let idle = 0, total = 0;
    for (const cpu of cpus) {
      for (const t of Object.values(cpu.times)) total += t;
      idle += cpu.times.idle;
    }
    return { idle, total };
  };
  const s1 = sample();
  execSync("sleep 0.1 2>/dev/null || timeout /t 0 2>nul", { stdio: "ignore" });
  const s2 = sample();
  const idleDelta  = s2.idle  - s1.idle;
  const totalDelta = s2.total - s1.total;
  return totalDelta > 0 ? (100 - (idleDelta / totalDelta) * 100).toFixed(1) : "N/A";
}

function getCpuModel() {
  const cpus = os.cpus();
  if (!cpus || cpus.length === 0) return "Desconocido";
  return `${cpus[0].model.replace(/\s+/g, " ").trim()} (${cpus.length} núcleos)`;
}

function getServerName() {
  // Se eliminó os.hostname() para evitar que se filtre la IP del servidor
  const platMap  = { linux: "🐧 Linux", win32: "🪟 Windows", darwin: "🍎 macOS" };
  return `${platMap[os.platform()] || "🖥️ " + os.platform()}`;
}

function clockString(ms) {
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor(ms / 60_000) % 60;
  const s = Math.floor(ms / 1_000) % 60;
  return [h, m, s].map((v) => String(v).padStart(2, "0")).join(":");
}

const handler = async (m, { conn, usedPrefix, command }) => {
  const pingStart = performance.now();
  await conn.sendPresenceUpdate("composing", m.chat).catch(() => {});
  const rtime = (performance.now() - pingStart).toFixed(2);

  if (/^p$/i.test(command)) return m.reply(`✨ *Pong:* > ${rtime} ms`);

  const uptime   = clockString(process.uptime() * 1000);
  const ramTotal = os.totalmem();
  const ramFree  = os.freemem();
  const ramUsed  = ramTotal - ramFree;
  const ramPct   = ((ramUsed / ramTotal) * 100).toFixed(1);
  const cpuModel = getCpuModel();
  const cpuPct   = getCpuUsage();
  const disk     = getDiskInfo();
  const diskPct  = disk.total > 0 ? ((disk.used / disk.total) * 100).toFixed(1) : "N/A";
  const servidor = getServerName();

  // Los flags viejos (restrict/antiCall/antiprivado/autoread/gconly/pconly) no existen
  // en este bot: global.db nunca se asigna y global.opts tampoco. Se lee la
  // configuración real con el mismo botJid que usa handler.js.
  const rawId = conn.user?.id || '';
  const botJid = rawId ? rawId.split(':')[0].split('@')[0] + '@s.whatsapp.net' : '';
  const settings = botJid ? db.getSettings(botJid) : {};

  const users       = db.getUser();
  const totalusrReg = users.filter((u) => u.registered === true).length;
  const totalusr    = users.length;

  // conn.chats nunca se llena en este bot (no hay store): se pregunta directo a WhatsApp
  let totalGroups = 0;
  if (typeof conn?.groupFetchAllParticipating === 'function') {
    try {
      const participating = await conn.groupFetchAllParticipating();
      totalGroups = Object.keys(participating ?? {}).filter((id) => id.endsWith('@g.us')).length;
    } catch {}
  }

  const on = (v) => (v ? "✅ activo" : "❌ desactivado");

  const linkUrl = "https://wa.me/51925092348";
  const info = `𓂃 ࣪˖ ִֶָ *Rikka Takarada - MD* 𓈈
﹌﹌﹌﹌﹌﹌﹌﹌﹌﹌

𓂃 ࣪˖ *Propietario*
  ˖ *Nombre:* Jhon CID
  ˖ *WA:* +51925092348
  ˖ *Enlace:* ${linkUrl}
﹌﹌﹌﹌﹌﹌﹌﹌﹌﹌

𓂃 ࣪˖ *Sistema*
  ˖ *Ping:* ${rtime} ms
  ˖ *Uptime:* ${uptime}
  ˖ *Servidor:* ${servidor}
  ˖ *CPU:* ${cpuModel}
  ˖ *Uso CPU:* ${cpuPct}%
  ˖ *RAM:* ${formatBytes(ramUsed)} / ${formatBytes(ramTotal)} (${ramPct}%)
  ˖ *Disco:* ${formatBytes(disk.used)} / ${formatBytes(disk.total)} (${diskPct}%)
  ˖ *Libre:* ${formatBytes(disk.free)}
﹌﹌﹌﹌﹌﹌﹌﹌﹌﹌

𓂃 ࣪˖ *Bot*
  ˖ *Prefijo:* ${usedPrefix}
  ˖ *Modo:* ${settings.self ? "privado" : "público"}
  ˖ *Solo owner:* ${on(global.soloOwnerMode)}
  ˖ *Usuarios reg.:* ${totalusrReg}
  ˖ *Total usuarios:* ${totalusr}
﹌﹌﹌﹌﹌﹌﹌﹌﹌﹌

𓂃 ࣪˖ *Chats*
  ˖ *Grupos:* ${totalGroups}
﹌﹌﹌﹌﹌﹌﹌﹌﹌﹌`.trim();

  const menuImage = await getPingImage(conn);
  const linkPreview = await createPingLinkPreview(conn, menuImage, {
    url: linkUrl,
    title: "Rikka Takarada - MD",
    description: "Estado y rendimiento del bot",
  });
  const thumbnail = linkPreview ? null : await createJpegPreview(menuImage);

  await conn.sendMessage(m.chat, {
    text: info,
    ...(linkPreview ? { linkPreview } : {}),
    ...(!linkPreview && thumbnail ? {
      contextInfo: {
        externalAdReply: {
          title: "Rikka Takarada - MD",
          body: "Estado y rendimiento del bot",
          mediaType: 1,
          thumbnail,
          mediaUrl: linkUrl,
          sourceUrl: linkUrl,
          renderLargerThumbnail: false,
          showAdAttribution: false,
        },
      },
    } : {}),
  }, { quoted: m });
};

handler.help = ['ping', 'info', 'status'];
handler.tags = ['info'];
handler.command = /^(p|ping|info|status|estado|infobot)$/i;
export default handler;
    
