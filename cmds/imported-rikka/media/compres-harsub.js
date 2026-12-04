import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { pipeline } from 'stream/promises';
import { compressDw4 } from '../../../src/rikka-support/libraries/dw4-compress.js';

// ─── Config global ───────────────────────────────────────────────────────────
const TEMP_DIR            = './temp';
const FFMPEG_TIMEOUT_MS   = 20 * 60 * 1000;
const FFPROBE_TIMEOUT_MS  = 25 * 1000;
const ORPHAN_MAX_AGE_MS   = 2 * 60 * 60 * 1000;
const RES_MIN             = 144;
const RES_MAX             = 2160;
const MIN_TARGET_MB       = 1;
const MAX_TARGET_MB       = 2000;
const MAX_LOCAL_PROBE_MB  = 50;
const MAX_STICKER_BYTES   = 25 * 1024 * 1024;
const MAX_CONCURRENT_JOBS = Math.max(1, parseInt(process.env.VIDEO_MAX_JOBS || '2', 10) || 2);

const activeChats = new Set();
let activeJobs = 0;
let lastSweepAt = 0;

const MESSAGE_WRAPPERS = new Set([
    'associatedChildMessage', 'botForwardedMessage', 'botInvokeMessage', 'botPlatformRegistrationSuccessMessage',
    'botTaskMessage', 'documentWithCaptionMessage', 'editedMessage', 'ephemeralMessage', 'eventCoverImage',
    'groupMentionedMessage', 'groupStatusMentionMessage', 'groupStatusMessage', 'groupStatusMessageV2',
    'limitSharingMessage', 'lottieStickerMessage', 'newsletterAdminProfileMessage', 'newsletterAdminProfileMessageV2',
    'newsletterAdminProfileStatusMessage', 'newsletterScheduledMessage', 'pollCreationMessageV4',
    'pollCreationOptionImageMessage', 'questionMessage', 'questionReplyMessage', 'spoilerMessage', 'statusAddYours',
    'statusMentionMessage', 'viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension'
]);

const MEDIA_KEYS = ['documentMessage', 'videoMessage', 'stickerMessage', 'audioMessage', 'imageMessage'];
const DOC_FLAGS = new Set(['doc', 'documento']);
const BITMAP_SUB_CODECS = new Set(['hdmv_pgs_subtitle', 'dvd_subtitle', 'dvb_subtitle', 'xsub']);
const MP4_COPY_AUDIO_CODECS = new Set(['aac', 'mp3']);
const VIDEO_EXT_RE = /\.(mp4|mkv|avi|mov|webm|flv|wmv|m4v|ts|mts|m2ts|3gp|3g2|mpg|mpeg|ogv|vob|divx|rmvb|rm|asf|f4v)$/i;
const MEDIA_EXT_RE = /\.(mp4|mkv|avi|mov|webm|flv|wmv|m4v|ts|mts|m2ts|3gp|3g2|mpg|mpeg|ogv|vob|divx|rmvb|rm|asf|f4v|mp3|m4a|aac|ogg|opus|wav|flac|webp)$/i;

const PRESET = {
    dw3: { crf: 25, audioKbps: 80, preset: 'faster' },
    dw2: { crf: 24, audioKbps: 128, preset: 'faster' },
    mi:  { audioKbps: 96, preset: 'fast' }
};

const FLAGS = {
    'spa': '🇲🇽', 'es': '🇲🇽', 'es-es': '🇪🇸', 'es-mx': '🇲🇽', 'lat': '🌎', 'es-419': '🌎',
    'eng': '🇺🇸', 'en': '🇺🇸', 'en-us': '🇺🇸', 'en-gb': '🇬🇧', 'jpn': '🇯🇵', 'ja': '🇯🇵', 'ja-jp': '🇯🇵',
    'por': '🇧🇷', 'pt': '🇧🇷', 'pt-br': '🇧🇷', 'pt-pt': '🇵🇹', 'ara': '🇸🇦', 'ar': '🇸🇦',
    'fre': '🇫🇷', 'fra': '🇫🇷', 'fr': '🇫🇷', 'ger': '🇩🇪', 'deu': '🇩🇪', 'de': '🇩🇪',
    'ita': '🇮🇹', 'it': '🇮🇹', 'rus': '🇷🇺', 'ru': '🇷🇺', 'chi': '🇨🇳', 'zho': '🇨🇳',
    'cmn': '🇨🇳', 'zh': '🇨🇳', 'zh-cn': '🇨🇳', 'zh-tw': '🇹🇼', 'kor': '🇰🇷', 'ko': '🇰🇷', 'ko-kr': '🇰🇷',
    'dut': '🇳🇱', 'nld': '🇳🇱', 'nl': '🇳🇱', 'pol': '🇵🇱', 'pl': '🇵🇱', 'tur': '🇹🇷', 'tr': '🇹🇷',
    'cze': '🇨🇿', 'ces': '🇨🇿', 'cs': '🇨🇿', 'hun': '🇭🇺', 'hu': '🇭🇺', 'rum': '🇷🇴', 'ron': '🇷🇴', 'ro': '🇷🇴',
    'swe': '🇸🇪', 'sv': '🇸🇪', 'nor': '🇳🇴', 'nob': '🇳🇴', 'nb': '🇳🇴', 'no': '🇳🇴', 'dan': '🇩🇰', 'da': '🇩🇰',
    'fin': '🇫🇮', 'fi': '🇫🇮', 'gre': '🇬🇷', 'ell': '🇬🇷', 'el': '🇬🇷', 'tha': '🇹🇭', 'th': '🇹🇭',
    'vie': '🇻🇳', 'vi': '🇻🇳', 'ind': '🇮🇩', 'id': '🇮🇩', 'may': '🇲🇾', 'msa': '🇲🇾', 'ms': '🇲🇾',
    'hin': '🇮🇳', 'hi': '🇮🇳', 'ukr': '🇺🇦', 'uk': '🇺🇦', 'heb': '🇮🇱', 'he': '🇮🇱',
    'bul': '🇧🇬', 'bg': '🇧🇬', 'srp': '🇷🇸', 'sr': '🇷🇸', 'hrv': '🇭🇷', 'hr': '🇭🇷',
    'slk': '🇸🇰', 'sk': '🇸🇰', 'slv': '🇸🇮', 'sl': '🇸🇮', 'und': '🏳️'
};

