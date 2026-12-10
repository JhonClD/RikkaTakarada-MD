// hitomi-dl.js — Descarga galerías de hitomi.la (doujinshi / manga / CG)
// como PDF: primero descarga el ZIP de Download (las páginas webp con su
// nombre, igual que el botón de Hitomi) y el PDF se hace desde ese ZIP (el
// webp se convierte a JPEG con ffmpeg porque el PDF no admite webp). Si la
// conversión falla, se manda el ZIP tal cual.
// También lista páginas del índice y galerías por autor o grupo por enlace.
// Y busca por título (`/hitomi Joshi luck 2 Job`): cada palabra se resuelve
// en el índice B-tree `galleriesindex` (clave = SHA-256 del término) y se
// intersectan, como el buscador del sitio; el primer resultado en español.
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
//  - Búsqueda por título: el índice B-tree `galleriesindex/galleries.<v>.index`
//    (+ `.data`) con la versión en `galleriesindex/version`. Clave = primeros
//    4 bytes del SHA-256 del término en minúsculas; el .data es
//    [count:int32][id:int32]×count, el más nuevo primero. Se intersectan las
//    palabras, igual que el buscador del sitio.
//  - Respaldo si el host bloquea: Firecrawl (igual que hentai-dl, clave solo
//    en el host en tmp/firecrawl-api-key.txt, nunca en el repo).
//  - El ZIP se escribe a mano (solo store, sin compresión: el webp ya viene
//    comprimido) para no depender de ninguna librería ni del binario `zip`.
import { createHash, randomBytes } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ffmpegStatic from 'ffmpeg-static'
import { downloadKey, hasDownload, startDownload } from '../../../src/rikka-support/funcion/download-registry.js'

const BASE = 'https://hitomi.la'
const LTN = 'https://ltn.gold-usergeneratedcontent.net'
const GG_URL = `${LTN}/gg.js`
const SERVICE = 'hitomi'

const FALLBACK_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36'
const BASE_HEADERS = { 'Accept-Language': 'es-419,es;q=0.9,en-US;q=0.8,en;q=0.7' }
const FIRECRAWL_API_URL = 'https://api.firecrawl.dev/v2/scrape'
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const FIRECRAWL_KEY_FILE = path.join(ROOT_DIR, 'tmp', 'firecrawl-api-key.txt')
const FUN_SEEN_FILE = path.join(ROOT_DIR, 'src', 'database', 'hitomi-fun-seen.json')
const FUN_SEEN_MAX = 500
const GG_CACHE_FILE = path.join(os.tmpdir(), 'hitomi-gg-cache.json')

const PAGE_TIMEOUT_MS = 20_000
const IMAGE_TIMEOUT_MS = 20_000
// gg.js rota: el `b` (prefijo de la URL de imagen) y los cases del switch
// cambian cada ~2 h. Con caché de 6 h/24 h las URLs salían 404 y TODAS las
// páginas fallaban (visto en vivo 2026-12-09 23:01: 0/8 en `fun`). TTL de
// 30 min (lo que recomienda el análisis del sitio) + refresco al 404.
const GG_TTL_MS = 30 * 60 * 1000
const GG_DISK_TTL_MS = 30 * 60 * 1000
const PAGE_SIZE = 25
const IMAGE_CONCURRENCY = 4
const META_CONCURRENCY = 6
const IMAGE_ATTEMPTS = 3
const MAX_ZIP_BYTES = 2 * 1024 ** 3
const FFMPEG_BIN = ffmpegStatic || process.env.FFMPEG_PATH || 'ffmpeg'
const PDF_CONCURRENCY = 3
const BTREE_B = 16
const BTREE_MAX_NODE_SIZE = 464
const SEARCH_SPANISH_SCAN_MAX = 25
const PDF_CONVERT_TIMEOUT_MS = 60_000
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
  // `m` es: var o = <init>; switch (g) { case ...: o = <set>; break; }
  // return o. El formato ROTA con cada regeneración: a veces init=0/set=1,
  // a veces init=1/set=0 (visto 2026-12-09 23:04: el parse viejo asumía
  // init=0/set=1 y con init=1/set=0 TODAS las URLs salían 404 porque el
  // subdominio quedaba al revés). Se lee el formato real, no se asume.
  const initMatch = text.match(/var o\s*=\s*([01]);/)
  const setMatch = text.match(/o\s*=\s*([01]);\s*break;/)
  if (!initMatch || !setMatch) throw new Error('gg.js sin `o`')
  const defaultValue = Number(initMatch[1])
  const caseValue = Number(setMatch[1])
  const head = text.split(`o = ${caseValue}; break;`)[0]
  const cases = new Set([...head.matchAll(/case (\d+):/g)].map((m) => Number(m[1])))
  if (!cases.size) throw new Error('gg.js sin cases')
  return { b: bMatch[1], cases: [...cases], caseValue, defaultValue, ts: Date.now() }
}

