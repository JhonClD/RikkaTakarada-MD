// Plugin IA: chatea con cualquier IA, con API o sin API.
//
// - Sin API (keyless), por prioridad: freeai (defecto), freellm (el de
//   /rikka), kilo, llm7 y pollinations. Si el defecto falla, /ia prueba
//   el resto de la cadena solo (saltándose los que fallaron hace poco).
// - Con API: presets OpenAI-compatibles (OpenAI, Gemini, Groq, OpenRouter,
//   DeepSeek, xAI, Malibu, FreeLLMAPI) — solo falta poner la clave con /ia -key.
//   FreeLLMAPI es un router local (localhost:3001): hay que instalarlo en el
//   host y cargarle claves gratis de proveedores; su clave unificada va con
//   /ia -key freellmapi. Sin el router corriendo, ese proveedor no responde.
// - Cualquier otro servicio OpenAI-compatible: /ia -add nombre url modelo [clave].
//
// Las claves y los proveedores personalizados se guardan SOLO en el host,
// en database/ia-providers.json (nunca en el repo). También se puede poner
// la clave por variable de entorno: IA_<NOMBRE>_API_KEY (ej. IA_GROQ_API_KEY).
//
// Novedades de esta versión:
// - Un solo mensaje a la vez por usuario (sin carreras que pierdan historial).
// - Preferencias (-use / -system) duran 24 h; el historial sigue en 30 min.
// - Fallback con "cooldown": un proveedor caído se salta 60 s.
// - Plazo total por petición (no más esperas de varios minutos).
// - Formato WhatsApp mejorado (tablas, enlaces, viñetas, código sin romper).
// - Los bloques de código no se parten a la mitad al dividir mensajes largos.
// - -key / -add con clave solo en privado; -test para probar proveedores.
// - Config blindada: copia .corrupt si el JSON se daña, nombres reservados
//   bloqueados y lookups seguros (/ia -use constructor ya no existe).
import fs from 'node:fs';
import path from 'node:path';
import axios from 'axios';
import { DATA_DIR } from '../../src/funcion/paths.js';
import { chatCompletion as freellmChat, stripThinkingTags } from '../../src/libraries/freellm.js';

const CONFIG_FILE = path.join(DATA_DIR, 'ia-providers.json');
const MAX_TOKENS = 2048;
const HISTORY_TTL_MS = 30 * 60 * 1000;
const PREFS_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_HISTORY_TURNS = 6;
const MAX_HISTORY_CHARS = 12_000;
const MAX_SESSIONS = 200;
const MAX_INPUT_CHARS = 4_000;
const MAX_QUOTED_CHARS = 4_000;
const MAX_SYSTEM_CHARS = 1_500;
const WA_CHUNK_SIZE = 3_800;
const CHUNK_DELAY_MS = 350;
const TYPING_REFRESH_MS = 8_000;
const REQUEST_TIMEOUT_MS = 75_000;
const CHAIN_DEADLINE_MS = 150_000;
const MAX_ATTEMPTS = 3;
const PROVIDER_COOLDOWN_MS = 60_000;
const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text);
const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

// Orden de prioridad de los sin API (probados en vivo 2026-12-11):
// freeai respondió en 2.4 s, kilo en 7.2 s, freellm tiene cola y límite diario.
export const KEYLESS_PRIORITY = ['freeai', 'freellm', 'kilo', 'llm7', 'pollinations'];

const DEFAULT_SYSTEM = [
  'Eres un asistente de IA útil, directo y honesto.',
  'Responde en el mismo idioma que el usuario (por defecto español).',
  'Responde bien y al grano: la respuesta directa primero, sin rodeos ni explicaciones de más. Solo desarrolla si el usuario pide detalle o la pregunta lo exige.',
  'Usa formato compatible con WhatsApp: *negrita* con un solo asterisco, _cursiva_ con guiones bajos, listas simples. No uses encabezados con #, ni tablas Markdown, ni LaTeX.',
  'Si no sabes algo o no estás seguro, dilo en vez de inventar.',
].join('\n');

