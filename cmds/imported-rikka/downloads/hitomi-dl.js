// hitomi-dl.js — Descarga galerías de hitomi.la (doujinshi / manga / CG)
// como ZIP con las imágenes en webp, igual que el botón Download del sitio.
// También lista páginas del índice y galerías por autor o grupo, por enlace
// o por nombre (`/hitomi 18master`).
//
// Cómo funciona (verificado 2026-12-09 contra el sitio real):
//  - Galería:  https://ltn.gold-usergeneratedcontent.net/galleries/<id>.js
//    devuelve `var galleryinfo = {...}` con files[{name, hash, width, height}].
//  - Imágenes: el sitio construye la URL con common.js + gg.js:
//      g   = parseInt(último char del hash + 2 anteriores, 16)
//      sub = 'w' + (1 + gg.m(g))            // gg.m = 0/1 según el switch de gg.js
//      url = https://<sub>.gold-usergeneratedcontent.net/1796868001/<g>/<hash>.webp
//    gg.js se baja fresco (con caché en memoria + disco) y se parsea con
//    regex, sin ejecutar JS remoto. Verificado: la URL da 200 con webp real.
//  - Índice: https://ltn.gold-usergeneratedcontent.net/n/index-<lang>.nozomi
//    con Range: 25 IDs por página, uint32 big-endian, el más nuevo primero.
//    (ltn.hitomi.la ya no resuelve DNS; el host nuevo es
//    ltn.gold-usergeneratedcontent.net.)
//  - Respaldo si el host bloquea: Firecrawl (igual que hentai-dl, clave solo
//    en el host en tmp/firecrawl-api-key.txt, nunca en el repo).
//  - El ZIP se escribe a mano (solo store, sin compresión: el webp ya viene
//    comprimido) para no depender de ninguna librería ni del binario `zip`.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { downloadKey, hasDownload, startDownload } from '../../../src/rikka-support/funcion/download-registry.js'

const BASE = 'https://hitomi.la'
const LTN = 'https://ltn.gold-usergeneratedcontent.net'
const GG_URL = `${LTN}/gg.js`
const SERVICE = 'hitomi'

const FALLBACK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'
const BASE_HEADERS = { 'Accept-Language': 'es-419,es;q=0.9,en-US;q=0.8,en;q=0.7' }
const FIRECRAWL_API_URL = 'https://api.firecrawl.dev/v2/scrape'
const FIRECRAWL_KEY_FILE = path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..'), 'tmp', 'firecrawl-api-key.txt')
const GG_CACHE_FILE = path.join(os.tmpdir(), 'hitomi-gg-cache.json')

const PAGE_TIMEOUT_MS = 20_000
const IMAGE_TIMEOUT_MS = 20_000
const GG_TTL_MS = 6 * 60 * 60 * 1000
const GG_DISK_TTL_MS = 24 * 60 * 60 * 1000
const PAGE_SIZE = 25
const IMAGE_CONCURRENCY = 4
const META_CONCURRENCY = 6
const IMAGE_ATTEMPTS = 2
const MAX_ZIP_BYTES = 2 * 1024 ** 3
const MIN_VALID_BYTES = 1 * 1024

let ggCache = null

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(createAbortError())
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(createAbortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function createAbortError(message = 'Operación cancelada') {
  const err = new Error(message)
  err.name = 'AbortError'
  err.code = 'ABORT_ERR'
  return err
}

function isAbortError(err) {
  return (
    err?.name === 'AbortError' ||
    err?.name === 'CanceledError' ||
    err?.code === 'ABORT_ERR' ||
    err?.code === 'ERR_CANCELED'
  )
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(2)} MB`
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`
  return `${n} B`
}

function sanitizeFilename(name, fallback = 'hitomi.zip') {
  const cleaned = String(name || '')
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)
  return cleaned || fallback
}

// ---------- Firecrawl (respaldo, igual que hentai-dl) ----------

