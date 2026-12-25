// cinecalidad.cjs — CineCalidad (películas y series latino/castellano).
// Verificado en vivo 2026-12-25: cinecalidad.ec -> www.cinecalidad.am
// (WordPress/DooPlay). UA simple; UA Chrome completo dio una vez
// «500 Database Error», por eso no se usa fetch-html.cjs (UA Chrome).
// - Portada: tarjetas .item.movies (3 promos adsanalytics con clase
//   naadb y href #base64: se filtran; las reales van a /ver-pelicula/ o
//   /ver-serie/). Sin fechas: novedades por slug contra vistos.
// - Serie: la tarjeta trae temporada/episodio (.last-s/.last-ep) y enlaza
//   a la ficha; el capítulo vive en /ver-el-episodio/tmdb-<id>-s<T>-e<E>/.
// - Ficha: panel #panel_descarga con enlaces de descarga e idioma en
//   .pane_descripcion («Audio latino en calidad Dual 1080p»). Película:
//   enlaces tras ?download=<base64> propio que devuelve una página
//   mínima con el enlace final. Capítulo: enlaces directos en el HTML.
// - Panel #panel_online: reproductores (Vimeos embed, Videoapp); el embed
//   de Vimeos se convierte a su página de descarga /d/<code>.
const axios = require('axios')
const cheerio = require('cheerio')

const BASE_URL = 'https://www.cinecalidad.am'
const UA = 'Mozilla/5.0'
const HTTP_TIMEOUT_MS = 20_000

async function getHtml(url) {
  const res = await axios.get(url, {
    timeout: HTTP_TIMEOUT_MS,
    headers: { 'User-Agent': UA, 'Accept-Language': 'es-419,es;q=0.9' },
    maxRedirects: 5,
    proxy: false,
    validateStatus: (status) => status >= 200 && status < 400,
  })
  return String(res.data ?? '')
}

function absoluteUrl(href, base = `${BASE_URL}/`) {
  try { return new URL(String(href || ''), base).href } catch (_) { return '' }
}

function slugFromUrl(url) {
  try {
    const parts = new URL(url).pathname.split('/').filter(Boolean)
    return decodeURIComponent(parts[parts.length - 1] || '')
  } catch (_) { return '' }
}

// Portada -> recientes. id estable para vistos: película por slug;
// capítulo por slug de serie + temporada/episodio (la misma serie vuelve
// a la portada con cada capítulo nuevo).
function parseLatestHtml(html) {
  const $ = cheerio.load(html)
  const items = []
  const seen = new Set()
  $('.item.movies').each((_, el) => {
    const card = $(el)
    if (card.hasClass('naadb')) return // promo adsanalytics
    const href = card.find('a[href*="/ver-pelicula/"], a[href*="/ver-serie/"]').first().attr('href') || ''
    const url = absoluteUrl(href)
    const m = url.match(/\/(ver-pelicula|ver-serie)\/([^/]+)\/?$/)
    if (!m) return
    const tipo = m[1] === 'ver-serie' ? 'serie' : 'pelicula'
    const slug = decodeURIComponent(m[2])
    const titulo = card.find('.in_title').first().text().trim()
      || card.find('img').attr('alt')?.trim()
      || slug.replace(/[-_]+/g, ' ')
    const yearText = card.find('.home_post_content p').map((__, p) => $(p).text().trim()).get()
      .find((t) => /^(19|20)\d{2}$/.test(t))
    const img = card.find('img').first()
    const imgSrc = img.attr('data-src') || img.attr('src') || ''
    const imgUrl = imgSrc && !imgSrc.startsWith('data:') ? absoluteUrl(imgSrc) : ''
    const generos = card.find('.home_post_cat a').map((__, a) => $(a).text().trim()).get().filter(Boolean)
    const calidad = card.find('.squal').first().text().trim() || null
    const season = Number(card.find('.last-s').first().text().match(/(\d+)/)?.[1]) || null
    const episode = Number(card.find('.last-ep').first().text().match(/(\d+)/)?.[1]) || null
    const id = tipo === 'serie' && episode
      ? `cine:serie:${slug}:s${season || 1}e${episode}`
      : `cine:${tipo}:${slug}`
    if (seen.has(id)) return
    seen.add(id)
    items.push({
      id,
      tipo,
      slug,
      titulo,
      year: yearText ? Number(yearText) : null,
      generos,
      calidad,
      season: tipo === 'serie' ? (season || 1) : null,
      episode: tipo === 'serie' ? episode : null,
      imgUrl,
      url,
    })
  })
  return items
}

async function fetchLatest() {
  const html = await getHtml(`${BASE_URL}/`)
  const items = parseLatestHtml(html)
  if (!items.length) throw new Error('La portada de CineCalidad no trajo tarjetas')
  return items
}