/** Proveedores integrados. `keyless: true` = funciona sin clave. */
export const BUILTIN_PROVIDERS = {
  freellm: {
    label: 'APIsFreeLLM (sin API)',
    baseUrl: 'https://api.apisfreellm.com/v1',
    model: 'free-ai',
    keyless: true,
    engine: 'freellm', // usa la librería existente (cola 1 req/s)
  },
  pollinations: {
    label: 'Pollinations (sin API, límite diario por IP)',
    baseUrl: 'https://text.pollinations.ai',
    model: 'openai',
    keyless: true,
    engine: 'pollinations',
  },
  kilo: {
    label: 'Kilo (sin API, modelos gratis)',
    baseUrl: 'https://api.kilo.ai/api/gateway',
    model: 'kilo-auto/free',
    keyless: true,
  },
  freeai: {
    label: 'Free.ai (sin API, Qwen)',
    baseUrl: 'https://api.free.ai/v1',
    model: 'qwen7b',
    keyless: true,
  },
  llm7: {
    label: 'LLM7 (sin API, cuota por IP)',
    baseUrl: 'https://api.llm7.io/v1',
    model: 'gpt-oss:20b',
    keyless: true,
    apiKey: 'unused', // LLM7 pide un Bearer cualquiera en modo anónimo
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
  },
  gemini: {
    label: 'Google Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    model: 'gemini-2.5-flash',
  },
  groq: {
    label: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    model: 'llama-3.3-70b-versatile',
  },
  openrouter: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'meta-llama/llama-3.3-70b-instruct:free',
  },
  deepseek: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
  },
  xai: {
    label: 'xAI Grok',
    baseUrl: 'https://api.x.ai/v1',
    model: 'grok-3-mini',
  },
  malibu: {
    label: 'Malibu (sin censura, 1M tokens gratis/día)',
    baseUrl: 'https://api.malibu.tech/v1',
    model: 'zai-org/glm-5.3-flash-uncensored',
  },
  freellmapi: {
    // Router autoalojado (github.com/tashfeenahmed/freellmapi): junta las
    // claves gratis de cada proveedor detrás de un endpoint OpenAI local.
    // La clave es la unificada del dashboard del router; el modelo `auto`
    // deja que el router elija (también auto:fast / auto:smart).
    label: 'FreeLLMAPI (router local, 87 proveedores gratis)',
    baseUrl: 'http://localhost:3001/v1',
    model: 'auto',
  },
};

// ─── Configuración guardada en el host ──────────────────────────────────────

const defaultConfig = () => ({ providers: {}, defaultProvider: 'freeai', defaultModel: '' });

let configCache = null;
let configMtimeMs = 0;

function normalizeConfig(parsed) {
  const providers = {};
  const raw = parsed && typeof parsed.providers === 'object' ? parsed.providers : null;
  if (raw) {
    for (const [name, value] of Object.entries(raw)) {
      const key = name.toLowerCase();
      if (RESERVED_NAMES.has(key)) continue;
      if (value && typeof value === 'object' && !Array.isArray(value)) providers[key] = value;
    }
  }
  return {
    providers,
    defaultProvider: typeof parsed?.defaultProvider === 'string' && parsed.defaultProvider
      ? parsed.defaultProvider
      : 'freeai',
    defaultModel: typeof parsed?.defaultModel === 'string' ? parsed.defaultModel : '',
  };
}

/** Devuelve la config en caché (solo lectura). Para cambiarla usa updateConfig. */
function loadConfig() {
  let stat;
  try {
    stat = fs.statSync(CONFIG_FILE);
  } catch {
    configCache = defaultConfig();
    configMtimeMs = 0;
    return configCache;
  }
  if (configCache && stat.mtimeMs === configMtimeMs) return configCache;
  try {
    configCache = normalizeConfig(JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')));
  } catch (error) {
    // No pisar un JSON dañado sin guardar antes una copia (ahí están las claves).
    console.warn(`[ia] ${CONFIG_FILE} ilegible (${error.message}). Copia en .corrupt y uso valores por defecto.`);
    try { fs.copyFileSync(CONFIG_FILE, `${CONFIG_FILE}.corrupt`); } catch { /* sin copia */ }
    configCache = defaultConfig();
  }
  configMtimeMs = stat.mtimeMs;
  return configCache;
}

function saveConfig(config) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
  configCache = config;
  try { configMtimeMs = fs.statSync(CONFIG_FILE).mtimeMs; } catch { configMtimeMs = 0; }
}

/** Cambia la config sobre una copia y solo la deja en caché si se guardó bien. */
function updateConfig(mutator) {
  const next = structuredClone(loadConfig());
  mutator(next);
  saveConfig(next);
  return next;
}

function envKeyFor(name) {
  return process.env[`IA_${name.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`] || '';
}

/**
 * Resuelve un proveedor por nombre: integrado o personalizado, con la clave
 * de la configuración guardada o de la variable de entorno.
 * Devuelve null si no existe.
 */
export function resolveProvider(name, config = loadConfig()) {
  const key = String(name || '').trim().toLowerCase();
  if (!key) return null;
  const builtin = hasOwn(BUILTIN_PROVIDERS, key) ? BUILTIN_PROVIDERS[key] : undefined;
  const custom = hasOwn(config.providers, key) ? config.providers[key] : undefined;
  if (!builtin && !custom) return null;
  const merged = { ...(builtin || {}), ...(custom || {}), name: key };
  merged.apiKey = custom?.apiKey || envKeyFor(key) || builtin?.apiKey || '';
  merged.keyless = Boolean(merged.keyless);
  merged.engine = merged.engine || 'openai';
  return merged;
}

