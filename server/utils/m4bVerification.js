const { spawn } = require('child_process')
const Logger = require('../Logger')
const { secondsToTimestamp } = require('./index')

/** Whole seconds, always with hours: "00:58:12" against "13:02:44" */
const formatDuration = (seconds) => secondsToTimestamp(Math.round(seconds), false, true)

/**
 * Checks an encoded m4b before the M4B encoder replaces the original audio
 * files with it.
 *
 * ffmpeg can finish an encode "successfully" with a file that is far shorter
 * than its input: when the track durations given to its concat demuxer are
 * shorter than the audio, it squeezes the late packets together with only a
 * warning. So the m4b is decoded from start to end, which measures how long
 * it really plays and finds damaged audio, and its length is compared with
 * the audio files it was made from.
 */

/** Largest allowed length difference: 1% of the expected length, at least 10 seconds */
function durationTolerance(expectedSeconds) {
  return Math.max(10, expectedSeconds * 0.01)
}

function durationsMatch(expectedSeconds, actualSeconds) {
  return Math.abs(actualSeconds - expectedSeconds) <= durationTolerance(expectedSeconds)
}

/**
 * @param {string} timemark e.g. "13:02:44.51"
 * @returns {number|null} seconds
 */
function timemarkToSeconds(timemark) {
  const match = /^(-?)(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/.exec(timemark || '')
  if (!match) return null
  const seconds = Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4])
  return match[1] ? -seconds : seconds
}

const MAX_KEPT_ERRORS = 20

/**
 * Reads ffmpeg's stderr from a `-v error -stats` decode, a chunk at a time.
 * Stats lines ("size=... time=...") carry the position; every other line is an error.
 */
class DecodeOutputParser {
  constructor() {
    this.partial = ''
    /** @type {number|null} */
    this.lastTime = null
    this.errorCount = 0
    /** @type {string[]} */
    this.errors = []
  }

  /**
   * @param {string} chunk
   * @returns {number|null} position in seconds, if this chunk advanced it
   */
  push(chunk) {
    const lines = (this.partial + chunk).split(/[\r\n]+/)
    this.partial = lines.pop()
    let advanced = null
    for (const line of lines) {
      const time = this.readLine(line)
      if (time !== null) advanced = time
    }
    return advanced
  }

  end() {
    if (this.partial) this.readLine(this.partial)
    this.partial = ''
  }

  /** @returns {number|null} */
  readLine(line) {
    const trimmed = line.trim()
    if (!trimmed) return null
    const stats = /time=(\S+)/.exec(trimmed)
    if (stats && /^(frame|size)=/.test(trimmed)) {
      const seconds = timemarkToSeconds(stats[1])
      if (seconds !== null) this.lastTime = seconds
      return seconds
    }
    this.errorCount++
    if (this.errors.length < MAX_KEPT_ERRORS) this.errors.push(trimmed)
    return null
  }
}

/**
 * Decodes every audio packet of a file without writing anything.
 *
 * @param {string} filepath
 * @param {Object} [options]
 * @param {(seconds:number) => void} [options.onProgress] decoded position
 * @param {(handle:{kill:() => void}) => void} [options.onSpawn] lets a task cancel the decode
 * @returns {Promise<{exitCode:number, duration:number|null, errorCount:number, errors:string[]}>}
 */
function decodeAudio(filepath, { onProgress, onSpawn } = {}) {
  return new Promise((resolve, reject) => {
    const args = ['-hide_banner', '-nostdin', '-v', 'error', '-stats', '-i', filepath, '-map', '0:a', '-f', 'null', '-']
    const child = spawn(process.env.FFMPEG_PATH || 'ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let killed = false
    onSpawn?.({
      kill: () => {
        killed = true
        child.kill('SIGKILL')
      }
    })

    const parser = new DecodeOutputParser()
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      const seconds = parser.push(chunk)
      if (seconds !== null) onProgress?.(seconds)
    })
    child.on('error', reject)
    child.on('close', (code) => {
      if (killed) return reject(new Error('FFMPEG_CANCELED'))
      parser.end()
      resolve({ exitCode: code, duration: parser.lastTime, errorCount: parser.errorCount, errors: parser.errors })
    })
  })
}

/**
 * Chapters in the file's container
 *
 * @param {string} filepath
 * @returns {Promise<number|null>} null when ffprobe cannot read the file
 */
