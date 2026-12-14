// Tema del grupo para todos — port de Aethero (Syllkom)
// Fuente: plugins/group/theme.plugin.js, rama essentials
// https://github.com/Syllkom/Aethero/tree/essentials
// Cambia el tema del grupo para todos los miembros: las burbujas con un
// color predefinido (solo el esquema, el fondo queda intacto), el fondo
// con un color sólido (hex), una imagen (respondida, adjunta o por URL)
// o restablecer. Solo admins. El cambio se envía como mensaje de grupo
// cifrado (mediatype 'chat_theme'), igual que lo hace WhatsApp.
import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import axios from 'axios'
import { Jimp } from 'jimp'
import { fileTypeFromBuffer } from 'file-type'
import pb from 'protobufjs/minimal.js'
import { writeRandomPadMax16, generateMessageIDV2 } from 'baileys'
import { DATA_DIR } from '../../src/funcion/paths.js'

const Writer = pb.Writer || pb.default?.Writer

const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const COOLDOWN_MS = 8000
const cooldowns = (global.__themeCooldowns ||= new Map())

// Estado del último tema conocido por grupo (el que puso el bot o el que
// se vio llegar): WhatsApp no deja consultar el tema actual, así que
// /theme get muestra lo último registrado aquí.
const THEME_STATE_FILE = path.join(DATA_DIR, 'theme-state.json')
const THEME_IMAGES_DIR = path.join(DATA_DIR, 'theme-images')
const loadThemeState = () => { try { return JSON.parse(fs.readFileSync(THEME_STATE_FILE, 'utf8')) } catch { return {} } }
const saveThemeState = (state) => {
  fs.mkdirSync(DATA_DIR, { recursive: true })
  fs.writeFileSync(THEME_STATE_FILE, JSON.stringify(state, null, 2))
}
// Un cambio de solo burbujas (preset) no toca el fondo: la imagen ya
// capturada se conserva, o /theme get la perdería al cambiar el color.
export const mergeThemeEntry = (prev, info, imageFile = null) => {
  const entry = { ...info, at: new Date().toISOString() }
  if (imageFile) entry.imageFile = imageFile
  if (info.type === 'image') entry.wallpaperLabel = 'fondo con imagen'
  if (info.type === 'preset' && prev?.imageFile) {
    entry.imageFile = prev.imageFile
    entry.wallpaperLabel = prev.wallpaperLabel || 'fondo con imagen'
    if (!String(entry.label || '').includes(entry.wallpaperLabel)) {
      entry.label = `${entry.label} · ${entry.wallpaperLabel}`
    }
  }
  return entry
}
const recordTheme = (chat, info, imageBuffer = null) => {
  const state = loadThemeState()
  let imageFile = null
  if (imageBuffer?.length) {
    fs.mkdirSync(THEME_IMAGES_DIR, { recursive: true })
    imageFile = path.join(THEME_IMAGES_DIR, `${chat.replace(/[^0-9]/g, '')}.jpg`)
    fs.writeFileSync(imageFile, imageBuffer)
  }
  const entry = mergeThemeEntry(state[chat], info, imageFile)
  state[chat] = entry
  saveThemeState(state)
  return entry
}
const GET_WORDS = new Set(['get', 'ver', 'actual', 'info', 'obtener'])