export function listProviders(config = loadConfig()) {
  const names = new Set([...Object.keys(BUILTIN_PROVIDERS), ...Object.keys(config.providers)]);
  return [...names].map((name) => resolveProvider(name, config)).filter(Boolean);
}

// ─── Salud de proveedores (cooldown tras un fallo) ──────────────────────────

const cooldowns = new Map();

function markFailed(name) {
  cooldowns.set(name, Date.now() + PROVIDER_COOLDOWN_MS);
}

function markHealthy(name) {
  cooldowns.delete(name);
}

function isCoolingDown(name) {
  const until = cooldowns.get(name);
  if (!until) return false;
  if (Date.now() >= until) {
    cooldowns.delete(name);
    return false;
  }
  return true;
}

// ─── Sesiones (historial + elección por chat/usuario) ───────────────────────

const sessions = new Map();
const busy = new Set();

function sessionKey(m) {
  return `${m.chat || ''}:${m.sender || ''}`;
}

const newSession = (now) => ({ messages: [], provider: '', model: '', system: '', updatedAt: now });

/** El historial caduca a los 30 min; la elección de IA y la personalidad, a las 24 h. */
function getSession(key) {
  const now = Date.now();
  const entry = sessions.get(key);
  if (!entry) return newSession(now);
  const age = now - entry.updatedAt;
  if (age > PREFS_TTL_MS) {
    sessions.delete(key);
    return newSession(now);
  }
  if (age > HISTORY_TTL_MS) entry.messages = [];
  return entry;
}

/** Recorta por turnos y por tamaño total, empezando siempre en un mensaje del usuario. */
function trimHistory(messages) {
  const recent = messages.slice(-(MAX_HISTORY_TURNS * 2));
  const kept = [];
  let total = 0;
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    total += recent[i].content.length;
    if (total > MAX_HISTORY_CHARS && kept.length) break;
    kept.unshift(recent[i]);
  }
  while (kept.length && kept[0].role !== 'user') kept.shift();
  return kept;
}

function saveSession(key, entry) {
  const now = Date.now();
  for (const [k, v] of sessions) {
    if (now - v.updatedAt > PREFS_TTL_MS) sessions.delete(k);
  }
  sessions.delete(key); // re-insertar = pasa a ser la más reciente (LRU real)
  while (sessions.size >= MAX_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
  entry.updatedAt = now;
  entry.messages = trimHistory(entry.messages);
  sessions.set(key, entry);
}

function systemPrompt(session) {
  if (session.system) return session.system;
  const now = new Date().toLocaleString('es-ES', { dateStyle: 'full', timeStyle: 'short' });
  return `${DEFAULT_SYSTEM}\nFecha y hora actual: ${now}.`;
}

// ─── Motor de chat ──────────────────────────────────────────────────────────

/** Arma la petición OpenAI-compatible (para poder probarla sin red). */
export function buildChatRequest(provider, model, messages) {
  const base = String(provider.baseUrl || '').replace(/\/+$/, '');
  const url = provider.engine === 'pollinations'
    ? `${base}/openai`
    : `${base}/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`;
  return {
    url,
    headers,
    body: { model, messages, max_tokens: MAX_TOKENS, temperature: 0.7 },
  };
}

const RETRYABLE_STATUS = new Set([408, 500, 502, 503, 504]);
const NETWORK_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN', 'ECONNREFUSED', 'EPIPE']);

function extractContent(data) {
  if (typeof data === 'string') {
    // Pollinations a veces responde texto plano en vez de JSON; un HTML no es respuesta.
    return /^\s*<(!doctype|html)/i.test(data) ? '' : data.trim();
  }
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part?.text || '')).join('').trim();
  }
  return '';
}

function retryAfterMs(headers) {
  const seconds = Number(headers?.['retry-after']);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null;
}

