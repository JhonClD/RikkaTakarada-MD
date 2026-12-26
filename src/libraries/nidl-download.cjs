// nidl-download.cjs — descargador generalizado de nidl (VerAnimes +
// LatAnime + MonosChinos).
// Copia la lógica de animev1-download.cjs (misma downloadEpisodeFile /
// cleanupDownloadFile, mismo nombre de archivo y caption) pero el proveedor
// se detecta por la URL del episodio: wwv.veranimes.net -> veranimes.cjs,
// latanime.org -> latanime.cjs, monoschinos.st -> monoschinos.cjs.
// Los enlaces de los tres sitios llegan como
// { server, url } y se resuelven con los plugins de
// cmds/downloads/ o con la descarga directa genérica.
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { isIP } = require('node:net')
const { spawn } = require('node:child_process')
const { Transform } = require('node:stream')
const { pipeline } = require('node:stream/promises')
const axios = require('axios')
const cheerio = require('cheerio')
const { File: MegaFile } = require('megajs')
const veranimes = require('./veranimes.cjs')
const latanime = require('./latanime.cjs')
const monoschinos = require('./monoschinos.cjs')
const poseidonhd = require('./poseidonhd.cjs')
const createTerminalLogger = require('./terminal-log.cjs')

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const MAX_DOWNLOAD_BYTES = Math.min(2048, Math.max(20, Number(process.env.NIDL_MAX_DOWNLOAD_MB || process.env.ANIMEV1_MAX_DOWNLOAD_MB) || 2048)) * 1024 * 1024
const DOWNLOAD_TIMEOUT_MS = Math.max(60_000, Number(process.env.NIDL_DOWNLOAD_TIMEOUT_MS || process.env.ANIMEV1_DOWNLOAD_TIMEOUT_MS) || 15 * 60_000)
const PRIORITY = ['voe', 'byse', 'mp4upload', 'mixdrop', 'doodstream', 'streamwish', 'vidhide', 'mega', 'megaup', '1fichier', 'vimeos', 'hexload', 'gofile', 'cloud', 'uqload', 'filemoon', 'savefiles', 'lulustream', 'netu', 'hls', 'mediafire']
const ENABLED_SERVERS = new Set(PRIORITY)
const COMPATIBLE_VIDEO_SERVERS = new Set(['mp4upload', '1fichier', 'hls'])
const DISABLED_SERVERS = ['yourupload', 'pixeldrain', 'pdrain', 'zilla']
const MIN_VALID_BYTES = 256 * 1024
const TEMP_DIR = path.resolve(process.env.NIDL_TEMP_DIR || process.env.ANIMEV1_TEMP_DIR || path.join(os.tmpdir(), 'rikka-nidl'))

const downloadLog = createTerminalLogger('NIDL-DL')

function hostOf(value) {
  try { return new URL(value).host } catch (_) { return 'host-desconocido' }
}

// Proveedor según la URL del episodio (nidl ya no usa AnimeV1).
function providerForUrl(episodeUrl) {
  let host = ''
  try { host = new URL(episodeUrl).hostname.toLowerCase() } catch (_) {}
  if (host.endsWith('veranimes.net')) return { lib: veranimes, name: 'VerAnimes' }
  if (host.endsWith('latanime.org')) return { lib: latanime, name: 'LatAnime' }
  if (host.endsWith('monoschinos.st') || host.endsWith('monoschinos.net')) return { lib: monoschinos, name: 'MonosChinos' }
  if (host.endsWith('poseidonhd2.co')) return { lib: poseidonhd, name: 'PoseidonHD' }
  return null
}

// Alias de nombres de servidor tal como los declaran los sitios.
const SERVER_ALIASES = {
  dsvplay: 'doodstream',
  voesx: 'voe',
  dood: 'doodstream',
  filelions: 'vidhide',
  streamhide: 'vidhide',
  onefichier: '1fichier',
  '1fichier': '1fichier',
  ok: 'hexload',
  '1cloudfile': 'cloud',
  cloud: 'cloud',
}