const COLORS = {
    reset: '\x1b[0m', cyan: '\x1b[36m', green: '\x1b[32m',
    yellow: '\x1b[33m', blue: '\x1b[34m', magenta: '\x1b[35m', red: '\x1b[31m'
};

const PAD = 'pad=ceil(iw/2)*2:ceil(ih/2)*2';
const FONT_PATHS = [
    process.env.WM_FONT_PATH,
    '/data/user/0/com.agy/files/usr/share/fonts/TTF/DejaVuSans-Oblique.ttf',
    '/data/user/0/com.agy/files/usr/share/fonts/TTF/DejaVuSans.ttf',
    '/data/data/com.termux/files/usr/share/fonts/TTF/DejaVuSans-Oblique.ttf',
    '/data/data/com.termux/files/usr/share/fonts/TTF/DejaVuSans.ttf',
    '/data/data/com.termux/files/usr/share/fonts/truetype/dejavu/DejaVuSans-Oblique.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Oblique.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'
].filter(Boolean);

const escapeForFilter = (p) => String(p)
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'")
    .replace(/\[/g, '\\[')
    .replace(/\]/g, '\\]');

const FONT_FILE = FONT_PATHS.find(p => fs.existsSync(p)) || '';
const WM = FONT_FILE
    ? `drawtext=fontfile='${escapeForFilter(FONT_FILE)}':text='By\\:CID':fontcolor=white:fontsize=w*0.04:x=20:y=20:borderw=2:bordercolor=black:alpha='if(lt(t,4),1,if(lt(t,5),5-t,0))'`
    : null;
const withWM = (vf) => WM ? `${vf},${WM}` : vf;

// Cache de módulos dinámicos para no resolver imports en cada ejecución
let cachedDownloader = null;
const getBaileysDownloader = async () => {
    if (cachedDownloader) return cachedDownloader;
    for (const pkg of ['baileys', '@whiskeysockets/baileys']) {
        try {
            const mod = await import(pkg);
            if (typeof mod.downloadContentFromMessage === 'function') {
                cachedDownloader = mod.downloadContentFromMessage;
                return cachedDownloader;
            }
        } catch {}
    }
    throw new Error('No se encontró downloadContentFromMessage en baileys.');
};

const unwrapMessage = (message) => {
    let current = message;
    for (let i = 0; i < 8 && current && typeof current === 'object'; i++) {
        const wrapper = Object.keys(current).find(key => MESSAGE_WRAPPERS.has(key) && current[key]?.message);
        if (!wrapper) break;
        current = current[wrapper].message;
    }
    return current;
};

const getQuotedMessage = (m) => {
    if (m.quoted) return m.quoted;
    let content = unwrapMessage(m.message);
    for (let i = 0; i < 8 && content && typeof content === 'object'; i++) {
        for (const value of Object.values(content)) {
            const quotedMessage = value?.contextInfo?.quotedMessage;
            if (quotedMessage) return { fakeObj: { message: unwrapMessage(quotedMessage) } };
        }
        const next = unwrapMessage(content);
        if (next === content) break;
        content = next;
    }
    return null;
};

const findMediaEntry = (msgObj) => {
    if (!msgObj || typeof msgObj !== 'object') return null;
    const unwrapped = unwrapMessage(msgObj);
    if (!unwrapped || typeof unwrapped !== 'object') return null;
    for (const key of MEDIA_KEYS) {
        if (unwrapped[key] && typeof unwrapped[key] === 'object') {
            return { type: key, media: unwrapped[key] };
        }
    }
    const fallbackKey = Object.keys(unwrapped).find(
        k => k.endsWith('Message') && unwrapped[k] && typeof unwrapped[k] === 'object'
            && (unwrapped[k].mediaKey || unwrapped[k].url || unwrapped[k].directPath)
    );
    return fallbackKey ? { type: fallbackKey, media: unwrapped[fallbackKey] } : null;
};

const parseProtobufLength = (rawLen) => {
    if (typeof rawLen === 'number') return Number.isFinite(rawLen) ? rawLen : 0;
    if (typeof rawLen === 'string') return Number(rawLen) || 0;
    if (rawLen && typeof rawLen.toNumber === 'function') return rawLen.toNumber() || 0;
    if (rawLen && typeof rawLen === 'object') return Number(rawLen.low || 0);
    return 0;
};

const extractMediaInfo = (target) => {
    if (!target || typeof target !== 'object') return null;
    const candidates = [
        target.fakeObj?.message,
        target.vM?.message,
        target.message,
        target.mtype && target.msg ? { [target.mtype]: target.msg } : null,
        target.msg,
        target
    ];

    let found = null;
    for (const cand of candidates) {
        found = findMediaEntry(cand);
        if (found) break;
    }
    if (!found) return null;

    const rawFileName =
        found.media.fileName ||
        target.fileName ||
        target.msg?.fileName ||
        target.message?.documentMessage?.fileName ||
        target.message?.documentWithCaptionMessage?.message?.documentMessage?.fileName ||
        null;

    return {
        type: found.type,
        mediaType: found.type.replace(/Message$/, ''),
        media: found.media,
        fileName: typeof rawFileName === 'string' && rawFileName.trim() ? rawFileName.trim() : null,
        mimetype: String(found.media.mimetype || target.mimetype || '').toLowerCase(),
        fileLength: parseProtobufLength(found.media.fileLength)
    };
};

const isVideoMedia = (info) => {
    if (!info) return false;
    if (info.type === 'videoMessage') return true;
    if (info.type !== 'documentMessage') return false;
    const { mimetype, fileName } = info;
    if (mimetype.startsWith('video/')) return true;
    if (fileName && VIDEO_EXT_RE.test(fileName)) return true;
    return !mimetype || mimetype === 'application/octet-stream' || mimetype === 'binary/octet-stream' || mimetype === 'application/x-matroska' || mimetype === 'application/mp4';
};

const isInspectableMedia = (info) => {
    if (!info) return false;
    if (info.type === 'videoMessage' || info.type === 'audioMessage' || info.type === 'stickerMessage') return true;
    if (info.type === 'documentMessage') {
        if (info.mimetype.startsWith('video/') || info.mimetype.startsWith('audio/') || info.mimetype.includes('webp')) return true;
        if (info.fileName && MEDIA_EXT_RE.test(info.fileName)) return true;
        return !info.mimetype || info.mimetype === 'application/octet-stream' || info.mimetype === 'binary/octet-stream' || info.mimetype === 'application/x-matroska' || info.mimetype === 'application/mp4';
    }
    return false;
};

