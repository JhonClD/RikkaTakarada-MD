// monoschinos.cjs — proveedor MonosChinos (https://monoschinos.st) para
// /mono-all (orden de CID 2026-12-25). Misma interfaz que veranimes.cjs:
// searchAnime(query), getAnimeInfo(url), getEpisodeLinks(url) ->
// { success, data: { streamLinks, downloadLinks } }.
// - Búsqueda: GET /buscar?q=<query>. Resultados en <a class="card-wrap">
//   a /anime/<slug> con <img alt="Título" data-src="...webp">. Los slugs
//   llevan idioma y temporada: oshi-no-ko-s3-sub-espanol,
//   oshi-no-ko-2nd-season-sub-espanol, cowboy-bebop-sub-espanol.
// - Serie: /anime/<slug> — título en <h1>, portada en og:image y la
//   lista de episodios NO viene en el HTML: se carga por AJAX desde
//   <div class="caplist" data-ajax=".../ajax/ajax_pagination/<id>">,
//   que devuelve { paginate_url, perpage, eps:[{num}] }; cada página
//   GET <paginate_url>?p=N devuelve { caps:[{episodio,url,thumb}] }.
//   Si el AJAX falla, se construyen las URLs /ver/<base>-episodio-<n>
//   solo si se conoce el total (no se conoce: queda vacío).
// - Episodio: /ver/<base>-episodio-<n> — servidores de stream en
//   <button class="srv play-video" data-player="<base64 de la URL
//   embed>">nombre</button> (mega, savefiles=streamhls.to, voe,
//   mp4upload, dsvplay, byse, hexload, uqload, videobin, ok...) y
//   enlaces de descarga en <a class="direct-link" href="...">Nombre</a>
//   (Mega, Mediafire, Gofile, Savefiles, 1fichier, Solidfiles...).
// - Idioma: -sub-espanol = SUB; -latino/-castellano serían DUB.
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

const BASE = 'https://monoschinos.st'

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
  const value = String(slug || '').toLowerCase()
  if (/-latino(?:-|$)/.test(value)) return 'latino'
  if (/-castellano(?:-|$)/.test(value)) return 'castellano'
  return 'sub'
}

