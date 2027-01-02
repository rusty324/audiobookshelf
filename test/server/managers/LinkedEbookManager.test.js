const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const os = require('os')
const Path = require('path')

const Database = require('../../../server/Database')
const ApiRouter = require('../../../server/routers/ApiRouter')
const ApiCacheManager = require('../../../server/managers/ApiCacheManager')
const LinkedEbookManager = require('../../../server/managers/LinkedEbookManager')
const LibraryItemController = require('../../../server/controllers/LibraryItemController')
const FileSystemController = require('../../../server/controllers/FileSystemController')
const LibraryItemScanner = require('../../../server/scanner/LibraryItemScanner')
const SocketAuthority = require('../../../server/SocketAuthority')
const Auth = require('../../../server/Auth')
const Logger = require('../../../server/Logger')
const fs = require('../../../server/libs/fsExtra')
const { getFileTimestampsWithIno } = require('../../../server/utils/fileUtils')

function fakeRes() {
  const res = { statusCode: 200, body: undefined }
  res.status = (code) => ((res.statusCode = code), res)
  res.sendStatus = (code) => ((res.statusCode = code), res)
  res.send = res.json = (body) => ((res.body = body), res)
  res.sendFile = (path, callback) => ((res.sentPath = path), callback?.())
  return res
}

const admin = { isAdminOrUp: true, canDelete: true, canUpdate: true, username: 'root', checkCanAccessLibraryItem: () => true }

