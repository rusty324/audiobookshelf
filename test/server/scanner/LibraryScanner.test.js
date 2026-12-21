const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const Path = require('path')
const os = require('os')
const fs = require('../../../server/libs/fsExtra')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const LibraryScanner = require('../../../server/scanner/LibraryScanner')
const TaskManager = require('../../../server/managers/TaskManager')
const ServerSettings = require('../../../server/objects/settings/ServerSettings')

// Regression: a book added while a full library scan was running got two library items,
// one from the full scan and one from the watcher scan, both pointing at the same folder.
describe('LibraryScanner full scan and watcher scan together', () => {
  let workDir
  let library
  let folder
  let fileUpdates
  let savedGlobals

  beforeEach(async () => {
    savedGlobals = { MetadataPath: global.MetadataPath, ConfigPath: global.ConfigPath, ServerSettings: global.ServerSettings, dbServerSettings: Database.serverSettings }
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    await Database.sequelize.sync({ force: true })

    workDir = await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-libscanner-'))
    global.MetadataPath = Path.join(workDir, 'metadata')
    await fs.mkdirp(Path.join(global.MetadataPath, 'logs', 'scans'))
    global.ConfigPath = Path.join(workDir, 'config')
    global.ServerSettings = new ServerSettings()
    Database.serverSettings = global.ServerSettings

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'debug')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')

    const libraryPath = Path.join(workDir, 'library')
    const created = await Database.libraryModel.create({ name: 'Books', mediaType: 'book', settings: {}, extraData: {} })
    folder = await Database.libraryFolderModel.create({ path: libraryPath, libraryId: created.id })
    library = await Database.libraryModel.findByIdWithFolders(created.id)

    // PDF-only books scan without ffprobe
    fileUpdates = []
    for (const title of ['Working for Bigfoot', 'Side Jobs', 'Out Law']) {
      const filePath = Path.join(libraryPath, 'Jim Butcher', title, 'book.pdf')
      await fs.mkdirp(Path.dirname(filePath))
      await fs.writeFile(filePath, '%PDF-1.4 test')
      fileUpdates.push({ path: filePath, relPath: filePath.replace(libraryPath, ''), folderId: folder.id, libraryId: library.id, type: 'added' })
    }
  })

  afterEach(async () => {
    sinon.restore()
    LibraryScanner.librariesScanning = []
    LibraryScanner.scanningFilesChanged = false
    LibraryScanner.filesChangedScanPromise = null
    LibraryScanner.pendingFileUpdatesToScan = []
    global.MetadataPath = savedGlobals.MetadataPath
    global.ConfigPath = savedGlobals.ConfigPath
    global.ServerSettings = savedGlobals.ServerSettings
    Database.serverSettings = savedGlobals.dbServerSettings
    if (workDir) await fs.remove(workDir)
  })

  function watcherTask() {
    return TaskManager.createAndAddTask('watcher-scan', { text: 'Scanning file changes' }, null, true, { libraryId: library.id })
  }

  async function waitForWatcherQueue() {
    for (let i = 0; i < 200 && (LibraryScanner.scanningFilesChanged || LibraryScanner.pendingFileUpdatesToScan.length); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  async function itemPaths() {
    const items = await Database.libraryItemModel.findAll({ attributes: ['relPath'] })
    return items.map((item) => item.relPath).sort()
  }

  const expected = ['Jim Butcher/Out Law', 'Jim Butcher/Side Jobs', 'Jim Butcher/Working for Bigfoot']

  it('creates one item per book when the watcher fires during a full scan', async () => {
    const fullScan = LibraryScanner.scan(library)
    const watcherScan = LibraryScanner.scanFilesChanged(fileUpdates, watcherTask())
    await Promise.all([fullScan, watcherScan])
    await waitForWatcherQueue()

    expect(await itemPaths()).to.deep.equal(expected)
  })

  it('creates one item per book when a full scan starts during a watcher scan', async () => {
    const watcherScan = LibraryScanner.scanFilesChanged(fileUpdates, watcherTask())
    const fullScan = LibraryScanner.scan(library)
    await Promise.all([fullScan, watcherScan])
    await waitForWatcherQueue()

    expect(await itemPaths()).to.deep.equal(expected)
  })

  it('still runs held-back watcher updates after the full scan', async () => {
    const fullScan = LibraryScanner.scan(library)
    LibraryScanner.scanFilesChanged(fileUpdates, watcherTask())
    expect(LibraryScanner.pendingFileUpdatesToScan).to.have.length(1)
    await fullScan
    await waitForWatcherQueue()

    expect(LibraryScanner.pendingFileUpdatesToScan).to.have.length(0)
    expect(LibraryScanner.scanningFilesChanged).to.be.false
  })

  it('keeps scanning watcher updates after one fails', async () => {
    const original = LibraryScanner.scanFileUpdates
    sinon.stub(LibraryScanner, 'scanFileUpdates').onFirstCall().rejects(new Error('boom')).callsFake(original.bind(LibraryScanner))
    let error = null
    await LibraryScanner.scanFilesChanged(fileUpdates, watcherTask()).catch((e) => (error = e))
    expect(error?.message).to.equal('boom')
    expect(LibraryScanner.scanningFilesChanged).to.be.false

    await LibraryScanner.scanFilesChanged(fileUpdates, watcherTask())
    expect(await itemPaths()).to.deep.equal(expected)
  })
})
