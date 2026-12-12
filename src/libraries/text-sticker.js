/*
 ☆ Librería: Stickers de texto (brat, meme, quote) con sharp
 ☆ Adaptado del servicio textSticker.js que trajo CID (2026-12-12).
 ☆ meta = { packname, author } → exif vía addExif de ./sticker.js
*/

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { addExif } from './sticker.js';

const MEME_FONT_FILE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'assets',
  'fonts',
  'Anton-Regular.ttf',
);
const MEME_FONT = 'Anton';

// Sin fuente de emoji en el host, sharp/pango dibuja el codepoint (01F426).
// Se descarga Twemoji (estilo X/Twitter) una sola vez a ~/.local/share/fonts.
let emojiFontReady = null;
function ensureEmojiFont() {
  if (!emojiFontReady) {
    emojiFontReady = (async () => {
      try {
        const dir = path.join(os.homedir(), '.local', 'share', 'fonts');
        const dest = path.join(dir, 'TwitterColorEmoji-SVGinOT.ttf');
        fs.mkdirSync(dir, { recursive: true });
        // Noto ganaría el fallback de fontconfig; fuera para que mande Twemoji.
        fs.rmSync(path.join(dir, 'NotoColorEmoji.ttf'), { force: true });
        if (!fs.existsSync(dest)) {
          const res = await fetch('https://github.com/13rac1/twemoji-color-font/releases/download/v15.1.0/TwitterColorEmoji-SVGinOT-Linux-15.1.0.tar.gz', { signal: AbortSignal.timeout(120_000) });
          if (!res.ok) return;
          const tarball = path.join(os.tmpdir(), 'twemoji-color-font.tar.gz');
          fs.writeFileSync(tarball, Buffer.from(await res.arrayBuffer()));
          await new Promise((resolve) => execFile('tar', ['xzf', tarball, '-C', os.tmpdir()], () => resolve()));
          const extracted = path.join(os.tmpdir(), 'TwitterColorEmoji-SVGinOT-Linux-15.1.0', 'TwitterColorEmoji-SVGinOT.ttf');
          if (fs.existsSync(extracted)) fs.copyFileSync(extracted, dest);
        }
        await new Promise((resolve) => execFile('fc-cache', ['-f', dir], () => resolve()));
      } catch {}
    })();
  }
  return emojiFontReady;
}
const MEME_WIDTH = 0.92;
const MEME_HEIGHT = 0.24;
const MEME_MARGIN = 0.025;

const SIZE = 512;
const MAX_STICKER_BYTES = 1024 * 1024;
const QUALITIES = [85, 70, 50];
const FONT = 'Segoe UI,Arial,DejaVu Sans,Noto Sans Symbols 2,Twitter Color Emoji,Noto Color Emoji,Sans';
const INVISIBLES = /[\u0000-\u0009\u000B-\u001F\u007F\u200B-\u200F\uFEFF]/g;
const NAME_COLORS = ['#25d366', '#53bdeb', '#ff7eb6', '#ffb02e', '#a78bfa', '#f15c6d', '#06cf9c', '#ff9f43', '#7ad3ff', '#e9a1ff'];

const BRAT_BOX = 460;
const BRAT_BLUR = 1.4;

const QC_AVATAR = 96;
const QC_GAP = 14;
const QC_PAD_X = 26;
const QC_PAD_Y = 18;
const QC_NAME_GAP = 6;
const QC_RADIUS = 26;
const QC_TEXT_WIDTH = 340;
const QC_MARGIN = 16;
const QC_FONT_PX = 32;
const QC_NAME_PX = 30;
const QC_BUBBLE = '#1f2c34';
const QC_TEXT = '#e9edef';

