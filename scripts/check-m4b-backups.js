#!/usr/bin/env node
/**
 * Audits past M4B encodes: for every book whose original audio files were
 * backed up to <metadata>/cache/items/<item id>/ by the M4B encoder, compares
 * the length of the m4b in the library with the length of those originals.
 *
 * Read-only: it changes no files and no database rows.
 *
 * Run it inside the Audiobookshelf container, which has node, ffprobe, ffmpeg
 * and the database driver (replace "audiobookshelf" with your container name):
 *
 *   docker exec -i audiobookshelf node - < check-m4b-backups.js
 *   docker exec -i audiobookshelf node - --decode < check-m4b-backups.js
 *
 * Options:
 *   --decode           Decode every file to measure it, and check the m4b for
 *                      decoding errors. Slower (a 13 hour book takes a few
 *                      minutes) but exact. Without it, lengths come from the
 *                      file headers, and only mismatches are decoded to confirm.
 *   --config <dir>     Folder with absdatabase.sqlite (default $CONFIG_PATH or /config)
 *   --metadata <dir>   Metadata folder (default $METADATA_PATH or /metadata)
 *   --json             Print the results as JSON
 *
 * Exit code: 0 when nothing was flagged, 1 when a book was flagged, 2 on errors.
 */
const Path = require('path')
const fs = require('fs')
const { spawn } = require('child_process')

const AUDIO_EXTENSIONS = new Set(['.mp3', '.m4b', '.m4a', '.aac', '.flac', '.ogg', '.oga', '.opus', '.wma', '.wav', '.mp4', '.aif', '.aiff', '.webm', '.webma', '.mka', '.awb', '.caf', '.mpeg', '.mpg'])

function parseArgs(argv) {
  const options = { decode: false, json: false, config: process.env.CONFIG_PATH || '/config', metadata: process.env.METADATA_PATH || '/metadata' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--decode') options.decode = true
    else if (arg === '--json') options.json = true
    else if (arg === '--config') options.config = argv[++i]
    else if (arg === '--metadata') options.metadata = argv[++i]
    else if (arg === '-h' || arg === '--help') options.help = true
    else throw new Error(`Unknown option "${arg}"`)
  }
  return options
}

/** Largest allowed difference: 1% of the length, at least 10 seconds (the same rule the encoder now uses) */
const tolerance = (seconds) => Math.max(10, seconds * 0.01)