function readFirecrawlApiKey() {
  const fromEnv = String(process.env.FIRECRAWL_API_KEY || '').trim()
  if (fromEnv) return fromEnv
  try {
    return fs.readFileSync(FIRECRAWL_KEY_FILE, 'utf-8').trim()
  } catch { return '' }
}

async function fetchViaFirecrawl(url, signal, formats = ['html']) {
  const apiKey = readFirecrawlApiKey()
  const res = await globalThis.fetch(FIRECRAWL_API_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({ url, formats, onlyMainContent: false }),
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS * 3),
  })
  const json = await res.json().catch(() => null)
  if (!res.ok || !json?.success) {
    const detail = String(json?.error || '').replace(/\s+/g, ' ').trim().slice(0, 140)
    const err = new Error(`Firecrawl HTTP ${res.status}${detail ? `: ${detail}` : ''}`)
    err.status = res.status
    throw err
  }
  const data = json?.data || {}
  const text = String(data.html || data.markdown || '')
  if (!text || text.length < 50) throw new Error('Firecrawl devolvió contenido vacío')
  return text
}

// ---------- gg.js: el switch que elige el subdominio de la imagen ----------

function parseGgJs(src) {
  const text = String(src || '')
  const bMatch = text.match(/b:\s*'([^']+)'/)
  if (!bMatch) throw new Error('gg.js sin `b:`')
  // `m` devuelve 1 solo para los case listados antes de `o = 1; break;`
  const head = text.split('o = 1; break;')[0]
  const cases = new Set([...head.matchAll(/case (\d+):/g)].map((m) => Number(m[1])))
  if (!cases.size) throw new Error('gg.js sin cases')
  return { b: bMatch[1], cases: [...cases], ts: Date.now() }
}

async function getGg(signal) {
  if (ggCache && Date.now() - ggCache.ts < GG_TTL_MS) return ggCache
  try {
    const disk = JSON.parse(await fsp.readFile(GG_CACHE_FILE, 'utf-8'))
    if (disk?.b && Array.isArray(disk?.cases) && disk.cases.length && Date.now() - (disk.ts || 0) < GG_DISK_TTL_MS) {
      ggCache = { b: disk.b, cases: new Set(disk.cases), ts: disk.ts }
      return ggCache
    }
  } catch { }
  const res = await globalThis.fetch(GG_URL, {
    headers: { 'User-Agent': FALLBACK_UA, ...BASE_HEADERS, Referer: `${BASE}/` },
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`gg.js HTTP ${res.status}`)
  const parsed = parseGgJs(await res.text())
  ggCache = { b: parsed.b, cases: new Set(parsed.cases), ts: parsed.ts }
  await fsp.writeFile(GG_CACHE_FILE, JSON.stringify(parsed)).catch(() => {})
  return ggCache
}

// g = parseInt(último char + 2 anteriores del hash, 16); s es ese mismo
// número en decimal. Fórmula de common.js (url_from_hash + url_from_url).
function buildImageUrl(hash, gg) {
  const g = parseInt(hash.slice(-1) + hash.slice(-3, -1), 16)
  const sub = `w${1 + (gg.cases.has(g) ? 1 : 0)}`
  return `https://${sub}.gold-usergeneratedcontent.net/${gg.b}${g}/${hash}.webp`
}

// ---------- galleryinfo ----------

function extractGalleryInfo(text) {
  const raw = String(text || '')
  const idx = raw.indexOf('var galleryinfo = ')
  if (idx === -1) return null
  const start = raw.indexOf('{', idx)
  if (start === -1) return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try {
          return JSON.parse(raw.slice(start, i + 1))
        } catch { return null }
      }
    }
  }
  return null
}

