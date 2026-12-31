const Path = require('path')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const globals = require('./globals')
const { filePathToPOSIX, isSameOrSubPath, isStrictSubPath, recurseFiles } = require('./fileUtils')

// The subfolders the scanner treats as part of the book above them (see scandir.js)
const DISC_FOLDER_PATTERN = /^(cd|dis[ck])\s*\d{1,3}$/i

/** An audio or ebook file: what makes the scanner see a folder as a book */
function isBookMediaFile(filePath) {
  const ext = Path.extname(filePath).slice(1).toLowerCase()
  return globals.SupportedAudioTypes.includes(ext) || globals.SupportedEbookTypes.includes(ext)
}

/**
 * Plan moving a book whose folder is its author (or series) folder into a new
 * folder inside that one. The folder can't simply be moved, and it may hold more
 * than this book, so only files known to belong to the book are picked.
 *
 * Refuses when it can't tell what belongs to the book, and when a media file would
 * be left above the new folder: the scanner would then take the whole author folder
 * for one book again, with the organized book inside it.
 *
 * @param {Object} params
 * @param {string} params.oldPath POSIX path of the item's current folder
 * @param {string} params.newPath POSIX path of the new folder, inside oldPath
 * @param {string[]} params.itemFilePaths paths of the item's library files
 * @param {string[]} params.otherItemPaths paths of the library's other items
 * @returns {Promise<{ moves?: { from:string, to:string }[], error?: string }>}
 */
async function planMoveIntoSubfolder({ oldPath, newPath, itemFilePaths, otherItemPaths }) {
  const nestedItemPaths = otherItemPaths.map(filePathToPOSIX).filter((path) => isStrictSubPath(oldPath, path))
  if (nestedItemPaths.some((path) => isSameOrSubPath(path, newPath))) {
    return { error: "The target folder is inside another book's folder" }
  }

  const known = new Set(itemFilePaths.map(filePathToPOSIX))
  const moves = []
  for (const file of await recurseFiles(oldPath)) {
    const from = file.fullpath
    // Another book in the library: leave it where it is
    if (nestedItemPaths.some((path) => isSameOrSubPath(path, from))) continue

    const relPath = Path.posix.relative(oldPath, from)
    if (isBookMediaFile(from)) {
      const relDir = Path.posix.dirname(relPath)
      if (relDir !== '.' && !DISC_FOLDER_PATTERN.test(relDir)) {
        return { error: `The subfolder "${relDir}" also has audio or ebook files, which may be another book. Move this book's files into a folder of their own first` }
      }
      if (!known.has(from)) {
        return { error: `"${relPath}" is in this item's folder but not in the library yet. Re-scan the item first` }
      }
    }
    if (known.has(from)) moves.push({ from, to: Path.posix.join(newPath, relPath) })
  }

  if (!moves.some(({ from }) => isBookMediaFile(from))) {
    return { error: "None of this item's audio or ebook files were found in its folder. Re-scan the item first" }
  }
  return { moves }
}
module.exports.planMoveIntoSubfolder = planMoveIntoSubfolder

/**
 * Move files one by one. If one fails, the ones already moved are put back.
 *
 * @param {{ from:string, to:string }[]} moves
 */
async function moveFiles(moves) {
  const done = []
  try {
    for (const move of moves) {
      await fs.move(move.from, move.to, { overwrite: false })
      done.push(move)
    }
  } catch (error) {
    for (const { from, to } of done.reverse()) {
      try {
        await fs.move(to, from, { overwrite: false })
      } catch (undoError) {
        Logger.error(`[organizeFiles] Failed to move "${to}" back to "${from}"`, undoError)
      }
    }
    throw error
  }
}
module.exports.moveFiles = moveFiles
