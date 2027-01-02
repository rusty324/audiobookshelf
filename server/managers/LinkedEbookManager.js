const Path = require('path')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const SocketAuthority = require('../SocketAuthority')
const globals = require('../utils/globals')
const { filePathToPOSIX, getFileTimestampsWithIno, isSameOrSubPath } = require('../utils/fileUtils')

/**
 * Linked ebooks (fork feature): a book's primary ebook can be a file outside
 * the book's own folder, such as one in a Calibre library.
 *
 * The link is the book's `ebookFile` with `isLinked: true`. It is deliberately
 * NOT in the item's `libraryFiles`: those are the files in the item's folder,
 * the scanner drops any other, and the delete-file route deletes them from
 * disk. The server only ever reads a linked file.
 */

/** Calibre names a book's folder "Title (id)", and the id survives renames */
const CALIBRE_BOOK_DIR = / \((\d+)\)$/

/**
 * Describe the file at a path as a linked ebook
 *
 * @param {string} path
 * @returns {Promise<import('../models/Book').EBookFileObject|null>} null when it is not an existing ebook file
 */
async function readEbookFile(path) {
  const ext = Path.extname(path)
  const ebookFormat = ext.slice(1).toLowerCase()
  if (!globals.SupportedEbookTypes.includes(ebookFormat)) return null
  const stat = await fs.stat(path).catch(() => null)
  if (!stat?.isFile()) return null
  const fileData = await getFileTimestampsWithIno(path)
  if (!fileData) return null

  const { ino, ...timestamps } = fileData
  const filename = Path.basename(path)
  const now = Date.now()
  return {
    ino,
    metadata: { filename, ext, path: filePathToPOSIX(path), relPath: filename, ...timestamps },
    ebookFormat,
    addedAt: now,
    updatedAt: now,
    isLinked: true
  }
}

async function getSubdirectories(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
  return entries.filter((entry) => entry.isDirectory()).map((entry) => Path.join(dir, entry.name))
}

/**
 * Calibre moves a book's files when its title or author is edited. Find where a
 * file that is gone went, by the book id in its folder name.
 *
 * @param {string} oldPath <library>/<author>/<title> (<id>)/<file>
 * @returns {Promise<string|null>}
 */
async function findMovedCalibreFile(oldPath) {
  const bookDir = Path.dirname(oldPath)
  const id = Path.basename(bookDir).match(CALIBRE_BOOK_DIR)?.[1]
  if (!id) return null
  const authorDir = Path.dirname(bookDir)
  const calibreDir = Path.dirname(authorDir)
  // Ids are only unique within one Calibre library
  if (!(await fs.pathExists(Path.join(calibreDir, 'metadata.db')))) return null

  const ext = Path.extname(oldPath).toLowerCase()
  // A title edit stays under the same author, so look there first
  const otherAuthorDirs = (await getSubdirectories(calibreDir)).filter((dir) => dir !== authorDir)
  for (const dir of [authorDir, ...otherAuthorDirs]) {
    const match = (await getSubdirectories(dir)).find((d) => Path.basename(d).match(CALIBRE_BOOK_DIR)?.[1] === id)
    if (!match) continue
    const files = (await fs.readdir(match).catch(() => [])).filter((name) => Path.extname(name).toLowerCase() === ext)
    if (files.length === 1) return Path.join(match, files[0])
  }
  return null
}

class LinkedEbookManager {
  /**
   * Check a path the user wants to link
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {any} path
   * @returns {Promise<{ error: string }|{ ebookFile: import('../models/Book').EBookFileObject }>}
   */
  static async getLinkTarget(libraryItem, path) {
    if (!libraryItem.isBook) return { error: 'Only books can have a linked ebook' }
    if (typeof path !== 'string' || !path.trim() || path.includes('\0') || !Path.isAbsolute(path.trim())) {
      return { error: 'Enter the full path of an ebook file' }
    }
    const fullPath = Path.resolve(path.trim())
    if (!globals.SupportedEbookTypes.includes(Path.extname(fullPath).slice(1).toLowerCase())) {
      return { error: `Not a supported ebook file. Supported: ${globals.SupportedEbookTypes.join(', ')}` }
    }
    if (libraryItem.path && !libraryItem.isFile && isSameOrSubPath(libraryItem.path, fullPath)) {
      return { error: "This file is in the book's own folder, so it does not need a link. Re-scan the book to find it" }
    }
    const ebookFile = await readEbookFile(fullPath)
    if (!ebookFile) {
      return { error: `The server can't find a file at "${fullPath}". If Audiobookshelf runs in Docker, the folder must be mounted in the container, and this must be the path inside it` }
    }
    return { ebookFile }
  }