// Esquemas REALES de WhatsApp (los de Aethero para morado/negro/rojo/
// amarillo/naranja/blanco no existen y el cliente los ignoraba: por eso
// las burbujas no cambiaban). Lista verificada contra los IDs oficiales
// (Default-Blue, Emerald, Pink, Red, Royal-Blue, Tyrian-Purple,
// WhatsApp-Green y el resto de la paleta, con variantes @Tonal/@Minimal).
export const COLOR_PRESETS = {
  rosa: { hex: 'ff69b4', scheme: 'Pink@Tonal' },
  azul: { hex: '1e90ff', scheme: 'Royal-Blue@Tonal' },
  morado: { hex: '9b59b6', scheme: 'Tyrian-Purple@Tonal' },
  negro: { hex: '121212', scheme: 'Default-Mono@Tonal' },
  verde: { hex: '2ecc71', scheme: 'Emerald@Tonal' },
  rojo: { hex: 'e74c3c', scheme: 'Red@Tonal' },
  amarillo: { hex: 'f1c40f', scheme: 'Lemon@Tonal' },
  naranja: { hex: 'e67e22', scheme: 'Sunrise-Orange@Tonal' },
  blanco: { hex: 'f5f6fa', scheme: 'Cream@Tonal' },
}
const PRESET_ALIASES = {
  pink: 'rosa', blue: 'azul', purple: 'morado', black: 'negro', green: 'verde',
  red: 'rojo', yellow: 'amarillo', orange: 'naranja', white: 'blanco',
}

const RESET_WORDS = new Set(['reset', 'restablecer', 'quitar', 'default', 'clear', 'restore'])

const getMediaMessage = (message) => message?.msg || message?.content || message || {}

// En el serialize de Rikka el tipo va en `.type` (no `.mtype`): tanto el
// mensaje propio (`m.type`) como el citado (`m.quoted.type` son
// 'imageMessage', 'documentMessage', ...). Por eso la primera versión no
// veía la foto respondida y caía en la ayuda.
const mediaTypeOf = (msg) => String(msg?.type || msg?.mtype || '')
const mediaMimeOf = (msg) => String(msg?.mimetype || getMediaMessage(msg)?.mimetype || '')

export const isImageMedia = (msg) => {
  if (!msg) return false
  if (mediaTypeOf(msg) === 'imageMessage') return true
  return mediaTypeOf(msg) === 'documentMessage' && /^image\//i.test(mediaMimeOf(msg))
}

export const pickMediaSource = (m) => {
  if (isImageMedia(m.quoted)) return m.quoted
  if (isImageMedia(m)) return m
  return null
}

const toBuffer = async (input) => {
  if (!input) return Buffer.alloc(0)
  if (Buffer.isBuffer(input)) return input
  if (input instanceof Uint8Array) return Buffer.from(input)
  if (typeof input?.[Symbol.asyncIterator] === 'function') {
    const chunks = []
    for await (const c of input) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    return Buffer.concat(chunks)
  }
  return Buffer.from(String(input))
}

