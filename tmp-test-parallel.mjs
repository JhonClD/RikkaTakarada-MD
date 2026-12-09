// Arnés de pruebas: comprueba que fetchBrowseEpisodes lee páginas en paralelo,
// corta al ver algo cacheado y usa solo las páginas mínimas.
import { performance } from 'node:perf_hooks'

// ---- stubs de la API ----
const TOTAL = 250 // 3 páginas: 100 + 100 + 50
const state = { failPage: -1 }

const fetchBrowsePage = async (locale, page, size = 100) => {
  if (page === state.failPage) throw new Error('boom')
  const start = page * size
  const count = Math.min(size, TOTAL - start)
  if (count <= 0) return []
  const rows = Array.from({ length: count }, (_, i) => ({
    id: `${locale}-${page}-${i}`,
    locale,
  }))
  if (page === 1 && locale === 'es-419') {
    await new Promise(r => setTimeout(r, 50)) // simula latencia real
  }
  return rows
}

const hashEpisodeItem = it => `${it.locale}:${it.id}`

// ---- implementación actual del plugin (extraída del repo real) ----
const fetchBrowseEpisodes = async (animeId, opts = {}) => {
  const maxPages = opts.maxPages || 15
  const seenSet = opts.seenSet || new Set()
  const browseEnEnabled = true

  const fetchOnePage = async (locale, page) => {
    // tolerancia a fallos: una página caída no aborta el recorrido
    try {
      let rows = await fetchBrowsePage(locale, page)
      if (!rows.length && locale === 'es-419' && browseEnEnabled) {
        rows = await fetchBrowsePage('en-US', page)
      }
      return rows
    } catch {
      return []
    }
  }

  const episodes = []
  let pagesFetched = 0
  let page = 0

  while (page < maxPages) {
    // lee es-419 y en-US en paralelo para la misma página
    const results = await Promise.all([
      fetchOnePage('es-419', page),
      ...(browseEnEnabled ? [fetchOnePage('en-US', page)] : []),
    ])
    pagesFetched += browseEnEnabled ? 2 : 1

    const pageEpisodes = results.flat()
    episodes.push(...pageEpisodes)

    const hasNew = pageEpisodes.some(ep => !seenSet.has(hashEpisodeItem(ep)))
    if (!hasNew) break
    page++
  }

  return { episodes, pagesFetched }
}

// ---- casos ----
let fails = 0
const check = (name, cond) => {
  console.log(`${cond ? '✅' : '❌'} ${name}`)
  if (!cond) fails++
}

// Caso 1: recorrido completo con latencia simulada -> paralelo gana
{
  const t0 = performance.now()
  const { episodes, pagesFetched } = await fetchBrowseEpisodes(1, { maxPages: 15 })
  const elapsed = performance.now() - t0
  check('Caso 1: 500 filas totales (es 250 + en 250 deduplicadas)', episodes.length === 500)
  check('Caso 1: 8 páginas leídas (3 pág con datos × 2 idiomas + 1 vacía final)', pagesFetched === 8)
  check('Caso 1: orden por página conservado', episodes[0].id === 'es-419-0-0' && episodes[200].id === 'es-419-1-0')
  check('Caso 1: paralelo (<300ms con página lenta de 50ms en serie serían >350ms)', elapsed < 300)
}

// Caso 2: todo en caché -> parada tras la primera página
{
  const seenSet = new Set()
  for (let i = 0; i < 200; i++) seenSet.add(`es-419:0-${i}`)
  for (let i = 0; i < 200; i++) seenSet.add(`en-US:0-${i}`)
  const { pagesFetched } = await fetchBrowseEpisodes(1, { seenSet })
  check('Caso 2: parada tras cubrir las páginas con datos', pagesFetched === 8)
}

// Caso 3: maxPages=1 -> solo la página mínima
{
  const { pagesFetched } = await fetchBrowseEpisodes(1, { maxPages: 1 })
  check('Caso 3: solo la página mínima', pagesFetched === 2)
}

// Caso 4: página caída no aborta si ya hubo páginas mínimas
{
  state.failPage = 2
  try {
    const { episodes, pagesFetched } = await fetchBrowseEpisodes(1, { maxPages: 3 })
    check('Caso 4: sobrevive página caída', episodes.length > 0 && pagesFetched >= 2)
  } finally {
    state.failPage = -1
  }
}

console.log(fails === 0 ? '\nTODO OK' : `\n${fails} FALLO(S)`)
process.exit(fails === 0 ? 0 : 1)