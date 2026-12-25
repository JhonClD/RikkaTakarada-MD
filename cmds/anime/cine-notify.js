// cmds/anime/cine-notify.js — Notificador de películas y series (CineCalidad)
// Molde: re-notify.js / tioanime-notify.js (central dinámico + receptores,
// tarjeta al central antes de descargar y a cada receptor antes de su
// documento, cola 1 a la vez, vistos nunca antes de envío confirmado).
//
// CineCalidad (verificado 2026-12-25): portada sin fechas, novedades por
// slug contra vistos; descarga Dual latino (Mega, Megaup, 1fichier,
// Vimeos, Mediafire .rar contraseña cc) vía nidl-download.cjs.
// Películas 1080p pueden pasar 2 GB: se descarga hasta 3,8 GB y si el
// archivo pasa 1,9 GB se comprime con dw4 (360p) antes de enviar.
// Sondeo cada 30 min; base inicial registrada sin enviar.

import { generateForwardMessageContent, generateWAMessageFromContent } from 'baileys'
import fs from 'node:fs'
import path from 'node:path'
import fsp from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { DATA_DIR, TEMP_VIDEOS_DIR } from '../../src/funcion/paths.js'
import jpegThumbnailLibrary from '../../src/libraries/jpeg-thumbnail.cjs'
import cinecalidad from '../../src/libraries/cinecalidad.cjs'
import nidlDownload from '../../src/libraries/nidl-download.cjs'
import { compressDw4 } from '../../src/libraries/dw4-compress.js'

const SOURCE_LABEL = 'CineCalidad'
const OWNER_JID = '51925092348@s.whatsapp.net'
const CHECK_INTERVAL_MIN = 30
const QUEUE_DELAY_MS = 60_000
const MAX_SEEN = 500
const MAX_SEND_BYTES = Math.floor(1.9 * 1024 ** 3)
const MAX_MOVIE_DOWNLOAD_BYTES = Math.floor(3.8 * 1024 ** 3)
const FAILED_TTL_MS = 6 * 60 * 60 * 1000
const IS_TEST_RUN = process.env.CINE_NOTIFY_TEST === '1'

const DB_DIR = DATA_DIR
if (!IS_TEST_RUN && !fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true })
const SEEN_FILE = path.join(DB_DIR, 'cine_seen.json')
const STATE_FILE = path.join(DB_DIR, 'cine_state.json')

global.cineActiveChats = global.cineActiveChats || new Map()
global.cineQueue = global.cineQueue || []
global.cineQueueRunning = global.cineQueueRunning || false
global.cineConn = global.cineConn || null
global.cineQueuedIds = global.cineQueuedIds || new Set()
global.cineChecking = global.cineChecking || false
global.cineCentralTimer = global.cineCentralTimer || null
global.cineCurrentJob = global.cineCurrentJob || null
global.cineLastCheckAt = global.cineLastCheckAt || 0
global.cineLastSent = global.cineLastSent || null
global.cineLastError = global.cineLastError || null
global.cineFailStreak = global.cineFailStreak || 0
global.cineFailedItems = global.cineFailedItems || new Map()

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const zeroPad = (n) => String(Number(n) || 0).padStart(2, '0')