function probeChapterCount(filepath) {
  return new Promise((resolve) => {
    const args = ['-v', 'error', '-show_chapters', '-of', 'json', filepath]
    const child = spawn(process.env.FFPROBE_PATH || 'ffprobe', args, { stdio: ['ignore', 'pipe', 'ignore'] })
    let output = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => (output += chunk))
    child.on('error', () => resolve(null))
    child.on('close', (code) => {
      if (code !== 0) return resolve(null)
      try {
        resolve(JSON.parse(output).chapters?.length ?? 0)
      } catch {
        resolve(null)
      }
    })
  })
}

/**
 * Decodes each audio file to find how long it really plays. The lengths a
 * scan stores come from file headers, and for a VBR MP3 without a Xing/Info
 * header ffprobe estimates them from the first frames' bitrate, which can be
 * off by minutes even right after a rescan.
 *
 * @param {string[]} paths
 * @param {Object} [options]
 * @param {(fraction:number) => void} [options.onProgress] 0 to 1, by file count weighted by the stored lengths
 * @param {number[]} [options.expectedDurations] stored lengths, only used to weight progress
 * @param {(handle:{kill:() => void}|null) => void} [options.onProcess] the running ffmpeg, so a cancel can stop it
 * @returns {Promise<{durations:number[]}|{failedPath:string}>}
 */
async function measureAudioFiles(paths, { onProgress, expectedDurations, onProcess } = {}) {
  const weights = paths.map((_, i) => Math.max(1, expectedDurations?.[i] || 0))
  const totalWeight = weights.reduce((a, b) => a + b, 0)
  let doneWeight = 0
  const durations = []
  for (const [i, path] of paths.entries()) {
    const decoded = await decodeAudio(path, {
      onSpawn: onProcess,
      onProgress: (seconds) => onProgress?.(Math.min(1, (doneWeight + Math.min(seconds, weights[i])) / totalWeight))
    })
    onProcess?.(null)
    if (decoded.duration === null || !(decoded.duration > 0)) {
      Logger.error(`[m4bVerification] Could not measure "${path}" (exit code ${decoded.exitCode})`, decoded.errors.join('\n'))
      return { failedPath: path }
    }
    durations.push(decoded.duration)
    doneWeight += weights[i]
    onProgress?.(doneWeight / totalWeight)
  }
  return { durations }
}

/**
 * Moves chapters onto the measured track lengths when they were built from
 * the stored ones: one chapter per file, or each file's embedded chapters
 * offset by the stored length of the files before it. Chapters that don't
 * start at every track boundary (for example chapters looked up online) are
 * real times in the book and are returned unchanged.
 *
 * @param {{id:number, start:number, end:number, title:string}[]} chapters
 * @param {number[]} storedDurations
 * @param {number[]} measuredDurations
 * @returns {{chapters:Object[], remapped:boolean}}
 */
function remapChaptersToTracks(chapters, storedDurations, measuredDurations) {
  if (!chapters?.length || storedDurations.length < 2 || storedDurations.length !== measuredDurations.length) return { chapters, remapped: false }
  // Track boundaries, from 0 to the end of the last track
  const stored = [0]
  const measured = [0]
  for (let i = 0; i < storedDurations.length; i++) {
    stored.push(stored[i] + (storedDurations[i] || 0))
    measured.push(measured[i] + measuredDurations[i])
  }
  const near = (a, b) => Math.abs(a - b) < 0.5
  const startsOnBoundary = stored.slice(0, -1).every((boundary) => chapters.some((c) => near(c.start, boundary)))
  if (!startsOnBoundary) return { chapters, remapped: false }

  const mapTime = (t) => {
    const j = stored.findIndex((boundary) => near(t, boundary))
    if (j >= 0) return measured[j]
    // Inside track k: same offset from its start, but not past its end
    let k = 0
    while (k + 2 < stored.length && t >= stored[k + 1]) k++
    return Math.min(measured[k] + Math.max(0, t - stored[k]), measured[k + 1])
  }
  const remapped = chapters.map((c) => {
    const start = mapTime(c.start)
    return { ...c, start, end: Math.max(start, mapTime(c.end)) }
  })
  return { chapters: remapped, remapped: true }
}

const failure = (text, key, subs = []) => ({ ok: false, reason: { text: `Verification failed: ${text}. The original audio files were not changed.`, key, subs } })

