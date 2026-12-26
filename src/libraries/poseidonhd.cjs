// poseidonhd.cjs — PoseidonHD (películas y series latino/castellano/sub).
// Verificado en vivo 2026-12-25: https://www.poseidonhd2.co/ (Next.js).
// - Listados: /peliculas y /episodios traen __NEXT_DATA__ con 24 ítems
//   cada uno (título, año/fecha, géneros, portada TMDB, slug). Sin fecha
//   de publicación: novedades por slug contra vistos, como tio-notify.
// - Ficha película /pelicula/<tmdbId>/<slug> y capítulo
//   /serie/<tmdbId>/<slug>/temporada/<T>/episodio/<E>: __NEXT_DATA__ con
//   videos { latino, spanish, english } y downloads [{ cyberlocker,
//   quality, language }]. Servidores vistos: voesx (Voe), doodstream y
//   1fichier, calidad HD (algún CAM).
// - Los enlaces van tras player.poseidonhd2.co/player.php?h=… o
//   download.php?h=… (anonimizador): la página trae en un script
//   `var url = 'https://voe.sx/e/…'` / `let url = "https://1fichier.com/?…"`,
//   sin acortador ni captcha. Se resuelve aquí mismo.
const axios = require('axios')

const BASE_URL = 'https://www.poseidonhd2.co'
const UA = 'Mozilla/5.0'
const HTTP_TIMEOUT_MS = 25_000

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

function pageProps(html) {
  const m = String(html || '').match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/)
  if (!m) throw new Error('PoseidonHD no trajo __NEXT_DATA__')
  const data = JSON.parse(m[1])
  return data?.props?.pageProps || {}
}

function yearFromDate(value) {
  const year = Number(String(value || '').slice(0, 4))
  return year >= 1900 && year <= 2100 ? year : null
}

// movies/1241478/jimmy -> /pelicula/1241478/jimmy
// series/224377/harry-potter/seasons/1/episodes/2
//   -> /serie/224377/harry-potter/temporada/1/episodio/2
function itemFromMovie(movie) {
  const slugParts = String(movie?.url?.slug || '').split('/').filter(Boolean)
  if (slugParts.length < 3) return null
  const [, tmdbId, slug] = slugParts
  return {
    id: `pose:pelicula:${tmdbId}:${slug}`,
    tipo: 'pelicula',
    slug,
    tmdbId,
    titulo: movie.titles?.name || slug.replace(/[-_]+/g, ' '),
    year: yearFromDate(movie.releaseDate),
    fecha: movie.releaseDate || null,
    generos: (movie.genres || []).map((g) => g.name).filter(Boolean),
    calidad: null,
    season: null,
    episode: null,
    imgUrl: movie.images?.poster || '',
    url: `${BASE_URL}/pelicula/${tmdbId}/${slug}`,
  }
}

function itemFromEpisode(ep) {
  const slugParts = String(ep?.url?.slug || '').split('/').filter(Boolean)
  // series/<id>/<slug>/seasons/<T>/episodes/<E>
  if (slugParts.length < 7) return null
  const [, tmdbId, slug, , seasonRaw, , episodeRaw] = slugParts
  const season = Number(seasonRaw) || 1
  const episode = Number(episodeRaw) || Number(ep.number) || null
  if (!episode) return null
  // title viene como «Harry Potter 1x2»: quitar el sufijo TxE.
  const titulo = String(ep.title || slug.replace(/[-_]+/g, ' '))
    .replace(new RegExp(`\\s+${season}x${episode}$`), '')
    .trim()
  return {
    id: `pose:serie:${tmdbId}:${slug}:s${season}e${episode}`,
    tipo: 'serie',
    slug,
    tmdbId,
    titulo,
    year: yearFromDate(ep.releaseDate),
    fecha: ep.releaseDate || null,
    generos: [],
    calidad: null,
    season,
    episode,
    imgUrl: ep.image || '',
    url: `${BASE_URL}/serie/${tmdbId}/${slug}/temporada/${season}/episodio/${episode}`,
  }
}