function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`
  return `${Math.round(n / 1024)} KB`
}

function formatClock(timestamp = Date.now()) {
  try {
    return new Intl.DateTimeFormat('es-PE', {
      timeZone: 'America/Lima', day: '2-digit', month: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date(timestamp))
  } catch (_) {
    return new Date(timestamp).toISOString()
  }
}

function safeFile(value) {
  return String(value || 'video')
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120) || 'video'
}

export function itemLabel(item) {
  if (item.tipo === 'serie') return `${item.titulo} T${item.season || 1}E${zeroPad(item.episode)}`
  return `${item.titulo}${item.year ? ` (${item.year})` : ''}`
}

export function buildFileName(item, extension = '.mkv') {
  if (item.tipo === 'serie') {
    return `${zeroPad(item.episode)} T${item.season || 1} ${safeFile(item.titulo)} [[𝗖𝗜𝗗]]${extension}`
  }
  return `${safeFile(item.titulo)}${item.year ? ` (${item.year})` : ''} [[𝗖𝗜𝗗]]${extension}`
}

// Caption limpia con `>` en cada línea y sin emojis (orden de CID para
// captions de descarga); la tarjeta usa la misma.
export function buildCaption(item, extra = {}) {
  const lines = [
    `> ❀ ᴛíᴛᴜʟᴏ » ${item.titulo}`,
    item.tipo === 'serie'
      ? `> ✰ ᴄᴀᴘɪᴛᴜʟᴏ » T${item.season || 1}E${zeroPad(item.episode)}`
      : `> ᗢ ᴛɪᴘᴏ » Película${item.year ? ` (${item.year})` : ''}`,
    item.generos?.length ? `> ✧ ɢéɴᴇʀᴏs » ${item.generos.join(' · ')}` : null,
    (extra.calidad || item.calidad) ? `> ❒ ᴄᴀʟɪᴅᴀᴅ » ${extra.calidad || item.calidad}` : null,
    extra.idioma ? `> ❍ ᴀᴜᴅɪᴏ » ${extra.idioma}` : null,
    extra.sizeBytes ? `> ❖ ᴛᴀᴍᴀñᴏ » ${formatBytes(extra.sizeBytes)}` : null,
    `> ❖ ғᴜᴇɴᴛᴇ » ${SOURCE_LABEL}`,
  ]
  return lines.filter(Boolean).join('\n')
}

// ─── Socket vivo y entrega central -> receptores (como re-notify) ────────────

function socketSirve(sock) {
  if (!sock || typeof sock.sendMessage !== 'function') return false
  const ws = sock.ws
  if (ws) {
    if (typeof ws.isOpen === 'boolean') return ws.isOpen
    if (typeof ws.readyState === 'number') return ws.readyState === 1
  }
  return true
}

function socketVivo() {
  if (socketSirve(global.conn)) return global.conn
  if (socketSirve(global.cineConn)) return global.cineConn
  return null
}

const ES_ERROR_CONEXION = /connection closed|stream errored|timed out|econnreset|econnrefused|socket hang up|precondition required|connection lost|websocket.*closed|not connected/i
const REINTENTO_ESPERAS_MS = [0, 10_000, 30_000, 60_000]

async function enviarConReintento(chatId, contenido) {
  let ultimoError = null
  for (let i = 0; i < REINTENTO_ESPERAS_MS.length; i++) {
    if (i > 0) await sleep(REINTENTO_ESPERAS_MS[i])
    const live = socketVivo()
    if (!live) { ultimoError = new Error('Connection Closed'); continue }
    try {
      return await live.sendMessage(chatId, contenido)
    } catch (e) {
      ultimoError = e instanceof Error ? e : new Error(String(e))
      if (!ES_ERROR_CONEXION.test(ultimoError.message)) throw ultimoError
    }
  }
  throw ultimoError || new Error('Connection Closed')
}

async function reenviarConReintento(chatId, mensajeCentral) {
  if (!mensajeCentral) throw new Error('No hay mensaje central para reenviar')
  let ultimoError = null
  for (let i = 0; i < REINTENTO_ESPERAS_MS.length; i++) {
    if (i > 0) await sleep(REINTENTO_ESPERAS_MS[i])
    const live = socketVivo()
    if (!live) { ultimoError = new Error('Connection Closed'); continue }
    if (typeof live.relayMessage !== 'function') throw new Error('FORWARD_UNAVAILABLE')
    try {
      const forwarded = generateForwardMessageContent(mensajeCentral, false)
      const userJid = live.user?.jid || live.user?.id
      if (!userJid) throw new Error('FORWARD_UNAVAILABLE')
      const waMsg = generateWAMessageFromContent(chatId, forwarded, { userJid })
      await live.relayMessage(chatId, waMsg.message, { messageId: waMsg.key.id })
      return waMsg
    } catch (err) {
      ultimoError = err instanceof Error ? err : new Error(String(err))
      if (!ES_ERROR_CONEXION.test(ultimoError.message)) throw ultimoError
    }
  }
  throw ultimoError || new Error('Connection Closed')
}

async function entregarParteA(centralChatId, chatId, contenido, estadoParte) {
  if (estadoParte.entregados.has(chatId)) return null
  try {
    if (chatId === centralChatId) {
      if (!estadoParte.centralMsg) estadoParte.centralMsg = await enviarConReintento(chatId, contenido)
    } else if (estadoParte.centralMsg) {
      try {
        await reenviarConReintento(chatId, estadoParte.centralMsg)
      } catch (err) {
        if (ES_ERROR_CONEXION.test(err.message)) throw err
        console.warn(`[cine-notify] Reenvío central no disponible para ${chatId}; envío directo: ${err.message}`)
        await enviarConReintento(chatId, contenido)
      }
    } else {
      await enviarConReintento(chatId, contenido)
    }
    estadoParte.entregados.add(chatId)
    return null
  } catch (err) {
    return { chatId, err }
  }
}

// ─── Persistencia y central dinámico ────────────────────────────────────────

function loadJson(file, fallback = {}) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return data && typeof data === 'object' ? data : fallback
  } catch (_) {
    return fallback
  }
}

function saveJsonAtomic(file, data) {
  const tmp = `${file}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, file)
}