const buildOutputFileName = (originalName, fallbackName) => {
    if (!originalName || typeof originalName !== 'string') return fallbackName;
    const rawBase = originalName.split(/[\\/]/).pop() || '';
    const cleaned = rawBase
        .replace(/[\x00-\x1f\x7f]/g, '')
        .replace(/[<>:"/\\|?*]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^\.+/, '');
    if (!cleaned) return fallbackName;

    const withoutMediaExt = cleaned.replace(MEDIA_EXT_RE, '').replace(/\.+$/, '').trim();
    const base = withoutMediaExt || cleaned.replace(/\.+$/, '').trim();
    if (!base) return fallbackName;

    const chars = Array.from(base);
    const safeBase = (chars.length > 180 ? chars.slice(0, 180).join('') : base).trim();
    return safeBase ? `${safeBase}.mp4` : fallbackName;
};

const stripDocFlags = (rawArgs = []) => {
    let asDocument = false;
    const cleanArgs = [];
    for (const raw of rawArgs) {
        const val = String(raw || '').trim();
        if (!val) continue;
        if (DOC_FLAGS.has(val.toLowerCase())) asDocument = true;
        else cleanArgs.push(val);
    }
    return { asDocument, cleanArgs };
};

const validRes = (raw) => {
    if (!raw) return null;
    const match = String(raw).trim().match(/^(\d{3,4})p?$/i);
    if (!match) return null;
    const n = parseInt(match[1], 10);
    if (!Number.isFinite(n) || n < RES_MIN || n > RES_MAX) return null;
    return Math.floor(n / 2) * 2;
};

const parseTargetMB = (rawParts = []) => {
    const raw = rawParts.join('').replace(/\s+/g, '').toLowerCase();
    if (!raw) return null;
    const match = raw.match(/^(\d+(?:[.,]\d+)?)(mb|gb|m|g)?$/i);
    if (!match) return null;
    const num = parseFloat(match[1].replace(',', '.'));
    if (!Number.isFinite(num)) return null;
    const mb = match[2]?.startsWith('g') ? num * 1024 : num;
    return mb >= MIN_TARGET_MB && mb <= MAX_TARGET_MB ? mb : null;
};

const parseTrackNumber = (raw, defaultNum = 1) => {
    if (raw === undefined || raw === null || raw === '') return defaultNum;
    const trimmed = String(raw).trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const n = parseInt(trimmed, 10);
    return Number.isFinite(n) && n >= 1 ? n : null;
};

const getScaleFilter = (res, width = 0, height = 0, flags = 'fast_bilinear') => {
    const isPortrait = width > 0 && height > 0 && height > width;
    const target = isPortrait
        ? `${width > 0 ? Math.min(res, width) : res}:-2`
        : `-2:${height > 0 ? Math.min(res, height) : res}`;
    return `scale=${target}:flags=${flags},${PAD}`;
};

const calcVideoBitrate = (durationSec, targetMB, audioBitrateK = 96) => {
    if (!durationSec || durationSec <= 0) return { videoBitrateK: 1000, audioBitrateK };
    // Margen de ~5 % para compensar overhead del contenedor MP4 y variación de keyframes
    const effectiveBits = targetMB * 0.95 * 8 * 1024 * 1024;
    let selectedAudioK = audioBitrateK;
    let videoBits = effectiveBits - selectedAudioK * 1000 * durationSec;
    if (videoBits / durationSec / 1000 < 160 && selectedAudioK > 64) {
        selectedAudioK = 64;
        videoBits = effectiveBits - selectedAudioK * 1000 * durationSec;
    }
    if (videoBits / durationSec / 1000 < 110 && selectedAudioK > 48) {
        selectedAudioK = 48;
        videoBits = effectiveBits - selectedAudioK * 1000 * durationSec;
    }
    const videoBitrateK = Math.max(80, Math.floor(videoBits / durationSec / 1000));
    return { videoBitrateK, audioBitrateK: selectedAudioK };
};

const formatDuration = (durationSec) => {
    if (!Number.isFinite(durationSec) || durationSec <= 0) return '00:00:00';
    return new Date(durationSec * 1000).toISOString().substring(11, 19);
};

const parseFpsRatio = (ratio) => {
    if (!ratio || typeof ratio !== 'string' || !ratio.includes('/')) return 0;
    const [num, den] = ratio.split('/').map(Number);
    if (!Number.isFinite(num) || !Number.isFinite(den) || den <= 0) return 0;
    const fps = num / den;
    return fps > 0 && fps <= 240 ? fps : 0;
};

const parseProbePayload = (data) => {
    const streams = Array.isArray(data?.streams) ? data.streams : [];
    const format = data?.format || {};
    const vStream = streams.find(s => s.codec_type === 'video');
    const durationSec = parseFloat(format.duration || vStream?.duration || 0) || 0;
    const fps = parseFpsRatio(vStream?.avg_frame_rate) || parseFpsRatio(vStream?.r_frame_rate);

    let totalFrames = parseInt(vStream?.nb_frames, 10) || 0;
    if (!totalFrames && durationSec > 0 && fps > 0) {
        totalFrames = Math.round(durationSec * fps);
    }

    const streamBr = parseInt(vStream?.bit_rate, 10);
    const formatBr = parseInt(format.bit_rate, 10);
    const bitrateKbps = Number.isFinite(streamBr) && streamBr > 0
        ? Math.round(streamBr / 1000)
        : (Number.isFinite(formatBr) && formatBr > 0 ? Math.round(formatBr / 1000) : 0);

    const audios = streams
        .filter(s => s.codec_type === 'audio')
        .map((a, i) => ({
            index: i,
            codec: String(a.codec_name || 'desconocido').toLowerCase(),
            channels: Number(a.channels) || 0,
            language: String(a.tags?.language || 'und').toLowerCase(),
            title: a.tags?.title ? String(a.tags.title).trim() : ''
        }));

    const subtitles = streams
        .filter(s => s.codec_type === 'subtitle')
        .map((s, i) => ({
            index: i,
            codec: String(s.codec_name || 'desconocido').toLowerCase(),
            language: String(s.tags?.language || 'und').toLowerCase(),
            title: s.tags?.title ? String(s.tags.title).trim() : '',
            isBitmap: BITMAP_SUB_CODECS.has(String(s.codec_name || '').toLowerCase())
        }));

    const sizeBytes = Number(format.size);

    return {
        formatName: format.format_long_name ? String(format.format_long_name).split(' / ')[0] : 'Desconocido',
        width: Number(vStream?.width) || 0,
        height: Number(vStream?.height) || 0,
        fps,
        videoCodec: String(vStream?.codec_name || '').toLowerCase(),
        durationSec,
        totalFrames,
        bitrateKbps,
        sizeMB: Number.isFinite(sizeBytes) && sizeBytes > 0 ? sizeBytes / 1024 / 1024 : null,
        audios,
        subtitles
    };
};

// Probe asíncrono de archivo local (no bloquea el event loop de otros chats)
const probeMedia = (filePath) => new Promise((resolve) => {
    const proc = spawn('ffprobe', [
        '-v', 'error',
        '-show_streams', '-show_format',
        '-print_format', 'json', filePath
    ]);
    let stdoutData = '';
    let settled = false;

    const timer = setTimeout(() => {
        if (!settled) {
            settled = true;
            try { proc.kill('SIGKILL'); } catch {}
            resolve(parseProbePayload({}));
        }
    }, FFPROBE_TIMEOUT_MS);

    proc.stdout.on('data', (chunk) => { stdoutData += chunk; });
    proc.on('error', () => {
        if (!settled) {
            settled = true;
            clearTimeout(timer);
            resolve(parseProbePayload({}));
        }
    });
    proc.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0 || !stdoutData) return resolve(parseProbePayload({}));
        try {
            resolve(parseProbePayload(JSON.parse(stdoutData)));
        } catch {
            resolve(parseProbePayload({}));
        }
    });
});