async function openAiChat(provider, model, messages, timeoutMs = REQUEST_TIMEOUT_MS) {
  const { url, headers, body } = buildChatRequest(provider, model, messages);
  const startedAt = Date.now();
  let lastError = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const remaining = timeoutMs - (Date.now() - startedAt);
    if (remaining < 1_000) break;
    const canRetry = attempt < MAX_ATTEMPTS;
    try {
      const { status, data, headers: resHeaders } = await axios.post(url, body, {
        headers,
        timeout: remaining,
        validateStatus: () => true,
      });
      const apiError = data?.error?.message || (typeof data?.error === 'string' ? data.error : null);
      if (status >= 200 && status < 300) {
        const content = extractContent(data);
        if (content) return content;
        throw new Error(apiError || 'La IA respondió sin contenido.');
      }
      if (status === 401 || status === 403) {
        throw new Error(`La clave de ${provider.name} fue rechazada (HTTP ${status}). Pide al owner que la revise con -key.`);
      }
      if (status === 429) {
        const wait = retryAfterMs(resHeaders);
        if (canRetry && wait !== null && wait <= 5_000) {
          await sleep(wait);
          continue;
        }
        throw new Error(`Límite de peticiones en ${provider.name} (HTTP 429). Espera un poco o cambia con -use.`);
      }
      if (RETRYABLE_STATUS.has(status) && canRetry) {
        await sleep(1_500 * attempt + Math.random() * 500);
        continue;
      }
      throw new Error(apiError || `${provider.name} devolvió HTTP ${status}.`);
    } catch (error) {
      lastError = error;
      if (NETWORK_CODES.has(error?.code) && canRetry) {
        await sleep(1_500 * attempt + Math.random() * 500);
        continue;
      }
      throw error;
    }
  }
  throw lastError || Object.assign(new Error(`${provider.name} tardó demasiado en responder.`), { code: 'ETIMEDOUT' });
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`${label} tardó demasiado en responder.`), { code: 'ETIMEDOUT' }));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function askAi(provider, model, messages, timeoutMs = REQUEST_TIMEOUT_MS) {
  if (provider.engine === 'freellm') {
    return withTimeout(
      Promise.resolve(freellmChat(messages, { maxTokens: MAX_TOKENS, temperature: 0.7 })),
      timeoutMs,
      provider.name,
    );
  }
  return openAiChat(provider, model, messages, timeoutMs);
}

/** Mensaje de error entendible para el usuario (sin volcar errores crudos de red). */
function friendlyError(error, provider) {
  const code = error?.code;
  if (code === 'ETIMEDOUT' || code === 'ECONNABORTED' || /timeout/i.test(error?.message || '')) {
    return `${provider.name} tardó demasiado en responder.`;
  }
  if (['ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'ECONNRESET'].includes(code)) {
    return `No se pudo conectar con ${provider.name}.`;
  }
  return clip(String(error?.message || 'Error desconocido'), 300);
}

/**
 * Prueba los proveedores en orden hasta que uno dé una respuesta útil, con un
 * plazo total. Si todos fallan lanza el primer error con `.failures`.
 */
async function runChain(attempts, messages) {
  const startedAt = Date.now();
  const failures = [];
  for (const { provider, model } of attempts) {
    const remaining = CHAIN_DEADLINE_MS - (Date.now() - startedAt);
    if (remaining < 3_000) break;
    try {
      const raw = await askAi(provider, model, messages, Math.min(REQUEST_TIMEOUT_MS, remaining));
      const formatted = formatForWhatsApp(raw);
      if (!formatted) throw new Error('La respuesta llegó vacía.');
      markHealthy(provider.name);
      return { raw, formatted, provider };
    } catch (error) {
      markFailed(provider.name);
      failures.push({ provider, error });
    }
  }
  const error = failures[0]?.error || new Error('No hubo tiempo de obtener respuesta.');
  error.failures = failures;
  throw error;
}

/** Lista de intentos: el elegido y, si es automático y sin API, el resto de la cadena. */
function buildAttempts(provider, model, session, config) {
  const attempts = [{ provider, model }];
  if (!session.provider && provider.keyless) {
    for (const name of KEYLESS_PRIORITY) {
      if (name === provider.name) continue;
      const alt = resolveProvider(name, config);
      if (alt?.keyless) attempts.push({ provider: alt, model: alt.model });
    }
    // Los que fallaron hace poco pasan al final en vez de hacerte esperar otra vez.
    const ready = attempts.filter((a) => !isCoolingDown(a.provider.name));
    const cooling = attempts.filter((a) => isCoolingDown(a.provider.name));
    return [...ready, ...cooling];
  }
  return attempts;
}

// ─── Formato WhatsApp ───────────────────────────────────────────────────────

function convertTables(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!/^[ \t]*\|.*\|[ \t]*$/.test(line)) {
      out.push(line);
      continue;
    }
    if (/^[ \t]*\|[\s:|-]+\|[ \t]*$/.test(line)) continue; // separador |---|---|
    const cells = line.trim().slice(1, -1).split('|').map((cell) => cell.trim());
    out.push(`• ${cells.join(' · ')}`);
  }
  return out.join('\n');
}