const loadSeen = () => loadJson(SEEN_FILE)
const saveSeen = (d) => saveJsonAtomic(SEEN_FILE, d)
const loadState = () => loadJson(STATE_FILE)
const saveState = (d) => saveJsonAtomic(STATE_FILE, d)

function getRecipientChatIds(state = loadState()) {
  return Object.keys(state).filter((chatId) => chatId !== '__config' && chatId.endsWith('@g.us'))
}
function getCentralChatId(state = loadState()) {
  return getRecipientChatIds(state)[0] || null
}
function seenDelCentral(centralChatId) {
  const seen = loadSeen()
  const merged = new Set(Array.isArray(seen[centralChatId]) ? seen[centralChatId] : [])
  for (const [chatId, ids] of Object.entries(seen)) {
    if (chatId.endsWith('@g.us') && Array.isArray(ids)) for (const id of ids) merged.add(id)
  }
  return { seen, ids: [...merged].slice(-MAX_SEEN) }
}

function falloReciente(id) {
  const at = global.cineFailedItems.get(id)
  if (!at) return false
  if (Date.now() - at >= FAILED_TTL_MS) { global.cineFailedItems.delete(id); return false }
  return true
}
function registrarFallo(id) {
  global.cineFailedItems.set(id, Date.now())
  while (global.cineFailedItems.size > 500) {
    global.cineFailedItems.delete(global.cineFailedItems.keys().next().value)
  }
}

// ─── Descarga ───────────────────────────────────────────────────────────────

function run(cmd, args, timeout = 10 * 60_000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.stdout = stdout; err.stderr = stderr; reject(err) } else resolve(stdout)
    })
  })
}

async function esRar(filePath) {
  const fh = await fsp.open(filePath, 'r')
  try {
    const buf = Buffer.alloc(8)
    await fh.read(buf, 0, 8, 0)
    return buf.subarray(0, 7).equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]))
      || buf.subarray(0, 8).equals(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x01, 0x00]))
  } finally {
    await fh.close()
  }
}

// Mediafire viene en .rar con contraseña cc: descomprimir si el host
// tiene unrar/7z; si no, error claro (ese servidor va último en prioridad).
async function extraerRar(filePath, destDir, password = 'cc') {
  const intentos = [
    ['unrar', ['x', '-y', `-p${password}`, filePath, destDir + path.sep]],
    ['7z', ['x', '-y', `-p${password}`, `-o${destDir}`, filePath]],
    ['7zz', ['x', '-y', `-p${password}`, `-o${destDir}`, filePath]],
  ]
  let ultimoError = null
  for (const [cmd, args] of intentos) {
    try {
      await run(cmd, args)
      const files = []
      const walk = async (dir) => {
        for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name)
          if (entry.isDirectory()) await walk(full)
          else if (/\.(mkv|mp4|avi|mov|webm)$/i.test(entry.name)) files.push(full)
        }
      }
      await walk(destDir)
      if (files.length) return files.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size)[0]
      throw new Error('El .rar no trajo video')
    } catch (err) {
      ultimoError = err
      if (err.code !== 'ENOENT') throw err
    }
  }
  throw new Error(`Archivo .rar y no hay unrar/7z en el host (${ultimoError?.message || 'sin extractor'})`)
}

