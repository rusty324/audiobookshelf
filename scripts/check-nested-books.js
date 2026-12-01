#!/usr/bin/env node
/**
 * Finds books that Audiobookshelf grouped wrongly because of nested folders.
 *
 * The scanner makes a book of any folder with an audio file directly in it,
 * and the folder watcher attaches new files to a book in a parent folder. So
 * one stray audio file in an author or series folder can turn that whole
 * folder into a "book" that swallows the real books below it.
 *
 * It reports:
 *   - books inside another book's folder (and the parent book)
 *   - books with audio tracks in subfolders, other than CD/Disc folders
 *   - metadata.json / cover files at the top of such a book
 *
 * Read-only: it changes no files and no database rows.
 *
 * Run it inside the Audiobookshelf container (replace "audiobookshelf" with your container name):
 *
 *   docker exec -i audiobookshelf node - < check-nested-books.js
 *
 * Options:
 *   --config <dir>   Folder with absdatabase.sqlite (default $CONFIG_PATH or /config)
 *   --json           Print the results as JSON
 *
 * Exit code: 0 when nothing was found, 1 when a book was flagged, 2 on errors.
 */
const Path = require('path')
const fs = require('fs')

/** Disc folders the scanner keeps inside one book: "CD1", "Disc 2", "disk 03" */
const DISC_DIR = /^(cd|dis[ck])\s*\d{1,3}$/i

function parseArgs(argv) {
  const options = { json: false, config: process.env.CONFIG_PATH || '/config' }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') options.json = true
    else if (arg === '--config') options.config = argv[++i]
    else if (arg === '-h' || arg === '--help') options.help = true
    else throw new Error(`Unknown option "${arg}"`)
  }
  return options
}