export function cleanText(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLES, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function quotedTextOf(message) {
  if (!message) return '';
  const m = message.ephemeralMessage?.message || message.viewOnceMessage?.message || message.viewOnceMessageV2?.message || message;
  return m.conversation
    || m.extendedTextMessage?.text
    || m.imageMessage?.caption
    || m.videoMessage?.caption
    || m.documentMessage?.caption
    || m.documentWithCaptionMessage?.message?.documentMessage?.caption
    || '';
}

export function textLength(text) {
  return Array.from(text).length;
}

function escape(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function renderText(markup, { font, fontfile, width, height, align = 'left', wrap = 'word-char' }) {
  await ensureEmojiFont();
  const { data, info } = await sharp({
    text: {
      text: markup,
      font,
      ...(fontfile ? { fontfile } : {}),
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      ...(height ? {} : { dpi: 72 }),
      rgba: true,
      wrap,
      align,
    },
  }).png().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

async function toSticker(png, meta) {
  let webp = null;
  for (const quality of QUALITIES) {
    webp = await sharp(png)
      .resize(SIZE, SIZE, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .webp({ quality, alphaQuality: 100, effort: 4 })
      .toBuffer();
    if (webp.length <= MAX_STICKER_BYTES) break;
  }
  return addExif(webp, meta?.packname, meta?.author, ['✨']);
}

export async function bratSticker(text, meta) {
  const label = await renderText(`<span foreground="#000000">${escape(text)}</span>`, { font: 'Arial,DejaVu Sans,Noto Sans Symbols 2,Twitter Color Emoji,Noto Color Emoji', width: BRAT_BOX, height: BRAT_BOX, wrap: 'word' });
  const blurred = await sharp(label.data).blur(BRAT_BLUR).png().toBuffer();
  const png = await sharp({ create: { width: SIZE, height: SIZE, channels: 4, background: '#ffffff' } })
    .composite([{ input: blurred, left: Math.round((SIZE - label.width) / 2), top: Math.round((SIZE - label.height) / 2) }])
    .png()
    .toBuffer();
  return toSticker(png, meta);
}

async function memeLabel(text, width, height) {
  const opts = { font: MEME_FONT, fontfile: MEME_FONT_FILE, width, height, align: 'centre', wrap: 'word' };
  const white = await renderText(`<span foreground="#ffffff">${escape(text)}</span>`, opts);
  const black = await renderText(`<span foreground="#000000">${escape(text)}</span>`, opts);
  const stroke = Math.max(2, Math.round(Math.min(white.height, height) / 22));
  const pad = stroke + 1;
  const offsets = [];
  for (let i = 0; i < 16; i++) {
    const a = (Math.PI * 2 * i) / 16;
    offsets.push({ input: black.data, left: pad + Math.round(Math.cos(a) * stroke), top: pad + Math.round(Math.sin(a) * stroke) });
  }
  const data = await sharp({ create: { width: white.width + pad * 2, height: white.height + pad * 2, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([...offsets, { input: white.data, left: pad, top: pad }])
    .png()
    .toBuffer();
  return { data, width: white.width + pad * 2, height: white.height + pad * 2 };
}

export async function memeSticker(image, { top, bottom }, meta) {
  const base = await sharp(image, { pages: 1 }).rotate()
    .resize(SIZE, SIZE, { fit: 'inside', withoutEnlargement: false })
    .png()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = base.info;
  const boxW = Math.max(40, Math.round(width * MEME_WIDTH));
  const boxH = Math.max(24, Math.round(height * MEME_HEIGHT));
  const layers = [];
  const margin = Math.round(height * MEME_MARGIN);
  if (top) {
    const label = await memeLabel(top, boxW, boxH);
    layers.push({ input: label.data, left: Math.max(0, Math.round((width - label.width) / 2)), top: Math.max(0, margin) });
  }
  if (bottom) {
    const label = await memeLabel(bottom, boxW, boxH);
    layers.push({ input: label.data, left: Math.max(0, Math.round((width - label.width) / 2)), top: Math.max(0, height - label.height - margin) });
  }
  const png = await sharp(base.data).composite(layers).png().toBuffer();
  return toSticker(png, meta);
}

function colorFor(seed) {
  const n = crypto.createHash('md5').update(String(seed || '')).digest().readUInt32LE(0);
  return NAME_COLORS[n % NAME_COLORS.length];
}

async function avatarImage(picture, name, color) {
  const mask = Buffer.from(`<svg width="${QC_AVATAR}" height="${QC_AVATAR}"><circle cx="${QC_AVATAR / 2}" cy="${QC_AVATAR / 2}" r="${QC_AVATAR / 2}" fill="#fff"/></svg>`);
  if (picture) {
    try {
      return await sharp(picture)
        .resize(QC_AVATAR, QC_AVATAR, { fit: 'cover' })
        .composite([{ input: mask, blend: 'dest-in' }])
        .png()
        .toBuffer();
    } catch {}
  }
  const initial = escape((Array.from(name.trim())[0] || '?').toUpperCase());
  const circle = await sharp(Buffer.from(`<svg width="${QC_AVATAR}" height="${QC_AVATAR}"><circle cx="${QC_AVATAR / 2}" cy="${QC_AVATAR / 2}" r="${QC_AVATAR / 2}" fill="${color}"/></svg>`)).png().toBuffer();
  const letter = await renderText(`<span foreground="#ffffff"><b>${initial}</b></span>`, { font: `${FONT} 44` });
  return sharp(circle)
    .composite([{ input: letter.data, left: Math.max(0, Math.round((QC_AVATAR - letter.width) / 2)), top: Math.max(0, Math.round((QC_AVATAR - letter.height) / 2)) }])
    .png()
    .toBuffer();
}

export async function quoteSticker({ name, text, picture, seed }, meta) {
  const color = colorFor(seed || name);
  const nameImg = await renderText(`<span foreground="${color}"><b>${escape(name)}</b></span>`, { font: `${FONT} ${QC_NAME_PX}`, width: QC_TEXT_WIDTH });
  const textImg = await renderText(`<span foreground="${QC_TEXT}">${escape(text)}</span>`, { font: `${FONT} ${QC_FONT_PX}`, width: QC_TEXT_WIDTH });
  const bubbleW = Math.max(nameImg.width, textImg.width) + QC_PAD_X * 2;
  const bubbleH = nameImg.height + QC_NAME_GAP + textImg.height + QC_PAD_Y * 2;
  const bubble = Buffer.from(`<svg width="${bubbleW}" height="${bubbleH}"><rect width="${bubbleW}" height="${bubbleH}" rx="${QC_RADIUS}" ry="${QC_RADIUS}" fill="${QC_BUBBLE}"/></svg>`);
  const avatar = await avatarImage(picture, name, color);
  const width = QC_AVATAR + QC_GAP + bubbleW + QC_MARGIN * 2;
  const height = Math.max(QC_AVATAR, bubbleH) + QC_MARGIN * 2;
  const left = QC_MARGIN + QC_AVATAR + QC_GAP;
  const png = await sharp({ create: { width, height, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([
      { input: avatar, left: QC_MARGIN, top: QC_MARGIN },
      { input: bubble, left, top: QC_MARGIN },
      { input: nameImg.data, left: left + QC_PAD_X, top: QC_MARGIN + QC_PAD_Y },
      { input: textImg.data, left: left + QC_PAD_X, top: QC_MARGIN + QC_PAD_Y + nameImg.height + QC_NAME_GAP },
    ])
    .png()
    .toBuffer();
  return toSticker(png, meta);
}