async function descargarItem(item) {
  const url = await cinecalidad.resolveItemUrl(item)
  if (!url) throw new Error(`No encontré el capítulo T${item.season}E${item.episode} en la ficha de ${item.titulo}`)
  const downloaded = await nidlDownload.downloadEpisodeFile(url, {
    variant: 'SUB',
    title: item.titulo,
    episode: item.tipo === 'serie' ? item.episode : 'pelicula',
    maxBytes: item.tipo === 'pelicula' ? MAX_MOVIE_DOWNLOAD_BYTES : MAX_SEND_BYTES,
  })
  let filePath = downloaded.filePath
  let extension = downloaded.extension || path.extname(filePath) || '.mkv'
  const tmpDir = path.join(TEMP_VIDEOS_DIR, `cine_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`)
  await fsp.mkdir(tmpDir, { recursive: true })
  try {
    if (await esRar(filePath)) {
      const extraido = await extraerRar(filePath, tmpDir)
      extension = path.extname(extraido) || '.mkv'
      const destino = path.join(tmpDir, `video${extension}`)
      if (extraido !== destino) await fsp.rename(extraido, destino)
      filePath = destino
    }
    let size = (await fsp.stat(filePath)).size
    if (size > MAX_SEND_BYTES) {
      console.log(`[cine-notify] ${itemLabel(item)} pesa ${formatBytes(size)}; comprimiendo con dw4…`)
      const comprimido = path.join(tmpDir, 'dw4.mp4')
      await compressDw4(filePath, comprimido, { label: 'CINE-DW4' })
      filePath = comprimido
      extension = '.mp4'
      size = (await fsp.stat(filePath)).size
      if (size > MAX_SEND_BYTES) throw new Error(`Ni comprimido entra en WhatsApp (${formatBytes(size)})`)
    }
    return { filePath, extension, sizeBytes: size, server: downloaded.server, tmpDir, cleanup: downloaded.filePath }
  } catch (err) {
    await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    await nidlDownload.cleanupDownloadFile(downloaded.filePath).catch(() => {})
    throw err
  }
}

async function enviarItem(recipients, item, queueItem = {}) {
  const centralChatId = recipients[0]
  queueItem.centralMessages ||= { tarjeta: null, documento: null }
  queueItem.entregados ||= { tarjeta: [], documento: [] }
  const estadoTarjeta = {
    centralMsg: queueItem.centralMessages.tarjeta,
    entregados: new Set(queueItem.entregados.tarjeta),
  }
  const estadoDocumento = {
    centralMsg: queueItem.centralMessages.documento,
    entregados: new Set(queueItem.entregados.documento),
  }
  const guardarEstado = () => {
    queueItem.centralMessages.tarjeta = estadoTarjeta.centralMsg
    queueItem.centralMessages.documento = estadoDocumento.centralMsg
    queueItem.entregados.tarjeta = [...estadoTarjeta.entregados]
    queueItem.entregados.documento = [...estadoDocumento.entregados]
  }
  const fallidos = []

  let coverBuffer = null
  if (item.imgUrl) {
    try {
      const res = await fetch(item.imgUrl, { signal: AbortSignal.timeout(15_000) })
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer())
        if (buf.length > 512) coverBuffer = buf
      }
    } catch (_) {}
  }
  const tarjeta = coverBuffer
    ? { image: coverBuffer, caption: buildCaption(item), hd: true }
    : { text: buildCaption(item) }
  // Tarjeta solo al central antes de descargar, como tio/shuu.
  fallidos.push(...await entregarParteA(centralChatId, centralChatId, tarjeta, estadoTarjeta)
    .then((f) => (f ? [f] : [])))
  guardarEstado()
  if (fallidos.some((f) => f.chatId === centralChatId)) {
    throw fallidos.find((f) => f.chatId === centralChatId).err
  }

  const dl = await descargarItem(item)
  try {
    const fileName = buildFileName(item, dl.extension)
    let jpegThumbnail
    try { jpegThumbnail = await jpegThumbnailLibrary.createJpegThumbnail(dl.filePath) } catch (_) {}
    const documento = {
      document: { url: dl.filePath },
      fileName,
      mimetype: dl.extension === '.mkv' ? 'video/x-matroska' : 'video/mp4',
      caption: buildCaption(item, { sizeBytes: dl.sizeBytes }),
      jpegThumbnail,
    }
    for (const chatId of recipients) {
      if (chatId !== centralChatId) {
        const falloTarjeta = await entregarParteA(centralChatId, chatId, tarjeta, estadoTarjeta)
        if (falloTarjeta) fallidos.push(falloTarjeta)
        guardarEstado()
      }
      const falloDocumento = await entregarParteA(centralChatId, chatId, documento, estadoDocumento)
      if (falloDocumento) fallidos.push(falloDocumento)
      guardarEstado()
    }
  } finally {
    await fsp.rm(dl.tmpDir, { recursive: true, force: true }).catch(() => {})
    await nidlDownload.cleanupDownloadFile(dl.cleanup).catch(() => {})
  }
  guardarEstado()
  if (fallidos.length) {
    const detalle = fallidos.map((f) => `${f.chatId}: ${f.err.message}`).join('; ')
    throw new Error(`Entrega parcial (${recipients.length - new Set(fallidos.map((f) => f.chatId)).size}/${recipients.length} grupos): ${detalle}`)
  }
  global.cineLastSent = { titulo: itemLabel(item), at: Date.now(), sizeBytes: dl.sizeBytes, server: dl.server }
  console.log(`[cine-notify] 🚀 Enviado: ${itemLabel(item)} (${formatBytes(dl.sizeBytes)}, ${dl.server}, grupos: ${recipients.length})`)
}