function normalizeText(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// Mismo criterio que veranimes.cjs: frase completa o todos los
// términos, más hermanos de la misma obra (temporadas con el mismo
// tallo de slug) para no perder la T2/T3 al buscar el título base.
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
  $('a.card-wrap[href*="/anime/"], a[href*="/anime/"]').each((_, element) => {
    const href = $(element).attr('href')
    const url = resolveAbsoluteUrl(href)
    if (!url || seenUrls.has(url)) return
    let pathname = ''
    try { pathname = new URL(url).pathname } catch (_) { return }
    if (!/^\/anime\/[^/?#]+$/i.test(pathname)) return
    const img = $(element).find('img').first()
    const title = (img.attr('alt') || $(element).attr('title') || '').trim()
    if (!title) return
    const image = resolveAbsoluteUrl(img.attr('data-src') || img.attr('src'))
    seenUrls.add(url)
    const slug = slugFromUrl(url)
    results.push({
      id: null,
      title,
      slug,
      url,
      image: image && !/\/img\/anime\.png$/i.test(image) ? image : null,
      backdrop: null,
      type: null,
      score: null,
      status: null,
      year: null,
      language: languageFromSlug(slug),
    })
  })
  return filterSearchResultsByQuery(results, query)
}

async function fetchJson(url, referer) {
  const res = await axios.get(url, {
    timeout: 15000,
    maxRedirects: 5,
    proxy: false,
    headers: {
      'User-Agent': UA,
      Accept: 'application/json, text/javascript, */*; q=0.01',
      'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
      'X-Requested-With': 'XMLHttpRequest',
      ...(referer ? { Referer: referer } : {}),
    },
    validateStatus: (status) => status >= 200 && status < 400,
  })
  return typeof res.data === 'string' ? JSON.parse(res.data) : res.data
}

// Episodios por AJAX (ajax_pagination + caplist paginado). Devuelve
// [] si algo falla: la ficha sin episodios se reporta como no cargada.
async function fetchEpisodes(ajaxUrl, referer) {
  if (!ajaxUrl) return []
  try {
    const index = await fetchJson(ajaxUrl, referer)
    const total = Array.isArray(index?.eps) ? index.eps.length : 0
    const perpage = Number(index?.perpage) > 0 ? Number(index.perpage) : 50
    const paginateUrl = resolveAbsoluteUrl(index?.paginate_url)
    if (!total || !paginateUrl) return []
    const episodes = []
    const pages = Math.ceil(total / perpage)
    for (let page = 1; page <= pages; page++) {
      const data = await fetchJson(`${paginateUrl}?p=${page}`, referer)
      for (const cap of Array.isArray(data?.caps) ? data.caps : []) {
        const number = Number(cap?.episodio)
        const url = resolveAbsoluteUrl(cap?.url)
        if (!Number.isFinite(number) || number <= 0 || !url) continue
        if (episodes.some((ep) => ep.number === number)) continue
        episodes.push({ id: null, number, title: `Episodio ${number}`, url })
      }
    }
    episodes.sort((a, b) => a.number - b.number)
    return episodes
  } catch (_error) {
    return []
  }
}

function parseSeriesHtml(html, url) {
  const $ = cheerio.load(html)
  const slug = slugFromUrl(url)
  const title = $('h1').first().text().trim() ||
    ($('meta[property="og:title"]').attr('content') || '')
      .replace(/\s+Sub Español Online\s*- MonosChinos\s*$/i, '')
      .replace(/\s*-\s*MonosChinos\s*$/i, '')
      .trim() ||
    null
  const image = resolveAbsoluteUrl($('meta[property="og:image"]').attr('content'))
  const ajaxUrl = resolveAbsoluteUrl($('.caplist[data-ajax]').first().attr('data-ajax'))
  return { title, image, slug, ajaxUrl, language: languageFromSlug(slug) }
}

function decodeBase64Url(value) {
  const clean = String(value || '').trim()
  if (!clean) return null
  try {
    const decoded = Buffer.from(clean, 'base64').toString('utf8').trim()
    return /^https?:\/\//i.test(decoded) ? decoded : null
  } catch (_error) {
    return null
  }
}

function parseEpisodeHtml(html, url) {
  const $ = cheerio.load(html)
  const slug = slugFromUrl(url)
  const epMatch = slug.match(/-episodio-(\d+(?:\.\d+)?)$/i)
  const episodeNumber = epMatch ? Number(epMatch[1]) : null
  const language = languageFromSlug(slug)
  const variant = language === 'latino' || language === 'castellano' ? 'DUB' : 'SUB'
  const pageTitle = ($('title').first().text() || '')
    .replace(/\s+Sub Español\s*- MonosChinos\s*$/i, '')
    .replace(/\s*-\s*MonosChinos\s*$/i, '')
    .trim()
  const title = pageTitle || `Episodio ${episodeNumber || '?'}`

  const streamLinks = { SUB: [], DUB: [] }
  const downloadLinks = { SUB: [], DUB: [] }
  $('button.srv[data-player], button.play-video[data-player]').each((_, element) => {
    const linkUrl = decodeBase64Url($(element).attr('data-player'))
    const server = $(element).text().trim().toLowerCase()
    if (!linkUrl || !server) return
    if (streamLinks[variant].some((item) => item.url === linkUrl)) return
    streamLinks[variant].push({ server, url: linkUrl })
  })
  $('a.direct-link[href]').each((_, element) => {
    const linkUrl = resolveAbsoluteUrl($(element).attr('href'))
    const server = $(element).text().trim().toLowerCase()
    if (!linkUrl || !server || !/^https?:\/\//i.test(linkUrl)) return
    if (downloadLinks[variant].some((item) => item.url === linkUrl)) return
    downloadLinks[variant].push({ server, url: linkUrl })
  })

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
    throw new ApiError(500, 'No se pudo obtener contenido desde MonosChinos', error.message)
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
    throw new ApiError(500, 'No se pudo obtener contenido desde MonosChinos', error.message)
  }
  const parsed = parseSeriesHtml(html, urlCandidate)
  const episodes = await fetchEpisodes(parsed.ajaxUrl, urlCandidate)
  const data = {
    id: null,
    title: parsed.title,
    titleJapanese: null,
    description: null,
    image: parsed.image,
    backdrop: null,
    status: null,
    type: null,
    year: null,
    startDate: null,
    endDate: null,
    score: null,
    votes: null,
    totalEpisodes: episodes.length,
    malId: null,
    trailer: null,
    genres: [],
    episodes,
    language: parsed.language,
  }
  if (!data.title && !data.episodes.length) throw new ApiError(404, 'No se encontro informacion del anime')
  return { success: true, data, source: 'html' }
}

async function getEpisodeLinks(urlCandidate) {
  if (!urlCandidate || typeof urlCandidate !== 'string') throw new ApiError(400, 'URL invalida')
  let html
  try {
    html = await fetchHtml(urlCandidate)
  } catch (error) {
    throw new ApiError(500, 'No se pudo obtener contenido desde MonosChinos', error.message)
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
  _decodeBase64Url: decodeBase64Url,
  _languageFromSlug: languageFromSlug,
}