async function getGg(signal, force = false) {
  if (!force && ggCache && Date.now() - ggCache.ts < GG_TTL_MS) return ggCache
  if (!force) {
    try {
      const disk = JSON.parse(await fsp.readFile(GG_CACHE_FILE, 'utf-8'))
      if (disk?.b && Array.isArray(disk?.cases) && disk.cases.length && Date.now() - (disk.ts || 0) < GG_DISK_TTL_MS) {
        ggCache = { b: disk.b, cases: new Set(disk.cases), caseValue: disk.caseValue ?? 1, defaultValue: disk.defaultValue ?? 0, ts: disk.ts }
        return ggCache
      }
    } catch { }
  }
  const res = await globalThis.fetch(GG_URL, {
    headers: { 'User-Agent': FALLBACK_UA, ...BASE_HEADERS, Referer: `${BASE}/` },
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`gg.js HTTP ${res.status}`)
  const parsed = parseGgJs(await res.text())
  ggCache = { b: parsed.b, cases: new Set(parsed.cases), caseValue: parsed.caseValue, defaultValue: parsed.defaultValue, ts: parsed.ts }
  await fsp.writeFile(GG_CACHE_FILE, JSON.stringify(parsed)).catch(() => {})
  return ggCache
}

// g = parseInt(último char + 2 anteriores del hash, 16); s es ese mismo
// número en decimal. Fórmula de common.js (url_from_hash + url_from_url):
// m(g) = caseValue si g está en los cases, defaultValue si no; sub = w(1+m).
function buildImageUrl(hash, gg) {
  const g = parseInt(hash.slice(-1) + hash.slice(-3, -1), 16)
  const m = gg.cases.has(g) ? (gg.caseValue ?? 1) : (gg.defaultValue ?? 0)
  const sub = `w${1 + m}`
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

// ---------- búsqueda por título (índice B-tree galleriesindex) ----------
// El buscador del sitio (search.html → results.js → search.js) resuelve cada
// palabra sin `:` en el índice B-tree `galleriesindex`: la clave es los
// primeros 4 bytes del SHA-256 del término en minúsculas, y los resultados
// de cada palabra se intersectan (el más nuevo primero, ID descendente).
// Nodo (big-endian): [nKeys:int32][keyLen:int32 + key]×nKeys
// [nDatas:int32][offset:int64 + length:int32]×nDatas [subnodos:int64]×(B+1).
// El .data es [count:int32][id:int32]×count. La versión del índice cambia
// cuando se reconstruye, así que se lee fresca en cada búsqueda.
async function fetchBtreeVersion(signal) {
  const res = await globalThis.fetch(`${LTN}/galleriesindex/version`, {
    headers: { 'User-Agent': FALLBACK_UA, ...BASE_HEADERS },
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`Índice de búsqueda HTTP ${res.status}`)
  const version = (await res.text()).trim()
  if (!/^\d+$/.test(version)) throw new Error('Versión del índice inválida')
  return version
}

async function fetchRange(url, start, end, signal) {
  const res = await globalThis.fetch(url, {
    headers: { 'User-Agent': FALLBACK_UA, ...BASE_HEADERS, Referer: `${BASE}/`, Range: `bytes=${start}-${end}` },
    signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
  })
  if (res.status !== 200 && res.status !== 206) throw new Error(`HTTP ${res.status}`)
  return Buffer.from(await res.arrayBuffer())
}

function decodeBtreeNode(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  let pos = 0
  const nKeys = view.getInt32(pos, false); pos += 4
  const keys = []
  for (let i = 0; i < nKeys; i++) {
    const keyLen = view.getInt32(pos, false); pos += 4
    if (!keyLen || keyLen > 32) return null
    keys.push(buf.subarray(pos, pos + keyLen)); pos += keyLen
  }
  const nDatas = view.getInt32(pos, false); pos += 4
  const datas = []
  for (let i = 0; i < nDatas; i++) {
    const offset = view.getBigUint64(pos, false); pos += 8
    const length = view.getInt32(pos, false); pos += 4
    datas.push([Number(offset), length])
  }
  const subs = []
  for (let i = 0; i < BTREE_B + 1; i++) { subs.push(Number(view.getBigUint64(pos, false))); pos += 8 }
  return { keys, datas, subs }
}

async function btreeLookup(version, key, address, signal) {
  const buf = await fetchRange(`${LTN}/galleriesindex/galleries.${version}.index`, address, address + BTREE_MAX_NODE_SIZE - 1, signal)
  const node = decodeBtreeNode(buf)
  if (!node || !node.keys.length) return null
  let cmp = -1
  let i = 0
  for (; i < node.keys.length; i++) {
    cmp = Buffer.compare(key, node.keys[i])
    if (cmp <= 0) break
  }
  if (cmp === 0) return node.datas[i]
  if (node.subs.every((a) => a === 0)) return null
  if (!node.subs[i]) return null
  return btreeLookup(version, key, node.subs[i], signal)
}

async function btreeGalleryIds(version, term, signal) {
  const key = createHash('sha256').update(term, 'utf8').digest().subarray(0, 4)
  const data = await btreeLookup(version, key, 0, signal)
  if (!data) return []
  const [offset, length] = data
  if (length <= 0 || length > 100_000_000) return []
  const buf = await fetchRange(`${LTN}/galleriesindex/galleries.${version}.data`, offset, offset + length - 1, signal)
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const count = view.getInt32(0, false)
  if (count <= 0 || count > 10_000_000 || buf.length !== count * 4 + 4) return []
  const ids = []
  for (let i = 0; i < count; i++) ids.push(view.getInt32(4 + i * 4, false))
  return ids
}

function searchTerms(query) {
  const terms = String(query || '').toLowerCase().split(/\s+/)
    .map((t) => t.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ''))
    .filter(Boolean)
  return [...new Set(terms)]
}

// Busca por título como el sitio: intersecta los IDs de cada palabra (el
// más nuevo primero) y devuelve el primer resultado en español; si ninguno
// de los primeros SEARCH_SPANISH_SCAN_MAX es español, el primero en general.
async function searchTitleFirst(query, signal) {
  const terms = searchTerms(query)
  if (!terms.length) return null
  const version = await fetchBtreeVersion(signal)
  let ids = null
  for (const term of terms) {
    const set = new Set(await btreeGalleryIds(version, term, signal))
    if (!set.size) return { ids: [], terms }
    ids = ids === null ? [...set] : ids.filter((id) => set.has(id))
    if (!ids.length) return { ids: [], terms }
  }
  for (const id of ids.slice(0, SEARCH_SPANISH_SCAN_MAX)) {
    if (signal?.aborted) throw createAbortError()
    try {
      const info = await fetchGalleryInfo(id, signal)
      if (String(info.language || '').toLowerCase() === 'spanish') {
        return { id, spanish: true, ids, terms }
      }
    } catch { /* probar el siguiente */ }
  }
  return { id: ids[0], spanish: false, ids, terms }
}

// ---------- /hitomi fun: galería aleatoria sin repetir ----------

// IDs ya tocados por `fun`, en disco (últimos FUN_SEEN_MAX) para que no se
// repita ni aunque el bot reinicie. Si el archivo no se puede guardar, la
// deduplicación queda solo en memoria para esta sesión.
let funSeenCache = null
async function loadFunSeen() {
  if (funSeenCache) return funSeenCache
  funSeenCache = new Set()
  try {
    const data = JSON.parse(await fsp.readFile(FUN_SEEN_FILE, 'utf8'))
    if (Array.isArray(data?.ids)) for (const id of data.ids) funSeenCache.add(Number(id))
  } catch { }
  return funSeenCache
}
async function saveFunSeen() {
  try {
    const ids = [...funSeenCache].slice(-FUN_SEEN_MAX)
    await fsp.mkdir(path.dirname(FUN_SEEN_FILE), { recursive: true })
    await fsp.writeFile(FUN_SEEN_FILE, JSON.stringify({ ids }), 'utf8')
  } catch (err) {
    console.warn(`[HITOMI] No se pudo guardar el historial de fun: ${err.message}`)
  }
}

// Elige una galería al azar del índice en español (`index-spanish`): lee el
// total con un Range 0-3, toma una página al azar y un ID al azar de esa
// página. Reintenta si el ID ya salió en `fun` antes.
async function pickRandomGalleryId(signal) {
  const file = 'index-spanish'
  const url = `${LTN}/n/${file}.nozomi`
  let total = 0
  try {
    const res = await globalThis.fetch(url, {
      headers: { 'User-Agent': FALLBACK_UA, ...BASE_HEADERS, Referer: `${BASE}/`, Range: 'bytes=0-3' },
      signal: AbortSignal.timeout(PAGE_TIMEOUT_MS),
    })
    const cr = res.headers.get('content-range') || ''
    const m = cr.match(/\/(\d+)\s*$/)
    if (m) total = Number(m[1])
    if (!total) total = Number(res.headers.get('content-length')) || 0
  } catch (err) {
    console.warn(`[HITOMI] fun: no pude leer el total del índice: ${err.message}`)
  }
  if (!total || total < PAGE_SIZE * 4) throw new Error('No pude saber cuántas galerías hay (índice no disponible)')
  const totalPages = Math.ceil(total / 4 / PAGE_SIZE)
  const seen = await loadFunSeen()
  for (let attempt = 0; attempt < 12; attempt++) {
    const page = 1 + Math.floor(Math.random() * totalPages)
    const ids = await fetchNozomiIds(file, page, signal)
    if (!ids.length) continue
    const id = ids[Math.floor(Math.random() * ids.length)]
    if (!seen.has(id)) {
      seen.add(id)
      if (seen.size > FUN_SEEN_MAX) funSeenCache = new Set([...seen].slice(-FUN_SEEN_MAX))
      await saveFunSeen()
      return id
    }
  }
  throw new Error('No encontré una galería nueva para fun, inténtalo de nuevo')
}

// ---------- descarga de imágenes ----------

async function downloadImage(url, destPath, signal, onNotFound) {
  let lastError = null
  let currentUrl = url
  for (let attempt = 0; attempt < IMAGE_ATTEMPTS; attempt++) {
    try {
      const res = await globalThis.fetch(currentUrl, {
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
      // 404 = la URL caducó: el `b` (y los cases) de gg.js rotan cada ~2 h.
      // Refrescar gg y rearmar la URL antes de reintentar.
      if (err.message.includes('HTTP 404') && onNotFound) {
        try {
          const freshUrl = await onNotFound()
          if (freshUrl && freshUrl !== currentUrl) currentUrl = freshUrl
        } catch { }
      }
      if (attempt + 1 < IMAGE_ATTEMPTS) await sleep(1000 * (attempt + 1), signal)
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

// Extrae las entradas de un ZIP (método 0 store o 8 deflate) a `destDir`.
// Devuelve [{ name, path }] en el orden del directorio central.
async function extractZipEntries(zipPath, destDir, signal) {
  const fh = await fsp.open(zipPath, 'r')
  try {
    const { size } = await fh.stat()
    if (size < 22) throw new Error('ZIP demasiado pequeño')
    const tailLen = Math.min(size, 65557 + 22)
    const tail = Buffer.alloc(tailLen)
    await fh.read(tail, 0, tailLen, size - tailLen)
    let eocd = -1
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
    }
    if (eocd < 0) throw new Error('ZIP sin fin de directorio central')
    const totalEntries = tail.readUInt16LE(eocd + 10)
    const cdSize = tail.readUInt32LE(eocd + 12)
    const cdOffset = tail.readUInt32LE(eocd + 16)
    const cd = Buffer.alloc(cdSize)
    await fh.read(cd, 0, cdSize, cdOffset)
    const out = []
    let p = 0
    for (let n = 0; n < totalEntries; n++) {
      if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('Directorio central corrupto')
      const method = cd.readUInt16LE(p + 10)
      const compSize = cd.readUInt32LE(p + 20)
      const nameLen = cd.readUInt16LE(p + 28)
      const extraLen = cd.readUInt16LE(p + 30)
      const commentLen = cd.readUInt16LE(p + 32)
      const localOff = cd.readUInt32LE(p + 42)
      const name = cd.toString('utf8', p + 46, p + 46 + nameLen)
      p += 46 + nameLen + extraLen + commentLen
      const lh = Buffer.alloc(30)
      await fh.read(lh, 0, 30, localOff)
      if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error('Cabecera local corrupta')
      const dataOff = localOff + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28)
      const comp = Buffer.alloc(compSize)
      await fh.read(comp, 0, compSize, dataOff)
      let data
      if (method === 0) data = comp
      else if (method === 8) data = inflateRawSync(comp)
      else throw new Error(`Método ZIP ${method} no soportado`)
      const safeName = path.basename(name)
      const dest = path.join(destDir, safeName)
      await fsp.writeFile(dest, data)
      out.push({ name: safeName, path: dest })
      if (signal?.aborted) throw createAbortError()
    }
    out.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
    return out
  } finally {
    await fh.close()
  }
}

// ---------- PDF (las galerías se entregan en PDF, no en ZIP) ----------

// PDF a mano, sin librerías: una página por imagen JPEG (A4 vertical, la
// imagen ajustada y centrada). El webp no se puede incrustar en un PDF, así
// que cada página se convierte a JPEG con ffmpeg antes de armarlo.
function spawnProcess(bin, args, timeoutMs, signal, label) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(createAbortError())
    const proc = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let errBuf = ''
    proc.stderr.on('data', (d) => { errBuf = (errBuf + d.toString()).slice(-8192) })
    const onAbort = () => { proc.kill('SIGKILL'); reject(createAbortError()) }
    signal?.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => { proc.kill('SIGKILL'); reject(new Error(`${label} timeout`)) }, timeoutMs)
    proc.on('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (code === 0) resolve()
      else reject(new Error(errBuf.trim() || `${label} código ${code}`))
    })
    proc.on('error', (err) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(err)
    })
  })
}