// Probe en tiempo real por streaming (corta apenas ffprobe emite JSON completo)
const probeMediaStream = async (mediaInfo) => {
    const downloadContentFromMessage = await getBaileysDownloader();
    const stream = await downloadContentFromMessage(mediaInfo.media, mediaInfo.mediaType);

    return new Promise((resolve, reject) => {
        const ffprobe = spawn('ffprobe', [
            '-v', 'error', '-probesize', '2M', '-analyzeduration', '2M',
            '-show_streams', '-show_format', '-print_format', 'json', '-i', 'pipe:0'
        ]);

        let stdoutData = '';
        let stderrData = '';
        let stdinClosed = false;
        let parsedEarly = null;
        let settled = false;

        const finish = (err, data) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { stream.destroy(); } catch {}
            try { ffprobe.stdin.destroy(); } catch {}
            if (err) reject(err);
            else resolve(data);
        };

        const timer = setTimeout(() => {
            try { ffprobe.kill('SIGKILL'); } catch {}
            finish(new Error('Tiempo de espera agotado al analizar el flujo.'));
        }, FFPROBE_TIMEOUT_MS);

        stream.on('error', (err) => {
            if (!stdinClosed) finish(err);
        });
        ffprobe.stdin.on('error', (err) => {
            if (err.code !== 'EPIPE' && !stdinClosed) console.error('[FFPROBE STDIN]', err.message);
        });
        ffprobe.stderr.on('data', (chunk) => {
            stderrData += chunk;
            if (stderrData.length > 4096) stderrData = stderrData.slice(-2048);
        });
        ffprobe.on('error', (err) => finish(err));

        stream.pipe(ffprobe.stdin);

        ffprobe.stdout.on('data', (chunk) => {
            stdoutData += chunk;
            if (!stdinClosed && stdoutData.includes('"format"') && stdoutData.trimEnd().endsWith('}')) {
                try {
                    const parsed = JSON.parse(stdoutData);
                    if (parsed?.format && Array.isArray(parsed?.streams)) {
                        parsedEarly = parsed;
                        stdinClosed = true;
                        try { stream.destroy(); ffprobe.stdin.end(); } catch {}
                    }
                } catch {}
            }
        });

        ffprobe.on('close', (code) => {
            if (parsedEarly) return finish(null, parseProbePayload(parsedEarly));
            if (code !== 0 || !stdoutData) {
                return finish(new Error(stderrData.trim() || 'No se pudo analizar el flujo.'));
            }
            try {
                finish(null, parseProbePayload(JSON.parse(stdoutData)));
            } catch (err) {
                finish(err);
            }
        });
    });
};

const parseWebpMeta = async (buffer) => {
    const isWebp = Buffer.isBuffer(buffer) && buffer.length >= 12
        && buffer.subarray(0, 4).toString('ascii') === 'RIFF'
        && buffer.subarray(8, 12).toString('ascii') === 'WEBP';
    if (!isWebp) return null;

    let width = 0, height = 0, frames = 0, durationSec = 0;
    try {
        const { default: webp } = await import('node-webpmux');
        const img = new webp.Image();
        await img.load(buffer);
        width = img.width || 0;
        height = img.height || 0;
        const delays = Array.isArray(img.frames) ? img.frames.map(f => Number(f?.delay) || 0) : [];
        frames = delays.length;
        durationSec = delays.reduce((a, b) => a + b, 0) / 1000;
    } catch {}

    if ((!width || !height) && buffer.length >= 30 && buffer.subarray(12, 16).toString('ascii') === 'VP8X') {
        width = width || (buffer.readUIntLE(24, 3) + 1);
        height = height || (buffer.readUIntLE(27, 3) + 1);
    }
    const isAnimated = frames > 1 || buffer.includes(Buffer.from('ANIM')) || buffer.includes(Buffer.from('ANMF'));
    return { width, height, frames, durationSec, isAnimated };
};

const downloadMediaStream = async (mediaInfo, outputPath) => {
    try {
        if (!mediaInfo?.media?.mediaKey) return false;
        const downloadContentFromMessage = await getBaileysDownloader();
        const stream = await downloadContentFromMessage(mediaInfo.media, mediaInfo.mediaType);
        await pipeline(stream, fs.createWriteStream(outputPath));
        const stat = await fs.promises.stat(outputPath).catch(() => null);
        return Boolean(stat && stat.size > 0);
    } catch {
        return false;
    }
};