const normalizeImage = async (buffer) => {
  const type = await fileTypeFromBuffer(buffer)
  if (!type || !/^image\//.test(type.mime)) throw new Error('El archivo no es una imagen válida.')
  try {
    const img = await Jimp.read(buffer)
    if (img.width > 1280 || img.height > 1280) img.scaleToFit({ w: 1280, h: 1280 })
    return await img.getBuffer('image/jpeg', { quality: 85 })
  } catch {
    return buffer
  }
}

// Cifrado del fondo igual que WhatsApp: HKDF "WhatsApp Chat Wallpaper Keys"
// → AES-256-CBC + HMAC-SHA256 (MAC de 10 bytes al final del archivo).
export const encryptChatWallpaper = (imgBuf) => {
  const mediaKey = crypto.randomBytes(32)
  const expanded = Buffer.from(
    crypto.hkdfSync('sha256', mediaKey, Buffer.alloc(32), Buffer.from('WhatsApp Chat Wallpaper Keys'), 112)
  )
  const iv = expanded.subarray(0, 16)
  const cipherKey = expanded.subarray(16, 48)
  const macKey = expanded.subarray(48, 80)

  const cipher = crypto.createCipheriv('aes-256-cbc', cipherKey, iv)
  const enc = Buffer.concat([cipher.update(imgBuf), cipher.final()])
  const mac = crypto.createHmac('sha256', macKey).update(Buffer.concat([iv, enc])).digest().subarray(0, 10)
  const encFile = Buffer.concat([enc, mac])

  return {
    encFile,
    mediaKey,
    fileSha256: crypto.createHash('sha256').update(imgBuf).digest(),
    fileEncSha256: crypto.createHash('sha256').update(encFile).digest(),
  }
}


// Inverso del cifrado: baja el .enc del directPath y recupera la imagen
// del fondo que puso cualquier miembro (así /theme get la devuelve).
export const decryptChatWallpaper = (encFile, mediaKey) => {
  const expanded = Buffer.from(
    crypto.hkdfSync('sha256', Buffer.from(mediaKey), Buffer.alloc(32), Buffer.from('WhatsApp Chat Wallpaper Keys'), 112)
  )
  const iv = expanded.subarray(0, 16)
  const cipherKey = expanded.subarray(16, 48)
  const enc = encFile.subarray(0, encFile.length - 10)
  const decipher = crypto.createDecipheriv('aes-256-cbc', cipherKey, iv)
  return Buffer.concat([decipher.update(enc), decipher.final()])
}

const downloadWallpaperImage = async (customImage) => {
  const { directPath, mediaKey } = customImage || {}
  if (!directPath || !mediaKey) return null
  const hosts = ['mmg.whatsapp.net', 'mmg-fna.whatsapp.net']
  for (const host of hosts) {
    try {
      const res = await axios.get(`https://${host}${directPath}`, {
        responseType: 'arraybuffer', timeout: 30000, maxContentLength: MAX_IMAGE_BYTES + 1024,
        validateStatus: (s) => s >= 200 && s < 300,
      })
      return decryptChatWallpaper(Buffer.from(res.data), mediaKey)
    } catch {}
  }
  return null
}

const uploadDirectWallpaperMms = async (conn, encFile, fileEncSha256) => {
  const mediaConn =
    (await conn.refreshMediaConn?.(false).catch(() => null)) ||
    (await conn.refreshMediaConn?.(true).catch(() => null))
  const auth = mediaConn?.auth
  const hosts = mediaConn?.hosts?.length ? mediaConn.hosts : [{ hostname: 'mmg.whatsapp.net' }]
  if (!auth) return null

  const token = fileEncSha256.toString('base64url')

  for (const h of hosts) {
    const host = h.hostname || h
    const url = `https://${host}/mms/chat-wallpaper-image/${encodeURIComponent(token)}?auth=${encodeURIComponent(auth)}&token=${encodeURIComponent(token)}`
    try {
      const res = await axios.post(url, encFile, {
        headers: { 'Content-Type': 'application/octet-stream', Origin: 'https://web.whatsapp.com' },
        timeout: 30000,
        responseType: 'text',
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        validateStatus: () => true,
      })
      if (res.status < 200 || res.status >= 300) continue
      let json = null
      try { json = typeof res.data === 'string' ? JSON.parse(res.data) : res.data } catch {}
      const directPath = json?.direct_path || json?.directPath
      if (directPath) return directPath
    } catch {}
  }
  return null
}

const uploadWallpaper = async (conn, imgBuf) => {
  const { encFile, mediaKey, fileSha256, fileEncSha256 } = encryptChatWallpaper(imgBuf)

  const directPath = await uploadDirectWallpaperMms(conn, encFile, fileEncSha256)
  if (directPath) return { directPath, mediaKey, fileEncSha256, fileSha256 }

  const tmpFile = path.join(os.tmpdir(), `rikka-wp_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.enc`)
  try {
    await fsp.writeFile(tmpFile, encFile)
    const up = await conn.waUploadToServer(tmpFile, {
      fileEncSha256B64: fileEncSha256.toString('base64'),
      mediaType: 'image',
    })
    if (!up?.directPath) throw new Error('El servidor de WhatsApp no devolvió la ruta de la imagen.')
    return { directPath: up.directPath, mediaKey, fileEncSha256, fileSha256 }
  } finally {
    await fsp.unlink(tmpFile).catch(() => {})
  }
}

// El proto del fork bails define el color sólido como cadenas
// (colorLight/colorDark), pero los clientes de WhatsApp lo leen como
// fixed32 (backgroundLightArgb/backgroundDarkArgb), como en Aethero y
// en el proto oficial de Baileys. Con cadenas el mensaje se envía sin
// error pero el cliente lo ignora y el color no cambia. Por eso el
// payload SIEMPRE se codifica a mano con fixed32: el encode del proto
// del fork, además, descartaría estos campos.
export const encodeChatThemePayload = (themeObj) => encodeChatThemePayloadManual(themeObj)

export const encodeChatThemePayloadManual = (themeObj) => {
  const w = Writer.create().uint32(8).int64(themeObj.settingTimestampMs || Date.now())
  if (themeObj.clearTheme) w.uint32(16).bool(true)
  if (themeObj.colorSchemeId) w.uint32(26).string(themeObj.colorSchemeId)

  if (themeObj.solidColor) {
    const { backgroundLightArgb, backgroundDarkArgb, isDoodleEnabled = true } = themeObj.solidColor
    w.uint32(90).fork()
      .uint32(13).fixed32(backgroundLightArgb)
      .uint32(21).fixed32(backgroundDarkArgb)
      .uint32(24).bool(isDoodleEnabled)
      .ldelim()
  } else if (themeObj.customImage) {
    const { directPath, mediaKey, fileEncSha256, fileSha256, dimLevel = 0 } = themeObj.customImage
    w.uint32(106).fork()
      .uint32(10).string(directPath)
      .uint32(18).bytes(mediaKey)
      .uint32(26).bytes(fileEncSha256)
      .uint32(34).bytes(fileSha256)
      .uint32(45).float(dimLevel)
      .ldelim()
  }
  return w.finish()
}

export const wrapThemeMessage = (themeBytes) =>
  Writer.create().uint32(98).fork().uint32(16).int32(34).uint32(242).bytes(themeBytes).ldelim().finish()

export const parseColor = (q) => {
  const clean = q.replace(/^#/, '')
  if (/^[0-9a-f]{6}$/i.test(clean)) return clean.toLowerCase()
  if (/^[0-9a-f]{3}$/i.test(clean)) return clean.split('').map((c) => c + c).join('').toLowerCase()
  return null
}

const HELP = (p) => [
  '╭○ *Tema del grupo*',
  '╵ Cambia las burbujas o el fondo del chat para todos.',
  '╵',
  `╵ ${p}tema rosa  ›  burbujas de color (fondo intacto)`,
  `╵ ${p}tema #ff69b4  ›  fondo de color sólido`,
  `╵ ${p}tema ‹foto›  ›  responde o envía una imagen`,
  `╵ ${p}tema ‹url›  ›  imagen desde un enlace`,
  `╵ ${p}tema reset  ›  restablecer`,
  `╵ ${p}tema get  ›  ver el tema o la imagen actual`,
  '╵',
  `╵ Colores: ${Object.keys(COLOR_PRESETS).join(', ')}`,
  '╰╶╴──────╶╴─╶╴◯',
].join('\n')

const handler = async (m, { conn, args, text, usedPrefix, isAdmin, isOwner }) => {
  if (!m.isGroup) return m.reply('❌ Este comando solo funciona en grupos.')
  if (!isAdmin && !isOwner) return m.reply('❌ Solo administradores pueden usar este comando.')

  const q = String(text || args?.join(' ') || '').trim()
  const source = pickMediaSource(m)
  const urlMatch = q.match(/^(https?:\/\/\S+)$/i)

  if (!q && !source) return m.reply(HELP(usedPrefix))

  if (GET_WORDS.has(q.toLowerCase())) {
    const entry = loadThemeState()[m.chat]
    if (!entry) return m.reply('ⓘ Todavía no tengo registrado el tema de este grupo.\n> WhatsApp no deja consultarlo: se registra cuando el bot lo pone o cuando llega un cambio. Vuelve a aplicar el tema desde WhatsApp (o ponlo con /tema) y el bot lo captura; luego /tema get te lo devuelve, imagen incluida.')
    const when = entry.at ? new Date(entry.at).toLocaleString('es-PE', { timeZone: 'America/Lima' }) : '—'
    const caption = `╭○ *Tema actual del grupo*\n╵ ${entry.label || entry.type || '—'}\n╵ Registrado: ${when}\n╰╶╴──────╶╴─╶╴◯`
    if (entry.imageFile && fs.existsSync(entry.imageFile)) {
      return conn.sendMessage(m.chat, { image: fs.readFileSync(entry.imageFile), caption }, { quoted: m })
    }
    return m.reply(caption)
  }

  const wait = (cooldowns.get(m.chat) || 0) + COOLDOWN_MS - Date.now()
  if (wait > 0) return m.reply(`ⓘ Espera ${Math.ceil(wait / 1000)}s antes de cambiar el tema otra vez.`)
  cooldowns.set(m.chat, Date.now())

  const react = (emoji) => conn.sendMessage(m.chat, { react: { text: emoji, key: m.key } }).catch(() => {})
  await react('⏳')
  try {
    const themePayload = { settingTimestampMs: Date.now() }
    const key = PRESET_ALIASES[q.toLowerCase()] || q.toLowerCase()
    const preset = COLOR_PRESETS[key]
    const hex = preset?.hex || parseColor(q)
    let label
    let recordInfo = null
    let recordImage = null

    if (RESET_WORDS.has(q.toLowerCase())) {
      themePayload.clearTheme = true
      label = 'tema predeterminado'
      recordInfo = { type: 'reset', label }
    } else if (hex) {
      if (preset?.scheme) {
        // Solo las burbujas (esquema de color): el fondo queda como está,
        // sin pisar la imagen que ya tenga puesto el grupo. La respuesta
        // muestra el nombre de la paleta (p. ej. Red@Tonal).
        themePayload.colorSchemeId = preset.scheme
        label = `${key} (${preset.scheme})`
        recordInfo = { type: 'preset', label, scheme: preset.scheme, hex: preset.hex }
      } else {
        // Hex sin predefinido: no hay esquema para un color arbitrario,
        // solo se puede poner el fondo sólido.
        const argb = (0xff000000 | parseInt(hex, 16)) >>> 0
        themePayload.solidColor = { backgroundLightArgb: argb, backgroundDarkArgb: argb, isDoodleEnabled: true }
        label = `#${hex.toUpperCase()}`
        recordInfo = { type: 'solid', label, hex }
      }
    } else if (source || urlMatch) {
      let raw
      if (source) {
        raw = await toBuffer(await source.download())
      } else {
        const res = await axios.get(urlMatch[1], {
          responseType: 'arraybuffer',
          timeout: 30000,
          maxContentLength: MAX_IMAGE_BYTES,
          validateStatus: (s) => s >= 200 && s < 300,
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36' },
        })
        raw = Buffer.from(res.data)
      }
      if (!Buffer.isBuffer(raw) || !raw.length) throw new Error('No se pudo descargar la imagen.')
      if (raw.length > MAX_IMAGE_BYTES) throw new Error('La imagen supera los 10 MB.')

      const img = await normalizeImage(raw)
      const up = await uploadWallpaper(conn, img)
      themePayload.customImage = { ...up, dimLevel: 0 }
      label = source ? 'fondo con imagen' : 'fondo desde enlace'
      recordInfo = { type: 'image', label }
      recordImage = img
    } else {
      cooldowns.delete(m.chat)
      await react('❌')
      return m.reply(`ⓘ Formato no reconocido.\n\n${HELP(usedPrefix)}`)
    }

    const msg = wrapThemeMessage(encodeChatThemePayload(themePayload))

    const me = conn.user || conn.authState?.creds?.me || {}
    const meta = await conn.groupMetadata(m.chat).catch(() => null)
    const mode = meta?.addressingMode || 'lid'
    const meId = mode === 'lid' && me.lid ? me.lid : me.id
    if (!meId) throw new Error('No se pudo obtener la identidad del bot.')

    const { ciphertext } = await conn.signalRepository.encryptGroupMessage({
      group: m.chat,
      data: writeRandomPadMax16(msg),
      meId,
    })

    await conn.sendNode({
      tag: 'message',
      attrs: {
        id: generateMessageIDV2(me.id),
        to: m.chat,
        type: 'media',
        addressing_mode: mode,
      },
      content: [{
        tag: 'enc',
        attrs: { v: '2', type: 'skmsg', mediatype: 'chat_theme' },
        content: ciphertext,
      }],
    })

    if (recordInfo) { try { recordTheme(m.chat, recordInfo, recordImage) } catch {} }
    await react('✅')
    return m.reply(`✓ Tema del grupo actualizado: *${label}*.`)
  } catch (e) {
    cooldowns.delete(m.chat)
    console.error('[tema]', e)
    await react('❌')
    return m.reply(`ⓘ No se pudo cambiar el tema.\n_${e.message || e}_`)
  }
}

// Si llega un cambio de tema de cualquier miembro, se registra (y si es
// imagen, se descarga y descifra) para que /theme get lo devuelva. Es la
// única vía para obtener un fondo que el bot no puso: WhatsApp no deja
// consultar el tema actual, solo avisa cuando cambia.
handler.all = async function (m) {
  try {
    if (!m?.isGroup) return
    const setting = m.message?.protocolMessage?.chatThemeSetting
    if (!setting) return
    if (setting.clearTheme) return recordTheme(m.chat, { type: 'reset', label: 'tema predeterminado' })
    // WhatsApp puede mandar fondo y burbujas en el mismo aviso: se
    // registran los dos, no solo el fondo.
    const scheme = setting.colorSchemeId || null
    const withScheme = (label) => scheme ? `${label} · burbujas ${scheme}` : label
    if (setting.customImage?.directPath) {
      const img = await downloadWallpaperImage(setting.customImage).catch(() => null)
      const label = img ? withScheme('fondo con imagen') : withScheme('fondo con imagen (no se pudo descargar; vuelve a aplicarlo)')
      return recordTheme(m.chat, { type: 'image', label, scheme }, img)
    }
    if (setting.solidColor) {
      const argb = setting.solidColor.backgroundLightArgb ?? setting.solidColor.backgroundDarkArgb
      const hex = typeof argb === 'number' ? (argb & 0xffffff).toString(16).padStart(6, '0') : null
      return recordTheme(m.chat, { type: 'solid', label: withScheme(hex ? `#${hex.toUpperCase()}` : 'fondo de color sólido'), hex, scheme })
    }
    if (setting.stockImage) return recordTheme(m.chat, { type: 'stock', label: withScheme('imagen de la galería de WhatsApp'), scheme })
    if (setting.animatedWallpaper) return recordTheme(m.chat, { type: 'animated', label: withScheme('fondo animado de WhatsApp'), scheme })
    if (setting.defaultWallpaper) return recordTheme(m.chat, { type: 'default', label: withScheme('fondo predeterminado'), scheme })
    if (scheme) return recordTheme(m.chat, { type: 'preset', label: scheme, scheme })
  } catch (e) { console.error('[tema] captura:', e?.message || e) }
}

handler.help = ['tema <#hex / color / foto / url / reset / get>']
handler.tags = ['group']
handler.command = ['tema', 'theme', 'settheme', 'temagc', 'fondo', 'wallpaper']
handler.group = true

export default handler