async function webpToJpeg(src, dest, signal) {
  await spawnProcess(FFMPEG_BIN, ['-hide_banner', '-loglevel', 'error', '-y', '-i', src, '-q:v', '3', dest], PDF_CONVERT_TIMEOUT_MS, signal, 'ffmpeg')
  const stat = await fsp.stat(dest)
  if (stat.size < MIN_VALID_BYTES) throw new Error('JPEG convertido demasiado pequeño')
}

// Ancho y alto de un JPEG, leyendo el marcador SOF0/SOF2.
function jpegDimensions(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null
  let i = 2
  while (i + 9 <= buf.length) {
    if (buf[i] !== 0xFF) break
    const marker = buf[i + 1]
    const len = buf.readUInt16BE(i + 2)
    if (marker === 0xC0 || marker === 0xC2) {
      return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) }
    }
    if (marker === 0xD9 || marker === 0xDA) break
    i += 2 + len
  }
  return null
}

// Texto para el diccionario Info del PDF, en UTF-16BE hexadecimal.
function pdfText(str) {
  const s = String(str || '')
  const buf = Buffer.alloc(2 + s.length * 2)
  buf.writeUInt16BE(0xFEFF, 0)
  for (let i = 0; i < s.length; i++) buf.writeUInt16BE(s.charCodeAt(i), 2 + i * 2)
  return `<${buf.toString('hex').toUpperCase()}>`
}

