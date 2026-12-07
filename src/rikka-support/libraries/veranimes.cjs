// veranimes.cjs — proveedor VerAnimes (https://wwv.veranimes.net) para nidl.
// Misma interfaz que animev1.cjs: searchAnime(query), getAnimeInfo(url),
// getEpisodeLinks(url) -> { success, data: { streamLinks, downloadLinks } }.
// - Búsqueda: GET /animes?buscar=<query> (form <form action="./animes">
//   con <input name="buscar">). Resultados en <article class="li"> con
//   <a href="./anime/<slug>" title="..."> e <img data-src="...webp">.
// - Serie: /anime/<slug> — título en <h1>, nº de episodios en
//   <span data-ep="N"> y en el JS `var eps = ["N",...,"1"]`; los enlaces
//   de episodios se construyen como /ver/<slug>-<n>.
// - Episodio: /ver/<slug>-<n> — los enlaces de descarga van en el atributo
//   data-dwn de <a class="d"> como JSON con entidades HTML:
//   [["voe",0,"https://voe.sx/..."],...]. En v1 solo se usan esos enlaces
//   (son de descarga directa y los plugins ya saben bajarlos); los embeds
//   de stream (iframe con data-encrypt) no se resuelven.
// - Idioma: la serie normal es SUB; la variante `-latino` es DUB (latino).
const cheerio = require('cheerio')
const axios = require('axios')
const { fetchHtml } = require('./fetch-html.cjs')

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'

class ApiError extends Error {
  constructor(statusCode, message, details) {
    super(message)
    this.name = 'ApiError'
    this.statusCode = statusCode
    this.details = details
  }
}

const BASE = 'https://wwv.veranimes.net'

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