// ─── Cola y chequeo ─────────────────────────────────────────────────────────

function queueKey(queueItem) {
  return queueItem.manual ? `${queueItem.chatId}:${queueItem.item.id}` : queueItem.item.id
}
function removeQueueItem(queueItem) {
  const idx = global.cineQueue.indexOf(queueItem)
  if (idx !== -1) global.cineQueue.splice(idx, 1)
  global.cineQueuedIds.delete(queueKey(queueItem))
}

async function procesarCola() {
  if (global.cineQueueRunning || !global.cineQueue.length) return
  global.cineQueueRunning = true
  try {
    while (global.cineQueue.length) {
      // Ceder turno a estrenos de shuu si está enviando.
      while (global.shuuQueueRunning || global.shuuAllSending) await sleep(15_000)
      const queueItem = global.cineQueue[0]
      const { item } = queueItem
      const recipients = queueItem.manual ? (queueItem.recipients ?? [queueItem.chatId]) : getRecipientChatIds()
      if (!recipients.length) { removeQueueItem(queueItem); continue }
      queueItem.chatId = recipients[0]
      global.cineCurrentJob = { titulo: itemLabel(item), recipientsCount: recipients.length, startedAt: Date.now() }
      try {
        if (!socketVivo()) throw new Error('Connection Closed')
        await enviarItem(recipients, item, queueItem)
        removeQueueItem(queueItem)
        global.cineLastError = null
        if (!queueItem.manual) {
          const seenKey = getCentralChatId() || queueItem.chatId
          const { seen, ids } = seenDelCentral(seenKey)
          if (!ids.includes(item.id)) ids.push(item.id)
          seen[seenKey] = ids.slice(-MAX_SEEN)
          saveSeen(seen)
        }
      } catch (err) {
        global.cineLastError = { message: err.message, at: Date.now() }
        removeQueueItem(queueItem)
        // Sin avanzar visto: reintento en el próximo sondeo tras el TTL.
        if (!queueItem.manual) registrarFallo(item.id)
        console.warn(`[cine-notify] Falló ${itemLabel(item)}: ${err.message}`)
        try {
          await enviarConReintento(recipients[0], {
            text: `❌ Error enviando *${itemLabel(item)}* [${SOURCE_LABEL}]:\n${err.message}`,
          })
        } catch (_) {}
      }
      global.cineCurrentJob = null
      if (global.cineQueue.length) await sleep(QUEUE_DELAY_MS)
    }
  } finally {
    global.cineCurrentJob = null
    global.cineQueueRunning = false
  }
}