export function formatForWhatsApp(raw) {
  let text = stripThinkingTags(String(raw ?? '')).replace(/\x00/g, '').replace(/\r\n?/g, '\n');
  // Respuesta cortada por max_tokens con un bloque de código abierto: cerrarlo.
  if ((text.match(/```/g) || []).length % 2 === 1) text += '\n```';

  const saved = [];
  const stash = (match) => {
    saved.push(match);
    return `\x00${saved.length - 1}\x00`;
  };
  text = text.replace(/```[\s\S]*?```/g, stash).replace(/`[^`\n]+`/g, stash);

  text = convertTables(text)
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+(.+?)[ \t]*#*[ \t]*$/gm, (_, title) => `*${title.replace(/\*+/g, '').trim()}*`)
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/~~(.+?)~~/g, '~$1~')
    .replace(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g, '$1')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1: $2')
    .replace(/^([ \t]*)[-*+][ \t]+/gm, '$1• ')
    .replace(/\n{3,}/g, '\n\n');

  return text.replace(/\x00(\d+)\x00/g, (_, i) => saved[Number(i)]).trim();
}

export function splitForWhatsApp(text, limit = WA_CHUNK_SIZE) {
  if (text.length <= limit) return [text];
  const parts = [];
  let remaining = text;
  while (remaining.length > limit) {
    let cut = remaining.lastIndexOf('\n\n', limit);
    if (cut < limit * 0.4) cut = remaining.lastIndexOf('\n', limit);
    if (cut < limit * 0.4) cut = remaining.lastIndexOf(' ', limit);
    if (cut < limit * 0.4) cut = limit;
    let chunk = remaining.slice(0, cut).trim();
    remaining = remaining.slice(cut).trim();
    // Si el corte cae dentro de un bloque de código, cerrarlo y reabrirlo en el siguiente.
    if ((chunk.match(/```/g) || []).length % 2 === 1) {
      chunk += '\n```';
      remaining = `\`\`\`\n${remaining}`;
    }
    parts.push(chunk);
  }
  if (remaining) parts.push(remaining);
  return parts;
}

function startTyping(conn, chatId) {
  const send = async (state) => {
    try { await conn.sendPresenceUpdate?.(state, chatId); } catch { /* sin presencia, no pasa nada */ }
  };
  send('composing');
  const timer = setInterval(() => send('composing'), TYPING_REFRESH_MS);
  timer.unref?.();
  return () => {
    clearInterval(timer);
    return send('paused');
  };
}

// ─── Textos de ayuda y lista ────────────────────────────────────────────────

function helpText(usedPrefix, command) {
  const p = usedPrefix + command;
  return `_${p} explícame qué es una API_`;
}

function listText(config, session, p) {
  const lines = ['*🤖 Proveedores IA*', ''];
  for (const provider of listProviders(config)) {
    const estado = provider.keyless
      ? 'sin API ✅'
      : (provider.apiKey ? 'con clave ✅' : 'falta clave ❌');
    const marca = session.provider === provider.name ? ' ← el tuyo' : '';
    const defecto = config.defaultProvider === provider.name ? ' (defecto)' : '';
    const caido = isCoolingDown(provider.name) ? ' · ⏳ falló hace poco' : '';
    lines.push(`• *${provider.name}* — ${provider.label || provider.name} · ${estado} · modelo: ${provider.model}${defecto}${marca}${caido}`);
  }
  lines.push('', `Cambia con *${p} -use <proveedor> [modelo]*`);
  return lines.join('\n');
}

/** Separa subcomando y resto: "-use groq modelo" → { sub: 'use', rest: 'groq modelo' } */
export function parseIaArgs(text) {
  const input = String(text || '').trim();
  const match = input.match(/^-([a-z]+)\b\s*([\s\S]*)$/i);
  if (!match) return { sub: '', rest: input };
  return { sub: match[1].toLowerCase(), rest: match[2].trim() };
}

// ─── Subcomandos ────────────────────────────────────────────────────────────

const OWNER_ONLY = '⛔ Solo el *owner* puede hacer eso.';
const PRIVATE_ONLY = '🔒 Eso hazlo en *privado* conmigo, no en un grupo.';
const KEY_REMOVE_WORDS = /^(off|borrar|quitar|delete|-)$/i;

const tokens = (text) => text.split(/\s+/).filter(Boolean);
const isGroupChat = (m) => String(m.chat || '').endsWith('@g.us');

function parseBaseUrl(raw) {
  try {
    const url = new URL(raw);
    if (!/^https?:$/.test(url.protocol)) return null;
    return url.href.replace(/\/+$/, '').replace(/\/chat\/completions$/i, '');
  } catch {
    return null;
  }
}

const COMMANDS = new Map();

function defineCommand(names, run, { owner = false } = {}) {
  for (const name of names) COMMANDS.set(name, { run, owner });
}

function cmdReset({ m, key, session }) {
  session.messages = [];
  saveSession(key, session);
  return m.reply('Listo, olvidé lo que estábamos hablando. ¿Qué necesitas?');
}

function cmdHelp({ m, usedPrefix, command }) {
  return m.reply(helpText(usedPrefix, command));
}

function cmdList({ m, config, session, p }) {
  return m.reply(listText(config, session, p));
}