function languageFromSlug(slug) {
  return /-latino$/i.test(String(slug || '')) ? 'latino' : null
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
  // Hermanos de la misma obra: VerAnimes lista temporadas y variantes como
  // entradas separadas que comparten el tallo del slug, pero sus títulos
  // usan el nombre japonés sin el título en inglés (ej. "Ore dake Level
  // Up na Ken Season 2" no contiene "solo leveling" y el filtro de arriba
  // la descartaría, perdiendo la T2). Se conserva una entrada no
  // puntuada si comparte con una conservada ≥2 segmentos iniciales del
  // slug y ≥10 caracteres de prefijo común.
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
  $('article.li').each((_, article) => {
    const link = $(article).find('a[href*="/anime/"]').first()
    const href = link.attr('href')
    if (!href) return
    const url = resolveAbsoluteUrl(href)
    if (!url || seenUrls.has(url)) return
    const title = (link.attr('title') || link.text() || '').trim()
    if (!title) return
    const img = $(article).find('img').first()
    const image = resolveAbsoluteUrl(img.attr('data-src') || img.attr('src'))
    const type = $(article).find('figure span').first().text().trim() || null
    seenUrls.add(url)
    results.push({
      id: null,
      title,
      slug: slugFromUrl(url),
      url,
      image,
      backdrop: null,
      type,
      score: null,
      status: null,
      year: null,
    })
  })
  // Respaldo por si cambia el marcado: cualquier enlace a /anime/<slug>.
  if (!results.length) {
    $('a[href*="/anime/"]').each((_, element) => {
      const href = $(element).attr('href')
      const url = resolveAbsoluteUrl(href)
      if (!url || seenUrls.has(url) || !/\/anime\/[^/?#]+$/i.test(new URL(url).pathname)) return
      const title = ($(element).attr('title') || $(element).text() || '').trim()
      if (!title) return
      seenUrls.add(url)
      results.push({ id: null, title, slug: slugFromUrl(url), url, image: null, backdrop: null, type: null, score: null, status: null, year: null })
    })
  }
  return filterSearchResultsByQuery(results, query)
}

function parseSeriesHtml(html, url) {
  const $ = cheerio.load(html)
  const slug = slugFromUrl(url)
  const title = $('h1').first().text().trim() ||
    ($('meta[property="og:title"]').attr('content') || '').replace(/\s*- VerAnime\s*$/i, '').replace(/^Ver\s+/i, '').trim() ||
    null
  const image = resolveAbsoluteUrl($('meta[property="og:image"]').attr('content')) ||
    resolveAbsoluteUrl($('img[src*="/cdn/img/anime/"]').first().attr('data-src') || $('img[src*="/cdn/img/anime/"]').first().attr('src'))
  let total = null
  const dataEp = $('[data-ep]').first().attr('data-ep')
  if (dataEp && Number(dataEp) > 0) total = Number(dataEp)
  let episodeNumbers = []
  const epsMatch = html.match(/var\s+eps\s*=\s*\[([^\]]*)\]/)
  if (epsMatch) {
    episodeNumbers = [...new Set(epsMatch[1].split(',').map((item) => Number(item.replace(/["'\s]/g, ''))).filter((n) => Number.isFinite(n) && n > 0))]
  }
  if (!episodeNumbers.length && total) {
    episodeNumbers = Array.from({ length: total }, (_, i) => i + 1)
  }
  episodeNumbers.sort((a, b) => a - b)
  const episodes = episodeNumbers.map((number) => ({
    id: null,
    number,
    title: `Episodio ${number}`,
    url: `${BASE}/ver/${slug}-${number}`,
  }))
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
    language: languageFromSlug(slug),
  }
}

function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\\\//g, '/')
}

function parseEpisodeHtml(html, url) {
  const $ = cheerio.load(html)
  const slug = slugFromUrl(url)
  const epMatch = slug.match(/-(\d+)$/)
  const episodeNumber = epMatch ? Number(epMatch[1]) : null
  const baseSlug = epMatch ? slug.slice(0, -(epMatch[1].length + 1)) : slug
  const language = languageFromSlug(baseSlug)
  const variant = language === 'latino' ? 'DUB' : 'SUB'
  const title = `Episodio ${episodeNumber || '?'}`

  const streamLinks = { SUB: [], DUB: [] }
  const downloadLinks = { SUB: [], DUB: [] }
  const rawDwn = $('[data-dwn]').first().attr('data-dwn')
  if (rawDwn) {
    try {
      const entries = JSON.parse(decodeHtmlEntities(rawDwn))
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (!Array.isArray(entry) || entry.length < 3) continue
          const server = String(entry[0] || '').trim()
          const linkUrl = resolveAbsoluteUrl(String(entry[2] || '').trim())
          if (!server || !linkUrl || !/^https?:\/\//i.test(linkUrl)) continue
          if (downloadLinks[variant].some((item) => item.url === linkUrl)) continue
          downloadLinks[variant].push({ server, url: linkUrl })
        }
      }
    } catch (_error) {
      // data-dwn con formato inesperado: se devuelve vacío y el
      // descargador informará que no hay enlaces para la variante.
    }
  }
  const streamOptionsKey = $('ul.opt[data-encrypt]').first().attr('data-encrypt') || null
  return {
    id: null,
    episode: episodeNumber,
    title,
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
    streamOptionsKey,
  }
}

// Las opciones de stream (Voe, Netu, Uqload, Lulustream, Filemoon...)
// no vienen en el HTML inicial: se cargan por AJAX POST a /process con
// {acc:'opt', i:<data-encrypt>}. La respuesta son <li encrypt="<hex de la
// URL>" title="<Servidor>">. Si falla, se devuelven solo los enlaces de
// data-dwn; nunca rompe la llamada.
function hexDecode(value) {
  const clean = String(value || '').trim()
  if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length % 2 !== 0) return null
  try {
    let out = ''
    for (let i = 0; i < clean.length; i += 2) out += String.fromCharCode(parseInt(clean.substr(i, 2), 16))
    return /^https?:\/\//i.test(out) ? out : null
  } catch (_error) {
    return null
  }
}

function parseStreamOptionsHtml(html, variant) {
  const $ = cheerio.load(String(html || ''))
  const links = []
  $('li[encrypt][title]').each((_, element) => {
    const url = hexDecode($(element).attr('encrypt'))
    const server = ($(element).attr('title') || '').trim()
    if (!url || !server) return
    if (links.some((item) => item.url === url)) return
    links.push({ server, url })
  })
  return links
}

async function fetchStreamOptions(episodeUrl, encryptHex) {
  if (!encryptHex) return []
  try {
    const res = await axios.post(`${BASE}/process`, new URLSearchParams({ acc: 'opt', i: String(encryptHex) }).toString(), {
      timeout: 15000,
      maxRedirects: 5,
      proxy: false,
      headers: {
        'User-Agent': UA,
        Accept: '*/*',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'X-Requested-With': 'XMLHttpRequest',
        Referer: episodeUrl,
      },
      validateStatus: (status) => status >= 200 && status < 400,
    })
    return parseStreamOptionsHtml(String(res.data || ''), null)
  } catch (_error) {
    return []
  }
}

async function searchAnime(query) {
  const cleanQuery = String(query || '').trim()
  if (!cleanQuery) throw new ApiError(400, 'Se requiere el parametro q')
  const searchUrl = `${BASE}/animes?buscar=${encodeURIComponent(cleanQuery)}`
  let html
  try {
    html = await fetchHtml(searchUrl)
  } catch (error) {
    throw new ApiError(500, 'No se pudo obtener contenido desde VerAnimes', error.message)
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
    throw new ApiError(500, 'No se pudo obtener contenido desde VerAnimes', error.message)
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
    throw new ApiError(500, 'No se pudo obtener contenido desde VerAnimes', error.message)
  }
  const data = parseEpisodeHtml(html, urlCandidate)
  // Opciones de stream vía /process (Netu, Uqload, Lulustream... solo
  // existen ahí; data-dwn no las trae). Se suman a streamLinks.
  const variant = data.language === 'latino' ? 'DUB' : 'SUB'
  const extraStreams = await fetchStreamOptions(urlCandidate, data.streamOptionsKey)
  for (const link of extraStreams) {
    if (!data.streamLinks[variant].some((item) => item.url === link.url)) {
      data.streamLinks[variant].push(link)
    }
  }
  data.variants[variant] = data.streamLinks[variant].length > 0 || data.downloadLinks[variant].length > 0 ? 1 : 0
  delete data.streamOptionsKey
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
  _parseStreamOptionsHtml: parseStreamOptionsHtml,
  _hexDecode: hexDecode,
}