// Fallback en RAM solo si falla el streaming de downloadContentFromMessage
const downloadFallback = async (target, outputPath) => {
    if (typeof target?.download !== 'function') {
        throw new Error('No fue posible descargar el archivo por streaming.');
    }
    const buf = await target.download();
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
        throw new Error('El archivo descargado está vacío.');
    }
    await fs.promises.writeFile(outputPath, buf);
};

const downloadMediaToFile = async (mediaInfo, target, outputPath) => {
    const ok = await downloadMediaStream(mediaInfo, outputPath);
    if (!ok) await downloadFallback(target, outputPath);
    const stat = await fs.promises.stat(outputPath).catch(() => null);
    if (!stat || stat.size === 0) throw new Error('Archivo vacío tras la descarga.');
};

const parseFFmpegTime = (timeStr) => {
    const m = String(timeStr || '').match(/^(\d+):(\d+):(\d+(?:\.\d+)?)$/);
    if (!m) return 0;
    return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
};

const extractFFmpegProgress = (data, totalFrames = 0, durationSec = 0) => {
    const lines = data.toString().split(/[\r\n]+/);
    let lastLine = null;
    for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].includes('frame=')) {
            lastLine = lines[i];
            break;
        }
    }
    if (!lastLine) return null;

    const frameMatch = lastLine.match(/frame=\s*(\d+)/);
    if (!frameMatch) return null;
    const fpsMatch   = lastLine.match(/fps=\s*([\d.]+)/);
    const timeMatch  = lastLine.match(/time=\s*([\d:.]+)/);
    const speedMatch = lastLine.match(/speed=\s*([\d.x]+)/);

    const frame = parseInt(frameMatch[1], 10);
    const fps   = fpsMatch ? parseFloat(fpsMatch[1]) : 0;
    const time  = timeMatch ? timeMatch[1] : '00:00:00';
    const speed = speedMatch ? speedMatch[1] : '0x';

    let pct = null;
    if (totalFrames > 0) {
        pct = Math.min(100, Math.max(0, (frame / totalFrames) * 100));
    } else if (durationSec > 0 && timeMatch) {
        pct = Math.min(100, Math.max(0, (parseFFmpegTime(time) / durationSec) * 100));
    }

    return { frame, fps, time, speed, pct };
};

const logFFmpegProgress = (label, data, totalFrames = 0, durationSec = 0) => {
    const prog = extractFFmpegProgress(data, totalFrames, durationSec);
    if (!prog) return null;
    const percentage = prog.pct !== null ? Math.round(prog.pct).toString().padStart(3, '0') : '---';
    const output = `\r${COLORS.cyan}[[${label}]]${COLORS.reset} Progreso ${COLORS.green}${percentage}%${COLORS.reset} | Frame: ${COLORS.yellow}${prog.frame}${COLORS.reset} | FPS: ${COLORS.blue}${Math.round(prog.fps)}${COLORS.reset} | Time: ${COLORS.magenta}${prog.time}${COLORS.reset} | Speed: ${COLORS.red}${prog.speed}${COLORS.reset}`;
    process.stdout.write(output);
    return prog;
};

const createProgressReporter = (conn, chat, statusMsg, baseText, label, totalFrames, durationSec) => {
    let lastEditAt = Date.now();
    let lastEditPct = -1;
    let editInFlight = false;

    return (data) => {
        const prog = logFFmpegProgress(label, data, totalFrames, durationSec);
        if (!prog || prog.pct === null || !statusMsg?.key || editInFlight) return;
        const pctInt = Math.round(prog.pct);
        const now = Date.now();
        if (pctInt < 99 && pctInt - lastEditPct >= 15 && now - lastEditAt >= 25_000) {
            lastEditAt = now;
            lastEditPct = pctInt;
            editInFlight = true;
            conn.sendMessage(chat, {
                text: `${baseText}\n📊 Progreso: *${pctInt}%* (${prog.speed})`,
                edit: statusMsg.key
            }).catch(() => {}).finally(() => { editInFlight = false; });
        }
    };
};

const runFFmpeg = (ffmpegArgs, onProgressData) => new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', ffmpegArgs);
    let errBuf = '';
    let forceKillTimer = null;

    const killTimer = setTimeout(() => {
        try { proc.kill('SIGTERM'); } catch {}
        forceKillTimer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch {}
        }, 3000);
        reject(new Error('Tiempo límite de proceso excedido (20 min).'));
    }, FFMPEG_TIMEOUT_MS);

    proc.stderr.on('data', (data) => {
        errBuf += data;
        if (errBuf.length > 16384) errBuf = errBuf.slice(-8192);
        if (onProgressData) onProgressData(data);
    });

    proc.on('error', (err) => {
        clearTimeout(killTimer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        reject(err);
    });

    proc.on('close', (code) => {
        clearTimeout(killTimer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        process.stdout.write('\n\n');
        if (code !== 0) {
            const lastLines = errBuf.split('\n').filter(Boolean).slice(-6).join('\n');
            return reject(new Error(`FFmpeg código ${code}\n${lastLines}`));
        }
        resolve();
    });
});

const safeUnlink = async (...files) => {
    await Promise.all(files.filter(Boolean).map(f => fs.promises.unlink(f).catch(() => {})));
};

const sweepOrphanTempFiles = async () => {
    const now = Date.now();
    if (now - lastSweepAt < 30 * 60 * 1000) return;
    lastSweepAt = now;
    try {
        const entries = await fs.promises.readdir(TEMP_DIR);
        await Promise.all(entries.map(async (name) => {
            const fullPath = path.join(TEMP_DIR, name);
            const stat = await fs.promises.stat(fullPath).catch(() => null);
            if (stat?.isFile() && now - stat.mtimeMs > ORPHAN_MAX_AGE_MS) {
                await fs.promises.unlink(fullPath).catch(() => {});
            }
        }));
    } catch {}
};

const formatTrackLine = (track, idx) => {
    const flag = FLAGS[track.language];
    const titlePart = track.title ? ` — _${track.title}_` : '';
    const extraPart = track.channels
        ? ` [${track.channels}ch]`
        : (track.isBitmap ? ' [PGS/imagen]' : '');
    if (flag) {
        return `- Pista ${idx + 1}: \`${track.codec}\`${extraPart} ${flag} (\`${track.language}\`)${titlePart}`;
    }
    return `- Pista ${idx + 1}: \`${track.codec}\`${extraPart} (\`${track.language}\`)${titlePart}`;
};