function unescapeFirecrawlMarkdown(text) {
  return String(text || '')
    .replace(/\\_/g, '_')
    .replace(/\\"/g, '"')
    .replace(/\\\//g, '/')
}

async function fetchGalleryInfo(id, signal) {
  const url = `${LTN}/galleries/${id}.js`
  let lastError = null
  try {
    const res = await globalThis.fetch(url, {
      headers: { 'User-Agent': FALLBACK_UA, ...BASE_HEADERS, Referer: `${BASE}/` },
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    })
    if (res.status === 404) {
      const err = new Error('Galería no encontrada (404)')
      err.status = 404
      throw err
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const info = extractGalleryInfo(await res.text())
    if (info?.files?.length) return info
    throw new Error('galleryinfo sin archivos')
  } catch (err) {
    if (signal?.aborted) throw createAbortError()
    if (err?.status === 404) throw err
    lastError = err
  }
  // Respaldo: Firecrawl lee el .js desde su infraestructura.
  for (const formats of [['html'], ['markdown']]) {
    try {
      const text = await fetchViaFirecrawl(url, signal, formats)
      const info = extractGalleryInfo(formats[0] === 'markdown' ? unescapeFirecrawlMarkdown(text) : text)
      if (info?.files?.length) return info
    } catch (err) {
      if (signal?.aborted) throw createAbortError()
      lastError = err
    }
  }
  throw lastError || new Error('No se pudo obtener la galería')
}

// ---------- índice nozomi ----------

// `file` es la ruta nozomi sin `.nozomi`: `index-spanish` o
// `artist/meguro%20linu-all` (misma forma para group/series/type/tag).
async function fetchNozomiIds(file, page, signal) {
  const start = (page - 1) * PAGE_SIZE * 4
  const end = start + PAGE_SIZE * 4 - 1
  const url = `${LTN}/n/${file}.nozomi`
  const res = await globalThis.fetch(url, {
    headers: { 'User-Agent': FALLBACK_UA, ...BASE_HEADERS, Referer: `${BASE}/`, Range: `bytes=${start}-${end}` },
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
  })
  if (res.status === 404) {
    const err = new Error(`Índice no encontrado (${file})`)
    err.status = 404
    throw err
  }
  if (res.status === 416) return [] // página fuera de rango: existe, sin más galerías
  if (res.status !== 200 && res.status !== 206) throw new Error(`nozomi HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  const ids = []
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  for (let i = 0; i + 4 <= buf.length; i += 4) ids.push(view.getUint32(i, false))
  return ids
}

async function fetchIdsViaFirecrawl(pageUrl, signal) {
  const text = await fetchViaFirecrawl(pageUrl, signal, ['markdown'])
  const ids = []
  const seen = new Set()
  for (const m of text.matchAll(/hitomi\.la\/[^/\s"']+-(\d+)\.html/g)) {
    const id = Number(m[1])
    if (Number.isFinite(id) && id > 0 && !seen.has(id)) {
      seen.add(id)
      ids.push(id)
    }
  }
  return ids.slice(0, PAGE_SIZE)
}

// Títulos de una lista de IDs, en paralelo con límite.
async function fetchItemsForIds(ids, signal) {
  if (!ids.length) return []
  const items = new Array(ids.length).fill(null)
  let next = 0
  const workers = Array.from({ length: Math.min(META_CONCURRENCY, ids.length) }, async () => {
    while (next < ids.length) {
      if (signal?.aborted) throw createAbortError()
      const i = next++
      const id = ids[i]
      try {
        const info = await fetchGalleryInfo(id, signal)
        items[i] = { id, title: info.title || `Galería ${id}`, type: info.type || '' }
      } catch {
        items[i] = { id, title: `Galería ${id}`, type: '' }
      }
    }
  })
  await Promise.all(workers)
  return items.filter(Boolean)
}

async function fetchNozomiPage(file, pageUrl, page, signal) {
  let ids = []
  try {
    ids = await fetchNozomiIds(file, page, signal)
  } catch (err) {
    if (signal?.aborted) throw createAbortError()
    console.warn(`[HITOMI] nozomi falló (${err.message}), probando Firecrawl...`)
    ids = await fetchIdsViaFirecrawl(pageUrl, signal)
  }
  return fetchItemsForIds(ids, signal)
}

// Resuelve un nombre de autor o grupo sin enlace: prueba
// `artist/<slug>-all` y luego `group/<slug>-all` en nozomi.
// Devuelve { type, file, ids } o { type: null, file: null, ids: [] }
// si no existe como ninguno de los dos.
async function resolveAuthorNameIds(slug, page, signal) {
  for (const type of ['artist', 'group']) {
    const file = `${type}/${slug}-all`
    try {
      const ids = await fetchNozomiIds(file, page, signal)
      return { type, file, ids }
    } catch (err) {
      if (signal?.aborted) throw createAbortError()
      if (err.status === 404) continue // no es este tipo: probar el siguiente
      throw err
    }
  }
  return { type: null, file: null, ids: [] }
}

// ---------- descarga de imágenes ----------

async function downloadImage(url, destPath, signal) {
  let lastError = null
  for (let attempt = 0; attempt < IMAGE_ATTEMPTS; attempt++) {
    try {
      const res = await globalThis.fetch(url, {
        headers: {
          'User-Agent': FALLBACK_UA,
          Referer: `${BASE}/`,
          Accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
        },
        signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
      })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const ct = String(res.headers.get('content-type') || '')
      if (!/image\//i.test(ct)) throw new Error(`Content-Type inesperado: ${ct}`)
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length < MIN_VALID_BYTES) throw new Error(`Imagen incompleta (${buf.length} B)`)
      await fsp.writeFile(destPath, buf)
      return buf.length
    } catch (err) {
      if (signal?.aborted) throw createAbortError()
      lastError = err
      await fsp.rm(destPath, { force: true }).catch(() => {})
      if (attempt + 1 < IMAGE_ATTEMPTS) await sleep(600, signal)
    }
  }
  throw lastError || new Error('Descarga falló')
}

// ---------- ZIP store-only (sin compresión) ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1)
    table[n] = c >>> 0
  }
  return table
})()

async function crc32OfFile(filePath) {
  const fh = await fsp.open(filePath, 'r')
  try {
    let crc = 0xFFFFFFFF
    const buf = Buffer.alloc(64 * 1024)
    let read
    while ((read = (await fh.read(buf, 0, buf.length, null)).bytesRead) > 0) {
      for (let i = 0; i < read; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xFF] ^ (crc >>> 8)
    }
    return (crc ^ 0xFFFFFFFF) >>> 0
  } finally {
    await fh.close()
  }
}

async function buildZipStoreOnly(zipPath, entries) {
  // entries: [{ name, path, size, crc }]
  const out = await fsp.open(zipPath, 'w')
  const central = []
  try {
    let offset = 0
    for (const entry of entries) {
      const nameBuf = Buffer.from(entry.name, 'utf8')
      const local = Buffer.alloc(30)
      local.writeUInt32LE(0x04034b50, 0)
      local.writeUInt16LE(20, 4) // versión
      local.writeUInt16LE(0x0800, 6) // flag UTF-8
      local.writeUInt16LE(0, 8) // método store
      local.writeUInt16LE(0, 10) // hora
      local.writeUInt16LE(0, 12) // fecha
      local.writeUInt32LE(entry.crc, 14)
      local.writeUInt32LE(entry.size, 18)
      local.writeUInt32LE(entry.size, 22)
      local.writeUInt16LE(nameBuf.length, 26)
      local.writeUInt16LE(0, 28)
      await out.write(local, 0, local.length, offset)
      offset += local.length
      await out.write(nameBuf, 0, nameBuf.length, offset)
      offset += nameBuf.length
      const src = await fsp.open(entry.path, 'r')
      try {
        const buf = Buffer.alloc(64 * 1024)
        let read
        let pos = 0
        while ((read = (await src.read(buf, 0, buf.length, pos)).bytesRead) > 0) {
          await out.write(buf, 0, read, offset)
          offset += read
          pos += read
        }
      } finally {
        await src.close()
      }
      central.push({ ...entry, nameBuf, localOffset: offset - (30 + nameBuf.length + entry.size) })
    }
    const centralStart = offset
    for (const entry of central) {
      const header = Buffer.alloc(46)
      header.writeUInt32LE(0x02014b50, 0)
      header.writeUInt16LE(20, 4) // versión hecha por
      header.writeUInt16LE(20, 6) // versión necesaria
      header.writeUInt16LE(0x0800, 8)
      header.writeUInt16LE(0, 10)
      header.writeUInt16LE(0, 12)
      header.writeUInt16LE(0, 14)
      header.writeUInt32LE(entry.crc, 16)
      header.writeUInt32LE(entry.size, 20)
      header.writeUInt32LE(entry.size, 24)
      header.writeUInt16LE(entry.nameBuf.length, 28)
      header.writeUInt16LE(0, 30) // extra
      header.writeUInt16LE(0, 32) // comentario
      header.writeUInt16LE(0, 34) // disco
      header.writeUInt16LE(0, 36) // attrs internos
      header.writeUInt32LE(0, 38) // attrs externos
      header.writeUInt32LE(entry.localOffset, 42)
      await out.write(header, 0, header.length, offset)
      offset += header.length
      await out.write(entry.nameBuf, 0, entry.nameBuf.length, offset)
      offset += entry.nameBuf.length
    }
    const centralSize = offset - centralStart
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(0, 4)
    end.writeUInt16LE(0, 6)
    end.writeUInt16LE(central.length, 8)
    end.writeUInt16LE(central.length, 10)
    end.writeUInt32LE(centralSize, 12)
    end.writeUInt32LE(centralStart, 16)
    end.writeUInt16LE(0, 20)
    await out.write(end, 0, end.length, offset)
  } finally {
    await out.close()
  }
}

// ---------- helpers de chat ----------

function createReactionController(conn, m) {
  let lastEmoji = null
  return async function react(emoji) {
    if (!conn?.sendMessage || !m?.key) return
    const next = String(emoji || '')
    if (next === lastEmoji) return
    lastEmoji = next
    try {
      await conn.sendMessage(m.chat, { react: { text: next, key: m.key } })
    } catch { }
  }
}

function parseHitomiInput(rawText) {
  const text = String(rawText || '').trim()
  if (!text) return null
  const indexMatch = text.match(/hitomi\.la\/index-([a-z]+)(?:\.html)?(?:\?page=(\d+))?/i)
  if (indexMatch) {
    return { kind: 'index', lang: indexMatch[1].toLowerCase(), page: Math.max(1, Number(indexMatch[2]) || 1) }
  }
  // Autor o grupo por enlace: /artist/<nombre>-<idioma>.html o
  // /group/<nombre>-<idioma>.html — el slug va tal cual al nozomi
  // (`artist/meguro%20linu-all.nozomi`). El nombre para mostrar sale del
  // slug sin el `-<idioma>` final.
  const artistMatch = text.match(/hitomi\.la\/(artist|group)\/([^/?#\s]+?)(?:\.html)?(?:\?page=(\d+))?\s*$/i)
  if (artistMatch) {
    const slug = artistMatch[2]
    const dash = slug.lastIndexOf('-')
    const name = dash > 0 ? slug.slice(0, dash) : slug
    let display = name
    try { display = decodeURIComponent(name) } catch { }
    return {
      kind: 'artist',
      type: artistMatch[1].toLowerCase(),
      file: `${artistMatch[1].toLowerCase()}/${slug}`,
      pageUrl: `${BASE}/${artistMatch[1].toLowerCase()}/${slug}.html`,
      name: display,
      page: Math.max(1, Number(artistMatch[3]) || 1),
    }
  }
  const galleryMatch = text.match(/hitomi\.la\/(?:galleries\/|reader\/|[^/\s]+\/[^/\s]*-)(\d+)(?:\.html)?/i)
  if (galleryMatch) return { kind: 'gallery', id: Number(galleryMatch[1]) }
  if (/^\d+$/.test(text)) return { kind: 'gallery', id: Number(text) }
  // Nombre de autor o grupo sin enlace: `/hitomi 18master`,
  // `/hitomi meguro linu`, con página opcional al final (`/hitomi 18master 2`).
  // Sin `/` ni `:` para no tragar enlaces de otros dominios.
  if (!/[/:]/.test(text) && /^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(text)) {
    const parts = text.match(/^(.*?)(?:\s+(\d+))?$/)
    const rawName = (parts[1] || '').trim()
    if (rawName.length >= 2) {
      const slug = encodeURIComponent(rawName.toLowerCase().replace(/\s+/g, ' '))
      return { kind: 'authorName', name: rawName, slug, page: Math.max(1, Number(parts[2]) || 1) }
    }
  }
  return { kind: 'unknown', query: text }
}

function galleryDisplayName(info) {
  const artists = (info.artists || []).map((a) => a.artist).filter(Boolean)
  const title = info.title || `Galería ${info.id}`
  return { title, artists: artists.join(', ') || 'N/A' }
}

async function runGalleryDownload(m, conn, id, react) {
  const userKey = downloadKey(m)
  if (hasDownload(userKey, SERVICE)) {
    await react('⚠️')
    return conn.sendMessage(
      m.chat,
      { text: '⚠️ Ya tienes una descarga de Hitomi en curso. Usa *.cancelar* para detenerla.' },
      { quoted: m },
    )
  }

  const controller = new AbortController()
  const release = startDownload(userKey, SERVICE, controller, { label: `Hitomi · ${id}` })
  const signal = controller.signal
  let tmpDir = null
  let zipPath = null

  try {
    await react('⏳')
    const info = await fetchGalleryInfo(id, signal)
    const files = (info.files || []).filter((f) => f?.hash && f?.name)
    if (!files.length) {
      await react('❌')
      return conn.sendMessage(m.chat, { text: `❌ La galería *${id}* no trae imágenes descargables.` }, { quoted: m })
    }
    const { title, artists } = galleryDisplayName(info)
    const gg = await getGg(signal)
    const urls = files.map((f) => buildImageUrl(f.hash, gg))

    const workDir = path.join(os.tmpdir(), `hitomi_${id}_${Date.now()}_${randomBytes(3).toString('hex')}`)
    tmpDir = workDir
    await fsp.mkdir(workDir, { recursive: true })

    const statusSent = await conn.sendMessage(m.chat, {
      text: `⏳ *${title}*\n📄 ${files.length} páginas · Descargando 0/${files.length}...`,
    }, { quoted: m })
    const statusKey = statusSent?.key
    let done = 0
    let failed = 0
    let lastEdit = 0

    const editStatus = async (force = false) => {
      const now = Date.now()
      if (!force && now - lastEdit < 5000) return
      lastEdit = now
      if (!statusKey) return
      try {
        await conn.sendMessage(m.chat, {
          text: `⏳ *${title}*\n📄 ${files.length} páginas · Descargando ${done}/${files.length}${failed ? ` · ❌ ${failed}` : ''}...`,
          edit: statusKey,
        })
      } catch { }
    }

    const entries = new Array(files.length).fill(null)
    let next = 0
    const workers = Array.from({ length: Math.min(IMAGE_CONCURRENCY, files.length) }, async () => {
      while (next < files.length) {
        if (signal.aborted) throw createAbortError()
        const i = next++
        const file = files[i]
        const zipName = String(file.name).replace(/\.[^.]*$/, '.webp')
        const dest = path.join(workDir, `${String(i + 1).padStart(3, '0')}_${zipName}`)
        try {
          const size = await downloadImage(urls[i], dest, signal)
          const crc = await crc32OfFile(dest)
          entries[i] = { name: zipName, path: dest, size, crc }
          done++
        } catch (err) {
          if (signal.aborted) throw createAbortError()
          console.warn(`[HITOMI] pág. ${i + 1} de ${id} falló: ${err.message}`)
          failed++
        }
        await editStatus()
      }
    })
    await Promise.all(workers)
    await editStatus(true)

    const okEntries = entries.filter(Boolean)
    if (!okEntries.length) {
      await react('❌')
      return conn.sendMessage(m.chat, {
        text: `❌ No se pudo descargar ninguna página de *${title}*.\n🔗 ${BASE}/galleries/${id}.html`,
      }, { quoted: m })
    }
    if (failed > 0 && failed > files.length * 0.1) {
      await react('❌')
      return conn.sendMessage(m.chat, {
        text: `❌ Demasiadas páginas fallaron (${failed}/${files.length}) en *${title}*. No se envió el ZIP.`,
      }, { quoted: m })
    }

    const totalBytes = okEntries.reduce((acc, e) => acc + e.size, 0)
    if (totalBytes > MAX_ZIP_BYTES) {
      await react('❌')
      return conn.sendMessage(m.chat, {
        text: `❌ La galería pesa ${formatBytes(totalBytes)} y supera el límite de 2 GB.`,
      }, { quoted: m })
    }

    await react('📦')
    const zipName = sanitizeFilename(`${title} [hitomi-${id}].zip`)
    zipPath = path.join(os.tmpdir(), `hitomi_${Date.now()}_${randomBytes(3).toString('hex')}_${zipName}`)
    await buildZipStoreOnly(zipPath, okEntries)
    const zipStats = await fsp.stat(zipPath)

    const caption =
      `📖 *${title}*\n` +
      `✍️ ${artists}\n` +
      `📄 ${okEntries.length}/${files.length} páginas · 💾 ${formatBytes(zipStats.size)}\n` +
      `🔗 ${BASE}/galleries/${id}.html` +
      (failed > 0 ? `\n⚠️ ${failed} página(s) no se pudieron bajar.` : '')

    const coverPath = okEntries[0]?.path
    if (coverPath) {
      try {
        const coverBuf = await fsp.readFile(coverPath)
        await conn.sendMessage(m.chat, { image: coverBuf, caption }, { quoted: m })
      } catch (err) {
        if (signal.aborted) throw createAbortError()
        console.warn(`[HITOMI] No se pudo enviar portada de ${id}: ${err.message}`)
        await conn.sendMessage(m.chat, { text: caption }, { quoted: m })
      }
    } else {
      await conn.sendMessage(m.chat, { text: caption }, { quoted: m })
    }

    await react('📤')
    await conn.sendMessage(m.chat, {
      document: { url: zipPath },
      fileName: zipName,
      mimetype: 'application/zip',
    }, { quoted: m })
    await react('✅')
  } finally {
    release()
    if (tmpDir) await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    if (zipPath) await fsp.rm(zipPath, { force: true }).catch(() => {})
  }
}

async function sendNozomiList(conn, m, react, { heading, items, pageUrl, usedPrefix, command }) {
  const lines = items.map((it, i) => `${i + 1}. *${it.title}*${it.type ? ` _(${it.type})_` : ''}\n   └ ${usedPrefix}${command} ${it.id}`)
  await conn.sendMessage(m.chat, {
    text:
      `${heading}\n\n` +
      lines.join('\n') +
      (pageUrl ? `\n\n🔗 ${pageUrl}` : '') +
      `\n\n💡 Descarga una con \`${usedPrefix}${command} <id>\`.`,
  }, { quoted: m })
  await react('✅')
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
  const react = createReactionController(conn, m)
  const replyError = async (msg) => {
    await react('❌')
    await conn.sendMessage(m.chat, { text: msg }, { quoted: m })
  }

  const parsed = parseHitomiInput(text)
  if (!parsed) {
    return m.reply(
      `📖 *Uso:* ${usedPrefix}${command} <url de galería | id | índice | autor>\n\n` +
      `*Ejemplos:*\n` +
      `• ${usedPrefix}${command} 148911\n` +
      `• ${usedPrefix}${command} ${BASE}/manga/meguro-rinu-español-148911.html\n` +
      `• ${usedPrefix}${command} ${BASE}/index-spanish.html?page=2472 _(lista esa página)_\n` +
      `• ${usedPrefix}${command} ${BASE}/artist/meguro%20linu-all.html _(galerías del autor)_\n` +
      `• ${usedPrefix}${command} 18master _(por nombre de autor o grupo, pág. 1)_\n` +
      `• ${usedPrefix}${command} 18master 2 _(pág. 2)_`,
    )
  }

  try {
    if (parsed.kind === 'gallery') {
      await runGalleryDownload(m, conn, parsed.id, react)
      return
    }
    if (parsed.kind === 'authorName') {
      await react('⏳')
      const resolved = await resolveAuthorNameIds(parsed.slug, parsed.page, null)
      if (!resolved.type) {
        return replyError(
          `❌ No encontré autor ni grupo llamado *"${parsed.name}"* en Hitomi.la.\n\n` +
          `Revisa cómo se escribe el nombre (tal como sale en la página) o pásame el enlace directo, ej:\n` +
          `• ${usedPrefix}${command} ${BASE}/artist/meguro%20linu-all.html`,
        )
      }
      const label = resolved.type === 'group' ? 'Grupo' : 'Autor'
      const pageUrl = `${BASE}/${resolved.file}.html${parsed.page > 1 ? `?page=${parsed.page}` : ''}`
      const items = await fetchItemsForIds(resolved.ids, null)
      const heading = `✍️ *Hitomi.la — ${label}: ${parsed.name} · pág. ${parsed.page}*`
      if (!items.length) {
        return replyError(`❌ No hay más galerías de *${parsed.name}* en la pág. ${parsed.page} (prueba con una página menor).`)
      }
      await sendNozomiList(conn, m, react, { heading, items, pageUrl, usedPrefix, command })
      return
    }
    if (parsed.kind === 'index' || parsed.kind === 'artist') {
      await react('⏳')
      const file = parsed.kind === 'index' ? `index-${parsed.lang}` : parsed.file
      const pageUrl = parsed.kind === 'index'
        ? `${BASE}/index-${parsed.lang}.html${parsed.page > 1 ? `?page=${parsed.page}` : ''}`
        : `${parsed.pageUrl}${parsed.page > 1 ? `?page=${parsed.page}` : ''}`
      const items = await fetchNozomiPage(file, pageUrl, parsed.page, null)
      const heading = parsed.kind === 'index'
        ? `📚 *Hitomi.la — ${parsed.lang} · pág. ${parsed.page}*`
        : `✍️ *Hitomi.la — ${parsed.type === 'group' ? 'Grupo' : 'Autor'}: ${parsed.name} · pág. ${parsed.page}*`
      if (!items.length) {
        return replyError(`❌ No se encontraron galerías en ${heading.replace(/\*/g, '')}.`)
      }
      await sendNozomiList(conn, m, react, { heading, items, pageUrl, usedPrefix, command })
      return
    }
    return replyError(
      `❌ No entendí *"${parsed.query}"*.\n\n` +
      `Pásame un enlace de galería, un ID numérico, un enlace de índice, uno de autor o el nombre del autor, ej:\n` +
      `• ${usedPrefix}${command} 148911\n` +
      `• ${usedPrefix}${command} ${BASE}/index-spanish.html?page=2472\n` +
      `• ${usedPrefix}${command} ${BASE}/artist/meguro%20linu-all.html\n` +
      `• ${usedPrefix}${command} 18master`,
    )
  } catch (err) {
    if (isAbortError(err)) {
      await react('⏹️')
      await conn.sendMessage(m.chat, { text: '⏹️ *Descarga cancelada.*' }, { quoted: m })
      return
    }
    console.error('[HITOMI]', err.message)
    await replyError(`❌ *Error:* ${err.message}`)
  }
}

handler.help = ['hitomi <url|id>', 'hitomi <url de índice>', 'hitomi <url de autor>', 'hitomi <nombre de autor>']
handler.tags = ['nsfw']
handler.command = /^(hitomi|hitomidl)$/i

export default handler