async function checkNuevos({ throwOnError = false } = {}) {
  const centralChatId = getCentralChatId()
  if (!centralChatId) return { skipped: true, queued: 0, noCentral: true }
  if (global.cineChecking) return { skipped: true, queued: 0 }
  global.cineChecking = true
  try {
    let lista = []
    try {
      lista = await cinecalidad.fetchLatest()
      global.cineLastCheckAt = Date.now()
      global.cineLastError = null
      global.cineFailStreak = 0
      console.log(`[cine-notify] Revisión OK: ${lista.length} en portada (central: ${centralChatId})`)
    } catch (err) {
      global.cineLastCheckAt = Date.now()
      global.cineLastError = { message: err.message, at: Date.now() }
      global.cineFailStreak = (global.cineFailStreak || 0) + 1
      console.warn(`[cine-notify] Chequeo falló (${global.cineFailStreak} seguidos): ${err.message}`)
      if (global.cineFailStreak === 5 && socketVivo()) {
        try { await socketVivo().sendMessage(OWNER_JID, { text: `⚠️ cine-notify lleva 5 revisiones fallando seguidas.\n> ${err.message}` }) } catch (_) {}
      }
      if (throwOnError) throw err
      return { skipped: false, queued: 0 }
    }
    if (!lista.length) return { skipped: false, queued: 0 }

    const { seen, ids } = seenDelCentral(centralChatId)
    if (!Array.isArray(seen[centralChatId]) && !ids.length) {
      seen[centralChatId] = lista.map((i) => i.id).slice(-MAX_SEEN)
      saveSeen(seen)
      return { skipped: false, queued: 0 }
    }
    const seenSet = new Set(ids)
    const nuevos = lista
      .filter((i) => !seenSet.has(i.id) && !global.cineQueuedIds.has(i.id) && !falloReciente(i.id))
      .reverse()
    if (!nuevos.length) return { skipped: false, queued: 0 }

    if (nuevos.length > 1) {
      try {
        await enviarConReintento(centralChatId, {
          text: `📋 *${nuevos.length} novedades detectadas*\n\n`
            + nuevos.map((i, n) => `${n + 1}. *${itemLabel(i)}* [${SOURCE_LABEL}]`).join('\n')
            + '\n\n⏳ _Se descargarán una sola vez desde el grupo central..._',
        })
      } catch (_) {}
    }
    for (const item of nuevos) {
      global.cineQueue.push({ chatId: centralChatId, item })
      global.cineQueuedIds.add(item.id)
    }
    procesarCola().catch(() => {})
    return { skipped: false, queued: nuevos.length }
  } finally {
    global.cineChecking = false
  }
}

// ─── Programador y restauración ─────────────────────────────────────────────

function iniciarSondeoCentral(conn) {
  if (conn) global.cineConn = conn
  if (!getCentralChatId()) return
  if (global.cineCentralTimer) return
  const tick = () => {
    if (socketVivo()) checkNuevos().catch(() => {})
    global.cineCentralTimer = setTimeout(tick, CHECK_INTERVAL_MIN * 60 * 1000)
    global.cineCentralTimer.unref?.()
  }
  global.cineCentralTimer = setTimeout(tick, CHECK_INTERVAL_MIN * 60 * 1000)
  global.cineCentralTimer.unref?.()
}

function detenerSondeoCentral() {
  if (global.cineCentralTimer) clearTimeout(global.cineCentralTimer)
  global.cineCentralTimer = null
}

function iniciarNotificador(chatId, conn) {
  if (conn) global.cineConn = conn
  const state = loadState()
  const startedAt = state[chatId]?.startedAt || Date.now()
  state[chatId] = { startedAt }
  saveState(state)
  global.cineActiveChats.set(chatId, { startedAt })
  iniciarSondeoCentral(conn)
}

function detenerNotificador(chatId) {
  global.cineActiveChats.delete(chatId)
  const state = loadState()
  delete state[chatId]
  saveState(state)
  for (const queueItem of [...global.cineQueue]) {
    if (queueItem.manual && queueItem.chatId === chatId) removeQueueItem(queueItem)
    else if (Array.isArray(queueItem.recipients)) {
      queueItem.recipients = queueItem.recipients.filter((id) => id !== chatId)
    }
  }
  if (!getCentralChatId(state)) detenerSondeoCentral()
}

function restaurarNotificadores(conn) {
  if (!conn) return
  const state = loadState()
  for (const chatId of getRecipientChatIds(state)) {
    if (!global.cineActiveChats.has(chatId)) {
      global.cineActiveChats.set(chatId, { startedAt: state[chatId]?.startedAt || Date.now() })
    }
  }
  iniciarSondeoCentral(conn)
}

if (!IS_TEST_RUN) {
  if (global.cineWatchdog) clearInterval(global.cineWatchdog)
  global.cineWatchdog = setInterval(() => restaurarNotificadores(global.cineConn), 2 * 60 * 1000)
  global.cineWatchdog.unref?.()
}

// ─── Handler de comandos (owner) ────────────────────────────────────────────