  /**
   * Set or clear a book's primary ebook, and keep the flags of the ebooks in its folder right
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {import('../models/Book').EBookFileObject|null} ebookFile
   */
  static async setPrimaryEbook(libraryItem, ebookFile) {
    libraryItem.media.ebookFile = ebookFile
    libraryItem.media.changed('ebookFile', true)
    await libraryItem.media.save()

    libraryItem.libraryFiles = libraryItem.getLibraryFiles().map((lf) => {
      if (lf.isEBookFile) lf.isSupplementary = !ebookFile || !!ebookFile.isLinked || lf.ino !== ebookFile.ino
      return lf.toJSON()
    })
    libraryItem.changed('libraryFiles', true)
    await libraryItem.save()
    SocketAuthority.libraryItemEmitter('item_updated', libraryItem)
  }

  /**
   * Remove the link. An ebook in the book's own folder becomes primary again,
   * the same one the scanner would pick. The linked file is not touched.
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {boolean} audiobooksOnly the library's setting: folder ebooks are never primary
   */
  static async unlink(libraryItem, audiobooksOnly) {
    const ebooks = audiobooksOnly ? [] : libraryItem.getLibraryFiles().filter((lf) => lf.isEBookFile)
    const next = ebooks.find((lf) => lf.metadata.format === 'epub') || ebooks[0]
    let ebookFile = null
    if (next) {
      const { ino, metadata, addedAt, updatedAt } = next.toJSON()
      ebookFile = { ino, metadata, ebookFormat: next.metadata.format, addedAt, updatedAt }
    }
    await this.setPrimaryEbook(libraryItem, ebookFile)
  }

  /**
   * The linked file as it is on disk now: changed, or moved by Calibre
   *
   * @param {import('../models/Book').EBookFileObject|null} ebookFile
   * @returns {Promise<import('../models/Book').EBookFileObject|null>} null when there is nothing to update
   */
  static async getUpdated(ebookFile) {
    if (!ebookFile?.isLinked) return null
    let current = await readEbookFile(ebookFile.metadata.path)
    if (!current) {
      const movedPath = await findMovedCalibreFile(ebookFile.metadata.path)
      if (movedPath) current = await readEbookFile(movedPath)
      if (!current) {
        // Keep the link: the drive may only be unmounted
        Logger.warn(`[LinkedEbookManager] Linked ebook not found at "${ebookFile.metadata.path}"`)
        return null
      }
      Logger.info(`[LinkedEbookManager] Linked ebook moved from "${ebookFile.metadata.path}" to "${movedPath}"`)
    }
    const isSame = ['path', 'size', 'mtimeMs'].every((key) => current.metadata[key] === ebookFile.metadata[key])
    if (isSame) return null
    return { ...current, addedAt: ebookFile.addedAt }
  }

  /**
   * Update an item's link before its file is used. Does nothing for other ebooks.
   * Never throws: callers include upstream routes, where a rejection exits the server.
   *
   * @param {import('../models/LibraryItem')} libraryItem
   */
  static async refresh(libraryItem) {
    if (!libraryItem.isBook) return
    try {
      const updated = await this.getUpdated(libraryItem.media.ebookFile)
      if (updated) await this.setPrimaryEbook(libraryItem, updated)
    } catch (error) {
      Logger.error(`[LinkedEbookManager] Failed to update the linked ebook of "${libraryItem.media.title}"`, error)
    }
  }
}
module.exports = LinkedEbookManager
