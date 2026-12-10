// latanime.cjs — proveedor LatAnime (https://latanime.org) para nidl.
// Misma interfaz que animev1.cjs: searchAnime(query), getAnimeInfo(url),
// getEpisodeLinks(url) -> { success, data: { streamLinks, downloadLinks } }.
// - Búsqueda: GET /buscar?q=<query> (form <form method="get"
//   action="https://latanime.org/buscar"><input name="q">). Cada versión
//   es una entrada separada: "Fool Night Latino" y "Fool Night
//   Castellano" (/anime/<slug>), con título en <h3>, idioma en
//   <span class="opacity-75"> e imagen en /thumbs/imagen/<slug>-*.jpg.
// - Serie: /anime/<slug> — título, "Audio Latino|Castellano", "Episodios:
//   N", "Temporadas y versiones disponibles" (enlace a la otra versión) y
//   "Lista de Capítulos" con enlaces /ver/<slug>-episodio-<n>.
// - Episodio: /ver/<slug>-episodio-<n> — streams en
//   <a class="play-video" data-player="<base64 del embed>">nombre</a> y
//   descargas directas en <a class="direct-link" href="...">nombre</a>.
// - Idiomas: Latino/Castellano -> DUB; sin sufijo -> SUB provisional.
//   (La versión se elige por entrada: el bot busca la entrada Latino o
//   Castellano según lo que pida el usuario; `dub` = Latino por defecto.)
// - LatAnime está detrás de Cloudflare: fetchHtml intenta axios directo y,
//   si responde 403/429 o desafío anti-bot, usa Firecrawl como respaldo.
const cheerio = require('cheerio')
const { fetchHtml } = require('./fetch-html.cjs')

class ApiError extends Error {
  constructor(statusCode, message, details) {
    super(message)
    this.name = 'ApiError'
    this.statusCode = statusCode
    this.details = details
  }
}

const BASE = 'https://latanime.org'

function resolveAbsoluteUrl(urlCandidate, base = BASE) {
  if (!urlCandidate || typeof urlCandidate !== 'string') return null
  try {
    return new URL(urlCandidate, base).toString()
  } catch (_error) {
    return null
  }
}

function slugFromUrl(url) {
  try {
    const pathname = new URL(url).pathname
    const segments = pathname.split('/').filter(Boolean)
    return segments[segments.length - 1] || ''
  } catch (_error) {
    return ''
  }
}