function parseGroupTargetId(rawToken) {
  const cleaned = String(rawToken || '').trim().replace(/^[`'"<>]+|[`'"<>.,;]+$/g, '')
  if (!cleaned) return null
  if (/^[0-9]+(?:-[0-9]+)?@g\.us$/i.test(cleaned)) return cleaned.toLowerCase()
  if (/^[0-9]{8,}-[0-9]{6,}$/.test(cleaned)) return `${cleaned}@g.us`
  if (/^[0-9]{12,}$/.test(cleaned)) return `${cleaned}@g.us`
  return null
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
  if (conn) global.cineConn = conn

  if (command === 'cinestart') {
    const rawArg = String(text || '').trim()
    const targetGroupId = rawArg ? parseGroupTargetId(rawArg) : null
    if (rawArg && !targetGroupId) {
      return m.reply(`❌ ID de grupo no válido: \`${rawArg}\`\nUsa un ID terminado en \`@g.us\`.`)
    }
    const targetChat = targetGroupId || m.chat
    if (!targetChat.endsWith('@g.us')) {
      return m.reply(`⚠️ Usa *${usedPrefix}cinestart* en un grupo o con el JID del grupo.\nEl primer grupo activado es el central.`)
    }
    iniciarNotificador(targetChat, conn)
    const centralChatId = getCentralChatId()
    const esCentral = targetChat === centralChatId
    let baseLine = ''
    if (centralChatId && !loadSeen()[centralChatId]) {
      try {
        const lista = await cinecalidad.fetchLatest()
        const { seen, ids } = seenDelCentral(centralChatId)
        const seenSet = new Set(ids)
        for (const item of lista) {
          if (!seenSet.has(item.id)) { ids.push(item.id); seenSet.add(item.id) }
        }
        seen[centralChatId] = ids.slice(-MAX_SEEN)
        saveSeen(seen)
        baseLine = `\n📋 *${lista.length}* novedades de CineCalidad registradas como base.\n> Solo las nuevas se enviarán.`
      } catch (err) {
        baseLine = `\n⚠️ Chequeo inicial falló: ${err.message}`
      }
    }
    const responseChatId = targetGroupId ? (centralChatId || m.chat) : m.chat
    await conn.sendMessage(responseChatId, {
      text: `✅ *Notificador CineCalidad activado*\n\n┃ ⏱️ Intervalo: *${CHECK_INTERVAL_MIN} min*\n┃ 🎬 Películas y series en latino\n┃ ${esCentral ? '🎯 *Este grupo es el central: aquí se publica primero cada novedad.*' : '📨 Ese grupo recibirá reenviado lo que se publique en el central.'}${baseLine}\n\n_Usa ${usedPrefix}cinestop para detener._`,
    }, responseChatId === m.chat ? { quoted: m } : {})
    return
  }

  if (command === 'cinestop') {
    const rawArg = String(text || '').trim()
    const targetGroupId = rawArg ? parseGroupTargetId(rawArg) : null
    if (rawArg && !targetGroupId) return m.reply(`❌ ID de grupo no válido: \`${rawArg}\``)
    const targetChat = targetGroupId || m.chat
    if (!getRecipientChatIds().includes(targetChat)) {
      return m.reply(`ℹ️ El notificador no estaba activo en ${targetChat === m.chat ? 'este grupo' : `\`${targetChat}\``}.`)
    }
    const eraCentral = targetChat === getCentralChatId()
    detenerNotificador(targetChat)
    const nuevoCentral = getCentralChatId()
    const responseChatId = targetGroupId ? (nuevoCentral || m.chat) : m.chat
    await conn.sendMessage(responseChatId, {
      text: `🛑 *Notificador CineCalidad detenido en ${targetChat === responseChatId ? 'este grupo' : `\`${targetChat}\``}.*${eraCentral && nuevoCentral ? `\n🎯 El grupo central ahora es \`${nuevoCentral}\`.` : eraCentral ? '\n🎯 Ya no queda ningún grupo central activo.' : ''}`,
    }, responseChatId === m.chat ? { quoted: m } : {})
    return
  }

  if (command === 'cinestatus') {
    const recipients = getRecipientChatIds()
    const centralChatId = recipients[0] || null
    const active = recipients.includes(m.chat)
    const vistos = centralChatId ? seenDelCentral(centralChatId).ids.length : 0
    const job = global.cineCurrentJob
    const lines = [
      '📡 *Estado CineCalidad*',
      '',
      active
        ? `✅ *Activo* — cada ${CHECK_INTERVAL_MIN} min${m.chat === centralChatId ? ' · 🎯 *este grupo es el central*' : ' · 📨 recibe reenviado del central'}`
        : '🔴 *Inactivo en este grupo*',
      centralChatId ? `🎯 Central: \`${centralChatId}\`` : '🎯 Central: *ninguno*',
      `👥 Grupos activados: *${recipients.length}*`,
      `📋 Cola: *${global.cineQueue.length}* pendiente(s)`,
      `🔵 Procesando: *${global.cineQueueRunning ? 'Sí' : 'No'}*${job ? ` (${job.titulo})` : ''}`,
      `👁️ Vistos (central): *${vistos}*`,
      global.cineLastCheckAt ? `🕒 Último chequeo: *${formatClock(global.cineLastCheckAt)}*` : null,
      global.cineLastSent ? `🚀 Último envío: *${global.cineLastSent.titulo}* (${formatBytes(global.cineLastSent.sizeBytes)}, ${global.cineLastSent.server})` : null,
      global.cineLastError ? `⚠️ Último error: _${global.cineLastError.message.slice(0, 180)}_` : null,
    ].filter((line) => line !== null)
    return m.reply(lines.join('\n'))
  }

  if (command === 'cinequeue') {
    if (!global.cineQueue.length) return m.reply('✅ Cola vacía.')
    const lines = global.cineQueue.map((queueItem, idx) =>
      `${idx + 1}. *${itemLabel(queueItem.item)}*${queueItem.manual ? ' (manual)' : ''}`)
    return m.reply(`📋 *Cola (${global.cineQueue.length}):*\n\n${lines.join('\n')}`)
  }

  if (command === 'cineflush') {
    // Descartar de verdad: vacía la cola y marca vistos para que el
    // próximo sondeo no los vuelva a detectar.
    const removed = global.cineQueue.filter((q) => !q.manual || q.chatId === m.chat)
    const centralChatId = getCentralChatId()
    if (centralChatId && removed.length) {
      const { seen, ids } = seenDelCentral(centralChatId)
      for (const queueItem of removed) {
        if (!ids.includes(queueItem.item.id)) ids.push(queueItem.item.id)
      }
      seen[centralChatId] = ids.slice(-MAX_SEEN)
      saveSeen(seen)
    }
    for (const queueItem of removed) removeQueueItem(queueItem)
    return m.reply(`🗑️ *${removed.length}* novedad(es) descartada(s) y marcada(s) vista(s).`)
  }

  if (command === 'cineexample') {
    const raw = String(text || '').trim()
    let lista
    try {
      lista = await cinecalidad.fetchLatest()
    } catch (err) {
      return m.reply(`❌ Error: ${err.message}`)
    }
    if (!lista.length) return m.reply('❌ Sin novedades disponibles.')
    if (!raw) {
      const top = lista.slice(0, 10)
      return m.reply(
        `📋 *${top.length} novedades más recientes (CineCalidad):*\n\n`
        + top.map((i, n) => `${n + 1}. *${itemLabel(i)}*${i.calidad ? ` · ${i.calidad}` : ''}`).join('\n')
        + `\n\n👉 Para enviar una, usa *${usedPrefix}cineexample <número>*`,
      )
    }
    const num = Number.parseInt(raw, 10)
    if (!Number.isInteger(num) || num < 1 || num > Math.min(10, lista.length)) {
      return m.reply(`❌ Usa un número del *1* al *${Math.min(10, lista.length)}*.`)
    }
    const item = lista[num - 1]
    const key = `${m.chat}:${item.id}`
    if (global.cineQueuedIds.has(key)) return m.reply(`⏳ *${itemLabel(item)}* ya está en cola.`)
    const recipients = m.chat === getCentralChatId() ? getRecipientChatIds() : [m.chat]
    global.cineQueue.push({ chatId: m.chat, item, manual: true, recipients })
    global.cineQueuedIds.add(key)
    await m.reply(`📤 Enviando *${itemLabel(item)}*...`)
    procesarCola().catch((e) => console.error(`[cine-notify] Error en cineexample: ${e.message}`))
    return
  }
}

handler.command = /^(cinestart|cinestop|cinestatus|cineexample|cinequeue|cineflush)$/i
handler.tags = ['anime', 'notificaciones']
handler.help = [
  'cinestart [JID grupo]',
  'cinestop [JID grupo]',
  'cinestatus',
  'cineexample [N]',
  'cinequeue',
  'cineflush',
]
handler.owner = true
handler.before = async (_m, { conn }) => {
  if (conn) global.cineConn = conn
  restaurarNotificadores(conn)
}

if (global.conn) {
  global.cineConn = global.conn
  restaurarNotificadores(global.conn)
}

export default handler
