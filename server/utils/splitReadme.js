const { secondsToTimestamp } = require('./index')

/**
 * Words for a split audiobook's zip: a description of how it was split, used
 * in the zip's file name, and a README.txt listing every file with its place
 * in the book, length, size and chapters.
 */

const MB = 1024 * 1024

/** "1:02:03" for times in the book */
const time = (seconds) => secondsToTimestamp(Math.round(seconds), false, true).replace(/^0(\d:)/, '$1')

/** "500 KB", "1.5 MB", "1.2 GB" (powers of 1024, like the size presets) */
function formatSize(bytes) {
  if (!(bytes > 0)) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / Math.pow(1024, i)
  return `${value >= 100 || i === 0 ? Math.round(value) : Math.round(value * 10) / 10} ${units[i]}`
}

/** "80 min" (as audio CDs are known), "1 h", "2 h", "2 h 30 min" */
function formatLimit(seconds) {
  const minutes = Math.round(seconds / 60)
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  if (!rest && hours) return `${hours} h`
  if (minutes < 120) return `${minutes} min`
  return `${hours} h ${rest} min`
}

/**
 * How the book was split, in a few words: "one file per chapter", "up to 80 min per file, ending on chapters"
 *
 * @param {{ mode: string, value?: number|null, snapToChapters?: boolean, groupByStory?: boolean }} options
 */
function describeSplit(options) {
  const onChapters = options.snapToChapters ? ', ending on chapters' : ''
  switch (options.mode) {
    case 'chapters':
      return options.groupByStory ? 'one file per chapter, grouped by story' : 'one file per chapter'
    case 'stories':
      return 'one file per story'
    case 'duration':
      return `up to ${formatLimit(Number(options.value))} per file${onChapters}`
    case 'size':
      return `up to ${Math.round(Number(options.value) / MB)} MB per file${onChapters}`
    case 'count':
      return options.snapToChapters ? 'even lengths, ending on chapters' : 'even lengths'
    default:
      return 'split'
  }
}

/** YYYY-MM-DD in the server's time zone */
function localDate(ms) {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * "Rivers of London - up to 80 min per file, ending on chapters (10 files, 2026-12-03).zip", before sanitizing
 */
function zipName(title, options, fileCount, createdAt) {
  return `${title} - ${describeSplit(options)} (${fileCount} files, ${localDate(createdAt)}).zip`
}

const onOff = (value) => (value ? 'on' : 'off')

/**
 * @param {Object} params
 * @param {string} params.id the split's id
 * @param {string} params.title
 * @param {string} [params.author]
 * @param {string} params.sourceFilename
 * @param {number} params.sourceDuration seconds
 * @param {number} params.sourceSize bytes
 * @param {{ mode: string, value?: number|null, snapToChapters?: boolean, mergeMatter?: boolean, mergeShortChapters?: boolean, groupByStory?: boolean }} params.options
 * @param {number} params.createdAt
 * @param {{ zipName: string, part: import('./splitPlanner').PlannedPart, duration: number, size: number }[]} params.files
 * @returns {string}
 */
function buildReadme({ id, title, author, sourceFilename, sourceDuration, sourceSize, options, createdAt, files }) {
  const lines = []
  lines.push(title)
  if (author) lines.push(`by ${author}`)
  lines.push('')
  lines.push(`Split from:  ${sourceFilename} (${time(sourceDuration)}, ${formatSize(sourceSize)})`)
  lines.push(`How:         ${describeSplit(options)}`)
  if (options.mode === 'chapters' || options.mode === 'stories') {
    lines.push(`Merged:      front and end matter with the first and last ${options.mode === 'stories' ? 'story' : 'chapter'}: ${onOff(options.mergeMatter !== false)}`)
    lines.push(`             chapters under 30 seconds with the next one: ${onOff(options.mergeShortChapters !== false)}`)
  }
  lines.push(`Files:       ${files.length}, ${time(files.reduce((t, f) => t + f.duration, 0))} in total`)
  lines.push(`Made:        ${new Date(createdAt).toISOString().replace('T', ' ').slice(0, 16)} UTC by Audiobookshelf (split ${id})`)
  lines.push('')
  lines.push('The files play in the order listed. "Book" times are positions in the original')
  lines.push('audiobook; chapter times are positions inside each file. The audio was copied,')
  lines.push('not re-encoded, so it is the same quality as the original.')
  lines.push('')

  const nameWidth = Math.min(60, Math.max(4, ...files.map((f) => f.zipName.length)))
  lines.push(`${'#'.padEnd(4)}${'File'.padEnd(nameWidth + 2)}${'Book start'.padEnd(12)}${'Length'.padEnd(10)}Size`)
  lines.push('-'.repeat(4 + nameWidth + 2 + 12 + 10 + 8))
  files.forEach((file, i) => {
    const number = String(i + 1).padEnd(4)
    lines.push(`${number}${file.zipName.padEnd(nameWidth + 2)}${time(file.part.start).padEnd(12)}${time(file.duration).padEnd(10)}${formatSize(file.size)}`)
    if (file.part.story) lines.push(`    Story: ${file.part.story.title}`)
    for (const chapter of file.part.chapters) {
      lines.push(`      ${time(chapter.start).padStart(8)}  ${chapter.title}  (${time(chapter.end - chapter.start)})`)
    }
    lines.push('')
  })
  return lines.join('\r\n')
}

module.exports = { describeSplit, zipName, buildReadme, formatSize, formatLimit, localDate }