const formatMediaAnalysis = (meta, fileName) => {
    const resolution = meta.width && meta.height ? `${meta.width}x${meta.height}` : 'Desconocida';
    const fpsText = meta.fps ? ` @ ${meta.fps.toFixed(meta.fps % 1 === 0 ? 0 : 2)} fps` : '';
    const codecText = meta.videoCodec ? ` (\`${meta.videoCodec}\`)` : '';
    const duration = meta.durationSec > 0 ? formatDuration(meta.durationSec) : 'Desconocida';
    const sizeText = meta.sizeMB !== null ? `${meta.sizeMB.toFixed(2)} MB` : 'Desconocido';

    let r = '> *Información del video*\n\n';
    if (fileName) r += `> Nombre: \`${fileName}\`\n`;
    r += `> Formato: \`${meta.formatName}\`${codecText}\n`;
    r += `> Resolución: \`${resolution}\`${fpsText}\n`;
    r += `> Duración: \`${duration}\`\n`;
    r += `> Peso: \`${sizeText}\`\n\n`;

    r += '> *Audios disponibles*\n';
    if (meta.audios.length === 0) {
        r += '- `Ninguno`\n';
    } else {
        const unflagged = [];
        meta.audios.forEach((a, i) => {
            const line = formatTrackLine(a, i);
            if (FLAGS[a.language]) r += `${line}\n`;
            else unflagged.push(line);
        });
        if (unflagged.length) r += `${unflagged.join('\n')}\n`;
    }

    r += '\n> *Subtítulos disponibles*\n';
    if (meta.subtitles.length === 0) {
        r += '- `Ninguno`\n';
    } else {
        const unflagged = [];
        meta.subtitles.forEach((s, i) => {
            const line = formatTrackLine(s, i);
            if (FLAGS[s.language]) r += `${line}\n`;
            else unflagged.push(line);
        });
        if (unflagged.length) r += `${unflagged.join('\n')}\n`;
    }

    r += '\n_*.dw2 [res] (doc)*_\n_*.dw3 [res] [audio] [sub] (doc)*_\n_*.dw4 (doc)*_\n_*.mi [res] [pesoMB] (doc)*_';
    return r;
};

const userError = (e, context) => {
    console.error(`[${context}]`, e);
    return `❌ Error al procesar (\`${context}\`). Probá de nuevo o con otra resolución/valores.`;
};

