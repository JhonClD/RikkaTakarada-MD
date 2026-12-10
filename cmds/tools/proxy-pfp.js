import fs from 'fs/promises';
import path from 'path';
import net from 'net';
import tls from 'tls';
import dns from 'dns';
import { DATA_DIR } from '../../src/funcion/paths.js';

const PROXY_FILE = path.join(DATA_DIR, 'proxies.json');
const MAX_BATCH = 100;
const CONCURRENCY = 8;
const MAX_LINES = 25;

const CHECK = {
  timeout: 10000,
  insecure: false,
  targets: [
    { host: 'api.ipify.org', port: 443, path: '/' },
    { host: 'icanhazip.com', port: 443, path: '/' },
    { host: 'ifconfig.me', port: 443, path: '/ip' },
  ],
};

const SCHEMES = ['http', 'https', 'socks4', 'socks4a', 'socks5', 'socks5h'];
const AUTO_PROTOCOLS = ['http', 'socks5', 'socks4'];

class ProxyError extends Error {
  constructor(message, kind) {
    super(message);
    this.kind = kind;
  }
}
const RANK = { auth: 4, tunnel: 3, connect: 2, timeout: 1 };

function netErrorText(e) {
  const map = {
    ECONNREFUSED: 'conexión rechazada',
    ECONNRESET: 'conexión reiniciada por el proxy',
    ETIMEDOUT: 'tiempo agotado',
    ENOTFOUND: 'host no encontrado',
    EAI_AGAIN: 'host no encontrado (DNS)',
    EHOSTUNREACH: 'host inalcanzable',
    ENETUNREACH: 'red inalcanzable',
    EPIPE: 'conexión cerrada por el proxy',
  };
  if (map[e && e.code]) return map[e.code];
  if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|HOSTNAME_MISMATCH/i.test(String(e && e.code))) {
    return `certificado TLS no válido (${e.code})`;
  }
  return (e && (e.code || e.message)) || 'error de red';
}

const decode = (s) => {
  try { return decodeURIComponent(s); } catch { return s; }
};
const validPort = (p) => /^\d{1,5}$/.test(String(p)) && Number(p) >= 1 && Number(p) <= 65535;
const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

function validHost(h) {
  if (net.isIP(h)) return true;
  if (/^[\d.]+$/.test(h)) return false;
  return HOSTNAME_RE.test(h);
}

function parseBody(s, splitAt) {
  let user = '';
  let pass = '';
  let hostPort = s;
  let hasAt = false;
  const at = splitAt ? s.lastIndexOf('@') : -1;
  if (at !== -1) {
    hasAt = true;
    const cred = s.slice(0, at);
    hostPort = s.slice(at + 1);
    const c = cred.indexOf(':');
    user = decode(c === -1 ? cred : cred.slice(0, c));
    pass = c === -1 ? '' : decode(cred.slice(c + 1));
    if (!user) return { error: 'usuario vacío' };
  }

  let host;
  let port;
  let tail = [];
  if (hostPort.startsWith('[')) {
    const end = hostPort.indexOf(']');
    if (end === -1) return { error: 'IPv6 mal escrita' };
    host = hostPort.slice(1, end);
    const after = hostPort.slice(end + 1);
    if (!after.startsWith(':')) return { error: 'falta el puerto' };
    const parts = after.slice(1).split(':');
    port = parts[0];
    tail = parts.slice(1);
  } else {
    const parts = hostPort.split(':');
    host = parts[0];
    port = parts[1];
    tail = parts.slice(2);
  }

  if (port === undefined || port === '') return { error: 'falta el puerto' };
  if (!validPort(port)) return { error: `puerto inválido (${port})` };
  if (!host || !validHost(host)) return { error: `host inválido (${host || ''})` };

  if (hasAt) {
    if (tail.length) return { error: 'formato no reconocido' };
  } else if (tail.length === 1) {
    return { error: 'formato no reconocido (falta la contraseña)' };
  } else if (tail.length >= 2) {
    user = tail[0];
    pass = tail.slice(1).join(':');
  }

  return { proxy: { host: host.toLowerCase(), port: Number(port), user, pass } };
}