function cmdUse({ m, key, session, config, rest, p }) {
  const [name, ...modelParts] = tokens(rest);
  const provider = resolveProvider(name, config);
  if (!provider) return m.reply(`No conozco el proveedor *${name || ''}*. Mira *${p} -list*.`);
  if (!provider.keyless && !provider.apiKey) {
    return m.reply(`*${provider.name}* necesita clave API y aún no tiene. El owner la pone con *${p} -key ${provider.name} <clave>*.`);
  }
  session.provider = provider.name;
  session.model = modelParts.join(' ');
  session.messages = [];
  saveSession(key, session);
  return m.reply(`Listo, ahora hablas con *${provider.name}* (${session.model || provider.model}). Charla reiniciada.`);
}

function cmdSystem({ m, key, session, rest, p }) {
  if (/^(reset|limpiar|borrar|default)$/i.test(rest)) {
    session.system = '';
    saveSession(key, session);
    return m.reply('Personalidad restablecida a la de defecto.');
  }
  if (!rest) return m.reply(`Dime las instrucciones: *${p} -system eres un pirata que explica todo con ejemplos del mar*`);
  if (rest.length > MAX_SYSTEM_CHARS) {
    return m.reply(`Esas instrucciones son muy largas (máx. ${MAX_SYSTEM_CHARS} caracteres).`);
  }
  session.system = rest;
  session.messages = [];
  saveSession(key, session);
  return m.reply('Listo, nueva personalidad aplicada. Charla reiniciada.');
}

function cmdKey({ m, config, rest, isGroup, p }) {
  const [name, apiKey] = tokens(rest);
  const provider = resolveProvider(name, config);
  if (!provider || !apiKey) {
    return m.reply(`Uso: *${p} -key <proveedor> <clave>* (en privado). Proveedores: *${p} -list*`);
  }
  if (isGroup) {
    return m.reply(`${PRIVATE_ONLY}\n_Esa clave ya quedó visible en el grupo: revócala y genera otra._`);
  }
  if (KEY_REMOVE_WORDS.test(apiKey)) {
    updateConfig((cfg) => {
      const entry = hasOwn(cfg.providers, provider.name) ? cfg.providers[provider.name] : null;
      if (!entry) return;
      delete entry.apiKey;
      if (!Object.keys(entry).length) delete cfg.providers[provider.name];
    });
    return m.reply(`Clave guardada de *${provider.name}* borrada.`);
  }
  if (apiKey.length < 8) return m.reply('Esa clave parece demasiado corta. Revísala y vuelve a intentar.');
  updateConfig((cfg) => {
    cfg.providers[provider.name] = { ...(hasOwn(cfg.providers, provider.name) ? cfg.providers[provider.name] : {}), apiKey };
  });
  return m.reply(`Clave guardada para *${provider.name}* en el host. Pruébala con *${p} -test ${provider.name}*.`);
}

function cmdAdd({ m, rest, isGroup, p }) {
  const [name, rawUrl, model, apiKey] = tokens(rest);
  if (!name || !rawUrl || !model) {
    return m.reply(`Uso: *${p} -add <nombre> <url> <modelo> [clave]*\n_Ej: ${p} -add mistral https://api.mistral.ai/v1 mistral-small-latest TU_CLAVE_`);
  }
  const baseUrl = parseBaseUrl(rawUrl);
  if (!baseUrl) return m.reply('La URL no es válida. Debe empezar con http:// o https://');
  const cleanName = name.toLowerCase().replace(/[^a-z0-9_-]/g, '');
  if (!cleanName || RESERVED_NAMES.has(cleanName)) return m.reply('Nombre no válido, usa letras y números.');
  if (hasOwn(BUILTIN_PROVIDERS, cleanName)) {
    return m.reply(`*${cleanName}* ya viene integrado. Ponle clave con *${p} -key ${cleanName} <clave>* o elige otro nombre.`);
  }
  if (apiKey) {
    if (isGroup) return m.reply(`${PRIVATE_ONLY}\n_Esa clave ya quedó visible en el grupo: revócala y genera otra._`);
    const local = /^(localhost|127\.|10\.|192\.168\.)/.test(new URL(baseUrl).hostname);
    if (baseUrl.startsWith('http://') && !local) {
      return m.reply('No envío una clave por *http* sin cifrar. Usa una URL *https://*.');
    }
  }
  updateConfig((cfg) => {
    const previous = hasOwn(cfg.providers, cleanName) ? cfg.providers[cleanName] : null;
    const keep = apiKey ? { apiKey } : (previous?.apiKey ? { apiKey: previous.apiKey } : {});
    cfg.providers[cleanName] = { label: cleanName, baseUrl, model, ...keep };
  });
  return m.reply(`Proveedor *${cleanName}* agregado (${model}). Úsalo con *${p} -use ${cleanName}*.`);
}