function openDatabase(dbPath) {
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

/** Folder of a file relative to its book, "" for the book's own folder */
const relDir = (relPath) => {
  const dir = Path.posix.dirname(relPath || '')
  return dir === '.' ? '' : dir
}

/** Audio in a subfolder that is not just a disc folder of this book */
const isForeignSubfolder = (dir) => dir !== '' && !(dir.split('/').length === 1 && DISC_DIR.test(dir))

/**
 * @param {Array<{id:string, path:string, title:string, libraryName:string, isFile:boolean, isMissing:boolean, isInvalid:boolean, audioFiles:any[], libraryFiles:any[]}>} items
 */
function findProblems(items) {
  const books = items.filter((i) => !i.isFile)
  const byPath = new Map(books.map((b) => [b.path, b]))
  const results = []

  for (const book of books) {
    const prefix = book.path.endsWith('/') ? book.path : book.path + '/'
    const nestedBooks = books.filter((other) => other !== book && other.path.startsWith(prefix))
    // Single-file books (an m4b directly in a folder) also count as nested
    const nestedFileBooks = items.filter((other) => other.isFile && other.path.startsWith(prefix))

    const audio = (book.audioFiles || []).filter((a) => !a.exclude)
    const audioDirs = [...new Set(audio.map((a) => relDir(a.metadata?.relPath)))]
    const foreignDirs = audioDirs.filter(isForeignSubfolder).sort()
    const hasOwnAudio = audioDirs.some((d) => d === '' || !isForeignSubfolder(d))

    if (!nestedBooks.length && !nestedFileBooks.length && !foreignDirs.length) continue

    // Top-level files ABS wrote for a "book" that has no audio of its own
    const strayFiles = hasOwnAudio ? [] : (book.libraryFiles || []).map((f) => f.metadata?.relPath).filter((p) => p && !p.includes('/') && /^(metadata\.(json|abs)|cover\.(jpe?g|png|webp))$/i.test(p))

    let advice
    if (book.isMissing || !audio.length) {
      advice = 'Leftover item. Check the books below exist on their own, then delete this item in Audiobookshelf (leave "delete files" unchecked) and remove the stray top-level files.'
    } else if (!hasOwnAudio) {
      advice = 'This folder holds no audio of its own: it is an author/series folder that became a book. Delete the item in Audiobookshelf (leave "delete files" unchecked), remove the stray top-level files, then run a full library scan.'
    } else {
      advice = "This book has its own audio AND other folders below it. Move the subfolders that are separate books out of this book's folder, then run a full library scan."
    }

    results.push({
      id: book.id,
      title: book.title,
      library: book.libraryName,
      path: book.path,
      isMissing: !!book.isMissing,
      tracks: audio.length,
      ownAudio: hasOwnAudio,
      subfoldersWithAudio: foreignDirs.map((dir) => {
        const child = byPath.get(Path.posix.join(book.path, dir))
        return { folder: dir, tracks: audio.filter((a) => relDir(a.metadata?.relPath) === dir).length, alsoItsOwnBook: child ? child.title : null }
      }),
      nestedBooks: [...nestedBooks, ...nestedFileBooks].map((b) => ({ title: b.title, path: b.path, isMissing: !!b.isMissing })),
      strayFiles,
      advice
    })
  }

  // Report outermost problems first; a nested problem inside another is listed under it anyway
  return results.sort((a, b) => a.path.localeCompare(b.path))
}

function report(results) {
  if (!results.length) {
    console.log('No nested books found: every book has its own folder.')
    return
  }
  console.log(`\nFLAGGED (${results.length})\n`)
  for (const r of results) {
    console.log(`  ${r.title}  [item ${r.id}]${r.isMissing ? '  (Missing)' : ''}`)
    console.log(`    library: ${r.library}`)
    console.log(`    folder:  ${r.path}`)
    console.log(`    ${r.tracks} audio tracks${r.ownAudio ? ', some in its own folder' : ', none in its own folder'}`)
    if (r.subfoldersWithAudio.length) {
      console.log('    audio taken from subfolders:')
      for (const s of r.subfoldersWithAudio) console.log(`      ${s.folder}  (${s.tracks} tracks${s.alsoItsOwnBook ? `; also its own book "${s.alsoItsOwnBook}"` : ''})`)
    }
    if (r.nestedBooks.length) {
      console.log('    books inside this folder:')
      for (const n of r.nestedBooks) console.log(`      ${n.title}  ${n.path}${n.isMissing ? '  (Missing)' : ''}`)
    }
    if (r.strayFiles.length) console.log(`    stray top-level files: ${r.strayFiles.join(', ')}`)
    console.log(`    -> ${r.advice}\n`)
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log('Usage: node check-nested-books.js [--json] [--config <dir>]')
    return 0
  }
  const dbPath = Path.join(options.config, 'absdatabase.sqlite')
  if (!fs.existsSync(dbPath)) throw new Error(`Database not found at ${dbPath} (use --config)`)

  const db = openDatabase(dbPath)
  let rows
  try {
    rows = await db.all(
      `SELECT li.id AS id, li.path AS path, li.isFile AS isFile, li.isMissing AS isMissing, li.isInvalid AS isInvalid,
              li.libraryFiles AS libraryFiles, b.title AS title, b.audioFiles AS audioFiles, l.name AS libraryName
         FROM libraryItems li
         JOIN books b ON b.id = li.mediaId
         JOIN libraries l ON l.id = li.libraryId
        WHERE li.mediaType = 'book'`
    )
  } finally {
    db.close()
  }

  const items = rows.map((r) => ({
    ...r,
    path: r.path.replace(/\\/g, '/').replace(/\/+$/, ''),
    isFile: !!r.isFile,
    audioFiles: parseJson(r.audioFiles) || [],
    libraryFiles: parseJson(r.libraryFiles) || []
  }))
  const results = findProblems(items)

  if (options.json) console.log(JSON.stringify(results, null, 2))
  else report(results)
  return results.length ? 1 : 0
}

module.exports = { findProblems, isForeignSubfolder }

// Run when executed (also as "node - < check-nested-books.js"), not when required
if (require.main === module || process.argv[1] === '-') {
  main()
    .then((code) => process.exit(code))
    .catch((error) => {
      console.error(`Error: ${error.message}`)
      process.exit(2)
    })
}
