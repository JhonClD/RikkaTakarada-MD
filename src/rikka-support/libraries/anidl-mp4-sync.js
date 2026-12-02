import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const EDIT_LIST_OFFSET_THRESHOLD_SECONDS = 1
const TIMELINE_TOLERANCE_SECONDS = 1
const START_TOLERANCE_SECONDS = 0.25
const PROCESS_TIMEOUT_MS = 10 * 60 * 1000
const MAX_CAPTURE_CHARS = 1_000_000

function makeAbortError() {
  const error = new Error('Reparación MP4 cancelada.')
  error.name = 'AbortError'
  return error
}

function stopProcess(child, signalName) {
  if (!child || child.exitCode !== null) return
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signalName)
      return
    } catch {}
  }
  try {
    child.kill(signalName)
  } catch {}
}

function runTool(executable, args, { signal, spawnImpl = spawn, timeoutMs = PROCESS_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(makeAbortError())
      return
    }

    let child
    try {
      child = spawnImpl(executable, args, {
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(error)
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    let killTimer = null

    const appendBounded = (current, chunk) => {
      const next = current + chunk.toString('utf8')
      return next.length > MAX_CAPTURE_CHARS ? next.slice(-MAX_CAPTURE_CHARS) : next
    }

    const stopAndEscalate = () => {
      stopProcess(child, 'SIGTERM')
      clearTimeout(killTimer)
      killTimer = setTimeout(() => stopProcess(child, 'SIGKILL'), 2_000)
      killTimer.unref?.()
    }

    const onAbort = () => stopAndEscalate()
    signal?.addEventListener('abort', onAbort, { once: true })

    const timeout = setTimeout(() => {
      timedOut = true
      stopAndEscalate()
    }, timeoutMs)
    timeout.unref?.()

    const cleanup = () => {
      clearTimeout(timeout)
      clearTimeout(killTimer)
      signal?.removeEventListener('abort', onAbort)
    }

    child.stdout?.on('data', (chunk) => { stdout = appendBounded(stdout, chunk) })
    child.stderr?.on('data', (chunk) => { stderr = appendBounded(stderr, chunk) })

    child.once('error', (error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    })

    child.once('close', (code) => {
      if (settled) return
      settled = true
      cleanup()
      if (signal?.aborted) {
        reject(makeAbortError())
        return
      }
      if (timedOut) {
        reject(new Error(`${path.basename(executable)} excedió el tiempo límite.`))
        return
      }
      if (code !== 0) {
        const details = stderr.trim().slice(-800)
        reject(new Error(`${path.basename(executable)} terminó con código ${code}${details ? `: ${details}` : ''}`))
        return
      }
      resolve({ stdout, stderr })
    })
  })
}

async function probeTimeline(ffprobeExecutable, filePath, ignoreEditList, options) {
  const args = []
  if (ignoreEditList) args.push('-ignore_editlist', '1')
  args.push(
    '-v', 'error',
    '-show_entries', 'stream=index,codec_type,start_time,duration',
    '-of', 'json',
    filePath,
  )
  const { stdout } = await runTool(ffprobeExecutable, args, options)
  const parsed = JSON.parse(stdout)
  return Array.isArray(parsed.streams) ? parsed.streams : []
}

function numberOrNull(value) {
  if (value === undefined || value === null || value === 'N/A') return null
  const valueAsNumber = Number(value)
  return Number.isFinite(valueAsNumber) ? valueAsNumber : null
}

/**
 * Identifica el patrón confirmado en el MP4 de SSSS.GRIDMAN: al ignorar la edit list,
 * el audio vuelve a tener duración e inicio coincidentes con el video, mientras que la
 * presentación normal recorta más de un segundo del principio del audio.
 */
export function inspectMp4EditListTiming(presentedStreams, rawStreams) {
  const presentedVideos = presentedStreams.filter((stream) => stream.codec_type === 'video')
  const rawVideos = rawStreams.filter((stream) => stream.codec_type === 'video')
  const presentedAudios = presentedStreams.filter((stream) => stream.codec_type === 'audio')
  const rawAudios = rawStreams.filter((stream) => stream.codec_type === 'audio')

  if (presentedVideos.length !== 1 || rawVideos.length !== 1 || !presentedAudios.length || presentedAudios.length !== rawAudios.length) {
    return { action: 'skip', reason: 'La estructura de pistas no permite comprobar el desfase con seguridad.' }
  }

  const videoDuration = numberOrNull(presentedVideos[0].duration)
  const rawVideoDuration = numberOrNull(rawVideos[0].duration)
  const videoStart = numberOrNull(presentedVideos[0].start_time)
  const rawVideoStart = numberOrNull(rawVideos[0].start_time)
  if (
    videoDuration === null || rawVideoDuration === null || videoStart === null || rawVideoStart === null
    || Math.abs(videoDuration - rawVideoDuration) > TIMELINE_TOLERANCE_SECONDS
    || Math.abs(videoStart - rawVideoStart) > START_TOLERANCE_SECONDS
  ) {
    return { action: 'skip', reason: 'El video también tiene una edición temporal; no se modificó.' }
  }

  const affectedTracks = []
  for (let index = 0; index < rawAudios.length; index += 1) {
    const presented = presentedAudios[index]
    const raw = rawAudios[index]
    const presentedDuration = numberOrNull(presented.duration)
    const rawDuration = numberOrNull(raw.duration)
    const presentedStart = numberOrNull(presented.start_time)
    const rawStart = numberOrNull(raw.start_time)

    if (presentedDuration === null || rawDuration === null || presentedStart === null || rawStart === null) {
      return { action: 'skip', reason: 'No se pudieron medir todos los audios; no se modificó.' }
    }
    const removedMediaSeconds = rawDuration - presentedDuration
    if (removedMediaSeconds < -EDIT_LIST_OFFSET_THRESHOLD_SECONDS) {
      return { action: 'skip', reason: 'La edit list agrega tiempo al audio; no se modificó automáticamente.' }
    }
    if (removedMediaSeconds <= EDIT_LIST_OFFSET_THRESHOLD_SECONDS) continue
    if (
      Math.abs(rawDuration - rawVideoDuration) > TIMELINE_TOLERANCE_SECONDS
      || Math.abs(rawStart - rawVideoStart) > START_TOLERANCE_SECONDS
      || Math.abs(presentedStart - videoStart) > START_TOLERANCE_SECONDS
      || videoDuration - presentedDuration <= EDIT_LIST_OFFSET_THRESHOLD_SECONDS
      || !Number.isInteger(presented.index)
      || !Number.isInteger(raw.index)
    ) {
      return { action: 'skip', reason: 'El audio recortado no comparte la línea de tiempo base del video; no se modificó.' }
    }
    affectedTracks.push({ streamIndex: presented.index, offsetSeconds: removedMediaSeconds })
  }

  if (!affectedTracks.length) return { action: 'clean' }
  return {
    action: 'repair',
    offsetSeconds: Math.max(...affectedTracks.map((track) => track.offsetSeconds)),
    affectedTracks,
  }
}

function isOutputTimelineAligned(streams, expectedAudioCount, affectedAudioOrdinals) {
  const videos = streams.filter((stream) => stream.codec_type === 'video')
  const audios = streams.filter((stream) => stream.codec_type === 'audio')
  if (videos.length !== 1 || audios.length !== expectedAudioCount || !affectedAudioOrdinals.length) return false
  const videoDuration = numberOrNull(videos[0].duration)
  const videoStart = numberOrNull(videos[0].start_time)
  if (videoDuration === null || videoStart === null) return false
  return affectedAudioOrdinals.every((ordinal) => {
    const audio = audios[ordinal]
    if (!audio) return false
    const duration = numberOrNull(audio.duration)
    const start = numberOrNull(audio.start_time)
    return duration !== null && start !== null
      && Math.abs(duration - videoDuration) <= TIMELINE_TOLERANCE_SECONDS
      && Math.abs(start - videoStart) <= START_TOLERANCE_SECONDS
  })
}

function replaceFile(tempPath, originalPath) {
  try {
    fs.renameSync(tempPath, originalPath)
  } catch (error) {
    if (process.platform !== 'win32') throw error
    const backupPath = `${originalPath}.anidl-backup-${process.pid}-${Date.now()}`
    fs.renameSync(originalPath, backupPath)
    try {
      fs.renameSync(tempPath, originalPath)
      fs.unlinkSync(backupPath)
    } catch (replaceError) {
      try { fs.renameSync(backupPath, originalPath) } catch {}
      throw replaceError
    }
  }
}

/**
 * Corrige solo MP4 cuyo audio pierde >1 s por una edit list mientras el medio subyacente
 * coincide con la línea de tiempo del video. Remuxea sin recodificar y conserva el original
 * si no puede verificar el resultado.
 */
export async function repairMp4AudioEditList(filePath, {
  ffmpegExecutable,
  ffprobeExecutable,
  signal,
  spawnImpl = spawn,
  timeoutMs = PROCESS_TIMEOUT_MS,
} = {}) {
  if (path.extname(filePath).toLowerCase() !== '.mp4') return { status: 'not-applicable' }
  if (!ffmpegExecutable || !ffprobeExecutable) {
    return { status: 'skipped', reason: 'No se encontró FFmpeg y FFprobe para verificar el MP4.' }
  }

  let tempPath = ''
  try {
    const processOptions = { signal, spawnImpl, timeoutMs }
    const presentedStreams = await probeTimeline(ffprobeExecutable, filePath, false, processOptions)
    const rawStreams = await probeTimeline(ffprobeExecutable, filePath, true, processOptions)
    const inspection = inspectMp4EditListTiming(presentedStreams, rawStreams)

    if (inspection.action === 'clean') return { status: 'unchanged' }
    if (inspection.action !== 'repair') {
      return { status: 'skipped', reason: inspection.reason || 'No se detectó un patrón reparable.' }
    }

    tempPath = path.join(
      path.dirname(filePath),
      `.${path.basename(filePath)}.syncfix-${process.pid}-${Date.now()}.mp4`,
    )
    const ffmpegArgs = [
      '-hide_banner', '-nostdin', '-loglevel', 'error',
      '-i', filePath,
      '-ignore_editlist', '1', '-i', filePath,
      '-map', '0:v?',
    ]
    const affectedStreamIndexes = new Set(inspection.affectedTracks.map((track) => track.streamIndex))
    const audioStreams = presentedStreams.filter((item) => item.codec_type === 'audio')
    const affectedAudioOrdinals = []
    for (const [audioOrdinal, stream] of audioStreams.entries()) {
      const sourceInput = affectedStreamIndexes.has(stream.index) ? 1 : 0
      if (sourceInput === 1) affectedAudioOrdinals.push(audioOrdinal)
      ffmpegArgs.push('-map', `${sourceInput}:a:${audioOrdinal}`)
    }
    ffmpegArgs.push(
      '-map', '0:s?',
      '-map_metadata', '0',
      '-map_chapters', '0',
      '-c', 'copy',
      '-use_editlist', '0',
      '-movflags', '+faststart',
      '-y', tempPath,
    )
    await runTool(ffmpegExecutable, ffmpegArgs, processOptions)

    const repairedStreams = await probeTimeline(ffprobeExecutable, tempPath, false, processOptions)
    if (!isOutputTimelineAligned(repairedStreams, audioStreams.length, affectedAudioOrdinals)) {
      throw new Error('La comprobación posterior al remux no confirmó una línea de tiempo alineada.')
    }

    const repairedSize = fs.statSync(tempPath).size
    if (!repairedSize) throw new Error('FFmpeg produjo un MP4 vacío.')
    replaceFile(tempPath, filePath)
    tempPath = ''
    return { status: 'repaired', offsetSeconds: inspection.offsetSeconds, affectedTracks: inspection.affectedTracks }
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') throw makeAbortError()
    return { status: 'failed', reason: String(error?.message || error).slice(0, 500) }
  } finally {
    if (tempPath) {
      try { fs.unlinkSync(tempPath) } catch {}
    }
  }
}
