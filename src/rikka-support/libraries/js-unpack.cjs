// js-unpack.cjs — desempaquetado seguro de JS tipo P.A.C.K.E.R.
// (eval(function(p,a,c,k,e,d){...}('payload', radix, count, 'symtab'.split('|'))))
// sin usar eval: reconstruye la tabla de símbolos y sustituye los tokens.
// Lo usan los plugins que resuelven su video desde un bloque packed
// (Uqload y otros hosts de la misma familia). Copia la lógica de
// `unpackAll` de cmds/imported-rikka/downloads/mixdrop-dl.js.
function unpackPacker(payload, radix, count, symtab) {
  const table = new Map()
  const encode = (n) => {
    const d = n % radix
    const c = d > 35 ? String.fromCharCode(d + 29) : d.toString(36)
    return (n < radix ? '' : encode(Math.floor(n / radix))) + c
  }
  for (let i = Math.max(count, symtab.length) - 1; i >= 0; i -= 1) {
    const key = encode(i)
    table.set(key, symtab[i] || key)
  }
  return String(payload || '').replace(/\b\w+\b/g, (word) => (table.has(word) ? table.get(word) : word))
}

function unpackAll(html) {
  const outputs = []
  const re = /eval\(function\(p,a,c,k,e[,\w]*\)[\s\S]*?\}\s*\('((?:[^'\\]|\\.)*)',\s*(\d+),\s*(\d+),\s*'((?:[^'\\]|\\.)*)'\.split\('\|'\)/g
  for (const match of String(html || '').matchAll(re)) {
    try {
      const payload = match[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\')
      const radix = Number(match[2]) || 36
      const count = Number(match[3]) || 0
      const symtab = match[4].split('|')
      outputs.push(unpackPacker(payload, radix, count, symtab))
    } catch (_) {}
  }
  return outputs
}

// Extrae la primera URL .m3u8 de HTML crudo y/o de sus bloques packed.
function extractM3u8(html, baseUrl = '') {
  const chunks = [...unpackAll(html), String(html || '')]
  const patterns = [
    /sources?\s*:\s*\[\s*\{[^}]*?file\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i,
    /file\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i,
    /(https?:\\?\/\\?\/[^\s"'<>]+\.m3u8(?:\?[^\s"'<>]*)?)/i,
  ]
  for (const chunk of chunks) {
    const clean = chunk.replace(/\\\//g, '/').replace(/\\u0026/gi, '&')
    for (const pattern of patterns) {
      const match = clean.match(pattern)
      if (!match?.[1]) continue
      try {
        const url = new URL(match[1], baseUrl || undefined).href
        if (/^https?:\/\//i.test(url)) return url
      } catch (_) {}
    }
  }
  return null
}

module.exports = { unpackPacker, unpackAll, extractM3u8 }