let handler = async (m, { conn, command, args }) => {
    const cmd = String(command || '').toLowerCase();
    const reply = async (texto) => {
        try {
            return await conn.sendMessage(m.chat, { text: texto }, { quoted: m });
        } catch (err) {
            console.error('[REPLY ERROR]', err);
            return null;
        }
    };

    await fs.promises.mkdir(TEMP_DIR, { recursive: true });
    sweepOrphanTempFiles().catch(() => {});

    const sendResult = async ({ file, asDocument, caption, fileName }) => {
        const mediaOptions = asDocument
            ? { document: { url: file }, fileName, mimetype: 'video/mp4', ...(caption ? { caption } : {}) }
            : { video: { url: file }, ...(caption ? { caption } : {}), mimetype: 'video/mp4' };
        await conn.sendMessage(m.chat, mediaOptions, { quoted: m });
    };

    const quoted = getQuotedMessage(m);
    const selfInfo = !quoted ? extractMediaInfo(m) : null;
    const target = quoted || (selfInfo ? m : null);
    const mediaInfo = quoted ? extractMediaInfo(quoted) : selfInfo;

    // ─────────────────────────────────────────────
    //  DW — Analizar info del vídeo / sticker
    // ─────────────────────────────────────────────
    if (cmd === 'dw') {
        if (!target || !mediaInfo) {
            return reply('❌ No detecté ningún archivo. Responde al video, documento o sticker (o envíalo junto al comando).');
        }
        if (!mediaInfo.media?.mediaKey) {
            return reply('❌ Error: No se encontró la clave multimedia del archivo.');
        }

        // Sticker WebP: se lee con node-webpmux porque ffprobe no lee WebP animado
        if (mediaInfo.type === 'stickerMessage' || mediaInfo.mimetype.includes('webp')) {
            try {
                const downloadContentFromMessage = await getBaileysDownloader();
                const stream = await downloadContentFromMessage(mediaInfo.media, mediaInfo.mediaType);
                const chunks = [];
                let totalBytes = 0;
                for await (const chunk of stream) {
                    totalBytes += chunk.length;
                    if (totalBytes > MAX_STICKER_BYTES) {
                        try { stream.destroy(); } catch {}
                        return reply('❌ El sticker supera el tamaño máximo permitido para análisis.');
                    }
                    chunks.push(chunk);
                }
                const buffer = Buffer.concat(chunks);
                if (!buffer.length) return reply('❌ Error: El sticker llegó vacío.');
                const meta = await parseWebpMeta(buffer);
                if (!meta) return reply('❌ Error: No se pudo leer el sticker WebP.');

                const fps = meta.durationSec > 0 && meta.frames > 0
                    ? (meta.frames / meta.durationSec).toFixed(1)
                    : null;
                let r = '> *Información del sticker*\n\n';
                r += `> Formato: \`WebP ${meta.isAnimated ? 'animado' : 'estático'}\`\n`;
                r += `> Resolución: \`${meta.width && meta.height ? `${meta.width}x${meta.height}` : 'Desconocida'}\`\n`;
                r += `> Duración: \`${meta.isAnimated ? formatDuration(meta.durationSec) : '— (estático)'}\`\n`;
                if (meta.isAnimated) r += `> Frames: \`${meta.frames}\`${fps ? ` (~${fps} fps)` : ''}\n`;
                r += `> Peso: \`${(buffer.length / 1024 / 1024).toFixed(2)} MB\`\n\n`;
                r += '> *Audios disponibles*\n';
                r += mediaInfo.media.audioMessage
                    ? '- Integrado: `opus` 🔊 (audio del sticker)\n'
                    : '- `Ninguno`\n';
                r += '\n> *Subtítulos disponibles*\n- `Ninguno`\n';
                r += '\n_*.dw2 [res] (doc)*_\n_*.dw3 [res] [audio] [sub] (doc)*_\n_*.dw4 (doc)*_\n_*.mi [res] [pesoMB] (doc)*_';
                return reply(r);
            } catch (e) {
                return reply(userError(e, 'dw-sticker'));
            }
        }

        if (!isInspectableMedia(mediaInfo)) {
            return reply(`❌ Este archivo (\`${mediaInfo.mimetype || mediaInfo.fileName || mediaInfo.type}\`) no es un video ni audio válido para analizar.`);
        }

        try {
            const meta = await probeMediaStream(mediaInfo);
            return reply(formatMediaAnalysis(meta, mediaInfo.fileName));
        } catch (streamErr) {
            // Si el MP4 tiene el átomo moov al final y pesa <= 50 MB, probar descarga local rápida
            if (mediaInfo.fileLength > 0 && mediaInfo.fileLength <= MAX_LOCAL_PROBE_MB * 1024 * 1024) {
                const probeTmp = path.resolve(TEMP_DIR, `dw_probe_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
                try {
                    await downloadMediaToFile(mediaInfo, target, probeTmp);
                    const meta = await probeMedia(probeTmp);
                    if (meta.width || meta.durationSec || meta.audios.length) {
                        return reply(formatMediaAnalysis(meta, mediaInfo.fileName));
                    }
                } catch {} finally {
                    await safeUnlink(probeTmp);
                }
            }
            console.error('[DW] Error en análisis:', streamErr);
            const isMoovError = /moov atom not found/i.test(String(streamErr?.message || ''));
            if (isMoovError) {
                return reply('⚠️ El MP4 tiene los metadatos al final (`sin faststart`) y supera 50 MB para inspección rápida.');
            }
            return reply('❌ Error al analizar el archivo en tiempo real.');
        }
    }

    // ─────────────────────────────────────────────
    //  Comandos pesados: MI / DW2 / DW3 / DW4
    // ─────────────────────────────────────────────
    if (!target || !mediaInfo) {
        return reply('❌ No detecté el video o documento. Responde directamente al archivo (o envíalo con el comando en el pie de foto).');
    }
    if (!isVideoMedia(mediaInfo)) {
        return reply(`❌ El archivo citado (\`${mediaInfo.mimetype || mediaInfo.fileName || mediaInfo.type}\`) no parece ser un video válido.`);
    }

    const { asDocument, cleanArgs } = stripDocFlags(args);

    // Validación temprana de argumentos antes de bloquear chat/descargar
    let res = 360;
    let targetMB = null;
    let audioNum = 1;
    let subNum = 1;

    if (cmd === 'mi') {
        res = validRes(cleanArgs[0]);
        targetMB = parseTargetMB(cleanArgs.slice(1));
        if (!res) return reply(`❌ Especifica una resolución válida (${RES_MIN}-${RES_MAX}). Ej: \`.mi 720 200mb\``);
        if (!targetMB) return reply(`❌ Especifica un peso objetivo válido (${MIN_TARGET_MB}-${MAX_TARGET_MB} MB). Ej: \`.mi 720 200mb\``);
    } else if (cmd === 'dw2' || cmd === 'dw3') {
        res = validRes(cleanArgs[0]);
        if (!res) return reply(`❌ Especifica una resolución válida (${RES_MIN}-${RES_MAX}). Ej: \`.${cmd} 720\``);
        if (cmd === 'dw3') {
            audioNum = parseTrackNumber(cleanArgs[1], 1);
            subNum = parseTrackNumber(cleanArgs[2], 1);
            if (!audioNum || !subNum) {
                return reply('❌ Los números de pista de audio y subtítulo deben empezar en 1. Ej: `.dw3 720 1 1`');
            }
        }
    }

    if (activeChats.has(m.chat)) {
        return reply('⏳ Ya hay un video procesándose en este chat. Esperá a que termine antes de pedir otro.');
    }
    if (activeJobs >= MAX_CONCURRENT_JOBS) {
        return reply(`⏳ El servidor está procesando el máximo de videos simultáneos (${activeJobs}/${MAX_CONCURRENT_JOBS}). Intentá en un momento.`);
    }

    const jobId = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const isDw4 = cmd === 'dw4';
    const isDw3 = cmd === 'dw3';
    const isMi  = cmd === 'mi';

    const input  = path.resolve(TEMP_DIR, `${cmd}_in_${jobId}${isDw3 ? '.mkv' : ''}`);
    const output = path.resolve(TEMP_DIR, `${cmd}_out_${jobId}.mp4`);

    activeChats.add(m.chat);
    activeJobs += 1;

    try {
        const modeText = asDocument
            ? `Documento${mediaInfo.fileName ? ` (${buildOutputFileName(mediaInfo.fileName, 'video.mp4')})` : ''}`
            : 'Video';

        const statusBase = isMi
            ? `⚙️ *Comprimiendo video*\n> Resolución: \`${res}p\`\n> Peso objetivo: \`${targetMB} MB\`\n> Modo: \`${modeText}\``
            : `⚙️ Procesando \`${cmd}\` a \`${res}p\`...\n> Modo: \`${modeText}\``;

        const statusMsg = await reply(`${statusBase}\n\nDescargando y procesando...`);
        await downloadMediaToFile(mediaInfo, target, input);

        const meta = await probeMedia(input);
        const label = isMi ? `MI ${res}p → ${targetMB}MB` : `${cmd.toUpperCase()} ${res}p`;
        const reportProgress = createProgressReporter(
            conn, m.chat, statusMsg, statusBase, label, meta.totalFrames, meta.durationSec
        );

        if (isMi) {
            if (!meta.durationSec || meta.durationSec <= 0) {
                return await reply('❌ No se pudo determinar la duración del video para calcular el peso objetivo.');
            }
            const inputSizeMB = (await fs.promises.stat(input)).size / 1024 / 1024;
            const { videoBitrateK, audioBitrateK } = calcVideoBitrate(meta.durationSec, targetMB, PRESET.mi.audioKbps);
            const maxrateK = Math.floor(videoBitrateK * 1.15);
            const bufsizeK = Math.floor(videoBitrateK * 2);
            const sf = getScaleFilter(res, meta.width, meta.height, 'fast_bilinear');

            // Si el archivo original ya pesa menos que el objetivo, evitar inflarlo usando CRF con techo maxrate
            const rateControlArgs = inputSizeMB <= targetMB * 0.98
                ? ['-crf', '23', '-maxrate', `${videoBitrateK}k`, '-bufsize', `${bufsizeK}k`]
                : ['-b:v', `${videoBitrateK}k`, '-maxrate', `${maxrateK}k`, '-bufsize', `${bufsizeK}k`];

            const audioArgs = meta.audios.length > 0
                ? ['-map', '0:a:0', '-c:a', 'aac', '-b:a', `${audioBitrateK}k`, '-ac', audioBitrateK <= 48 ? '1' : '2']
                : ['-an'];

            const miArgs = [
                '-i', input,
                '-map', '0:v:0',
                '-vf', withWM(sf),
                '-c:v', 'libx264', ...rateControlArgs,
                '-pix_fmt', 'yuv420p', '-profile:v', 'main',
                '-preset', PRESET.mi.preset,
                '-threads', '0',
                ...audioArgs,
                '-movflags', '+faststart', '-y', output
            ];

            await runFFmpeg(miArgs, reportProgress);
        } else if (isDw4) {
            await compressDw4(input, output, {
                durationSec: meta.durationSec,
                onProgress: reportProgress
            });
        } else if (isDw3) {
            if (meta.subtitles.length === 0) {
                return await reply(`❌ Este video no tiene subtítulos integrados. Usá \`.dw2 ${res}${asDocument ? ' doc' : ''}\` en su lugar.`);
            }
            if (subNum > meta.subtitles.length) {
                return await reply(`❌ La pista de subtítulos *${subNum}* no existe. Este video tiene *${meta.subtitles.length}* pista(s).`);
            }
            if (meta.audios.length > 0 && audioNum > meta.audios.length) {
                return await reply(`❌ La pista de audio *${audioNum}* no existe. Este video tiene *${meta.audios.length}* pista(s).`);
            }

            const aIdx = audioNum - 1;
            const sIdx = subNum - 1;
            const selectedSub = meta.subtitles[sIdx];
            const sf = getScaleFilter(res, meta.width, meta.height, 'fast_bilinear');
            const audioArgs = meta.audios.length > 0
                ? ['-map', `0:a:${aIdx}`, '-c:a', 'aac', '-b:a', `${PRESET.dw3.audioKbps}k`, '-ac', '2']
                : ['-an'];

            const dw3Args = ['-i', input];

            if (selectedSub.isBitmap) {
                // Subtítulos bitmap (PGS/VobSub/DVB): superposición en resolución original antes de escalar
                const filterComplex = `[0:v:0][0:s:${sIdx}]overlay=eof_action=pass,${withWM(sf)}[vout]`;
                dw3Args.push('-filter_complex', filterComplex, '-map', '[vout]');
            } else {
                const subFilter = `subtitles='${escapeForFilter(input)}':si=${sIdx}`;
                dw3Args.push('-map', '0:v:0', '-vf', withWM(`${sf},${subFilter}`));
            }

            dw3Args.push(
                ...audioArgs,
                '-c:v', 'libx264', '-crf', String(PRESET.dw3.crf),
                '-pix_fmt', 'yuv420p', '-profile:v', 'main',
                '-preset', PRESET.dw3.preset,
                '-movflags', '+faststart',
                '-threads', '0', '-y', output
            );

            await runFFmpeg(dw3Args, reportProgress);
        } else {
            // DW2: sin hardsub, Lanczos + copy de audio seguro (transcodifica solo si no es compatible con MP4)
            const sf = getScaleFilter(res, meta.width, meta.height, 'lanczos');
            const primaryAudio = meta.audios[0];
            const canCopyAudio = primaryAudio
                && MP4_COPY_AUDIO_CODECS.has(primaryAudio.codec)
                && primaryAudio.channels <= 2;

            const audioArgs = !primaryAudio
                ? ['-an']
                : canCopyAudio
                    ? ['-map', '0:a:0', '-c:a', 'copy']
                    : ['-map', '0:a:0', '-c:a', 'aac', '-b:a', `${PRESET.dw2.audioKbps}k`, '-ac', '2'];

            const dw2Args = [
                '-i', input,
                '-map', '0:v:0',
                '-vf', withWM(sf),
                ...audioArgs,
                '-c:v', 'libx264', '-crf', String(PRESET.dw2.crf),
                '-pix_fmt', 'yuv420p', '-profile:v', 'main',
                '-preset', PRESET.dw2.preset,
                '-movflags', '+faststart',
                '-threads', '0', '-y', output
            ];

            await runFFmpeg(dw2Args, reportProgress);
        }

        const outStat = await fs.promises.stat(output).catch(() => null);
        if (!outStat || outStat.size === 0) {
            throw new Error('El archivo de salida no se generó correctamente.');
        }

        const finalSizeMB = outStat.size / 1024 / 1024;
        const outMeta = await probeMedia(output);
        const bitrateKbps = outMeta.bitrateKbps;

        const targetLabel = Number.isInteger(targetMB) ? String(targetMB) : String(targetMB || '').replace('.', '_');
        const defaultFileName = isMi
            ? `video_${res}p_${targetLabel}mb.mp4`
            : (isDw4 ? 'Video_360p_HD.mp4' : `Video_${res}p.mp4`);

        // Si el origen es un documento con nombre propio, se conserva su nombre con extensión .mp4
        const fileName = buildOutputFileName(mediaInfo.fileName, defaultFileName);

        const caption = isDw4
            ? `✅ *360p* | ${finalSizeMB.toFixed(1)} MB${bitrateKbps ? ` | ~${bitrateKbps}k` : ''}\n⚡ _El bitrate real puede variar levemente según la complejidad visual del video_`
            : `✅ *${res}p* | ${finalSizeMB.toFixed(1)} MB${bitrateKbps ? ` | ~${bitrateKbps}k` : ''}`;

        await sendResult({ file: output, asDocument, caption, fileName });
    } catch (e) {
        await reply(userError(e, cmd));
    } finally {
        activeChats.delete(m.chat);
        activeJobs = Math.max(0, activeJobs - 1);
        await safeUnlink(input, output);
    }
};

handler.help = ['dw <enlace/archivo>', 'dw2', 'dw3', 'dw4', 'mi'];
handler.tags = ['tools'];
handler.command = /^(dw|dw2|dw3|dw4|mi)$/i;
export default handler;