// Últimas películas + últimos capítulos (24 + 24), intercalados para que
// la lista de ejemplo mezcle ambos.
async function fetchLatest() {
  const [moviesHtml, episodesHtml] = await Promise.all([
    getHtml(`${BASE_URL}/peliculas`),
    getHtml(`${BASE_URL}/episodios`),
  ])
  const movies = (pageProps(moviesHtml).movies || []).map(itemFromMovie).filter(Boolean)
  const episodes = (pageProps(episodesHtml).episodes || []).map(itemFromEpisode).filter(Boolean)
  const items = []
  const seen = new Set()
  for (let i = 0; i < Math.max(movies.length, episodes.length); i++) {
    for (const item of [movies[i], episodes[i]]) {
      if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item) }
    }
  }
  if (!items.length) throw new Error('PoseidonHD no trajo novedades en los listados')
  return items
}

// player.php/download.php -> enlace final del servidor.
async function resolveRedirector(url) {
  const html = await getHtml(url)
  const m = html.match(/(?:var|let|const)\s+url\s*=\s*['"](https?:\/\/[^'"]+)['"]/)
  if (m) return m[1].replace(/&amp;/g, '&')
  return null
}

const SERVER_NAMES = { voesx: 'voe', voe: 'voe', doodstream: 'doodstream', '1fichier': '1fichier' }
const LANG_RANK = { latino: 0, castellano: 1, subtitulado: 2 }

function idiomaFromKey(key) {
  if (key === 'latino') return 'latino'
  if (key === 'spanish') return 'castellano'
  return 'subtitulado' // english = audio original con subtítulos
}
function idiomaFromLabel(label) {
  const t = String(label || '').toLowerCase()
  if (/latino/.test(t)) return 'latino'
  if (/español|castellano/.test(t)) return 'castellano'
  return 'subtitulado'
}

// Ficha (película o capítulo) -> enlaces resueltos, preferencia de idioma
// latino > castellano > subtitulado vía priority (nidl-download ordena
// primero por priority y luego por servidor).
async function getDownloadLinks(url) {
  const html = await getHtml(url)
  const props = pageProps(html)
  const obj = props.thisMovie || props.episode
  if (!obj) throw new Error('PoseidonHD no trajo ficha en la página')
  const titulo = obj.titles?.name
    || String(obj.title || '').replace(/\s+\d+x\d+$/, '').trim()
    || null

  const raw = []
  for (const [key, arr] of Object.entries(obj.videos || {})) {
    for (const video of arr || []) {
      raw.push({
        server: SERVER_NAMES[String(video.cyberlocker || '').toLowerCase()] || String(video.cyberlocker || ''),
        url: video.result,
        idioma: idiomaFromKey(key),
        calidad: video.quality || null,
        kind: 'stream',
      })
    }
  }
  for (const download of obj.downloads || []) {
    raw.push({
      server: SERVER_NAMES[String(download.cyberlocker || '').toLowerCase()] || String(download.cyberlocker || ''),
      url: download.result,
      idioma: idiomaFromLabel(download.language),
      calidad: download.quality || null,
      kind: 'descarga',
    })
  }

  // Resolver los anonimizadores en paralelo: en serie tardaba minutos.
  const resolved = await Promise.all(raw.map(async (link) => {
    if (!link.server || !link.url) return null
    let finalUrl = link.url
    if (/player\.poseidonhd2\.co\/(?:player|download)\.php/i.test(finalUrl)) {
      finalUrl = await resolveRedirector(finalUrl).catch(() => null)
      if (!finalUrl) return null
    }
    return { ...link, finalUrl }
  }))
  const links = []
  const seen = new Set()
  for (const link of resolved) {
    if (!link) continue
    const finalUrl = link.finalUrl
    const identity = `${link.server}|${link.idioma}|${finalUrl}`
    if (seen.has(identity)) continue
    seen.add(identity)
    links.push({
      server: link.server,
      url: finalUrl,
      idioma: link.idioma,
      calidad: link.calidad,
      kind: link.kind,
      priority: (LANG_RANK[link.idioma] ?? 3) * 100,
      password: null,
    })
  }
  links.sort((a, b) => a.priority - b.priority)
  const mejor = links[0] || null
  return {
    titulo,
    idioma: mejor?.idioma || null,
    calidad: mejor?.calidad || null,
    links,
  }
}

async function getEpisodeLinks(url) {
  const { links } = await getDownloadLinks(url)
  return {
    data: {
      downloadLinks: { SUB: links.filter((l) => l.kind === 'descarga'), DUB: [] },
      streamLinks: { SUB: links.filter((l) => l.kind === 'stream'), DUB: [] },
    },
  }
}

module.exports = {
  BASE_URL,
  fetchLatest,
  itemFromMovie,
  itemFromEpisode,
  resolveRedirector,
  getDownloadLinks,
  getEpisodeLinks,
}