// `images`: [{ jpeg: Buffer, width, height }] en orden. Escribe el PDF en
// `pdfPath` y devuelve su tamaño en bytes. Primero van las páginas de
// miniaturas (20 por hoja, 4x5, con su número de página) y luego las páginas
// completas. Las miniaturas reutilizan la misma imagen del PDF, así que no
// pesan nada extra.
async function buildPdfFromJpegs(pdfPath, images, title) {
  const PAGE_W = 595.28
  const PAGE_H = 841.89
  const n = images.length
  if (!n) throw new Error('Sin imágenes para el PDF')
  const SHEET_COLS = 4
  const SHEET_ROWS = 5
  const PER_SHEET = SHEET_COLS * SHEET_ROWS
  const sheetCount = Math.ceil(n / PER_SHEET)
  // Objetos: 1 Catálogo, 2 Páginas, 3 Fuente, luego por cada hoja (miniaturas
  // y completas) su Página y su Contenido, luego una Imagen por página y el
  // Info al final.
  let nextObj = 1
  const catalogObj = nextObj++
  const pagesObj = nextObj++
  const fontObj = nextObj++
  const sheetPages = []
  for (let s = 0; s < sheetCount; s++) {
    sheetPages.push({ pageObj: nextObj++, contentObj: nextObj++, start: s * PER_SHEET, count: Math.min(PER_SHEET, n - s * PER_SHEET) })
  }
  const fullPages = []
  for (let i = 0; i < n; i++) fullPages.push({ pageObj: nextObj++, contentObj: nextObj++, imgIdx: i })
  const imgObjs = []
  for (let i = 0; i < n; i++) imgObjs.push(nextObj++)
  const infoObj = nextObj++
  const totalObjects = nextObj - 1
  const chunks = []
  let offset = 0
  const offsets = new Array(totalObjects + 1).fill(0)
  const push = (b) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1'); chunks.push(buf); offset += buf.length }
  const obj = (num, body) => { offsets[num] = offset; push(`${num} 0 obj\n`); push(body); push('\nendobj\n') }
  const fmt = (v) => Number(v).toFixed(2)
  push('%PDF-1.4\n')
  const kids = [...sheetPages, ...fullPages].map((p) => `${p.pageObj} 0 R`)
  obj(catalogObj, '<< /Type /Catalog /Pages 2 0 R >>')
  obj(pagesObj, `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`)
  obj(fontObj, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>')
  // Hojas de miniaturas.
  const M = 36
  const cellW = (PAGE_W - 2 * M) / SHEET_COLS
  const cellH = (PAGE_H - 2 * M) / SHEET_ROWS
  const labelH = 16
  for (const sheet of sheetPages) {
    const xobj = []
    const ops = []
    for (let j = 0; j < sheet.count; j++) {
      const imgIdx = sheet.start + j
      const img = images[imgIdx]
      const col = j % SHEET_COLS
      const row = Math.floor(j / SHEET_COLS)
      const boxX = M + col * cellW + 4
      const boxW = cellW - 8
      const boxTop = PAGE_H - M - row * cellH
      const boxH = cellH - labelH - 8
      const scale = Math.min(boxW / img.width, boxH / img.height)
      const dw = img.width * scale
      const dh = img.height * scale
      const x = boxX + (boxW - dw) / 2
      const y = boxTop - 4 - dh
      xobj.push(`/Im${j} ${imgObjs[imgIdx]} 0 R`)
      ops.push(`q ${fmt(dw)} 0 0 ${fmt(dh)} ${fmt(x)} ${fmt(y)} cm /Im${j} Do Q`)
      const label = String(imgIdx + 1)
      const textW = label.length * 11 * 0.556
      const tx = M + col * cellW + (cellW - textW) / 2
      const ty = boxTop - cellH + 5
      ops.push(`BT /F1 11 Tf 1 0 0 1 ${fmt(tx)} ${fmt(ty)} Tm (${label}) Tj ET`)
    }
    obj(sheet.pageObj, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /XObject << ${xobj.join(' ')} >> /Font << /F1 ${fontObj} 0 R >> >> /Contents ${sheet.contentObj} 0 R >>`)
    const stream = ops.join('\n')
    obj(sheet.contentObj, `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`)
  }
  // Páginas completas, una imagen por página.
  for (const fp of fullPages) {
    const img = images[fp.imgIdx]
    const imgObj = imgObjs[fp.imgIdx]
    const scale = Math.min(PAGE_W / img.width, PAGE_H / img.height)
    const dw = img.width * scale
    const dh = img.height * scale
    const x = (PAGE_W - dw) / 2
    const y = (PAGE_H - dh) / 2
    obj(fp.pageObj, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /XObject << /Im0 ${imgObj} 0 R >> >> /Contents ${fp.contentObj} 0 R >>`)
    const stream = `q ${fmt(dw)} 0 0 ${fmt(dh)} ${fmt(x)} ${fmt(y)} cm /Im0 Do Q`
    obj(fp.contentObj, `<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`)
  }
  for (let i = 0; i < n; i++) {
    const img = images[i]
    const imgObj = imgObjs[i]
    const dict = `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.jpeg.length} >>`
    offsets[imgObj] = offset
    push(`${imgObj} 0 obj\n${dict}\nstream\n`)
    push(img.jpeg)
    push('\nendstream\nendobj\n')
  }
  obj(infoObj, `<< /Title ${pdfText(title)} /Creator (hitomi-dl) >>`)
  const xrefOffset = offset
  push(`xref\n0 ${totalObjects + 1}\n0000000000 65535 f \n`)
  for (let num = 1; num <= totalObjects; num++) push(`${String(offsets[num]).padStart(10, '0')} 00000 n \n`)
  push(`trailer\n<< /Size ${totalObjects + 1} /Root 1 0 R /Info ${infoObj} 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`)
  await fsp.writeFile(pdfPath, Buffer.concat(chunks))
  return (await fsp.stat(pdfPath)).size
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
  if (/^fun$/i.test(text)) return { kind: 'fun' }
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
  // Texto sin enlaces ni `:`: búsqueda por título (`/hitomi Joshi luck 2 Job`).
  if (!/[/:]/.test(text)) return { kind: 'search', query: text }
  return { kind: 'unknown', query: text }
}

function galleryDisplayName(info) {
  const artists = (info.artists || []).map((a) => a.artist).filter(Boolean)
  const title = info.title || `Galería ${info.id}`
  return { title, artists: artists.join(', ') || 'N/A' }
}

// Scrapea el botón de Download de la página de la galería
// (`<a href="#" id="dl-button">`). El botón no tiene enlace: su descarga es
// el JS de download.js, que baja las imágenes una por una (galleryinfo +
// url_from_url_from_hash) y las zipea en el navegador — eso mismo hace el
// plugin (vía directa con el .js de la galería). Si la página no carga o no
// trae el botón, devuelve false y se sigue por la vía directa.
async function scrapeDownloadButton(id, signal) {
  const url = `${BASE}/galleries/${id}.html`
  try {
    const res = await globalThis.fetch(url, {
      headers: { 'User-Agent': FALLBACK_UA, ...BASE_HEADERS },
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return false
    const html = await res.text()
    return html.includes('id="dl-button"')
  } catch (err) {
    if (signal?.aborted) throw createAbortError()
    return false
  }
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
  let outPath = null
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
    let currentGg = await getGg(signal)
    const urls = files.map((f) => buildImageUrl(f.hash, currentGg))
    // Si el `b` de gg.js rota a mitad de la descarga, las URLs salen 404:
    // al primer 404 se refresca gg (una sola vez, aunque fallen varias a la
    // vez) y se rearma la URL de esa página.
    let ggRefresh = null
    const rebuildUrl = async (file) => {
      if (!ggRefresh) {
        ggRefresh = (async () => {
          try { currentGg = await getGg(signal, true) } finally { ggRefresh = null }
          return currentGg
        })()
      }
      await ggRefresh
      return buildImageUrl(file.hash, currentGg)
    }
    // Botón de Download de la página: se scrapea y se baja lo mismo que
    // baja el botón (las imágenes de galleryinfo, una por una, al ZIP).
    const hasButton = await scrapeDownloadButton(id, signal)
    if (!hasButton) console.warn(`[HITOMI] No se pudo leer el botón de Download de ${id}, sigo por la vía directa`)

    const workDir = path.join(os.tmpdir(), `hitomi_${id}_${Date.now()}_${randomBytes(3).toString('hex')}`)
    tmpDir = workDir
    await fsp.mkdir(workDir, { recursive: true })

    const statusSent = await conn.sendMessage(m.chat, {
      text: `⏳ *${title}*\n📄 ${files.length} páginas · Descargando 0/${files.length}...`,
    }, { quoted: m })
    const statusKey = statusSent?.key
    let done = 0
    let failed = 0
    const failedPages = []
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
          const size = await downloadImage(urls[i], dest, signal, () => rebuildUrl(file))
          const crc = await crc32OfFile(dest)
          entries[i] = { name: zipName, path: dest, size, crc }
          done++
        } catch (err) {
          if (signal.aborted) throw createAbortError()
          console.warn(`[HITOMI] pág. ${i + 1} de ${id} falló: ${err.message}`)
          failed++
          failedPages.push(i + 1)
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
    // Solo se aborta si falló más de la mitad; con unas pocas páginas
    // fallidas se manda el PDF con lo que se pudo bajar (y el aviso de
    // cuáles faltan), en vez de no enviar nada.
    if (failed > 0 && failed > files.length * 0.5) {
      await react('❌')
      return conn.sendMessage(m.chat, {
        text: `❌ Demasiadas páginas fallaron (${failed}/${files.length}) en *${title}*. No se envió nada.`,
      }, { quoted: m })
    }

    const totalBytes = okEntries.reduce((acc, e) => acc + e.size, 0)
    if (totalBytes > MAX_ZIP_BYTES) {
      await react('❌')
      return conn.sendMessage(m.chat, {
        text: `❌ La galería pesa ${formatBytes(totalBytes)} y supera el límite de 2 GB.`,
      }, { quoted: m })
    }

    // Primero se descarga el ZIP de Download (igual que el botón de Hitomi:
    // las páginas webp con su nombre) y el PDF se hace desde ese ZIP. Si la
    // conversión falla, se manda el ZIP tal cual.
    await react('📄')
    let outName = null
    let outMime = null
    let outSize = 0
    let pdfFailed = false
    const zipName = sanitizeFilename(`${title} [hitomi-${id}].zip`)
    zipPath = path.join(os.tmpdir(), `hitomi_${Date.now()}_${randomBytes(3).toString('hex')}_${zipName}`)
    await buildZipStoreOnly(zipPath, okEntries)
    try {
      if (statusKey) {
        await conn.sendMessage(m.chat, { text: `📄 *${title}*\nConvirtiendo el ZIP a PDF (${okEntries.length} páginas)...`, edit: statusKey }).catch(() => {})
      }
      const extractDir = path.join(workDir, 'zip')
      await fsp.mkdir(extractDir, { recursive: true })
      const zipEntries = await extractZipEntries(zipPath, extractDir, signal)
      if (!zipEntries.length) throw new Error('El ZIP salió vacío')
      const jpegs = new Array(zipEntries.length).fill(null)
      let nextJpeg = 0
      const converters = Array.from({ length: Math.min(PDF_CONCURRENCY, zipEntries.length) }, async () => {
        while (nextJpeg < zipEntries.length) {
          if (signal.aborted) throw createAbortError()
          const i = nextJpeg++
          const entry = zipEntries[i]
          const jpgPath = path.join(workDir, `${String(i + 1).padStart(3, '0')}.jpg`)
          await webpToJpeg(entry.path, jpgPath, signal)
          const jpeg = await fsp.readFile(jpgPath)
          const dims = jpegDimensions(jpeg)
          if (!dims) throw new Error(`JPEG sin dimensiones (pág. ${i + 1})`)
          jpegs[i] = { jpeg, width: dims.width, height: dims.height }
        }
      })
      await Promise.all(converters)
      const pdfName = sanitizeFilename(`${title} [hitomi-${id}].pdf`, 'hitomi.pdf')
      const pdfPath = path.join(os.tmpdir(), `hitomi_${Date.now()}_${randomBytes(3).toString('hex')}_${pdfName}`)
      outSize = await buildPdfFromJpegs(pdfPath, jpegs, title)
      if (outSize > MAX_ZIP_BYTES) throw new Error('El PDF supera el límite de 2 GB')
      outPath = pdfPath
      outName = pdfName
      outMime = 'application/pdf'
    } catch (err) {
      if (signal.aborted) throw createAbortError()
      console.warn(`[HITOMI] PDF falló (${err.message}), enviando ZIP...`)
      pdfFailed = true
      outSize = (await fsp.stat(zipPath)).size
      outPath = zipPath
      outName = zipName
      outMime = 'application/zip'
    }

    // Sin caption aparte: todo el proceso se edita en el mensaje de arriba.
    // La portada se muestra como link preview de la galería.
    let previewThumb = null
    const coverEntry = okEntries[0]
    if (coverEntry?.path) {
      try {
        const thumbPath = path.join(tmpDir, 'thumb.jpg')
        await spawnProcess(FFMPEG_BIN, ['-hide_banner', '-loglevel', 'error', '-y', '-i', coverEntry.path, '-vf', 'scale=320:-1', '-q:v', '5', thumbPath], PDF_CONVERT_TIMEOUT_MS, signal, 'ffmpeg')
        previewThumb = await fsp.readFile(thumbPath)
        await fsp.rm(thumbPath, { force: true }).catch(() => {})
      } catch (err) {
        console.warn(`[HITOMI] No se pudo armar la miniatura de ${id}: ${err.message}`)
      }
    }
    const galleryUrl = `${BASE}/galleries/${id}.html`
    const previewCtx = previewThumb ? {
      externalAdReply: {
        title,
        body: `📄 ${okEntries.length}/${files.length} páginas · 💾 ${formatBytes(outSize)}`,
        thumbnail: previewThumb,
        mediaType: 1,
        mediaUrl: galleryUrl,
        sourceUrl: galleryUrl,
        renderLargerThumbnail: true,
        showAdAttribution: false,
      },
    } : undefined
    const finalText =
      `📖 *${title}*\n` +
      (artists && artists !== 'N/A' ? `✍️ ${artists}\n` : '') +
      `📄 ${okEntries.length}/${files.length} páginas · 💾 ${formatBytes(outSize)}\n` +
      `🔗 ${galleryUrl}` +
      (failed > 0 ? `\n⚠️ ${failed} página(s) no se pudieron bajar (págs. ${failedPages.slice(0, 12).join(', ')}${failedPages.length > 12 ? ` y ${failedPages.length - 12} más` : ''}).` : '') +
      (pdfFailed ? '\n⚠️ No se pudo armar el PDF, va en ZIP.' : '')
    if (statusKey) {
      await conn.sendMessage(m.chat, { text: finalText, edit: statusKey, ...(previewCtx ? { contextInfo: previewCtx } : {}) }).catch(() => {})
    } else {
      await conn.sendMessage(m.chat, { text: finalText, ...(previewCtx ? { contextInfo: previewCtx } : {}) }, { quoted: m })
    }

    await react('📤')
    await conn.sendMessage(m.chat, {
      document: { url: outPath },
      fileName: outName,
      mimetype: outMime,
    }, { quoted: m })
    await react('✅')
  } finally {
    release()
    if (tmpDir) await fsp.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
    if (outPath) await fsp.rm(outPath, { force: true }).catch(() => {})
    if (zipPath && zipPath !== outPath) await fsp.rm(zipPath, { force: true }).catch(() => {})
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
      `📖 *Uso:* ${usedPrefix}${command} <url de galería | id | índice | autor | título>\n\n` +
      `*Ejemplos:*\n` +
      `• ${usedPrefix}${command} 148911\n` +
      `• ${usedPrefix}${command} ${BASE}/galleries/148911.html _(con link)_\n` +
      `• ${usedPrefix}${command} Joshi luck 2 Job _(busca por título, en español)_\n` +
      `• ${usedPrefix}${command} fun _(una galería aleatoria en español)_`,
    )
  }

  try {
    if (parsed.kind === 'fun') {
      await react('🎲')
      const id = await pickRandomGalleryId(null)
      await runGalleryDownload(m, conn, id, react)
      return
    }
    if (parsed.kind === 'gallery') {
      await runGalleryDownload(m, conn, parsed.id, react)
      return
    }
    if (parsed.kind === 'search') {
      await react('🔍')
      const found = await searchTitleFirst(parsed.query, null)
      if (!found?.id) {
        return replyError(
          `❌ No encontré nada con *"${parsed.query}"*.\n\n` +
          `Prueba con menos palabras o revisa cómo se escribe el título.`,
        )
      }
      if (!found.spanish) {
        await conn.sendMessage(m.chat, { text: '⚠️ No hay versión en español entre los primeros resultados, mando el primer resultado.' }, { quoted: m })
      }
      await runGalleryDownload(m, conn, found.id, react)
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
      `Pásame un enlace de galería, un ID numérico, un enlace de índice, uno de autor o un título, ej:\n` +
      `• ${usedPrefix}${command} 148911\n` +
      `• ${usedPrefix}${command} ${BASE}/index-spanish.html?page=2472\n` +
      `• ${usedPrefix}${command} ${BASE}/artist/meguro%20linu-all.html\n` +
      `• ${usedPrefix}${command} Joshi luck 2 Job`,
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

handler.help = ['hitomi <url|id>', 'hitomi <url de índice>', 'hitomi <url de autor>', 'hitomi <título>', 'hitomi fun']
handler.tags = ['nsfw']
handler.command = /^(hitomi|hitomidl)$/i

export default handler