function parseProxy(input) {
  let s = String(input || '').trim();
  if (!s) return { error: 'vacío' };

  let protocol = null;
  const scheme = s.match(/^([a-z][a-z0-9+.-]*):\/\/(.*)$/i);
  if (scheme) {
    protocol = scheme[1].toLowerCase();
    if (!SCHEMES.includes(protocol)) return { error: `protocolo no soportado (${protocol})` };
    s = scheme[2];
  }
  s = s.replace(/\/+$/, '');
  if (!s) return { error: 'falta host:puerto' };

  let r = parseBody(s, true);
  if (r.error && s.includes('@')) {
    const alt = parseBody(s, false);
    if (!alt.error) r = alt;
  }
  if (r.error) return r;
  return { proxy: { protocol, ...r.proxy } };
}

const hostText = (p) => (p.host.includes(':') ? `[${p.host}]` : p.host);
const keyOf = (p) => `${p.host}:${p.port}:${p.user || ''}:${p.pass || ''}`;

const maskUrl = (p) =>
  `${p.protocol ? `${p.protocol}://` : ''}${p.user ? `${p.user}${p.pass ? ':***' : ''}@` : ''}${hostText(p)}:${p.port}`;

function createReader(socket) {
  let buf = Buffer.alloc(0);
  let failure = null;
  let pending = null;

  const settle = () => {
    if (!pending) return;
    const n = pending.measure(buf);
    if (n >= 0) {
      const p = pending;
      pending = null;
      const out = buf.subarray(0, n);
      buf = buf.subarray(n);
      p.resolve(out);
    } else if (failure) {
      const p = pending;
      pending = null;
      p.reject(failure);
    }
  };
  const onData = (d) => { buf = Buffer.concat([buf, d]); settle(); };
  const onError = (e) => { failure = new ProxyError(netErrorText(e), 'connect'); settle(); };
  const onClose = () => {
    failure = failure || new ProxyError('el proxy cerró la conexión', 'connect');
    settle();
  };
  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', onClose);

  const ask = (measure) => new Promise((resolve, reject) => {
    pending = { measure, resolve, reject };
    settle();
  });

  return {
    read: (n) => ask((b) => (b.length >= n ? n : -1)),
    readUntil: (marker, max = 16384) => ask((b) => {
      const i = b.indexOf(marker);
      if (i !== -1) return i + marker.length;
      return b.length > max ? b.length : -1;
    }),

    detach: () => {
      socket.removeListener('data', onData);
      socket.removeListener('error', onError);
      socket.removeListener('close', onClose);
      socket.on('error', () => {});
      if (buf.length) socket.unshift(buf);
      buf = Buffer.alloc(0);
    },
  };
}

function dial(proxy, secure, ctx, insecure) {
  return new Promise((resolve, reject) => {
    if (ctx.closed) return reject(new ProxyError('cancelado', 'connect'));
    const onErr = (e) => reject(new ProxyError(netErrorText(e), 'connect'));
    let s;
    if (secure) {
      s = tls.connect({
        host: proxy.host,
        port: proxy.port,
        servername: net.isIP(proxy.host) ? undefined : proxy.host,
        rejectUnauthorized: !insecure,
      });
      s.once('secureConnect', () => resolve(s));
    } else {
      s = net.connect({ host: proxy.host, port: proxy.port });
      s.once('connect', () => resolve(s));
    }
    ctx.sockets.add(s);
    s.on('error', onErr);
  });
}