// El servidor declarado manda (los mirrors no se reconocen por host:
// dhcplay.com es StreamWish, movearnpre.com es VidHide), pero si el
// nombre declarado no es un servidor conocido se corrige por el host de
// la URL: VerAnimes etiqueta a veces un enlace Byse como "filemoon".
function resolveServerToken(candidate) {
  const declared = String(candidate?.server || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  const aliased = SERVER_ALIASES[declared] || declared
  // VerAnimes etiqueta a veces un enlace Byse como "filemoon" (data-dwn de
  // Black Clover ep 24: bysesukior.com declarado filemoon). El host Byse
  // manda en ese caso: byse-dl.js es el que sabe bajarlo.
  if (aliased === 'filemoon') {
    let host = ''
    try { host = new URL(candidate?.url || '').hostname.toLowerCase() } catch (_) {}
    if (/^byse[a-z0-9]*\./i.test(host) || host === 'byse.sx') return 'byse'
  }
  if (ENABLED_SERVERS.has(aliased)) return aliased
  let host = ''
  try { host = new URL(candidate?.url || '').hostname.toLowerCase() } catch (_) {}
  if (!host) return aliased
  if (/^byse[a-z0-9]*\./i.test(host) || host === 'byse.sx') return 'byse'
  if (/voe\./i.test(host)) return 'voe'
  if (/dood|dsvplay|playmogo|ds2play|ds2video|d000d|do0od|dooood|doostream|myvidplay|vide0|vidply|doply|do7go/i.test(host)) return 'doodstream'
  if (/mixdrop|mxdrop|mixdrp|mixdroop/i.test(host)) return 'mixdrop'
  if (/mp4upload/i.test(host)) return 'mp4upload'
  if (/mega\.nz/i.test(host)) return 'mega'
  if (/megaup/i.test(host)) return 'megaup'
  if (/vimeos|vimeus/i.test(host)) return 'vimeos'
  if (/mediafire/i.test(host)) return 'mediafire'
  if (/1fichier/i.test(host)) return '1fichier'
  if (/filemoon/i.test(host)) return 'filemoon'
  if (/hexload/i.test(host)) return 'hexload'
  if (/lulustream|luluvid|luluvdo|cdnstream|cdnvids/i.test(host)) return 'lulustream'
  if (/netu\.(?:tv|ac)|hqq\.(?:tv|ac)/i.test(host)) return 'netu'
  if (/(?:^|\.)uqload\./i.test(host)) return 'uqload'
  if (/savefiles/i.test(host)) return 'savefiles'
  if (/gofile\.io/i.test(host)) return 'gofile'
  if (/1cloudfile/i.test(host)) return 'cloud'
  return aliased
}

// StreamWish cambia de mirror con frecuencia (dhcplay.com, etc.) y el
// plugin solo acepta sus mirrors conocidos. Los mirrors comparten el
// mismo ID de video (así funciona el failover del propio plugin), así
// que un host no reconocido se reescribe a un mirror activo con el
// mismo ID; si el host ya es conocido se usa tal cual.
const STREAMWISH_KNOWN_HOST_RE = /(?:^|\.)(?:(?:stream|str|sfast|a|d|m|flas|obey|cdn|embed|player|hls)wish\.|wishfast\.|wishembed\.|hgcloud\.|hglink\.|streamhg[a-z0-9]*\.|vibuxer\.|hanerix\.|audinifer\.|niramirus\.|cybervynx\.|davioad\.|haxloppd\.|dumbalag\.|cavanhabg\.|tryzendm\.|gradehgplus\.|rulesrule\.|ups2up\.|ghbrisk\.|kravaxxa\.|mycloudz\.|vidcloud\.top$|cdnplaypro\.|iplayerhls\.|streamgg\.|kswplayer\.|swhoi\.|multimovies\.|uqloads\.|neko-stream\.|swdyu\.)/i
function normalizeStreamWishUrl(url) {
  let parsed
  try { parsed = new URL(url) } catch (_) { return url }
  if (STREAMWISH_KNOWN_HOST_RE.test(parsed.hostname)) return url
  const idMatch = parsed.pathname.match(/^\/(?:(?:e|f|d|v|w|file|embed|download)\/)?([a-z0-9_-]{6,64})(?:\/|$)/i)
  if (!idMatch) return url
  return `https://vibuxer.com/e/${idMatch[1]}`
}

function formatBytes(value) {
  const bytes = Number(value) || 0
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024).toFixed(0)} KB`
}

function safePart(value) {
  return String(value || 'anime')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 70) || 'anime'
}

function safeHttpUrl(value) {
  try {
    const url = new URL(value)
    if (!['http:', 'https:'].includes(url.protocol)) return null
    const host = url.hostname.toLowerCase()
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return null
    if (isPrivateAddress(host)) return null
    return url.href
  } catch (_) {
    return null
  }
}

function isPrivateAddress(host) {
  const address = String(host).replace(/^\[|\]$/g, '')
  const version = isIP(address)
  if (version === 4) {
    const [a, b] = address.split('.').map(Number)
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127)
  }
  if (version === 6) {
    const normalized = address.toLowerCase()
    return normalized === '::' || normalized === '::1' || normalized.startsWith('fc') ||
      normalized.startsWith('fd') || normalized.startsWith('fe80:') ||
      (normalized.startsWith('::ffff:') && isPrivateAddress(normalized.slice(7)))
  }
  return false
}

function normalizeCandidateUrl(rawUrl, server) {
  const url = safeHttpUrl(rawUrl)
  if (!url) return null
  try {
    const parsed = new URL(url)
    const playId = parsed.pathname.match(/^\/play\/([^/]+)\/?$/i)
    if (String(server || '').trim().toLowerCase() === 'hls' &&
      parsed.hostname.toLowerCase() === 'player.zilla-networks.com' && playId) {
      parsed.pathname = `/m3u8/${playId[1]}`
      return parsed.href
    }
  } catch (_) {}
  return url
}

function isHlsUrl(url, contentType = '') {
  return /\.m3u8(?:[?#]|$)|\/m3u8\//i.test(url) || /mpegurl|vnd\.apple\.mpegurl/i.test(contentType)
}

function isMegaCandidate(candidate, url) {
  return /mega(?:\.nz|\.co\.nz)/i.test(String(url || candidate?.url || '')) || /mega/i.test(String(candidate?.server || ''))
}

async function downloadMega(url, filePath, onStatus, maxBytes = MAX_DOWNLOAD_BYTES) {
  onStatus?.('Descargando desde Mega…')
  downloadLog('descarga Mega iniciada', { host: hostOf(url), salida: path.basename(filePath) })
  const file = MegaFile.fromURL(url)
  const stream = file.download()
  let downloadedBytes = 0
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      downloadedBytes += chunk.length
      if (downloadedBytes > maxBytes) {
        callback(new Error(`El archivo de Mega supera el límite configurado de ${Math.round(maxBytes / 1024 / 1024)} MB.`))
      } else {
        callback(null, chunk)
      }
    },
  })
  try {
    await pipeline(stream, limiter, fs.createWriteStream(filePath))
    const stat = await fs.promises.stat(filePath)
    downloadLog('descarga Mega completada', { archivo: path.basename(filePath), tamaño: formatBytes(stat.size) })
    return filePath
  } catch (error) {
    await fs.promises.rm(filePath, { force: true })
    downloadLog('descarga Mega fallida', { host: hostOf(url), error: error.message })
    throw error
  }
}

function extensionFor(url, contentType) {
  const type = String(contentType || '').toLowerCase()
  if (/video\/webm/.test(type) || /\.webm(?:[?#]|$)/i.test(url)) return '.webm'
  if (/video\/x-matroska/.test(type) || /\.mkv(?:[?#]|$)/i.test(url)) return '.mkv'
  if (/video\/quicktime/.test(type) || /\.mov(?:[?#]|$)/i.test(url)) return '.mov'
  return '.mp4'
}

function getFfmpegPath() {
  try {
    const ffmpegPath = require('ffmpeg-static')
    if (ffmpegPath && fs.existsSync(ffmpegPath)) return ffmpegPath
  } catch (_) {}
  const fallback = process.env.FFMPEG_PATH || 'ffmpeg'
  return fallback
}

function needsWhatsAppCompatibility(candidate) {
  const server = String(candidate?.server || '').toLowerCase().replace(/[^a-z0-9]/g, '')
  return COMPATIBLE_VIDEO_SERVERS.has(server)
}

async function normalizeVideoForWhatsApp(inputPath, basePath, onStatus) {
  const outputPath = `${basePath}.compatible.mp4`
  const finalPath = `${basePath}.mp4`
  const startedAt = Date.now()
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-stats_period', '5', '-progress', 'pipe:2', '-nostats',
    '-i', inputPath,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-map_metadata', '0', '-map_chapters', '-1',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
    '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-level:v', '4.1', '-tag:v', 'avc1',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-ar', '48000',
    '-brand', 'mp42', '-movflags', '+faststart', '-y', outputPath,
  ]
  downloadLog('conversión compatible iniciada', {
    entrada: path.basename(inputPath), salida: path.basename(finalPath),
    video: 'H.264 8-bit (yuv420p)', audio: 'AAC estéreo 128 kb/s',
  })
  onStatus?.('Convirtiendo a H.264/AAC compatible…')

  const child = spawn(getFfmpegPath(), args, { stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  let progressBuffer = ''
  let progressFields = {}
  let lastProgressAt = 0
  child.stderr.on('data', chunk => {
    const text = chunk.toString()
    stderr = (stderr + text).slice(-4000)
    progressBuffer += text
    const lines = progressBuffer.split(/\r?\n/)
    progressBuffer = lines.pop() || ''
    for (const line of lines) {
      const separator = line.indexOf('=')
      if (separator < 0) continue
      const key = line.slice(0, separator).trim()
      const value = line.slice(separator + 1).trim()
      if (!key || !value) continue
      progressFields[key] = value
      if (key === 'progress' && Date.now() - lastProgressAt >= 15_000) {
        lastProgressAt = Date.now()
        downloadLog('conversión compatible en curso', {
          tiempoVideo: progressFields.out_time || 'calculando',
          velocidad: progressFields.speed || 'n/d',
          tiempoTranscurridoSeg: Math.round((Date.now() - startedAt) / 1000),
        })
        Promise.resolve(onStatus?.(`Preparando video compatible… ${progressFields.out_time || ''}`)).catch(() => {})
      }
    }
  })

  const timer = setTimeout(() => child.kill('SIGKILL'), DOWNLOAD_TIMEOUT_MS)
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => code === 0
        ? resolve()
        : reject(new Error(`FFmpeg no pudo convertir el video a H.264 (código ${code}): ${stderr.trim().slice(-700)}`)))
    })
    const stat = await fs.promises.stat(outputPath)
    if (stat.size < MIN_VALID_BYTES || stat.size >= MAX_DOWNLOAD_BYTES) {
      throw new Error('El MP4 convertido no tiene un tamaño válido.')
    }
    await fs.promises.rename(outputPath, finalPath)
    if (inputPath !== finalPath) await fs.promises.rm(inputPath, { force: true })
    downloadLog('conversión compatible completada', {
      archivo: path.basename(finalPath), tamaño: formatBytes(stat.size),
      tiempoSeg: Math.round((Date.now() - startedAt) / 1000),
    })
    return { filePath: finalPath, extension: '.mp4', mimetype: 'video/mp4' }
  } catch (error) {
    await fs.promises.rm(outputPath, { force: true })
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function downloadHls(url, filePath, referer, extraHeaders = {}) {
  const extra = Object.entries(extraHeaders)
    .filter(([name, value]) => value && !/^(user-agent|referer)$/i.test(name))
    .map(([name, value]) => `${name}: ${String(value).replace(/[\r\n]/g, '')}\r\n`)
    .join('')
  const headers = `User-Agent: ${UA}\r\nReferer: ${referer}\r\n${extra}`
  const args = [
    '-hide_banner', '-loglevel', 'error',
    '-stats_period', '5', '-progress', 'pipe:2',
    '-headers', headers,
    '-i', url,
    '-c', 'copy',
    '-bsf:a', 'aac_adtstoasc',
    '-movflags', '+faststart',
    '-fs', String(MAX_DOWNLOAD_BYTES),
    '-y', filePath,
  ]
  const startedAt = Date.now()
  const sourceHost = hostOf(url)
  downloadLog('ffmpeg iniciado', { host: sourceHost, salida: path.basename(filePath), límite: formatBytes(MAX_DOWNLOAD_BYTES) })
  const child = spawn(getFfmpegPath(), args, { stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  let progressBuffer = ''
  let progressFields = {}
  let lastProgressLog = 0
  child.stderr.on('data', chunk => {
    const text = chunk.toString()
    stderr = (stderr + text).slice(-4000)
    progressBuffer += text
    const lines = progressBuffer.split(/\r?\n/)
    progressBuffer = lines.pop() || ''
    for (const line of lines) {
      const separator = line.indexOf('=')
      if (separator < 0) continue
      const key = line.slice(0, separator).trim()
      const value = line.slice(separator + 1).trim()
      if (!key || !value) continue
      progressFields[key] = value
      if (key === 'progress' && Date.now() - lastProgressLog >= 5000) {
        lastProgressLog = Date.now()
        downloadLog('ffmpeg progreso', {
          host: sourceHost,
          tiempoVideo: progressFields.out_time || progressFields.out_time_ms || 'pendiente',
          velocidad: progressFields.speed || 'n/d',
          tiempoTranscurridoSeg: Math.round((Date.now() - startedAt) / 1000),
          estado: value,
        })
      }
    }
  })
  const timer = setTimeout(() => {
    downloadLog('ffmpeg excedió tiempo límite', { host: sourceHost, límiteMs: DOWNLOAD_TIMEOUT_MS })
    child.kill('SIGKILL')
  }, DOWNLOAD_TIMEOUT_MS)
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('close', code => {
        if (code === 0) {
          downloadLog('ffmpeg terminó', { host: sourceHost, tiempoSeg: Math.round((Date.now() - startedAt) / 1000) })
          resolve()
        } else {
          downloadLog('ffmpeg error', { host: sourceHost, código: code, detalle: stderr.trim().slice(-700) })
          reject(new Error(`FFmpeg no pudo descargar el stream (código ${code}): ${stderr.trim().slice(-700)}`))
        }
      })
    })
  } finally {
    clearTimeout(timer)
  }
  return filePath
}

async function resolveWithBrowser(url, referer, onStatus) {
  let puppeteer
  try { puppeteer = require('puppeteer') } catch (_) {
    downloadLog('fallback headless omitido; Puppeteer no instalado', { host: hostOf(url) })
    return null
  }
  let browser
  let page
  try {
    downloadLog('resolución headless iniciada', { host: hostOf(url) })
    onStatus?.('El servidor bloqueó el acceso directo; intentando resolverlo con navegador…')
    browser = await puppeteer.launch({
      headless: true,
      executablePath: process.env.PUPPETEER_EXECUTABLE_PATH || undefined,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    })
    page = await browser.newPage()
    await page.setUserAgent(UA)
    await page.setExtraHTTPHeaders({ Referer: referer || new URL(url).origin + '/' })
    await page.setRequestInterception(true)
    let mediaUrl = null
    page.on('request', request => {
      const requestUrl = request.url()
      const type = request.resourceType()
      if (!mediaUrl && !requestUrl.startsWith('blob:') && /\.(?:m3u8|mp4)(?:[?#]|$)|\/m3u8\//i.test(requestUrl)) mediaUrl = requestUrl
      if (['image', 'stylesheet', 'font'].includes(type)) request.abort().catch(() => {})
      else request.continue().catch(() => {})
    })
    page.on('response', response => {
      const responseUrl = response.url()
      if (!mediaUrl && /\.(?:m3u8|mp4)(?:[?#]|$)|\/m3u8\//i.test(responseUrl)) mediaUrl = responseUrl
    })
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    for (const selector of ['.play-button', '.vjs-big-play-button', '.plyr__control--overlaid', '[role="button"]']) {
      try {
        const button = await page.$(selector)
        if (button) { await button.click(); break }
      } catch (_) {}
    }
    await new Promise(resolve => setTimeout(resolve, 5000))
    const context = browser.defaultBrowserContext?.()
    const cookies = await context?.cookies?.().catch(() => null) || await page.cookies().catch(() => [])
    const headers = {
      Referer: url,
      Origin: new URL(url).origin,
      ...(cookies.length ? { Cookie: cookies.map(cookie => `${cookie.name}=${cookie.value}`).join('; ') } : {}),
    }
    downloadLog(mediaUrl ? 'resolución headless encontró medio' : 'resolución headless sin medio', {
      host: mediaUrl ? hostOf(mediaUrl) : hostOf(url),
    })
    return mediaUrl ? { url: mediaUrl, headers } : null
  } catch (error) {
    downloadLog('resolución headless fallida', { host: hostOf(url), error: error.message })
    console.warn('[nidl browser resolver]', error.message)
    return null
  } finally {
    try { if (page) await page.close() } catch (_) {}
    try { if (browser) await browser.close() } catch (_) {}
  }
}

async function downloadHlsWithFallback(candidate, url, basePath, referer, onStatus) {
  try {
    return await downloadHls(url, `${basePath}.mp4`, referer, candidate.headers)
  } catch (firstError) {
    downloadLog('HLS directo falló; intentando fallback headless', { servidor: candidate.server || 'servidor', host: hostOf(url), error: firstError.message })
    const browserResult = await resolveWithBrowser(candidate.url || url, referer, onStatus)
    if (!browserResult?.url) {
      downloadLog('fallback headless no resolvió el HLS', { servidor: candidate.server || 'servidor' })
      throw firstError
    }
    if (browserResult.url === url || isHlsUrl(browserResult.url)) {
      return downloadHls(browserResult.url, `${basePath}.mp4`, browserResult.headers?.Referer || referer, browserResult.headers)
    }
    const resolved = await fetchCandidate({ ...candidate, url: browserResult.url }, basePath, onStatus)
    return resolved.filePath
  }
}

function extractMediaUrl(html, baseUrl) {
  const $ = cheerio.load(html)
  const candidates = []
  $('video[src], video source[src], source[src], [data-src], [data-file], [data-video], [data-source]').each((_, element) => {
    const value = $(element).attr('src') || $(element).attr('data-src') || $(element).attr('data-file') || $(element).attr('data-video') || $(element).attr('data-source')
    if (value) candidates.push(value)
  })
  const patterns = [
    /sources?\s*:\s*\[\s*\{[^}]*(?:file|src)\s*:\s*['"]([^'"]+)['"]/i,
    /"(?:file|source|video)"\s*:\s*"([^"]+)"/i,
    /(?:file|videoSrc|video_url)\s*[:=]\s*['"]([^'"]+)['"]/i,
    /(https?:\\?\/\\?\/[^\s"'<>]+\.(?:mp4|m3u8)(?:\?[^\s"'<>]*)?)/i,
  ]
  for (const pattern of patterns) {
    const match = html.match(pattern)
    if (match?.[1]) candidates.push(match[1])
  }
  for (const raw of candidates) {
    const decoded = String(raw).replace(/\\u0026/g, '&').replace(/\\\//g, '/').replace(/&amp;/g, '&')
    try {
      const absolute = new URL(decoded, baseUrl).href
      if (/\.(?:mp4|m3u8|webm|mkv)(?:[?#]|$)|\/m3u8\//i.test(absolute)) return absolute
    } catch (_) {}
  }
  return null
}

async function readLimitedText(stream, maxBytes = 4 * 1024 * 1024) {
  const chunks = []
  let total = 0
  for await (const chunk of stream) {
    total += chunk.length
    if (total > maxBytes) {
      stream.destroy?.()
      throw new Error('La página del servidor es demasiado grande para analizarla.')
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}


// ─── Megaup y Vimeos (verificado 2026-12-25) ───────────────────────────────
// Megaup: la página del archivo trae en un script el enlace final
// download.megaup.net/?url=<token> y un temporizador corto (2 s). El
// enlace final puede dar desafío Cloudflare según la IP de salida.
// Vimeos: /d/<code> lista calidades (_x 1080p, _h 720p, _n 480p, _l 360p)
// con tamaño; /d/<code>_<sufijo> trae un formulario POST (op=download_orig,
// hash) protegido por Turnstile: sin token el POST devuelve la misma
// página pidiendo verificación y el resolver falla con ese motivo.

async function resolveMegaupUrl(url) {
  const res = await axios.get(url, {
    timeout: 30_000,
    headers: { 'User-Agent': UA, Referer: 'https://www.poseidonhd2.co/' },
    proxy: false,
    validateStatus: status => status >= 200 && status < 400,
  })
  const html = String(res.data ?? '')
  const match = html.match(/https:\/\/download\.megaup\.net\/\?url=[^'"\s]+/)
  if (!match) throw new Error('Megaup no trajo enlace de descarga en la página.')
  const timerSec = Math.min(15, Number(html.match(/download-timer-seconds'\)\.html\((\d+)\)/)?.[1]) || 2)
  if (timerSec > 0) await new Promise(resolve => setTimeout(resolve, timerSec * 1000))
  return { url: match[0].replace(/&amp;/g, '&'), headers: { Referer: url } }
}

function parseVimeosQualities(html, baseUrl) {
  const $ = cheerio.load(html)
  const qualities = []
  $('a[data-download-nav="quality"][href]').each((_, el) => {
    const href = $(el).attr('href')
    const label = $(el).attr('aria-label') || $(el).text()
    const quality = label.match(/(\d{3,4}p)/i)?.[1] || null
    const sizeText = $(el).text().match(/([\d.,]+)\s*(GB|MB)/i)
    const sizeBytes = sizeText
      ? Math.round(Number(sizeText[1].replace(',', '.')) * (sizeText[2].toUpperCase() === 'GB' ? 1024 ** 3 : 1024 ** 2))
      : null
    if (href) qualities.push({ url: new URL(href, baseUrl).href, quality, sizeBytes })
  })
  return qualities
}

async function resolveVimeosUrl(url, preferredQuality) {
  const headers = { 'User-Agent': 'Mozilla/5.0', Referer: 'https://www.poseidonhd2.co/' }
  const page = await axios.get(url, { timeout: 30_000, headers, proxy: false, validateStatus: s => s >= 200 && s < 400 })
  const qualities = parseVimeosQualities(String(page.data ?? ''), url)
  if (!qualities.length) throw new Error('Vimeos no listó calidades de descarga.')
  const wanted = String(preferredQuality || '').toLowerCase()
  const chosen = qualities.find(q => wanted && q.quality?.toLowerCase() === wanted)
    || qualities.find(q => q.quality === '720p')
    || qualities.find(q => q.quality === '480p')
    || qualities[qualities.length - 1]
  const formPage = await axios.get(chosen.url, { timeout: 30_000, headers: { ...headers, Referer: url }, proxy: false, validateStatus: s => s >= 200 && s < 400 })
  const $ = cheerio.load(String(formPage.data ?? ''))
  const fields = {}
  $('form[data-download-form] input[type="hidden"]').each((_, el) => { fields[$(el).attr('name')] = $(el).attr('value') || '' })
  if (!fields.op || !fields.hash) throw new Error('Vimeos no trajo formulario de descarga.')
  const post = await axios.post(chosen.url, new URLSearchParams(fields), {
    timeout: 30_000,
    headers: { ...headers, Referer: chosen.url, 'Content-Type': 'application/x-www-form-urlencoded' },
    proxy: false,
    maxRedirects: 0,
    validateStatus: s => s >= 200 && s < 400,
  }).catch(err => err.response || Promise.reject(err))
  const location = post.headers?.location
  if (location && /^https?:\/\//i.test(location)) {
    return { url: location, sizeBytes: chosen.sizeBytes, quality: chosen.quality, headers: { Referer: chosen.url } }
  }
  const html = String(post.data ?? '')
  const direct = html.match(/https?:\/\/[^'"\s]+\.(?:mp4|mkv)(?:\?[^'"\s]*)?/i)?.[0]
  if (direct) return { url: direct.replace(/&amp;/g, '&'), sizeBytes: chosen.sizeBytes, quality: chosen.quality, headers: { Referer: chosen.url } }
  if (/turnstile|verificación de seguridad/i.test(html)) {
    throw new Error('Vimeos pide verificación Turnstile para descargar.')
  }
  throw new Error('Vimeos no entregó enlace directo.')
}

async function fetchWithExistingDownloader(candidate, url, basePath, onStatus, maxBytes = MAX_DOWNLOAD_BYTES) {
  const token = candidate.token || resolveServerToken(candidate)
  const outputPath = `${basePath}.mp4`
  if (token === 'voe') {
    const plugin = await import('../../cmds/downloads/voe-dl.js')
    const voe = plugin.parseVoeUrl(url)
    if (!plugin.isKnownVoeMirrorUrl(url)) throw new Error('El enlace no pertenece a un mirror Voe reconocido.')
    const tempDir = await fs.promises.mkdtemp(path.join(TEMP_DIR, 'nidl-voe-'))
    try {
      onStatus?.('Descargando con el plugin Voe…')
      const result = await plugin.downloadVoeWithMirrorFailover(voe, tempDir)
      await fs.promises.rename(result.outputPath, outputPath)
    } finally {
      await fs.promises.rm(tempDir, { recursive: true, force: true })
    }
    return { filePath: outputPath, extension: '.mp4', mimetype: 'video/mp4' }
  }
  if (token === 'byse') {
    const plugin = await import('../../cmds/downloads/byse-dl.js')
    onStatus?.('Descargando con el plugin Byse…')
    return plugin.downloadByseFile(url, outputPath)
  }
  if (token === 'mp4upload') {
    const plugin = await import('../../cmds/downloads/mp4upload-dl.js')
    onStatus?.('Descargando con el plugin MP4Upload…')
    return plugin.downloadMp4UploadFile(url, outputPath)
  }
  if (token === 'mixdrop') {
    const plugin = await import('../../cmds/downloads/mixdrop-dl.js')
    onStatus?.('Descargando con el plugin Mixdrop…')
    return plugin.downloadMixdropFile(url, outputPath)
  }
  if (token === 'doodstream') {
    const plugin = await import('../../cmds/downloads/doodstream-dl.js')
    onStatus?.('Descargando con el plugin DoodStream…')
    return plugin.downloadDoodStreamFile(url, outputPath)
  }
  if (token === 'streamwish') {
    const plugin = await import('../../cmds/downloads/streamwish-dl.js')
    onStatus?.('Descargando con el plugin StreamWish…')
    return plugin.downloadStreamWishFile(normalizeStreamWishUrl(url), outputPath)
  }
  if (token === 'vidhide') {
    const plugin = await import('../../cmds/downloads/vidhide-dl.js')
    onStatus?.('Descargando con el plugin VidHide…')
    return plugin.downloadVidHideFile(url, outputPath)
  }
  if (token === '1fichier') {
    const plugin = await import('../../cmds/downloads/onefichier-dl.js')
    onStatus?.('Descargando con el plugin 1fichier…')
    return plugin.downloadOneFichierFile(url, basePath, { maxBytes })
  }
  if (token === 'filemoon') {
    const plugin = await import('../../cmds/downloads/filemoon-dl.js')
    onStatus?.('Descargando con el plugin Filemoon…')
    return plugin.downloadFilemoonFile(url, outputPath)
  }
  if (token === 'hexload') {
    const plugin = await import('../../cmds/downloads/hexload-dl.js')
    onStatus?.('Descargando con el plugin Hexload…')
    return plugin.downloadHexloadFile(url, outputPath)
  }
  if (token === 'lulustream') {
    const plugin = await import('../../cmds/downloads/lulustream-dl.js')
    onStatus?.('Descargando con el plugin Lulustream…')
    return plugin.downloadLulustreamFile(url, outputPath)
  }
  if (token === 'netu') {
    const plugin = await import('../../cmds/downloads/netu-dl.js')
    onStatus?.('Descargando con el plugin Netu…')
    return plugin.downloadNetuFile(url, outputPath)
  }
  if (token === 'uqload') {
    const plugin = await import('../../cmds/downloads/uqload-dl.js')
    onStatus?.('Descargando con el plugin Uqload…')
    return plugin.downloadUqloadFile(url, outputPath)
  }
  if (token === 'savefiles') {
    const plugin = await import('../../cmds/downloads/savefiles-dl.js')
    onStatus?.('Descargando con el plugin Savefiles…')
    return plugin.downloadSavefilesFile(url, outputPath)
  }
  if (token === 'gofile') {
    const plugin = await import('../../cmds/downloads/gofile-dl.js')
    onStatus?.('Descargando con el plugin Gofile…')
    return plugin.downloadGofileFile(url, outputPath)
  }
  if (token === 'cloud') {
    const plugin = await import('../../cmds/downloads/cloudfile-dl.js')
    onStatus?.('Descargando con el plugin Cloud (1CloudFile)…')
    return plugin.downloadCloudfileFile(url, outputPath)
  }
  if (token === 'megaup' || token === 'vimeos') {
    onStatus?.(`Resolviendo ${token === 'megaup' ? 'Megaup' : 'Vimeos'}…`)
    const direct = token === 'megaup'
      ? await resolveMegaupUrl(url)
      : await resolveVimeosUrl(url, candidate.quality)
    downloadLog('enlace directo resuelto', { servidor: token, host: hostOf(direct.url), tamaño: direct.sizeBytes ? formatBytes(direct.sizeBytes) : 'desconocido' })
    if (direct.sizeBytes && direct.sizeBytes > maxBytes) {
      throw new Error(`El archivo de ${token} supera el límite (${formatBytes(direct.sizeBytes)}).`)
    }
    return fetchCandidate({ ...candidate, url: direct.url, headers: direct.headers, direct: true }, basePath, onStatus, maxBytes)
  }
  if (token === 'mediafire') {
    const plugin = await import('../../cmds/downloads/downloader-mediafire.js')
    onStatus?.('Descargando con el plugin Mediafire…')
    return plugin.downloadMediafireFile(url, outputPath)
  }
  return null
}

async function fetchCandidate(candidate, basePath, onStatus, maxBytes = MAX_DOWNLOAD_BYTES) {
  let url = normalizeCandidateUrl(candidate.url, candidate.server)
  if (!url) throw new Error('URL de servidor no válida.')
  downloadLog('abriendo candidato', {
    servidor: candidate.server || 'servidor',
    tipo: candidate.kind || 'stream',
    calidad: candidate.quality || 'no indicada',
    host: hostOf(url),
  })
  const origin = new URL(url).origin
  let referer = `${origin}/`
  try {
    const playerPage = new URL(candidate.url)
    if (String(candidate.server || '').trim().toLowerCase() === 'hls' &&
      playerPage.hostname === new URL(url).hostname && playerPage.pathname.startsWith('/play/')) {
      referer = playerPage.href
    }
  } catch (_) {}
  let filePath = `${basePath}.mp4`

  const pluginDownload = candidate.direct ? null : await fetchWithExistingDownloader(candidate, url, basePath, onStatus, maxBytes)
  if (pluginDownload) return pluginDownload

  if (isMegaCandidate(candidate, url)) {
    return { filePath: await downloadMega(url, filePath, onStatus, maxBytes), extension: '.mp4', mimetype: 'video/mp4' }
  }

  if (isHlsUrl(url)) {
    downloadLog('candidato detectado como HLS', { servidor: candidate.server || 'servidor' })
    onStatus?.(`Convirtiendo stream HLS de ${candidate.server}…`)
    return { filePath: await downloadHlsWithFallback(candidate, url, basePath, referer, onStatus), extension: '.mp4', mimetype: 'video/mp4' }
  }

  onStatus?.(`Abriendo servidor ${candidate.server}…`)
  const response = await axios.get(url, {
    responseType: 'stream',
    timeout: Math.min(DOWNLOAD_TIMEOUT_MS, 180_000),
    maxRedirects: 8,
    headers: {
      'User-Agent': UA,
      Accept: '*/*',
      Referer: candidate.url ? `${new URL(candidate.url).origin}/` : referer,
      ...(candidate.headers || {}),
    },
    validateStatus: status => status >= 200 && status < 400,
  })
  const finalUrl = response.request?.res?.responseUrl || url
  const contentType = String(response.headers['content-type'] || '').toLowerCase()
  const contentLength = Number(response.headers['content-length'] || 0)
  downloadLog('respuesta del servidor', {
    servidor: candidate.server || 'servidor',
    status: response.status,
    contentType: contentType || 'no indicado',
    tamañoEsperado: contentLength ? formatBytes(contentLength) : 'desconocido',
  })
  if (contentLength > maxBytes) {
    response.data.destroy()
    throw new Error(`El archivo supera el límite configurado de ${Math.round(MAX_DOWNLOAD_BYTES / 1024 / 1024)} MB.`)
  }

  if (isHlsUrl(finalUrl, contentType)) {
    response.data.destroy()
    filePath = `${basePath}.mp4`
    onStatus?.(`Convirtiendo stream HLS de ${candidate.server}…`)
    return { filePath: await downloadHlsWithFallback(candidate, finalUrl, basePath, referer, onStatus), extension: '.mp4', mimetype: 'video/mp4' }
  }

  if (/text\/html|application\/json|application\/javascript|text\/plain/i.test(contentType)) {
    downloadLog('respuesta HTML; buscando video directo', { servidor: candidate.server || 'servidor' })
    const html = await readLimitedText(response.data)
    const mediaUrl = extractMediaUrl(html, finalUrl)
    if (mediaUrl && mediaUrl !== finalUrl) {
      downloadLog('medio extraído de HTML', { servidor: candidate.server || 'servidor', host: hostOf(mediaUrl) })
      return fetchCandidate({ ...candidate, url: mediaUrl }, basePath, onStatus, maxBytes)
    }
    const browserResult = await resolveWithBrowser(finalUrl, referer, onStatus)
    if (browserResult?.url && browserResult.url !== finalUrl) {
      return fetchCandidate({ ...candidate, url: browserResult.url, headers: browserResult.headers }, basePath, onStatus, maxBytes)
    }
    throw new Error(`No pude extraer un video directo de ${candidate.server}.`)
  }

  const extension = extensionFor(finalUrl, contentType)
  filePath = `${basePath}${extension}`
  let downloadedBytes = 0
  const progressStep = Math.max(10 * 1024 * 1024, contentLength ? Math.ceil(contentLength / 20) : 25 * 1024 * 1024)
  let nextProgressAt = progressStep
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      downloadedBytes += chunk.length
      if (downloadedBytes > maxBytes) {
        callback(new Error(`El archivo supera el límite configurado de ${Math.round(maxBytes / 1024 / 1024)} MB.`))
      } else {
        if (downloadedBytes >= nextProgressAt) {
          const percent = contentLength ? Math.min(100, Math.round(downloadedBytes / contentLength * 100)) : null
          downloadLog('progreso de descarga directa', {
            servidor: candidate.server || 'servidor',
            descargado: formatBytes(downloadedBytes),
            porcentaje: percent == null ? 'n/d' : `${percent}%`,
          })
          nextProgressAt += progressStep
        }
        callback(null, chunk)
      }
    },
  })
  try {
    await pipeline(response.data, limiter, fs.createWriteStream(filePath))
  } catch (error) {
    await fs.promises.rm(filePath, { force: true })
    throw error
  }
  const stat = await fs.promises.stat(filePath)
  downloadLog('descarga directa completada', {
    servidor: candidate.server || 'servidor',
    archivo: path.basename(filePath),
    tamaño: formatBytes(stat.size),
  })
  if (stat.size < MIN_VALID_BYTES) {
    await fs.promises.rm(filePath, { force: true })
    throw new Error(`La descarga de ${candidate.server} quedó incompleta o no era un video.`)
  }
  const mimetype = extension === '.webm' ? 'video/webm' : extension === '.mkv' ? 'video/x-matroska' : extension === '.mov' ? 'video/quicktime' : 'video/mp4'
  return { filePath, extension, mimetype }
}

function listCandidates(data, variant, preferredQuality = null, serverPriority = null) {
  // Prioridad por llamada (p. ej. /lat-all: mediafire, mega, gofile
  // primero); sin ella manda la PRIORITY global de siempre.
  const preferred = Array.isArray(serverPriority)
    ? serverPriority.map(token => String(token || '').toLowerCase()).filter(Boolean)
    : []
  const key = String(variant || 'SUB').toUpperCase() === 'DUB' ? 'DUB' : 'SUB'
  const stream = data?.streamLinks?.[key] || data?.servers?.[key.toLowerCase()] || []
  const downloads = data?.downloadLinks?.[key] || []
  const candidates = [
    ...stream.map(item => ({ ...item, kind: 'stream' })),
    ...downloads.map(item => ({ ...item, kind: 'descarga' })),
  ]
    .filter(item => {
      if (!item?.url) return false
      const token = resolveServerToken(item)
      if (!ENABLED_SERVERS.has(token)) return false
      item.token = token
      const identity = `${item.server || ''} ${item.url}`.toLowerCase()
      return !DISABLED_SERVERS.some(token => identity.includes(token))
    })
  const seen = new Set()
  return candidates
    .filter(item => {
      const url = safeHttpUrl(item.url)
      if (!url || seen.has(url)) return false
      seen.add(url)
      return true
    })
    .sort((a, b) => {
      if (preferred.length) {
        const preferredRank = item => {
          const index = preferred.indexOf(item.token || resolveServerToken(item))
          return index < 0 ? preferred.length : index
        }
        const preferredDifference = preferredRank(a) - preferredRank(b)
        if (preferredDifference) return preferredDifference
      }
      const explicit = (Number(a.priority) || 0) - (Number(b.priority) || 0)
      if (explicit) return explicit
      const serverPriority = item => {
        const index = PRIORITY.indexOf(item.token || resolveServerToken(item))
        return index < 0 ? PRIORITY.length : index
      }
      const priorityDifference = serverPriority(a) - serverPriority(b)
      if (priorityDifference) return priorityDifference
      if (preferredQuality) {
        const qualityRank = item => item.quality && String(item.quality).toLowerCase().includes(String(preferredQuality).toLowerCase()) ? 0 : 1
        const qualityDifference = qualityRank(a) - qualityRank(b)
        if (qualityDifference) return qualityDifference
      }
      return (a.kind === 'descarga' ? 0 : 1) - (b.kind === 'descarga' ? 0 : 1)
    })
}

async function downloadEpisodeFile(episodeUrl, options = {}) {
  const normalizedEpisodeUrl = safeHttpUrl(episodeUrl)
  if (!normalizedEpisodeUrl) throw new Error('La URL del episodio no es válida.')
  const variant = String(options.variant || 'SUB').toUpperCase() === 'DUB' ? 'DUB' : 'SUB'
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_DOWNLOAD_BYTES
  const apiKeys = options.apiKeys || {}
  downloadLog('solicitando enlaces de episodio', {
    título: options.title || 'Anime',
    episodio: options.episode || 'n/d',
    variante: variant,
    calidadPreferida: options.quality || 'automática',
    host: hostOf(normalizedEpisodeUrl),
    límite: formatBytes(maxBytes),
    tiempoLímiteMin: Math.round(DOWNLOAD_TIMEOUT_MS / 60_000),
    apiConfiguradas: Object.entries(apiKeys).filter(([, value]) => Boolean(value)).map(([name]) => name),
  })
  const provider = providerForUrl(normalizedEpisodeUrl)
  if (!provider) throw new Error('La URL del episodio no es de VerAnimes, LatAnime, MonosChinos ni PoseidonHD.')
  const response = await provider.lib.getEpisodeLinks(normalizedEpisodeUrl, true)
  const candidates = listCandidates(response?.data, variant, options.quality, options.serverPriority)
  downloadLog('enlaces de episodio recibidos', {
    variante: variant,
    cantidad: candidates.length,
    servidores: candidates.map(item => ({ nombre: item.server || 'servidor', tipo: item.kind, calidad: item.quality || 'n/d' })),
  })
  if (!candidates.length) throw new Error(`${provider.name} no encontró enlaces para la variante ${variant}.`)

  await fs.promises.mkdir(TEMP_DIR, { recursive: true })
  const basePath = path.join(TEMP_DIR, `${safePart(options.title)}-ep${safePart(options.episode || response?.data?.episode || 'x')}-${randomUUID()}`)
  const errors = []
  for (const candidate of candidates) {
    downloadLog('intentando servidor', {
      servidor: candidate.server || 'servidor',
      tipo: candidate.kind,
      calidad: candidate.quality || 'n/d',
    })
    options.onStatus?.(`Probando ${candidate.server || 'servidor'} (${variant})…`)
    try {
      const downloadedFile = await fetchCandidate(candidate, basePath, options.onStatus, maxBytes)
      const file = needsWhatsAppCompatibility(candidate)
        ? await normalizeVideoForWhatsApp(downloadedFile.filePath, basePath, options.onStatus)
        : downloadedFile
      const stat = await fs.promises.stat(file.filePath)
      if (stat.size < MIN_VALID_BYTES || stat.size > maxBytes) {
        await fs.promises.rm(file.filePath, { force: true })
        throw new Error('El archivo descargado no tiene un tamaño válido.')
      }
      downloadLog('candidato completado', {
        servidor: candidate.server || 'servidor',
        archivo: path.basename(file.filePath),
        tamaño: formatBytes(stat.size),
      })
      return {
        ...file,
        fileName: `${safePart(options.title)}-ep${safePart(options.episode || response?.data?.episode || 'x')}${file.extension}`,
        fileSize: stat.size,
        server: candidate.server || 'servidor',
        variant,
      }
    } catch (error) {
      downloadLog('candidato fallido', { servidor: candidate.server || 'servidor', error: error.message })
      errors.push(`${candidate.server || 'servidor'}: ${error.message}`)
      for (const extension of ['.mp4', '.webm', '.mkv', '.mov', '.m4v', '.avi', '.flv', '.bin', '.compatible.mp4']) {
        await fs.promises.rm(`${basePath}${extension}`, { force: true })
      }
    }
  }
  downloadLog('ningún servidor completó la descarga', { cantidadIntentos: candidates.length, fallos: errors.length })
  throw new Error(`No pude completar la descarga desde los servidores disponibles. ${errors.slice(0, 4).join(' | ')}`)
}

async function cleanupDownloadFile(filePath) {
  if (!filePath) return
  try {
    await fs.promises.rm(filePath, { force: true })
    downloadLog('archivo temporal eliminado', { archivo: path.basename(filePath) })
  } catch (error) {
    downloadLog('no se pudo eliminar temporal', { archivo: path.basename(filePath), error: error.message })
  }
}

module.exports = {
  downloadEpisodeFile,
  cleanupDownloadFile,
  MAX_DOWNLOAD_BYTES,
  // Ganchos de prueba (no usados por el bot).
  _resolveServerToken: resolveServerToken,
  _providerForUrl: providerForUrl,
  _normalizeStreamWishUrl: normalizeStreamWishUrl,
  _listCandidates: listCandidates,
  _resolveMegaupUrl: resolveMegaupUrl,
  _resolveVimeosUrl: resolveVimeosUrl,
  _parseVimeosQualities: parseVimeosQualities,
}
