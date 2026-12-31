const Path = require('path')
const fs = require('../libs/fsExtra')
const { sanitizeFilename } = require('./fileUtils')

const EXT = '.m4b'
// Longest full filename, extension included
const MAX_CHARS = 100
// Most filesystems allow 255 bytes per name, and one character can take 4 bytes.
// Leaves room for the " (2)", ".tmp" and ".backup" variants
const MAX_BYTES = 230
// When the authors alone are too long, keep at least this much of the title
const MIN_TITLE_CHARS = 40

/**
 * Cut a string to a number of characters and UTF-8 bytes without splitting a character
 *
 * @param {string} str
 * @param {number} maxChars
 * @param {number} [maxBytes]
 * @returns {string}
 */
function crop(str, maxChars, maxBytes = Infinity) {
  let out = ''
  let chars = 0
  let bytes = 0
  for (const char of str) {
    chars++
    bytes += Buffer.byteLength(char)
    if (chars > maxChars || bytes > maxBytes) break
    out += char
  }
  return out.trim()
}

/**
 * Clean one part of the name. Leading dots are removed because the scanner ignores dotfiles
 *
 * @param {string} str
 * @returns {string}
 */
function cleanPart(str) {
  // sanitizeFilename crops long names and treats the text after the last dot as
  // an extension, so crop first to keep it away from both
  const sanitized = sanitizeFilename(crop(str || '', MAX_CHARS)) || ''
  return sanitized.replace(/^[.\s]+/, '').trim()
}

/**
 * Filename for an encoded book: "<title>_<first author>_<second author>.m4b"
 * Missing authors are left out. Long names are cropped, the title first.
 *
 * @param {string} title
 * @param {string[]} [authorNames]
 * @param {string} [fallbackName] used when nothing is left of the title
 * @returns {string}
 */
function buildM4bFilename(title, authorNames = [], fallbackName = 'Audiobook') {
  const authors = authorNames.slice(0, 2).map(cleanPart).filter(Boolean)
  const authorSuffix = authors.map((name) => `_${name}`).join('')
  const cleanTitle = cleanPart(title) || cleanPart(fallbackName) || 'Audiobook'

  const maxChars = MAX_CHARS - EXT.length
  const maxBytes = MAX_BYTES - EXT.length
  const titleChars = Math.max(MIN_TITLE_CHARS, maxChars - [...authorSuffix].length)
  const titleBytes = Math.max(MIN_TITLE_CHARS, maxBytes - Buffer.byteLength(authorSuffix))

  return crop(crop(cleanTitle, titleChars, titleBytes) + authorSuffix, maxChars, maxBytes) + EXT
}

/**
 * Path to write a file to without replacing an unrelated file: adds " (2)", " (3)"... when taken
 *
 * @param {string} dir
 * @param {string} filename
 * @param {string} replaceablePath existing file that may be replaced
 * @returns {Promise<string>}
 */
async function getAvailableFilepath(dir, filename, replaceablePath) {
  const ext = Path.extname(filename)
  const base = Path.basename(filename, ext)
  let filepath = Path.join(dir, filename)
  for (let n = 2; filepath !== Path.normalize(replaceablePath) && (await fs.pathExists(filepath)); n++) {
    filepath = Path.join(dir, `${base} (${n})${ext}`)
  }
  return filepath
}

module.exports = { buildM4bFilename, getAvailableFilepath }