function cmdDel({ m, config, rest, p }) {
  const name = tokens(rest)[0]?.toLowerCase();
  if (!name || !hasOwn(config.providers, name)) {
    return m.reply(`Solo se pueden quitar proveedores personalizados o claves guardadas. Mira *${p} -list*.`);
  }
  const builtin = hasOwn(BUILTIN_PROVIDERS, name);
  updateConfig((cfg) => {
    delete cfg.providers[name];
    if (!builtin && cfg.defaultProvider === name) {
      cfg.defaultProvider = 'freeai';
      cfg.defaultModel = '';
    }
  });
  return m.reply(builtin ? `Clave guardada de *${name}* borrada.` : `Proveedor *${name}* eliminado.`);
}

function cmdDefault({ m, config, rest, p }) {
  const [name, ...modelParts] = tokens(rest);
  const provider = resolveProvider(name, config);
  if (!provider) return m.reply(`No conozco el proveedor *${name || ''}*. Mira *${p} -list*.`);
  if (!provider.keyless && !provider.apiKey) {
    return m.reply(`*${provider.name}* aún no tiene clave. Ponla primero con *${p} -key ${provider.name} <clave>*.`);
  }
  const defaultModel = modelParts.join(' ');
  updateConfig((cfg) => {
    cfg.defaultProvider = provider.name;
    cfg.defaultModel = defaultModel;
  });
  return m.reply(`IA por defecto para todos: *${provider.name}* (${defaultModel || provider.model}).`);
}

async function cmdTest({ m, config, session, rest, p }) {
  const target = tokens(rest)[0]?.toLowerCase();
  let providers;
  if (target === 'all' || target === 'todos') {
    providers = listProviders(config).filter((provider) => provider.keyless || provider.apiKey);
  } else {
    const provider = resolveProvider(target || session.provider || config.defaultProvider, config);
    if (!provider) return m.reply(`No conozco el proveedor *${target || ''}*. Mira *${p} -list*.`);
    if (!provider.keyless && !provider.apiKey) return m.reply(`*${provider.name}* aún no tiene clave.`);
    providers = [provider];
  }
  const probe = [{ role: 'user', content: 'Responde solo con la palabra: OK' }];
  const results = await Promise.all(providers.map(async (provider) => {
    const startedAt = Date.now();
    try {
      const out = await askAi(provider, provider.model, probe, 25_000);
      markHealthy(provider.name);
      const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
      return `✅ *${provider.name}* — ${seconds} s · _${clip(formatForWhatsApp(out).replace(/\s+/g, ' '), 40)}_`;
    } catch (error) {
      markFailed(provider.name);
      return `❌ *${provider.name}* — ${friendlyError(error, provider)}`;
    }
  }));
  return m.reply(['*🔎 Prueba de proveedores*', '', ...results].join('\n'));
}

defineCommand(['help', 'ayuda'], cmdHelp);
defineCommand(['reset', 'nuevo', 'new', 'clear', 'limpiar'], cmdReset);
defineCommand(['list', 'lista'], cmdList);
defineCommand(['use', 'usar'], cmdUse);
defineCommand(['system', 'sistema'], cmdSystem);
defineCommand(['key', 'clave'], cmdKey, { owner: true });
defineCommand(['add', 'agregar'], cmdAdd, { owner: true });
defineCommand(['del', 'borrar'], cmdDel, { owner: true });
defineCommand(['default', 'defecto'], cmdDefault, { owner: true });
defineCommand(['test', 'probar', 'ping'], cmdTest, { owner: true });

// ─── Chat ───────────────────────────────────────────────────────────────────