// Ficha de serie -> URL del capítulo s<T>e<E> (tmdb-<id>-s1-e8).
function parseEpisodeUrl(html, season, episode) {
  const $ = cheerio.load(html)
  let found = null
  $('a[href*="/ver-el-episodio/"]').each((_, el) => {
    if (found) return
    const href = absoluteUrl($(el).attr('href'))
    const m = href.match(/-s(\d+)-e(\d+)\/?$/i)
    if (m && Number(m[1]) === Number(season) && Number(m[2]) === Number(episode)) found = href
  })
  return found
}

async function resolveItemUrl(item) {
  if (!item || item.tipo !== 'serie') return item?.url || null
  if (/\/ver-el-episodio\//.test(item.url)) return item.url
  const html = await getHtml(item.url)
  return parseEpisodeUrl(html, item.season || 1, item.episode)
}

// ?download=<base64> de película -> página mínima con el enlace final.
async function resolveDownloadRedirect(url) {
  const html = await getHtml(url)
  const $ = cheerio.load(html)
  // El enlace final va en data-href de a.link (href="#"); el otro enlace
  // externo de la página es el Telegram del sitio, no la descarga.
  const dataHref = $('a.link[data-href]').first().attr('data-href')
  if (dataHref && /^https?:\/\//i.test(dataHref)) return dataHref
  let final = null
  $('a[href^="http"]').each((_, el) => {
    if (final) return
    const href = $(el).attr('href')
    if (href && !/cinecalidad\.(am|ec)|t\.me/i.test(href)) final = href
  })
  return final
}

function idiomaFromText(text) {
  const t = String(text || '').toLowerCase()
  if (/castellano|españa/.test(t)) return 'castellano'
  if (/latino/.test(t)) return 'latino'
  if (/subtitulado|original/.test(t)) return 'subtitulado'
  return null
}

// Ficha (película o capítulo) -> enlaces de descarga agrupados.
// Devuelve también la forma que espera nidl-download.cjs
// ({ data: { downloadLinks: { SUB: [...] }, streamLinks: { SUB: [] } } })
// vía getEpisodeLinks().
async function getDownloadLinks(url) {
  const html = await getHtml(url)
  const $ = cheerio.load(html)
  const pane = $('#panel_descarga')
  const descripcion = pane.find('.pane_descripcion').text().replace(/\s+/g, ' ').trim()
  const idioma = idiomaFromText(descripcion)
  const calidad = descripcion.match(/(Dual\s*\d{3,4}p|WEB-?DL\s*\d{3,4}p|\d{3,4}p|Webrip|Full HD|HD)/i)?.[1] || null

  const links = []
  const anchors = pane.find('a[href]').toArray()
  for (const el of anchors) {
    const a = $(el)
    const href = absoluteUrl(a.attr('href'), url)
    if (!href || href.startsWith('#')) continue
    const li = a.find('li').first()
    const server = (li.clone().children().remove().end().text() || a.text()).replace(/\s+/g, ' ').trim()
    const note = li.find('span').text().replace(/\s+/g, ' ').trim()
    if (!server || /utorrent|torrent/i.test(server)) continue
    let finalUrl = href
    if (/[?&]download=/.test(href)) {
      finalUrl = await resolveDownloadRedirect(href).catch(() => null)
      if (!finalUrl) continue
    }
    links.push({
      server,
      url: finalUrl,
      idioma,
      calidad: note && !/contraseña/i.test(note) ? note : calidad,
      password: /contraseña:\s*(\S+)/i.test(note) ? note.match(/contraseña:\s*(\S+)/i)[1] : null,
    })
  }

  // Vimeos de VER ONLINE -> página de descarga /d/<code> (calidades con
  // tamaño; el POST final pide Turnstile, queda como candidato).
  $('#panel_online li.dooplay_player_option').each((_, el) => {
    const embed = $(el).attr('data-option') || ''
    const m = embed.match(/vimeos\.net\/embed-([a-z0-9]+)\.html/i)
    if (!m) return
    const downloadUrl = `https://vimeos.net/d/${m[1]}`
    if (!links.some((l) => l.url === downloadUrl)) {
      links.push({ server: 'Vimeos', url: downloadUrl, idioma, calidad, password: null })
    }
  })

  const ogTitle = $('meta[property="og:title"]').attr('content') || ''
  const titulo = ogTitle
    .replace(/^Ver online gratis\s+/i, '')
    .replace(/^Ver\s+(.+?)\s+Online Gratis.*$/i, '$1')
    .replace(/\s*⚜️?\s*Cinecalidad\s*$/i, '')
    .trim() || null
  return { titulo, descripcion, idioma, calidad, links }
}

async function getEpisodeLinks(url) {
  const { links } = await getDownloadLinks(url)
  return {
    data: {
      downloadLinks: { SUB: links, DUB: [] },
      streamLinks: { SUB: [], DUB: [] },
    },
  }
}

module.exports = {
  BASE_URL,
  fetchLatest,
  parseLatestHtml,
  parseEpisodeUrl,
  resolveItemUrl,
  getDownloadLinks,
  getEpisodeLinks,
}
