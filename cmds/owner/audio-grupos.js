/**
 * audio-grupos.js — Rikka-TakaradaMD
 * Comando owner: /audio-grupos
 * Envía «Last Christmas» (Wham!) como nota de voz (ogg/opus, ptt)
 * a todos los grupos donde está el bot, con pausa entre envíos, y
 * tras el audio la imagen de Navidad con su caption.
 */

import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { ytDownload, ffprobeDuration } from '../../src/libraries/youtube-scraper.js';

const execFilePromise = promisify(execFile);
const AUDIO_URL = 'https://music.youtube.com/watch?v=4Hf_3b9_vi4';
// Ogg/opus ya convertido (enlace temporal, vence 2026-12-27): se intenta
// primero porque YouTube bloqueó la descarga por anti-bot en el host.
const OGG_URL = 'https://muse.ai/files/1486161631244107/1496876275102255/zvc934oslbbj8uzruucn1o08/last-christmas.ogg';
const CACHE_DIR = path.join(process.cwd(), 'tmp', 'audio-grupos');
const CACHE_OGG = path.join(CACHE_DIR, '4Hf_3b9_vi4.ogg');
const PAUSA_MS = 4000;
const IMAGEN_NAVIDAD = path.join(process.cwd(), 'src', 'assets', 'navidad-2026.jpg');
const CAPTION_NAVIDAD = '🎄𝑴𝒆𝒓𝒓𝒚 𝑪𝒉𝒓𝒊𝒔𝒕𝒎𝒂𝒔🎄';
const FLAT_WAVEFORM = new Uint8Array(64).fill(0);

let enviando = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function obtenerOpus() {
  if (fs.existsSync(CACHE_OGG) && fs.statSync(CACHE_OGG).size > 0) {
    return fs.readFileSync(CACHE_OGG);
  }
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  try {
    const res = await fetch(OGG_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ogg = Buffer.from(await res.arrayBuffer());
    if (!ogg.length) throw new Error('ogg vacío');
    const tmpOgg = `${CACHE_OGG}.tmp-${Date.now()}`;
    fs.writeFileSync(tmpOgg, ogg);
    fs.renameSync(tmpOgg, CACHE_OGG);
    return ogg;
  } catch (e) {
    console.error('[audio-grupos] Descarga ogg directo falló, usando ytDownload:', e.message);
  }
  const tmpMp3 = path.join(CACHE_DIR, `descarga-${Date.now()}.mp3`);
  try {
    const { buffer } = await ytDownload(AUDIO_URL, 'audio');
    fs.writeFileSync(tmpMp3, buffer);
    await execFilePromise('ffmpeg', [
      '-y', '-i', tmpMp3,
      '-ar', '48000', '-ac', '1', '-c:a', 'libopus', '-b:a', '64k',
      '-application', 'audio', CACHE_OGG,
    ]);
  } finally {
    try { fs.unlinkSync(tmpMp3); } catch {}
  }
  return fs.readFileSync(CACHE_OGG);
}

async function enviarATodos(conn) {
  const ogg = await obtenerOpus();
  const seconds = await ffprobeDuration(CACHE_OGG).catch(() => undefined);
  const participating = await conn.groupFetchAllParticipating();
  const grupos = Object.keys(participating || {}).filter((id) => id.endsWith('@g.us'));
  let imagen = null;
  try { imagen = fs.readFileSync(IMAGEN_NAVIDAD); } catch (e) { console.error('[audio-grupos] Imagen Navidad:', e.message); }
  let enviados = 0;
  const fallidos = [];
  for (const chatId of grupos) {
    try {
      await conn.sendMessage(chatId, {
        audio: ogg,
        mimetype: 'audio/ogg; codecs=opus',
        ptt: true,
        seconds,
        waveform: FLAT_WAVEFORM,
      });
      enviados += 1;
      if (imagen) {
        try {
          await conn.sendMessage(chatId, { image: imagen, caption: CAPTION_NAVIDAD });
        } catch (e) {
          fallidos.push(`${participating[chatId]?.subject || chatId} (imagen): ${e.message}`);
        }
      }
    } catch (e) {
      fallidos.push(`${participating[chatId]?.subject || chatId}: ${e.message}`);
    }
    await sleep(PAUSA_MS);
  }
  return { enviados, total: grupos.length, fallidos };
}

const handler = async (m, { conn, isOwner }) => {
  if (!isOwner) return m.reply('꒰ ✗ ꒱ Solo el *owner* puede usar este comando.');
  if (enviando) return m.reply('> Ya hay un envío en curso, espera a que termine.');
  enviando = true;
  try {
    await m.reply('> Descargando el audio y preparando el envío a todos los grupos…');
    const { enviados, total: grupos, fallidos } = await enviarATodos(conn);
    if (!grupos) return m.reply('꒰ ✗ ꒱ El bot no está en ningún grupo.');

    const lineas = [
      '> Envío terminado',
      `> Enviados: ${enviados}/${grupos}`,
      `> Fallidos: ${fallidos.length}`,
    ];
    if (fallidos.length) lineas.push(...fallidos.map((f) => `> ✗ ${f}`));
    return m.reply(lineas.join('\n'));
  } catch (e) {
    console.error('[audio-grupos]', e);
    return m.reply(`꒰ ✗ ꒱ Error: ${e.message}`);
  } finally {
    enviando = false;
  }
};

// Envío automático único: 2026-12-25 00:00 America/Lima (UTC-5).
const NAVIDAD_UTC = Date.UTC(2026, 11, 25, 5, 0, 0);
const faltaMs = NAVIDAD_UTC - Date.now();
if (faltaMs > 0 && faltaMs < 60 * 60 * 1000 && !global.__audioGruposNavidadProgramado) {
  global.__audioGruposNavidadProgramado = true;
  console.log(`[audio-grupos] Envío de Navidad programado en ${Math.round(faltaMs / 1000)}s`);
  setTimeout(async () => {
    if (global.__audioGruposNavidadEnviado || enviando) return;
    global.__audioGruposNavidadEnviado = true;
    enviando = true;
    try {
      let conn = global.conn;
      for (let i = 0; !conn && i < 12; i++) { await sleep(5000); conn = global.conn; }
      if (!conn) throw new Error('global.conn no disponible a medianoche');
      const r = await enviarATodos(conn);
      console.log(`[audio-grupos] Navidad: enviados ${r.enviados}/${r.total}, fallidos ${r.fallidos.length}`);
    } catch (e) {
      console.error('[audio-grupos] Navidad:', e);
    } finally {
      enviando = false;
    }
  }, faltaMs);
}

handler.help = ['audio-grupos'];
handler.tags = ['owner'];
handler.command = /^audio-grupos$/i;
handler.owner = true;

export default handler;