async function httpConnect(socket, reader, proxy, host, port) {
  const target = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
  const auth = proxy.user
    ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.user}:${proxy.pass}`).toString('base64')}\r\n`
    : '';
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${auth}User-Agent: Mozilla/5.0\r\n\r\n`);
  const head = (await reader.readUntil(Buffer.from('\r\n\r\n'))).toString('latin1');
  const m = head.match(/^HTTP\/1\.[01] (\d{3})/);
  if (!m) throw new ProxyError('respuesta inválida (no es un proxy HTTP)', 'connect');
  const code = Number(m[1]);
  if (code === 200) return;
  if (code === 407) throw new ProxyError('requiere usuario y contraseña, o son incorrectos (407)', 'auth');
  throw new ProxyError(`el proxy rechazó el túnel (HTTP ${code})`, 'tunnel');
}

const SOCKS5_ERRORS = {
  1: 'fallo general del servidor SOCKS',
  2: 'conexión no permitida por el proxy',
  3: 'red inalcanzable',
  4: 'host inalcanzable',
  5: 'conexión rechazada por el destino',
  6: 'TTL expirado',
  7: 'comando no soportado',
  8: 'tipo de dirección no soportado',
};

async function socks5Connect(socket, reader, proxy, host, port) {
  const hasAuth = Boolean(proxy.user);
  socket.write(Buffer.from(hasAuth ? [5, 2, 0, 2] : [5, 1, 0]));
  const sel = await reader.read(2);
  if (sel[0] !== 5) throw new ProxyError('respuesta inválida (no es SOCKS5)', 'connect');
  if (sel[1] === 0xff) {
    throw new ProxyError(hasAuth ? 'método de autenticación no aceptado' : 'requiere usuario y contraseña', 'auth');
  }
  if (sel[1] === 2) {
    if (!hasAuth) throw new ProxyError('requiere usuario y contraseña', 'auth');
    const u = Buffer.from(proxy.user);
    const p = Buffer.from(proxy.pass || '');
    if (u.length > 255 || p.length > 255) throw new ProxyError('usuario o contraseña demasiado largos', 'connect');
    socket.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
    const r = await reader.read(2);
    if (r[1] !== 0) throw new ProxyError('usuario o contraseña incorrectos', 'auth');
  } else if (sel[1] !== 0) {
    throw new ProxyError('método de autenticación no soportado', 'connect');
  }

  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port);
  let addr;
  if (net.isIPv4(host)) {
    addr = Buffer.concat([Buffer.from([1]), Buffer.from(host.split('.').map(Number))]);
  } else {
    const hb = Buffer.from(host);
    addr = Buffer.concat([Buffer.from([3, hb.length]), hb]);
  }
  socket.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, portBuf]));

  const head = await reader.read(4);
  if (head[0] !== 5) throw new ProxyError('respuesta inválida (no es SOCKS5)', 'connect');
  if (head[1] !== 0) throw new ProxyError(SOCKS5_ERRORS[head[1]] || `error SOCKS5 (${head[1]})`, 'tunnel');
  let extra;
  if (head[3] === 1) extra = 6;
  else if (head[3] === 4) extra = 18;
  else if (head[3] === 3) extra = (await reader.read(1))[0] + 2;
  else throw new ProxyError('respuesta SOCKS5 inválida', 'connect');
  await reader.read(extra);
}

async function socks4Connect(socket, reader, proxy, host, port, remoteDns) {
  let ip;
  let domain = null;
  if (net.isIPv4(host)) {
    ip = host.split('.').map(Number);
  } else if (remoteDns) {
    ip = [0, 0, 0, 1];
    domain = host;
  } else {
    const { address } = await dns.promises.lookup(host, { family: 4 });
    ip = address.split('.').map(Number);
  }
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port);
  const parts = [Buffer.from([4, 1]), portBuf, Buffer.from(ip), Buffer.from(proxy.user || ''), Buffer.from([0])];
  if (domain) parts.push(Buffer.from(domain), Buffer.from([0]));
  socket.write(Buffer.concat(parts));

  const r = await reader.read(8);
  if (r[0] !== 0) throw new ProxyError('respuesta inválida (no es SOCKS4)', 'connect');
  if (r[1] === 0x5a) return;
  if (r[1] === 0x5c || r[1] === 0x5d) throw new ProxyError('usuario rechazado por el proxy (identd)', 'auth');
  throw new ProxyError('el proxy SOCKS4 rechazó la conexión', 'tunnel');
}

async function openTunnel(proxy, protocol, target, ctx, insecure) {
  const socket = await dial(proxy, protocol === 'https', ctx, insecure);
  const reader = createReader(socket);
  try {
    if (protocol === 'http' || protocol === 'https') {
      await httpConnect(socket, reader, proxy, target.host, target.port);
    } else if (protocol === 'socks5' || protocol === 'socks5h') {
      await socks5Connect(socket, reader, proxy, target.host, target.port);
    } else {
      await socks4Connect(socket, reader, proxy, target.host, target.port, protocol === 'socks4a');
    }
  } catch (e) {
    socket.destroy();
    if (e instanceof ProxyError) throw e;
    throw new ProxyError(netErrorText(e), 'connect');
  }
  reader.detach();
  return socket;
}

function fetchIp(tunnel, target, ctx, insecure) {
  return new Promise((resolve, reject) => {
    let data = '';
    let done = false;
    const finish = (err, value) => {
      if (done) return;
      done = true;
      if (err) reject(err);
      else resolve(value);
    };
    const t = tls.connect({
      socket: tunnel,
      servername: net.isIP(target.host) ? undefined : target.host,
      rejectUnauthorized: !insecure,
    });
    ctx.sockets.add(t);
    t.setEncoding('utf8');
    t.on('secureConnect', () => {
      t.write(`GET ${target.path} HTTP/1.0\r\nHost: ${target.host}\r\nUser-Agent: curl/8.5.0\r\nAccept: */*\r\nConnection: close\r\n\r\n`);
    });
    t.on('data', (c) => {
      data += c;
      if (data.length > 8192) t.destroy();
    });
    const parse = () => {
      const sep = data.indexOf('\r\n\r\n');
      const head = sep === -1 ? data : data.slice(0, sep);
      const body = sep === -1 ? '' : data.slice(sep + 4).trim();
      const st = head.match(/^HTTP\/\d(?:\.\d)? (\d{3})/);
      if (!st) return finish(new ProxyError('respuesta inválida del destino', 'tunnel'));
      if (st[1] !== '200') return finish(new ProxyError(`el destino respondió ${st[1]}`, 'tunnel'));
      const ip = body.split(/\s+/)[0];
      if (!net.isIP(ip)) return finish(new ProxyError('el destino no devolvió una IP', 'tunnel'));
      return finish(null, ip);
    };
    t.on('error', (e) => {
      if (data) parse();
      else finish(new ProxyError(netErrorText(e), 'tunnel'));
    });
    t.on('close', () => {
      if (data) parse();
      else finish(new ProxyError('sin respuesta del destino', 'tunnel'));
    });
  });
}

async function probe(proxy, protocol, targets, insecure, ctx) {
  let lastError = new ProxyError('sin respuesta', 'connect');
  for (const target of targets) {
    if (ctx.closed) throw lastError;
    const t0 = Date.now();
    let tunnel = null;
    try {
      tunnel = await openTunnel(proxy, protocol, target, ctx, insecure);
      const ip = await fetchIp(tunnel, target, ctx, insecure);
      return { ip, ms: Date.now() - t0, protocol };
    } catch (e) {
      lastError = e instanceof ProxyError ? e : new ProxyError(netErrorText(e), 'tunnel');
      // Solo 'auth' no tiene sentido reintentarlo con otro destino: las
      // credenciales fallarían igual. Cualquier otro error (túnel rechazado,
      // conexión, timeout, destino caído) prueba el siguiente destino.
      if (lastError.kind === 'auth') throw lastError;
    } finally {
      if (tunnel) tunnel.destroy();
    }
  }
  throw lastError;
}

async function checkProxy(proxy, opts = {}) {
  const timeout = opts.timeout ?? CHECK.timeout;
  const targets = opts.targets ?? CHECK.targets;
  const insecure = opts.insecure ?? CHECK.insecure;
  const candidates = proxy.protocol ? [proxy.protocol] : AUTO_PROTOCOLS;
  // Secuencial, no en paralelo: antes los 3 protocolos corrían a la vez y
  // el primer error 'tunnel'/'auth' resolvía la verificación entera,
  // descartando un proxy que sí funcionaba por otro protocolo (ej. HTTP
  // devuelve 400 al CONNECT pero SOCKS5 en el mismo puerto sí abre el
  // túnel). Ahora cada protocolo se prueba entero y solo si todos fallan
  // se devuelve el mejor error (auth > tunnel > connect > timeout).
  const errors = [];
  for (const protocol of candidates) {
    const ctx = { sockets: new Set(), closed: false };
    let timer;
    try {
      const hit = await Promise.race([
        probe(proxy, protocol, targets, insecure, ctx),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new ProxyError('tiempo agotado', 'timeout')), timeout);
        }),
      ]);
      return { ok: true, ip: hit.ip, ms: hit.ms, protocol: hit.protocol };
    } catch (e) {
      errors.push(e instanceof ProxyError ? e : new ProxyError(netErrorText(e), 'tunnel'));
    } finally {
      clearTimeout(timer);
      ctx.closed = true;
      for (const s of ctx.sockets) s.destroy();
    }
  }
  const best = [...errors].sort((a, b) => (RANK[b && b.kind] || 0) - (RANK[a && a.kind] || 0))[0];
  return { ok: false, error: (best && best.message) || 'sin respuesta' };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

let writeChain = Promise.resolve();

async function loadStore() {
  let raw;
  try {
    raw = await fs.readFile(PROXY_FILE, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return { proxies: [] };
    throw e;
  }
  try {
    const json = JSON.parse(raw);
    return { proxies: Array.isArray(json && json.proxies) ? json.proxies : [] };
  } catch {

    const backup = `${PROXY_FILE}.corrupto-${Date.now()}`;
    await fs.rename(PROXY_FILE, backup).catch(() => {});
    console.error(`[proxy-pfp] proxies.json dañado, copia en ${backup}`);
    return { proxies: [] };
  }
}

async function saveStore(store) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = `${PROXY_FILE}.tmp`;
  await fs.writeFile(tmp, JSON.stringify({ proxies: store.proxies }, null, 2), { mode: 0o600 });
  await fs.rename(tmp, PROXY_FILE);
}

function withStore(mutator) {
  const run = writeChain.then(async () => {
    const store = await loadStore();
    const result = await mutator(store);
    await saveStore(store);
    return result;
  });
  writeChain = run.catch(() => {});
  return run;
}

async function readStore() {
  await writeChain;
  return loadStore();
}

export async function getStoredProxyUrls() {
  const { proxies } = await readStore();
  return proxies
    .filter((proxy) => proxy && proxy.active !== false && typeof proxy.host === 'string' && validPort(String(proxy.port)))
    .sort((a, b) => Date.parse(b.checkedAt || b.addedAt || 0) - Date.parse(a.checkedAt || a.addedAt || 0))
    .map((proxy) => {
      const protocol = SCHEMES.includes(String(proxy.protocol || '').toLowerCase())
        ? String(proxy.protocol).toLowerCase()
        : 'http';
      const host = String(proxy.host).includes(':') ? `[${proxy.host}]` : proxy.host;
      const user = proxy.user ? encodeURIComponent(String(proxy.user)) : '';
      const pass = proxy.pass ? `:${encodeURIComponent(String(proxy.pass))}` : '';
      const auth = user ? `${user}${pass}@` : '';
      return `${protocol}://${auth}${host}:${Number(proxy.port)}`;
    });
}

const BAR = '╰─► ༉‧₊˚✧';

const when = (iso) => {
  try {
    return new Date(iso).toLocaleString('es-CO', {
      timeZone: 'America/Bogota', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    });
  } catch {
    return String(iso).slice(0, 16);
  }
};

function helpText(p) {
  return (
    `꒰ ✰ ꒱ *Proxy Manager* ⸙͎\n` +
    `┊ ↳ Guardar › *${p}save -px* <proxy> (uno o varios, uno por línea)\n` +
    `┊ ↳ Listar › *${p}px -list*\n` +
    `┊ ↳ Borrar uno › *${p}px -del* <n°|host:port>\n` +
    `┊ ↳ Borrar todos › *${p}px -del -all*\n` +
    `┊\n` +
    `┊ ↳ Formatos › host:port · host:port:user:pass · user:pass@host:port · socks5://user:pass@host:port\n` +
    `┊ ↳ También puedes responder a un mensaje que tenga la lista.\n` +
    BAR
  );
}

function moreLine(total, shown) {
  return total > shown ? `┊ … y ${total - shown} más\n` : '';
}

function saveReport({ parsedCount, results, parsed, bad, skipped, summary }) {
  const ok = [];
  const fail = [];
  parsed.forEach((px, i) => {
    const r = results[i];
    if (r.ok) ok.push({ px, r });
    else fail.push({ px, r });
  });

  let out = `꒰ ✰ ꒱ *Proxy Save* ⸙͎\n`;
  out += `┊ೃ ⇢ Verificados › ${parsedCount}\n`;
  out += `┊ೃ ⇢ Guardados › ${summary.added}\n`;
  if (summary.updated) out += `┊ೃ ⇢ Ya existían (actualizados) › ${summary.updated}\n`;
  out += `┊ೃ ⇢ Inválidos › ${fail.length + bad.length}\n`;

  if (ok.length) {
    out += `┊\n`;
    for (const { px, r } of ok.slice(0, MAX_LINES)) {
      out += `┊ ✅ ${maskUrl({ ...px, protocol: r.protocol })}\n┊    ↳ IP de salida ${r.ip} · ${r.ms} ms\n`;
    }
    out += moreLine(ok.length, MAX_LINES);
  }
  if (fail.length) {
    out += `┊\n`;
    for (const { px, r } of fail.slice(0, MAX_LINES)) out += `┊ ❌ ${maskUrl(px)} › ${r.error}\n`;
    out += moreLine(fail.length, MAX_LINES);
  }
  if (bad.length) {
    out += `┊\n`;
    for (const b of bad.slice(0, MAX_LINES)) out += `┊ ⚠️ ${b.raw.slice(0, 40)} › ${b.error}\n`;
    out += moreLine(bad.length, MAX_LINES);
  }
  if (skipped) out += `┊\n┊ ↳ Se ignoraron ${skipped} por pasar el máximo de ${MAX_BATCH} por comando.\n`;
  if (summary.total !== undefined) out += `┊\n┊ ↳ Total guardados › *${summary.total}*\n`;
  return `${out}${BAR}`;
}

async function makeStatus(conn, m, text) {
  const sent = await conn.sendMessage(m.chat, { text }, { quoted: m });
  const key = sent && sent.key;
  let chain = Promise.resolve();
  let last = 0;
  return {
    update(t) {
      const now = Date.now();
      if (!key || now - last < 4000) return;
      last = now;
      chain = chain.then(() => conn.sendMessage(m.chat, { text: t, edit: key }).catch(() => {}));
    },
    finish(t) {
      chain = chain.then(async () => {
        if (key) {
          try {
            await conn.sendMessage(m.chat, { text: t, edit: key });
            return;
          } catch {  }
        }
        await conn.sendMessage(m.chat, { text: t }, { quoted: m });
      });
      return chain;
    },
  };
}

async function doSave(m, conn, raw, prefix) {
  let source = raw;
  if (!source.trim() && m.quoted && m.quoted.text) source = m.quoted.text;
  const tokens = source.split(/[\s,;]+/).filter(Boolean);
  if (!tokens.length) {
    return m.reply(
      `꒰ ✗ ꒱ Indica al menos un proxy.\n` +
      `┊ ↳ Uno › *${prefix}save -px* 1.2.3.4:8080\n` +
      `┊ ↳ Varios › *${prefix}save -px* y debajo uno por línea\n` +
      `┊ ↳ O responde a un mensaje que tenga la lista.`
    );
  }

  const seen = new Set();
  const parsed = [];
  const bad = [];
  for (const t of tokens) {
    const r = parseProxy(t);
    if (r.error) { bad.push({ raw: t, error: r.error }); continue; }
    const k = keyOf(r.proxy);
    if (seen.has(k)) continue;
    seen.add(k);
    parsed.push(r.proxy);
  }

  if (!parsed.length) {
    let out = `꒰ ✗ ꒱ Ningún proxy con formato válido.\n`;
    for (const b of bad.slice(0, MAX_LINES)) out += `┊ ⚠️ ${b.raw.slice(0, 40)} › ${b.error}\n`;
    return m.reply(`${out}┊ ↳ Formatos › host:port · host:port:user:pass · user:pass@host:port\n${BAR}`);
  }

  let skipped = 0;
  if (parsed.length > MAX_BATCH) {
    skipped = parsed.length - MAX_BATCH;
    parsed.length = MAX_BATCH;
  }

  const status = await makeStatus(conn, m, `⏳ _Verificando ${parsed.length} proxy${parsed.length === 1 ? '' : 's'}..._`);
  try {
    let done = 0;
    const results = await mapLimit(parsed, CONCURRENCY, async (px) => {
      const r = await checkProxy(px);
      done++;
      status.update(`⏳ _Verificando proxies... ${done}/${parsed.length}_`);
      return r;
    });

    let summary = { added: 0, updated: 0, total: undefined };
    if (results.some((r) => r.ok)) {
      summary = await withStore((store) => {
        let added = 0;
        let updated = 0;
        const now = new Date().toISOString();
        parsed.forEach((px, i) => {
          const r = results[i];
          if (!r.ok) return;
          const rec = {
            protocol: r.protocol, host: px.host, port: px.port, user: px.user, pass: px.pass, active: true, lastError: '',
            ip: r.ip, ms: r.ms, checkedAt: now,
          };
          const idx = store.proxies.findIndex((x) => keyOf(x) === keyOf(px));
          if (idx === -1) { store.proxies.push({ ...rec, addedAt: now }); added++; }
          else { store.proxies[idx] = { ...store.proxies[idx], ...rec }; updated++; }
        });
        return { added, updated, total: store.proxies.length };
      });
    } else {
      summary.total = (await readStore()).proxies.length;
    }

    await status.finish(saveReport({ parsedCount: parsed.length, results, parsed, bad, skipped, summary }));
  } catch (e) {
    await status.finish(`꒰ ✗ ꒱ Error al guardar los proxies: ${e.message}`);
  }
}

async function doList(m, prefix) {
  const { proxies } = await readStore();
  if (!proxies.length) {
    return m.reply(`꒰ ✰ ꒱ No hay proxies guardados.\n┊ ↳ Guarda uno con *${prefix}save -px* host:port\n${BAR}`);
  }
  const shown = proxies.slice(0, 100);
  let out = `꒰ ✰ ꒱ *Proxies guardados* ⸙͎ (${proxies.length})\n┊\n`;
  shown.forEach((p, i) => {
    out += `┊ *${i + 1}* ➛ ${maskUrl(p)}\n`;
    out += `┊    ↳ IP de salida ${p.ip || '?'} · ${p.ms != null ? `${p.ms} ms` : '?'} · ${when(p.checkedAt || p.addedAt)}\n`;
  });
  out += moreLine(proxies.length, shown.length);
  out += `┊\n┊ ↳ Borrar uno › *${prefix}px -del* <n°>\n┊ ↳ Borrar todos › *${prefix}px -del -all*\n${BAR}`;
  return m.reply(out);
}

async function verifyProxies(m, conn, persist, prefix) {
  const { proxies } = await readStore();
  if (!proxies.length) {
    return m.reply(`꒰ ✰ ꒱ No hay proxies guardados.\n┊ ↳ Guarda uno con *${prefix}save -px* host:port\n${BAR}`);
  }

  const checked = proxies.slice(0, MAX_BATCH);
  const status = await makeStatus(conn, m, `⏳ _Comprobando ${checked.length} proxy${checked.length === 1 ? '' : 's'}..._`);
  try {
    let done = 0;
    const results = await mapLimit(checked, CONCURRENCY, async (proxy) => {
      let result;
      try { result = await checkProxy(proxy); }
      catch (e) { result = { ok: false, error: e.message || 'error de verificación' }; }
      done++;
      status.update(`⏳ _Comprobando proxies... ${done}/${checked.length}_`);
      return result;
    });
    const checkedAt = new Date().toISOString();

    if (persist) {
      const resultByKey = new Map(checked.map((proxy, i) => [keyOf(proxy), results[i]]));
      await withStore((store) => {
        store.proxies = store.proxies.map((proxy) => {
          const result = resultByKey.get(keyOf(proxy));
          if (!result) return proxy;
          return result.ok
            ? { ...proxy, active: true, lastError: '', protocol: result.protocol, ip: result.ip, ms: result.ms, checkedAt }
            : { ...proxy, active: false, lastError: result.error, checkedAt };
        });
      });
    }

    const live = [];
    const dead = [];
    checked.forEach((proxy, i) => (results[i].ok ? live : dead).push({ proxy, result: results[i] }));
    let out = `꒰ ✰ ꒱ *${persist ? 'Proxy Refresh' : 'Proxy Life'}* ⸙͎\n`;
    out += `┊ೃ ⇢ Activos › ${live.length}\n┊ೃ ⇢ Inactivos › ${dead.length}\n`;
    if (persist) out += `┊ೃ ⇢ Estado guardado › Sí\n`;
    if (proxies.length > checked.length) out += `┊ೃ ⇢ Comprobados › ${checked.length}/${proxies.length} (límite por ejecución)\n`;
    if (live.length) {
      out += `┊\n`;
      for (const { proxy, result } of live.slice(0, MAX_LINES)) {
        out += `┊ ✅ ${maskUrl({ ...proxy, protocol: result.protocol })}\n┊    ↳ IP ${result.ip} · ${result.ms} ms\n`;
      }
      out += moreLine(live.length, MAX_LINES);
    }
    if (dead.length) {
      out += `┊\n`;
      for (const { proxy, result } of dead.slice(0, MAX_LINES)) {
        out += `┊ ❌ ${maskUrl(proxy)} › ${result.error}\n`;
      }
      out += moreLine(dead.length, MAX_LINES);
    }
    if (!persist) out += `┊\n┊ ↳ Para guardar estos estados y excluir los inactivos de JKAnime usa *${prefix}refresh -px*.\n`;
    await status.finish(`${out}${BAR}`);
  } catch (e) {
    await status.finish(`꒰ ✗ ꒱ Error al comprobar los proxies: ${e.message}\n${BAR}`);
  }
}

async function doDel(m, rest, prefix) {
  const arg = rest.trim();
  if (!arg) {
    return m.reply(
      `꒰ ✗ ꒱ Indica cuál borrar.\n` +
      `┊ ↳ Uno › *${prefix}px -del* <n°|host:port>\n` +
      `┊ ↳ Todos › *${prefix}px -del -all*\n${BAR}`
    );
  }

  if (/^-{1,2}all$/i.test(arg)) {
    const count = await withStore((store) => {
      const n = store.proxies.length;
      store.proxies = [];
      return n;
    });
    return m.reply(count
      ? `꒰ ✰ ꒱ *Proxies eliminados* ⸙͎\n┊ೃ ⇢ Borrados › ${count}\n${BAR}`
      : `꒰ ✰ ꒱ No había proxies guardados.\n${BAR}`);
  }

  const tokens = arg.split(/\s+/);
  if (tokens.length > 1) {
    return m.reply(`꒰ ✗ ꒱ *-del* borra de a uno. Para borrar todos usa *${prefix}px -del -all*.`);
  }
  const tok = tokens[0];

  const outcome = await withStore((store) => {
    if (/^\d+$/.test(tok)) {
      const n = Number(tok);
      if (n < 1 || n > store.proxies.length) return { error: `No existe el n° ${n}. Hay ${store.proxies.length} guardados.` };
      return { removed: store.proxies.splice(n - 1, 1)[0], total: store.proxies.length };
    }
    const r = parseProxy(tok);
    if (r.error) return { error: `No entendí "${tok.slice(0, 40)}" (${r.error}). Usa el n° de la lista o host:port.` };
    const matches = store.proxies
      .map((p, i) => ({ p, i }))
      .filter(({ p }) => p.host === r.proxy.host && p.port === r.proxy.port && (!r.proxy.user || p.user === r.proxy.user));
    if (!matches.length) return { error: 'Ese proxy no está guardado.' };
    if (matches.length > 1) return { error: 'Hay varios con ese host:port. Usa el n° de la lista.' };
    return { removed: store.proxies.splice(matches[0].i, 1)[0], total: store.proxies.length };
  });

  if (outcome.error) return m.reply(`꒰ ✗ ꒱ ${outcome.error}`);
  return m.reply(
    `꒰ ✰ ꒱ *Proxy eliminado* ⸙͎\n` +
    `┊ೃ ⇢ ${maskUrl(outcome.removed)}\n` +
    `┊ೃ ⇢ Quedan › ${outcome.total}\n${BAR}`
  );
}

const handler = async (m, { conn, text, usedPrefix, command }) => {
  const prefix = usedPrefix || '/';
  const cmd = String(command || '').toLowerCase();
  const input = String(text || '');

  const flagMatch = input.match(/^\s*-{1,2}([a-z]+)(?=\s|$)/i);
  const flag = flagMatch ? flagMatch[1].toLowerCase() : '';
  const rest = flagMatch ? input.slice(flagMatch[0].length) : input;

  if (cmd === 'save') {
    if (flag === 'px' || flag === 'proxy') return doSave(m, conn, rest, prefix);
    return m.reply(`꒰ ✗ ꒱ Para guardar proxies usa *${prefix}save -px* <proxy> o *${prefix}save -proxy* <proxy>.`);
  }

  if ((cmd === 'refresh' || cmd === 'life') && (flag === 'px' || flag === 'proxy')) {
    return verifyProxies(m, conn, cmd === 'refresh', prefix);
  }

  if (flag === 'list') return doList(m, prefix);
  if (flag === 'del' || flag === 'delete') return doDel(m, rest, prefix);
  return m.reply(helpText(prefix));
};

handler.help = ['save -px <proxy(s)>', 'px -list', 'px -del <n°|host:port>', 'px -del -all'];
handler.help.push('refresh -px', 'life -px');
handler.tags = ['owner'];
handler.command = ['save', 'px', 'proxy', 'refresh', 'life'];
handler.owner = true;

export default handler;

export const __testing = { parseProxy, checkProxy, CHECK, PROXY_FILE };