/**
 * @param {Object} params
 * @param {string} params.filepath the encoded m4b
 * @param {number} params.expectedDuration the library's length for the audio files, in seconds
 * @param {number} params.expectedChapterCount
 * @param {string[]} params.inputPaths the audio files the m4b was made from
 * @param {boolean} [params.inputsMeasured] expectedDuration was measured by decoding the audio files, so it is not checked again
 * @param {(fraction:number) => void} [params.onProgress] 0 to 1
 * @param {(handle:{kill:() => void}|null) => void} [params.onProcess] the running ffmpeg, so a cancel can stop it
 * @returns {Promise<{ok:true, duration:number, chapterCount:number|null}|{ok:false, reason:{text:string, key:string, subs:string[]}}>}
 */
async function verifyMergedFile({ filepath, expectedDuration, expectedChapterCount, inputPaths, inputsMeasured = false, onProgress, onProcess }) {
  const chapterCount = await probeChapterCount(filepath)
  if (chapterCount === null) {
    return failure('the m4b file could not be read', 'MessageTaskM4bVerifyUnreadable')
  }
  // Decoding the output is most of the work; measuring the inputs, when needed, is the rest
  const decoded = await decodeAudio(filepath, {
    onProgress: (seconds) => expectedDuration > 0 && onProgress?.(Math.min(1, seconds / expectedDuration)),
    onSpawn: onProcess
  })
  onProcess?.(null)
  if (decoded.exitCode !== 0 || decoded.duration === null) {
    Logger.error(`[m4bVerification] Decoding "${filepath}" failed (exit code ${decoded.exitCode})`, decoded.errors.join('\n'))
    return failure('the m4b file could not be read', 'MessageTaskM4bVerifyUnreadable')
  }
  if (decoded.errorCount > 0) {
    Logger.error(`[m4bVerification] ${decoded.errorCount} errors decoding "${filepath}", first ${decoded.errors.length}:\n${decoded.errors.join('\n')}`)
    return failure(`the m4b has ${decoded.errorCount} audio decoding errors`, 'MessageTaskM4bVerifyDecodeErrors', [String(decoded.errorCount)])
  }

  const actual = decoded.duration
  // A short file loses its later chapters too, so the length is checked first
  const chaptersMatch = () => !(expectedChapterCount > 0 && chapterCount !== expectedChapterCount)
  const chapterFailure = () => failure(`the m4b has ${chapterCount} chapters, expected ${expectedChapterCount}`, 'MessageTaskM4bVerifyChapterMismatch', [String(chapterCount), String(expectedChapterCount)])

  if (durationsMatch(expectedDuration, actual)) {
    return chaptersMatch() ? { ok: true, duration: actual, chapterCount } : chapterFailure()
  }

  if (inputsMeasured) {
    return failure(`the m4b plays for ${formatDuration(actual)}, but the audio files are ${formatDuration(expectedDuration)} long`, 'MessageTaskM4bVerifyDurationMismatch', [formatDuration(actual), formatDuration(expectedDuration)])
  }

  // The library's track lengths come from the last scan and can be wrong or
  // stale, so measure the files themselves before calling the m4b wrong.
  Logger.warn(`[m4bVerification] m4b plays for ${formatDuration(actual)}, the library says the audio files are ${formatDuration(expectedDuration)}; measuring the audio files`)
  let measured = 0
  for (const inputPath of inputPaths) {
    const input = await decodeAudio(inputPath, { onSpawn: onProcess })
    onProcess?.(null)
    if (input.duration === null) {
      Logger.error(`[m4bVerification] Could not measure "${inputPath}"`, input.errors.join('\n'))
      measured = null
      break
    }
    measured += input.duration
  }

  if (measured !== null && durationsMatch(measured, actual)) {
    Logger.warn(`[m4bVerification] The audio files measure ${formatDuration(measured)}, matching the m4b; the library's track lengths are out of date`)
    return chaptersMatch() ? { ok: true, duration: actual, chapterCount } : chapterFailure()
  }

  const expected = measured ?? expectedDuration
  return failure(`the m4b plays for ${formatDuration(actual)}, but the audio files are ${formatDuration(expected)} long`, 'MessageTaskM4bVerifyDurationMismatch', [formatDuration(actual), formatDuration(expected)])
}

module.exports = { verifyMergedFile, measureAudioFiles, remapChaptersToTracks, decodeAudio, durationsMatch, durationTolerance, timemarkToSeconds, DecodeOutputParser }
