/**
 * Validation of ebook/audiobook sync maps (fork feature, see
 * tools/epub-audio-sync/INTEGRATION_PLAN.md).
 *
 * A map that is accepted sends readers to places in the book and the audio, so
 * a wrong one is worse than none. This rejects anything that is not exactly the
 * version 1 format, and keeps only the fields it knows.
 *
 * Positions are counted in non-whitespace characters within one section (an
 * EPUB spine document). Times are milliseconds on the timeline of the whole
 * audiobook.
 */

const FORMAT_VERSION = 1
const MAX_SECTIONS = 5000
const MAX_FRAGMENTS = 200000
const MAX_HREF_LENGTH = 1000
/** Word times may end a little past the audio's length */
const DURATION_SLACK_MS = 2000
/** How far a file's start may be from where the server puts it */
const OFFSET_TOLERANCE_MS = 1000
/** How far the map's total length may be from the audiobook's */
const TOTAL_TOLERANCE_MS = 5000

const isInt = (n) => Number.isInteger(n)

/**
 * @typedef ValidateOptions
 * @property {Set<string>|null} [entryNames] files in the ebook; every section href must be one of them
 * @property {number} [audioDurationMs] the audiobook's length now
 * @property {{ startOffsetMs: number, durationMs: number }[]} [tracks] the audiobook's files in order, as the server has them
 *
 * @param {any} doc
 * @param {ValidateOptions} [options]
 * @returns {{ error: string }|{ doc: Object }} the document reduced to its known fields
 */
function validateSyncMap(doc, options = {}) {
  const fail = (error) => ({ error })
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return fail('The sync map must be a JSON object')
  if (doc.version !== FORMAT_VERSION) return fail(`Unsupported sync map version ${JSON.stringify(doc.version)}`)

  // Audio
  const audio = doc.audio
  if (!audio || typeof audio !== 'object') return fail('The sync map has no audio section')
  if (!isInt(audio.durationMs) || audio.durationMs <= 0) return fail('audio.durationMs must be a positive integer')
  if (options.audioDurationMs && Math.abs(audio.durationMs - options.audioDurationMs) > TOTAL_TOLERANCE_MS) {
    return fail(`The sync map is for audio of ${audio.durationMs} ms but this audiobook is ${Math.round(options.audioDurationMs)} ms long`)
  }
  const files = []
  if (audio.files !== undefined) {
    if (!Array.isArray(audio.files) || audio.files.length > 10000) return fail('audio.files must be a list')
    for (const f of audio.files) {
      if (!f || typeof f.name !== 'string' || !isInt(f.offsetMs) || !isInt(f.durationMs) || f.offsetMs < 0 || f.durationMs < 0) {
        return fail('Every audio file needs a name, offsetMs and durationMs')
      }
      files.push({ name: f.name.slice(0, 500), offsetMs: f.offsetMs, durationMs: f.durationMs })
    }
    if (options.tracks) {
      if (files.length !== options.tracks.length) {
        return fail(`The sync map has ${files.length} audio files but this audiobook has ${options.tracks.length}`)
      }
      for (let i = 0; i < files.length; i++) {
        if (Math.abs(files[i].offsetMs - options.tracks[i].startOffsetMs) > OFFSET_TOLERANCE_MS) {
          return fail(`Audio file ${i + 1} starts at ${files[i].offsetMs} ms in the sync map but at ${Math.round(options.tracks[i].startOffsetMs)} ms in this audiobook`)
        }
      }
    }
  } else if (options.tracks && options.tracks.length > 1) {
    return fail('A multi-file audiobook needs audio.files so the timeline can be checked')
  }

  // Ebook
  const ebook = doc.ebook && typeof doc.ebook === 'object' ? doc.ebook : {}
  const textSha256 = typeof ebook.textSha256 === 'string' && /^[0-9a-f]{64}$/i.test(ebook.textSha256) ? ebook.textSha256.toLowerCase() : ''

  // Sections
  if (!Array.isArray(doc.sections) || doc.sections.length === 0) return fail('The sync map has no sections')
  if (doc.sections.length > MAX_SECTIONS) return fail(`The sync map has more than ${MAX_SECTIONS} sections`)
  const seen = new Set()
  const sections = []
  let fragmentCount = 0
  let previousEndMs = -1
  for (const section of doc.sections) {
    if (!section || typeof section.href !== 'string' || !section.href || section.href.length > MAX_HREF_LENGTH) return fail('Every section needs an href')
    if (seen.has(section.href)) return fail(`Section "${section.href}" appears twice`)
    seen.add(section.href)
    if (options.entryNames && !options.entryNames.has(section.href)) return fail(`Section "${section.href}" is not a file in this ebook`)
    if (!isInt(section.nsLength) || section.nsLength < 0) return fail(`Section "${section.href}" needs a non-negative integer nsLength`)
    if (!Array.isArray(section.fragments)) return fail(`Section "${section.href}" needs a list of fragments`)
    fragmentCount += section.fragments.length
    if (fragmentCount > MAX_FRAGMENTS) return fail(`The sync map has more than ${MAX_FRAGMENTS} fragments`)

    let previousEnd = 0
    for (const row of section.fragments) {
      if (!Array.isArray(row) || row.length !== 4 || !row.every(isInt)) return fail(`Section "${section.href}" has a fragment that is not four integers`)
      const [ns0, ns1, t0, t1] = row
      if (!(ns0 >= 0 && ns0 < ns1 && ns1 <= section.nsLength)) return fail(`Section "${section.href}": positions ${ns0}-${ns1} are outside 0-${section.nsLength}`)
      if (ns0 < previousEnd) return fail(`Section "${section.href}": positions ${ns0}-${ns1} overlap the previous fragment`)
      if (t0 < 0 || t1 < t0 || t1 > audio.durationMs + DURATION_SLACK_MS) return fail(`Section "${section.href}": times ${t0}-${t1} are outside the audiobook`)
      if (t0 < previousEndMs) return fail(`Section "${section.href}": time ${t0} goes back before ${previousEndMs}`)
      previousEnd = ns1
      previousEndMs = Math.max(previousEndMs, t1)
    }
    sections.push({ href: section.href, nsLength: section.nsLength, fragments: section.fragments.map((r) => [r[0], r[1], r[2], r[3]]) })
  }
  if (fragmentCount === 0) return fail('The sync map has no fragments')

  const coverage = typeof doc.coverage === 'number' && doc.coverage >= 0 && doc.coverage <= 1 ? doc.coverage : null
  if (coverage === null) return fail('coverage must be a number from 0 to 1')

  return {
    doc: {
      version: FORMAT_VERSION,
      generator: cleanGenerator(doc.generator),
      ebook: { textSha256, sections: sections.length },
      audio: { durationMs: audio.durationMs, files },
      coverage,
      sections
    }
  }
}

/**
 * Keep short string/number values only, so the field cannot be used to store anything large
 * @param {any} generator
 * @returns {Object}
 */
function cleanGenerator(generator) {
  const out = {}
  if (!generator || typeof generator !== 'object' || Array.isArray(generator)) return out
  for (const key of Object.keys(generator).slice(0, 20)) {
    const value = generator[key]
    if (typeof value === 'string') out[key.slice(0, 40)] = value.slice(0, 200)
    else if (typeof value === 'number' && Number.isFinite(value)) out[key.slice(0, 40)] = value
  }
  return out
}

module.exports = { validateSyncMap, FORMAT_VERSION, MAX_FRAGMENTS, MAX_SECTIONS }