function formatDuration(seconds) {
  if (seconds == null || Number.isNaN(seconds)) return '?'
  const sign = seconds < 0 ? '-' : ''
  let s = Math.round(Math.abs(seconds))
  const h = Math.floor(s / 3600)
  s -= h * 3600
  const m = Math.floor(s / 60)
  s -= m * 60
  return `${sign}${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function run(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (c) => (stdout += c))
    child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c))
    child.on('error', (error) => resolve({ code: -1, stdout, stderr: String(error) }))
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe'
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'

/** Length from the file header, and the chapter count */
async function probe(filepath) {
  const { code, stdout } = await run(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-show_chapters', '-of', 'json', filepath])
  if (code !== 0) return null
  try {
    const json = JSON.parse(stdout)
    return { duration: Number(json.format?.duration), chapters: json.chapters?.length ?? 0 }
  } catch {
    return null
  }
}

/** Length by decoding every audio packet, and the number of decoding errors */
async function decode(filepath) {
  const { code, stderr } = await run(FFMPEG, ['-hide_banner', '-nostdin', '-v', 'error', '-stats', '-i', filepath, '-map', '0:a', '-f', 'null', '-'])
  let duration = null
  let errors = 0
  for (const line of stderr.split(/[\r\n]+/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const time = /^(?:frame|size)=.*time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(trimmed)
    if (time) duration = Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3])
    else errors++
  }
  return { ok: code === 0 && duration !== null, duration, errors }
}

function openDatabase(dbPath) {
  // The container's server dependencies; also works from a source checkout
  const sqlite3 = require(require.resolve('sqlite3', { paths: [process.cwd(), '/app', Path.join(__dirname, '..')] }))
  const db = new sqlite3.Database(dbPath, sqlite3.OPEN_READONLY)
  const all = (sql, params = []) => new Promise((resolve, reject) => db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows))))
  return { all, close: () => db.close() }
}

const parseJson = (value) => {
  if (value == null) return null
  if (typeof value !== 'string') return value
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('Usage: node check-m4b-backups.js [--decode] [--json] [--config <dir>] [--metadata <dir>]')
    return 0
  }

  const dbPath = Path.join(options.config, 'absdatabase.sqlite')
  const cacheDir = Path.join(options.metadata, 'cache', 'items')
  if (!fs.existsSync(dbPath)) throw new Error(`Database not found at ${dbPath} (use --config)`)
  if (!fs.existsSync(cacheDir)) {
    console.log(`No item cache at ${cacheDir}: no M4B encode backups to check.`)
    return 0
  }

  const db = openDatabase(dbPath)
  const results = []
  try {
    const itemIds = fs
      .readdirSync(cacheDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
    for (const itemId of itemIds) {
      const dir = Path.join(cacheDir, itemId)
      const backups = fs
        .readdirSync(dir)
        .filter((f) => AUDIO_EXTENSIONS.has(Path.extname(f).toLowerCase()))
        .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
      if (!backups.length) continue

      const result = { itemId, title: null, m4b: null, backups: backups.length, status: null, note: '' }
      results.push(result)

      const [row] = await db.all('SELECT li.path AS path, b.title AS title, b.audioFiles AS audioFiles FROM libraryItems li JOIN books b ON b.id = li.mediaId WHERE li.id = ?', [itemId])
      if (!row) {
        result.status = 'skipped'
        result.note = 'no book with this id in the library (deleted, or a podcast)'
        continue
      }
      result.title = row.title
      const audioFiles = (parseJson(row.audioFiles) || []).filter((a) => !a.exclude)
      const current = audioFiles.map((a) => a.metadata?.path).filter(Boolean)

      // The encoder leaves one m4b; the metadata embed tool backs up the files it keeps
      const currentNames = new Set(current.map((p) => Path.basename(p)))
      if (current.length !== 1 || !/\.m4[ab]$/i.test(current[0]) || backups.every((f) => currentNames.has(f))) {
        result.status = 'skipped'
        result.note = 'the book does not have a single m4b made from these files (likely an embed-metadata backup)'
        continue
      }
      result.m4b = current[0]
      if (!fs.existsSync(result.m4b)) {
        result.status = 'flagged'
        result.note = 'the m4b listed in the library is missing from disk'
        continue
      }

      progress(`Checking "${row.title}" (${backups.length} backed up files)`)
      const measure = options.decode ? decode : probe
      const m4b = await measure(result.m4b)
      if (!m4b || (options.decode && !m4b.ok)) {
        result.status = 'flagged'
        result.note = 'the m4b could not be read'
        continue
      }
      let originals = 0
      for (const file of backups) {
        const measured = await measure(Path.join(dir, file))
        if (!measured || !(measured.duration >= 0)) {
          originals = null
          break
        }
        originals += measured.duration
      }
      if (originals === null) {
        result.status = 'error'
        result.note = 'a backed up file could not be read'
        continue
      }

      result.m4bDuration = m4b.duration
      result.originalsDuration = originals
      result.measuredBy = options.decode ? 'decode' : 'header'
      if (options.decode && m4b.errors > 0) result.decodeErrors = m4b.errors

      // Headers can be wrong (e.g. VBR mp3 without a length header): confirm a mismatch by decoding
      if (!options.decode && Math.abs(m4b.duration - originals) > tolerance(originals)) {
        progress(`  length differs by ${formatDuration(m4b.duration - originals)}, decoding to confirm`)
        const decodedM4b = await decode(result.m4b)
        let decodedOriginals = 0
        for (const file of backups) {
          const d = await decode(Path.join(dir, file))
          decodedOriginals = d.ok && decodedOriginals !== null ? decodedOriginals + d.duration : null
        }
        if (decodedM4b.ok && decodedOriginals !== null) {
          result.m4bDuration = decodedM4b.duration
          result.originalsDuration = decodedOriginals
          result.measuredBy = 'decode'
          if (decodedM4b.errors > 0) result.decodeErrors = decodedM4b.errors
        }
      }

      const difference = result.m4bDuration - result.originalsDuration
      result.difference = difference
      const problems = []
      if (Math.abs(difference) > tolerance(result.originalsDuration)) problems.push(`m4b is ${formatDuration(Math.abs(difference))} ${difference < 0 ? 'shorter' : 'longer'} than the originals`)
      if (result.decodeErrors) problems.push(`${result.decodeErrors} decoding errors in the m4b`)
      result.status = problems.length ? 'flagged' : 'ok'
      result.note = problems.join('; ')
    }
  } finally {
    db.close()
  }

  if (options.json) {
    console.log(JSON.stringify(results, null, 2))
  } else {
    report(results, options)
  }
  if (results.some((r) => r.status === 'error')) return 2
  return results.some((r) => r.status === 'flagged') ? 1 : 0
}

function progress(message) {
  process.stderr.write(message + '\n')
}

function report(results, options) {
  const groups = { flagged: 'FLAGGED', error: 'COULD NOT CHECK', ok: 'OK', skipped: 'SKIPPED' }
  console.log('')
  for (const [status, heading] of Object.entries(groups)) {
    const rows = results.filter((r) => r.status === status)
    if (!rows.length) continue
    console.log(`${heading} (${rows.length})`)
    for (const r of rows) {
      console.log(`  ${r.title ?? '(unknown title)'}  [item ${r.itemId}]`)
      if (r.m4bDuration != null) console.log(`    m4b ${formatDuration(r.m4bDuration)}   originals ${formatDuration(r.originalsDuration)} (${r.backups} files, measured by ${r.measuredBy})`)
      if (r.note) console.log(`    ${r.note}`)
      if (status === 'flagged') console.log(`    m4b: ${r.m4b ?? '?'}\n    originals: ${Path.join(options.metadata, 'cache', 'items', r.itemId)}`)
    }
    console.log('')
  }
  if (!results.length) console.log('No M4B encode backups found in the item cache.\n')
  if (!options.decode) console.log('Lengths were read from file headers; mismatches were confirmed by decoding. Run with --decode to decode everything and also check each m4b for damaged audio.')
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`Error: ${error.message}`)
    process.exit(2)
  })