function languageFromTitle(title, slug = '') {
  const text = `${title || ''} ${slug || ''}`.toLowerCase()
  if (/\bcastellano\b/.test(text)) return 'castellano'
  if (/\blatino\b/.test(text)) return 'latino'
  return null
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[​\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function filterSearchResultsByQuery(results, query) {
  const normalizedQuery = normalizeText(query)
  if (!normalizedQuery) return results.slice(0, 20)
  const queryTerms = normalizedQuery.split(/\s+/).filter((term) => term.length >= 2 || /^\d$/.test(term))
  const scored = []
  for (const result of results) {
    const title = normalizeText(result.title)
    const slug = normalizeText(result.slug)
    const combined = `${title} ${slug}`.trim()
    const titleTokens = combined.split(/\s+/).filter(Boolean)
    const phraseMatch = title === normalizedQuery || slug === normalizedQuery ||
      title.includes(normalizedQuery) || slug.includes(normalizedQuery)
    const termMatches = (term) => {
      const variants = [term]
      if (term.length >= 5 && term.endsWith('s')) variants.push(term.slice(0, -1))
      return titleTokens.some((token) => variants.some((variant) => token === variant || token.startsWith(variant)))
    }
    const matchedTerms = queryTerms.filter(termMatches)
    const allTermsMatch = queryTerms.length > 0 && matchedTerms.length === queryTerms.length
    if (phraseMatch || allTermsMatch || (queryTerms.length === 1 && matchedTerms.length === 1)) {
      scored.push({ result, score: (phraseMatch ? 20 : 0) + matchedTerms.length * 4 })
    }
  }
  scored.sort((a, b) => b.score - a.score)
  const kept = scored.map((item) => item.result)
  // Hermanos de la misma obra: mismo criterio que en veranimes.cjs — una
  // entrada no puntuada se conserva si comparte con una conservada ≥2
  // segmentos iniciales del slug y ≥10 caracteres de prefijo común (las
  // temporadas/variantes de un mismo anime usan el nombre japonés y no
  // siempre contienen los términos buscados).
  const keptSlugs = kept.map((item) => String(item.slug || '').split('-').filter(Boolean))
  for (const result of results) {
    if (kept.includes(result)) continue
    const segments = String(result.slug || '').split('-').filter(Boolean)
    const sibling = keptSlugs.some((keptSeg) => {
      let common = 0
      while (common < keptSeg.length && common < segments.length && keptSeg[common] === segments[common]) common++
      return common >= 2 && keptSeg.slice(0, common).join('-').length >= 10
    })
    if (sibling) kept.push(result)
  }
  return kept.slice(0, 20)
}

function parseSearchHtml(html, query) {
  const $ = cheerio.load(html)
  const results = []
  const seenUrls = new Set()
  const pushResult = (url, title, image) => {
    if (!url || seenUrls.has(url)) return
    const cleanTitle = String(title || '').trim()
    if (!cleanTitle) return
    seenUrls.add(url)
    results.push({
      id: null,
      title: cleanTitle,
      slug: slugFromUrl(url),
      url,
      image: image || null,
      backdrop: null,
      type: null,
      score: null,
      status: null,
      year: null,
      language: languageFromTitle(cleanTitle, slugFromUrl(url)),
    })
  }
  // Tarjetas de resultados: <a href="/anime/<slug>"><div class="series">
  // ...<h3>Título</h3><span class="opacity-75">Latino|Castellano</span>.
  $('.series').each((_, card) => {
    const anchor = $(card).closest('a[href*="/anime/"]')
    const href = anchor.attr('href')
    if (!href) return
    const url = resolveAbsoluteUrl(href)
    if (!url || !/\/anime\/[^/?#]+$/i.test(new URL(url).pathname)) return
    const title = $(card).find('h3').first().text().trim()
    const img = $(card).find('img').first()
    pushResult(url, title, resolveAbsoluteUrl(img.attr('src') || img.attr('data-src')))
  })
  // Respaldo: cualquier enlace a /anime/<slug> con texto.
  if (!results.length) {
    $('a[href*="/anime/"]').each((_, element) => {
      const url = resolveAbsoluteUrl($(element).attr('href'))
      if (!url || !/\/anime\/[^/?#]+$/i.test(new URL(url).pathname)) return
      const title = ($(element).attr('title') || $(element).text() || '').trim()
      const img = $(element).find('img').first()
      pushResult(url, title, resolveAbsoluteUrl(img.attr('src') || img.attr('data-src')))
    })
  }
  return filterSearchResultsByQuery(results, query)
}

function parseSeriesHtml(html, url) {
  const $ = cheerio.load(html)
  const slug = slugFromUrl(url)
  const rawTitle = $('h1').first().text().trim() ||
    ($('title').text() || '').replace(/\s*[-–|]\s*Latanime\s*$/i, '').replace(/^Ver\s+/i, '').trim() ||
    null
  const title = rawTitle
  const image = resolveAbsoluteUrl($('meta[property="og:image"]').attr('content')) ||
    resolveAbsoluteUrl($('img[src*="/thumbs/imagen/"]').first().attr('src') || $('img[src*="/thumbs/imagen/"]').first().attr('data-src'))
  const bodyText = $.root().text()
  const totalMatch = bodyText.match(/Episodios:\s*(\d+)/i)
  const episodes = []
  const seenNumbers = new Set()
  $('a[href*="-episodio-"]').each((_, element) => {
    const href = $(element).attr('href')
    const episodeUrl = resolveAbsoluteUrl(href)
    if (!episodeUrl) return
    const numberMatch = episodeUrl.match(/-episodio-(\d+)(?:[/?#]|$)/i)
    if (!numberMatch) return
    const number = Number(numberMatch[1])
    if (!Number.isFinite(number) || number <= 0 || seenNumbers.has(number)) return
    seenNumbers.add(number)
    const text = $(element).text().replace(/\s+/g, ' ').trim()
    episodes.push({
      id: null,
      number,
      title: text || `Episodio ${number}`,
      url: episodeUrl,
    })
  })
  episodes.sort((a, b) => a.number - b.number)
  const total = totalMatch ? Number(totalMatch[1]) : episodes.length
  return {
    id: null,
    title,
    titleJapanese: null,
    description: ($('meta[name="description"]').attr('content') || '').trim() || null,
    image,
    backdrop: null,
    status: null,
    type: null,
    year: null,
    startDate: null,
    endDate: null,
    score: null,
    votes: null,
    totalEpisodes: total || episodes.length,
    malId: null,
    trailer: null,
    genres: [],
    episodes,
    language: languageFromTitle(title, slug),
  }
}

function decodeBase64Url(value) {
  const cleaned = String(value || '').trim()
  if (!cleaned) return null
  try {
    const decoded = Buffer.from(cleaned, 'base64').toString('utf8').trim()
    return /^https?:\/\//i.test(decoded) ? decoded : null
  } catch (_error) {
    return null
  }
}

function parseEpisodeHtml(html, url) {
  const $ = cheerio.load(html)
  const rawTitle = $('h1').first().text().trim() ||
    ($('title').text() || '').replace(/\s*[-–|]\s*Latanime\s*$/i, '').trim() ||
    ''
  const language = languageFromTitle(rawTitle, slugFromUrl(url))
  const variant = language ? 'DUB' : 'SUB'
  const episodeMatch = String(url || '').match(/-episodio-(\d+)(?:[/?#]|$)/i) ||
    rawTitle.match(/episodio\s+(\d+)/i)
  const episodeNumber = episodeMatch ? Number(episodeMatch[1]) : null
  const streamLinks = { SUB: [], DUB: [] }
  const downloadLinks = { SUB: [], DUB: [] }

  $('a.play-video[data-player]').each((_, element) => {
    const embedUrl = decodeBase64Url($(element).attr('data-player'))
    if (!embedUrl) return
    const server = $(element).text().replace(/\s+/g, ' ').trim() || 'Servidor'
    if (streamLinks[variant].some((item) => item.url === embedUrl)) return
    streamLinks[variant].push({ server, url: embedUrl })
  })
  $('a.direct-link[href]').each((_, element) => {
    const linkUrl = resolveAbsoluteUrl($(element).attr('href'))
    if (!linkUrl || !/^https?:\/\//i.test(linkUrl)) return
    const server = $(element).text().replace(/\s+/g, ' ').trim() || 'Descarga'
    if (downloadLinks[variant].some((item) => item.url === linkUrl)) return
    downloadLinks[variant].push({ server, url: linkUrl })
  })
  return {
    id: null,
    episode: episodeNumber,
    title: rawTitle || `Episodio ${episodeNumber || '?'}`,
    season: null,
    variants: {
      SUB: streamLinks.SUB.length > 0 || downloadLinks.SUB.length > 0 ? 1 : 0,
      DUB: streamLinks.DUB.length > 0 || downloadLinks.DUB.length > 0 ? 1 : 0,
    },
    publishedAt: null,
    servers: { sub: streamLinks.SUB, dub: streamLinks.DUB },
    streamLinks,
    downloadLinks,
    language,
  }
}

async function searchAnime(query) {
  const cleanQuery = String(query || '').trim()
  if (!cleanQuery) throw new ApiError(400, 'Se requiere el parametro q')
  const searchUrl = `${BASE}/buscar?q=${encodeURIComponent(cleanQuery)}`
  let html
  try {
    html = await fetchHtml(searchUrl)
  } catch (error) {
    throw new ApiError(500, 'No se pudo obtener contenido desde LatAnime', error.message)
  }
  const results = parseSearchHtml(html, cleanQuery)
  return { success: true, data: { query: cleanQuery, results, count: results.length }, source: 'html' }
}

async function getAnimeInfo(urlCandidate) {
  if (!urlCandidate || typeof urlCandidate !== 'string') throw new ApiError(400, 'URL invalida')
  let html
  try {
    html = await fetchHtml(urlCandidate)
  } catch (error) {
    throw new ApiError(500, 'No se pudo obtener contenido desde LatAnime', error.message)
  }
  const data = parseSeriesHtml(html, urlCandidate)
  if (!data.title && !data.episodes.length) throw new ApiError(404, 'No se encontro informacion del anime')
  return { success: true, data, source: 'html' }
}

async function getEpisodeLinks(urlCandidate) {
  if (!urlCandidate || typeof urlCandidate !== 'string') throw new ApiError(400, 'URL invalida')
  let html
  try {
    html = await fetchHtml(urlCandidate)
  } catch (error) {
    throw new ApiError(500, 'No se pudo obtener contenido desde LatAnime', error.message)
  }
  const data = parseEpisodeHtml(html, urlCandidate)
  return { success: true, data, source: 'html' }
}

module.exports = {
  searchAnime,
  getAnimeInfo,
  getEpisodeLinks,
  BASE,
  // Ganchos de prueba (no usados por el bot).
  _parseSearchHtml: parseSearchHtml,
  _parseSeriesHtml: parseSeriesHtml,
  _parseEpisodeHtml: parseEpisodeHtml,
}