// Visión: imagen propia o citada -> Gemini (clave gratis de AI Studio).
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
function imageSourceOf(m) {
  for (const src of [m.quoted, m]) {
    if (!src) continue;
    const type = String(src.type || src.mtype || '');
    const mime = String(src.mimetype || src.msg?.mimetype || src.content?.mimetype || '');
    if (type === 'imageMessage' || (type === 'documentMessage' && /^image\//i.test(mime))) return src;
  }
  return null;
}
async function imageDataUrl(src) {
  const buf = await src.download();
  const buffer = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (!buffer.length) throw new Error('No se pudo descargar la imagen.');
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error('La imagen supera los 8 MB.');
  const mime = String(src.mimetype || src.msg?.mimetype || src.content?.mimetype || 'image/jpeg');
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

async function runChat(ctx, input, quotedText, imageSrc = null) {
  const { m, conn, key, session, config, p } = ctx;

  // Un mensaje a la vez por usuario: evita que dos respuestas pisen el historial.
  if (busy.has(key)) return m.reply('⏳ Todavía estoy respondiendo tu mensaje anterior, dame un momento.');

  const providerName = imageSrc ? 'gemini' : (session.provider || config.defaultProvider || 'freeai');
  const provider = resolveProvider(providerName, config) || resolveProvider('freeai', config);
  const model = imageSrc
    ? provider.model
    : (session.model
      || (provider.name === config.defaultProvider ? config.defaultModel : '')
      || provider.model);
  if (imageSrc && !provider.apiKey) {
    return m.reply(`Para ver imágenes uso *Gemini* y aún no tiene clave. Owner: clave gratis en aistudio.google.com/apikey y luego *${p} -key gemini <clave>* en privado.`);
  }
  if (!provider.keyless && !provider.apiKey) {
    return m.reply(`*${provider.name}* necesita clave API y aún no tiene. Cambia con *${p} -use freeai* o pide al owner que ponga la clave.`);
  }

  const quote = clip(quotedText, MAX_QUOTED_CHARS);
  const userPrompt = quote
    ? (input
        ? `Mensaje citado:\n"""\n${quote}\n"""\n\nPetición: ${input}`
        : `Explica o responde a este mensaje:\n"""\n${quote}\n"""`)
    : input;

  let userContent = userPrompt;
  if (imageSrc) {
    try {
      userContent = [
        { type: 'text', text: input || 'Describe esta imagen.' },
        { type: 'image_url', image_url: { url: await imageDataUrl(imageSrc) } },
      ];
    } catch (e) {
      return m.reply(`ⓘ ${e.message || e}`);
    }
  }
  const messages = [
    { role: 'system', content: systemPrompt(session) },
    ...session.messages,
    { role: 'user', content: userContent },
  ];

  busy.add(key);
  const stopTyping = startTyping(conn, m.chat);
  try {
    const attempts = imageSrc ? [{ provider, model }] : buildAttempts(provider, model, session, config);
    const { raw, formatted, provider: used } = await runChain(attempts, messages);

    // Releer la sesión: pudo cambiar (-use, -system) mientras la IA respondía.
    const live = getSession(key);
    live.messages = [
      ...live.messages,
      { role: 'user', content: imageSrc ? `[imagen] ${input || 'Describe esta imagen.'}` : userPrompt },
      { role: 'assistant', content: stripThinkingTags(raw).trim() },
    ];
    saveSession(key, live);

    const chunks = splitForWhatsApp(formatted);
    for (let i = 0; i < chunks.length; i += 1) {
      await conn.sendMessage(m.chat, { text: chunks[i] }, i === 0 ? { quoted: m } : undefined);
      if (i < chunks.length - 1) await sleep(CHUNK_DELAY_MS);
    }
  } catch (error) {
    const failures = error?.failures || [];
    const first = failures[0]?.provider || provider;
    const others = failures.slice(1).map((f) => f.provider.name);
    const extra = others.length ? `\n_También probé: ${others.join(', ')}_` : '';
    try {
      await conn.sendMessage(
        m.chat,
        { text: `Uy, *${first.name}* falló…\n_${friendlyError(error, first)}_${extra}\n_Prueba otro con ${p} -use <proveedor> (mira ${p} -list)_` },
        { quoted: m },
      );
    } catch { /* si ni el aviso sale, no hay nada más que hacer */ }
  } finally {
    busy.delete(key);
    await stopTyping();
  }
}

const handler = async (m, { conn, text, usedPrefix, command, isOwner }) => {
  const key = sessionKey(m);
  const input = (text || '').trim();
  const quotedText = (m.quoted?.text || m.quoted?.caption || '').trim();
  const ctx = {
    m,
    conn,
    key,
    session: getSession(key),
    config: loadConfig(),
    usedPrefix,
    command,
    isOwner,
    isGroup: isGroupChat(m),
    p: `${usedPrefix || ''}${command || 'ia'}`,
    rest: '',
  };

  if (/^(reset|limpiar|borrar|nuevo|clear)$/i.test(input)) return cmdReset(ctx);

  const { sub, rest } = parseIaArgs(input);
  if (sub) {
    const entry = COMMANDS.get(sub);
    if (!entry) return m.reply(`No entiendo *-${sub}*. Mira *${ctx.p} -help*.`);
    if (entry.owner && !isOwner) return m.reply(OWNER_ONLY);
    ctx.rest = rest;
    return entry.run(ctx);
  }

  const imageSrc = imageSourceOf(m);
  if (!input && !quotedText && !imageSrc) return cmdHelp(ctx);
  if (input.length > MAX_INPUT_CHARS) {
    return m.reply(`Tu mensaje es muy largo (${input.length} caracteres, máx. ${MAX_INPUT_CHARS}). Resúmelo o divídelo.`);
  }
  return runChat(ctx, input, quotedText, imageSrc);
};

handler.help = ['ia <pregunta>', 'ia -list', 'ia -use <proveedor> [modelo]', 'ia -system <texto>', 'ia reset'];
handler.tags = ['ai'];
handler.command = /^(ia|ai)$/i;

export default handler;