describe('LinkedEbookManager', () => {
  const savedGlobals = { MetadataPath: global.MetadataPath, appRoot: global.appRoot, ServerSettings: global.ServerSettings }
  const savedServerSettings = Database.serverSettings
  let tmp, calibre, bookDir, epubPath, itemDir, library, itemId
  /** @type {ApiRouter} */
  let apiRouter

  const getItem = () => Database.libraryItemModel.getExpandedById(itemId)

  async function call(handler, { user = admin, body, method = 'POST', fileid } = {}) {
    const res = fakeRes()
    const req = { params: { id: itemId, fileid }, user, body, method, path: '/x', query: {} }
    let passed = false
    await LibraryItemController.middleware(req, res, () => (passed = true))
    if (passed) await handler.call(apiRouter, req, res)
    return res
  }
  const link = (path, user) => call(LibraryItemController.linkEbook, { body: { path }, user })

  async function addFolderEbook(name) {
    const path = Path.join(itemDir, name)
    await fs.writeFile(path, 'folder ebook')
    const { ino, ...times } = await getFileTimestampsWithIno(path)
    const item = await getItem()
    item.libraryFiles = [...item.libraryFiles, { ino, metadata: { filename: name, ext: Path.extname(name), path, relPath: name, ...times }, isSupplementary: false, addedAt: 1, updatedAt: 1 }]
    await item.save()
    return ino
  }

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.serverSettings = { scannerFindCovers: false }
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    apiRouter = new ApiRouter({ auth: new Auth(), apiCacheManager: new ApiCacheManager() })
    for (const level of ['info', 'error', 'warn', 'debug']) sinon.stub(Logger, level)
    sinon.stub(SocketAuthority, 'libraryItemEmitter')

    tmp = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-linked-'))
    calibre = Path.join(tmp, 'Calibre Library')
    bookDir = Path.join(calibre, 'Edward Abbey', 'Desert Solitaire (1532)')
    epubPath = Path.join(bookDir, 'Desert Solitaire - Edward Abbey.epub')
    itemDir = Path.join(tmp, 'audiobooks', 'Desert Solitaire')
    await fs.ensureDir(bookDir)
    await fs.ensureDir(itemDir)
    await fs.writeFile(Path.join(calibre, 'metadata.db'), '')
    await fs.writeFile(epubPath, 'linked ebook')

    global.MetadataPath = Path.join(tmp, 'metadata')
    global.appRoot = tmp

    library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book', settings: {} })
    const folder = await Database.libraryFolderModel.create({ path: Path.join(tmp, 'audiobooks'), libraryId: library.id })
    const book = await Database.bookModel.create({ title: 'Desert Solitaire', audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
    const item = await Database.libraryItemModel.create({ libraryFiles: [], mediaId: book.id, mediaType: 'book', libraryId: library.id, libraryFolderId: folder.id, path: itemDir, relPath: 'Desert Solitaire', isFile: false })
    itemId = item.id
  })

  afterEach(async () => {
    sinon.restore()
    Object.assign(global, savedGlobals)
    Database.serverSettings = savedServerSettings
    await Database.sequelize.close()
    await fs.remove(tmp)
  })

  it('links a file outside the folder and serves it', async () => {
    expect((await link(epubPath)).statusCode).to.equal(200)
    const item = await getItem()
    expect(item.media.ebookFile).to.include({ isLinked: true, ebookFormat: 'epub' })
    expect(item.libraryFiles).to.have.length(0)

    const primary = await call(LibraryItemController.getEBookFile, { method: 'GET' })
    expect(primary.sentPath).to.equal(epubPath)
    // Mobile apps ask for the primary ebook by its file id
    const byId = await call(LibraryItemController.getEBookFile, { method: 'GET', fileid: item.media.ebookFile.ino })
    expect(byId.sentPath).to.equal(epubPath)
  })

  it('never deletes the linked file', async () => {
    await link(epubPath)
    const { ino } = (await getItem()).media.ebookFile
    const res = await call(LibraryItemController.deleteLibraryFile, { method: 'DELETE', fileid: ino })
    expect(res.statusCode).to.equal(404)
    expect((await call(LibraryItemController.unlinkEbook, { method: 'DELETE' })).statusCode).to.equal(200)
    expect((await getItem()).media.ebookFile).to.equal(null)
    expect(await fs.pathExists(epubPath)).to.equal(true)
  })

  it('refuses non-admins and bad paths', async () => {
    expect((await link(epubPath, { ...admin, isAdminOrUp: false })).statusCode).to.equal(403)
    const text = Path.join(tmp, 'notes.txt')
    await fs.writeFile(text, '')
    const folderEbook = Path.join(itemDir, 'own.epub')
    await fs.writeFile(folderEbook, '')
    for (const path of [undefined, '', 'relative.epub', text, calibre, Path.join(tmp, 'missing.epub'), folderEbook, `${epubPath}\0`]) {
      const res = await link(path)
      expect(res.statusCode, String(path)).to.equal(400)
    }
    expect((await getItem()).media.ebookFile).to.not.be.ok
  })

  it('makes a folder ebook supplementary while linked, and primary again after', async () => {
    const ino = await addFolderEbook('own.pdf')
    await link(epubPath)
    expect((await getItem()).libraryFiles[0].isSupplementary).to.equal(true)
    await call(LibraryItemController.unlinkEbook, { method: 'DELETE' })
    const item = await getItem()
    expect(item.media.ebookFile).to.include({ ino, ebookFormat: 'pdf' })
    expect(item.media.ebookFile.isLinked).to.equal(undefined)
    expect(item.libraryFiles[0].isSupplementary).to.equal(false)
  })

  it('follows a book that Calibre renamed to another author', async () => {
    await link(epubPath)
    const newDir = Path.join(calibre, 'Abbey, Edward', 'Desert Solitaire_ A Season (1532)')
    await fs.move(bookDir, newDir)
    const newPath = Path.join(newDir, 'Renamed.epub')
    await fs.move(Path.join(newDir, Path.basename(epubPath)), newPath)
    const res = await call(LibraryItemController.getEBookFile, { method: 'GET' })
    expect(res.sentPath).to.equal(newPath)
    expect((await getItem()).media.ebookFile.metadata.path).to.equal(newPath)
  })

  it('keeps the link when the file is unreachable', async () => {
    await link(epubPath)
    await fs.move(calibre, `${calibre}-unmounted`)
    await LinkedEbookManager.refresh(await getItem())
    expect((await getItem()).media.ebookFile.metadata.path).to.equal(epubPath)
  })

  it('survives a re-scan that finds another ebook in the folder', async () => {
    await link(epubPath)
    await fs.writeFile(Path.join(itemDir, 'new.epub'), 'not a real epub')
    await LibraryItemScanner.scanLibraryItem(itemId)
    const item = await getItem()
    expect(item.libraryFiles.map((lf) => [lf.metadata.filename, lf.isSupplementary])).to.deep.equal([['new.epub', true]])
    expect(item.media.ebookFile).to.include({ isLinked: true })
    expect(item.media.ebookFile.metadata.path).to.equal(epubPath)
  })

  it('lists ebook files for the picker only when asked', async () => {
    await fs.writeFile(Path.join(bookDir, 'cover.jpg'), '')
    const res = fakeRes()
    await FileSystemController.getPaths({ user: admin, query: { path: bookDir, ebooks: '1' } }, res)
    expect(res.body.ebooks).to.deep.equal([{ path: epubPath, filename: Path.basename(epubPath) }])
    await FileSystemController.getPaths({ user: admin, query: { path: bookDir } }, res)
    expect(res.body.ebooks).to.equal(undefined)
  })
})
