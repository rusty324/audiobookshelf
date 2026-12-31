const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const os = require('os')
const Path = require('path')

const Database = require('../../../server/Database')
const ApiRouter = require('../../../server/routers/ApiRouter')
const LibraryItemController = require('../../../server/controllers/LibraryItemController')
const SeriesController = require('../../../server/controllers/SeriesController')
const LibraryItemScanner = require('../../../server/scanner/LibraryItemScanner')
const CoverManager = require('../../../server/managers/CoverManager')
const ApiCacheManager = require('../../../server/managers/ApiCacheManager')
const SocketAuthority = require('../../../server/SocketAuthority')
const Watcher = require('../../../server/Watcher')
const Auth = require('../../../server/Auth')
const Logger = require('../../../server/Logger')
const fs = require('../../../server/libs/fsExtra')
const fileUtils = require('../../../server/utils/fileUtils')

/** A response double that records what the handler sent. */
function fakeRes() {
  const res = { statusCode: 200, body: undefined, headersSent: false }
  res.status = (code) => {
    res.statusCode = code
    return res
  }
  res.sendStatus = (code) => {
    res.statusCode = code
    res.headersSent = true
    return res
  }
  res.send = (body) => {
    res.body = body
    res.headersSent = true
    return res
  }
  res.json = (body) => {
    res.body = body
    res.headersSent = true
    return res
  }
  return res
}

// A handler that throws used to be an unhandled rejection, which Server.js
// answers with process.exit(1). These pin the fork's handlers against that.
describe('Fork fixes', () => {
  /** @type {ApiRouter} */
  let apiRouter

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()

    apiRouter = new ApiRouter({ auth: new Auth(), apiCacheManager: new ApiCacheManager() })

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'error')
    sinon.stub(Logger, 'warn')
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  describe('forkRoute', () => {
    const req = { method: 'GET', originalUrl: '/api/x' }

    it('turns a throwing handler into a 500 instead of a rejection', async () => {
      const res = fakeRes()
      await ApiRouter.forkRoute(async () => {
        throw new Error('boom')
      })(req, res)
      expect(res.statusCode).to.equal(500)
      expect(Logger.error.calledOnce).to.be.true
    })

    it('leaves a response that was already sent alone', async () => {
      const res = fakeRes()
      await ApiRouter.forkRoute(async (rq, rs) => {
        rs.json({ ok: true })
        throw new Error('late')
      })(req, res)
      expect(res.statusCode).to.equal(200)
      expect(res.body).to.deep.equal({ ok: true })
    })

    it('passes a normal handler through untouched', async () => {
      const res = fakeRes()
      await ApiRouter.forkRoute(async (rq, rs) => rs.sendStatus(204))(req, res)
      expect(res.statusCode).to.equal(204)
      expect(Logger.error.called).to.be.false
    })
  })

  describe('organize', () => {
    let library
    let folder

    /** A request for a book at `path` with the given metadata. */
    const organizeReq = ({ path, title = 'The Book', authorName = 'An Author', isFile = false }) => ({
      user: { isAdminOrUp: true, username: 'root' },
      libraryItem: {
        id: 'li_1',
        isBook: true,
        isFile,
        path,
        libraryId: library.id,
        libraryFolderId: folder.id,
        media: { title, authorName, series: [] },
        toOldJSON: () => ({ id: 'li_1' })
      }
    })

    beforeEach(async () => {
      library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })
      folder = await Database.libraryFolderModel.create({ path: '/lib', libraryId: library.id })
      sinon.stub(Watcher, 'addIgnoreDir')
      sinon.stub(Watcher, 'removeIgnoreDir')
      sinon.stub(fs, 'pathExists').resolves(false)
      sinon.stub(fs, 'move').resolves()
      sinon.stub(fs, 'ensureDir').resolves()
      sinon.stub(fs, 'readdir').resolves(['something'])
    })

    describe('a book whose folder is the author folder', () => {
      let root
      const organize = async (libraryFiles, reqProps = {}) => {
        const req = organizeReq({ path: `${root}/An Author`, ...reqProps })
        req.libraryItem.libraryFiles = libraryFiles.map((f) => ({ metadata: { path: `${root}/An Author/${f}` } }))
        const res = fakeRes()
        await LibraryItemController.organize.bind(apiRouter)(req, res)
        return res
      }
      const write = async (...files) => {
        for (const f of files) {
          const path = `${root}/An Author/${f}`
          await fs.ensureDir(Path.dirname(path))
          await fs.writeFile(path, f)
        }
      }
      const filesNow = async () => (await fileUtils.recurseFiles(`${root}/An Author`)).map((f) => f.path).sort()

      beforeEach(async () => {
        // These use real files
        for (const method of ['pathExists', 'move', 'ensureDir', 'readdir']) fs[method].restore()
        root = fileUtils.filePathToPOSIX(await fs.mkdtemp(Path.join(os.tmpdir(), 'abs-organize-')))
        await folder.update({ path: root })
        sinon.stub(LibraryItemScanner, 'scanLibraryItem').resolves(3)
        sinon.stub(Database.libraryItemModel, 'getExpandedById').resolves(null)
        sinon.stub(Database, 'resetLibraryIssuesFilterData').resolves()
      })

      afterEach(() => fs.remove(root))

      it('moves its files into the title folder and rescans it there', async () => {
        await write('book.m4b', 'cover.jpg', 'Disc 1/a.mp3')
        const res = await organize(['book.m4b', 'cover.jpg', 'Disc 1/a.mp3'])
        expect(res.statusCode).to.equal(200)
        expect(await filesNow()).to.deep.equal(['The Book/Disc 1/a.mp3', 'The Book/book.m4b', 'The Book/cover.jpg'])
        expect(await fs.pathExists(`${root}/An Author/Disc 1`)).to.be.false
        expect(LibraryItemScanner.scanLibraryItem.firstCall.args[1]).to.include({ path: `${root}/An Author/The Book`, relPath: 'An Author/The Book' })
        expect(Watcher.removeIgnoreDir.callCount).to.equal(2)
      })

      it("leaves another library item's files alone, even if this item lists them", async () => {
        await write('book.m4b', 'Other Book/other.m4b', 'Other Book/cover.jpg')
        await Database.libraryItemModel.create({ path: `${root}/An Author/Other Book`, libraryId: library.id, libraryFolderId: folder.id, libraryFiles: [] })
        const res = await organize(['book.m4b', 'Other Book/other.m4b', 'Other Book/cover.jpg'])
        expect(res.statusCode).to.equal(200)
        expect(await filesNow()).to.deep.equal(['Other Book/cover.jpg', 'Other Book/other.m4b', 'The Book/book.m4b'])
      })

      it('refuses when a subfolder may be another book', async () => {
        await write('book.m4b', 'Other Book/other.m4b')
        const res = await organize(['book.m4b', 'Other Book/other.m4b'])
        expect(res.statusCode).to.equal(409)
        expect(res.body).to.include('Other Book')
        expect(await filesNow()).to.deep.equal(['Other Book/other.m4b', 'book.m4b'])
        expect(Watcher.addIgnoreDir.called).to.be.false
      })

      it('refuses when a media file the library does not know would be left behind', async () => {
        await write('book.m4b', 'new.m4b')
        const res = await organize(['book.m4b'])
        expect(res.statusCode).to.equal(409)
        expect(await filesNow()).to.deep.equal(['book.m4b', 'new.m4b'])
      })

      it('puts files back when one fails to move', async () => {
        await write('a.mp3', 'b.mp3')
        const realMove = fs.move
        sinon.stub(fs, 'move').callsFake((from, to, opts) => (from.endsWith('/b.mp3') ? Promise.reject(new Error('disk full')) : realMove(from, to, opts)))
        const res = await organize(['a.mp3', 'b.mp3'])
        expect(res.statusCode).to.equal(500)
        expect(await filesNow()).to.deep.equal(['a.mp3', 'b.mp3'])
        expect(await fs.pathExists(`${root}/An Author/The Book`)).to.be.false
        expect(LibraryItemScanner.scanLibraryItem.called).to.be.false
      })
    })

    it('refuses an item whose title cannot name a folder, without moving anything', async () => {
      for (const title of ['', '   ']) {
        const res = fakeRes()
        await LibraryItemController.organize.bind(apiRouter)(organizeReq({ path: '/lib/loose', title }), res)
        expect(res.statusCode, `title "${title}"`).to.equal(400)
      }
      expect(fs.move.called).to.be.false
    })

    it('refuses to move a single-file book into a folder that already exists', async () => {
      // Another book already lives in the target folder; moving this file in would merge them
      fs.pathExists.withArgs('/lib/An Author/The Book').resolves(true)
      const res = fakeRes()
      await LibraryItemController.organize.bind(apiRouter)(organizeReq({ path: '/lib/loose.mp3', isFile: true }), res)
      expect(res.statusCode).to.equal(409)
      expect(fs.move.called).to.be.false
      expect(fs.ensureDir.called).to.be.false
    })

    it('answers 500 and releases the watcher when the rescan fails after the move', async () => {
      sinon.stub(LibraryItemScanner, 'scanLibraryItem').rejects(new Error('scan blew up'))
      const res = fakeRes()
      await LibraryItemController.organize.bind(apiRouter)(organizeReq({ path: '/lib/loose' }), res)
      expect(fs.move.calledOnce).to.be.true
      expect(res.statusCode).to.equal(500)
      expect(res.body).to.match(/files were moved/)
      expect(Watcher.removeIgnoreDir.callCount).to.equal(2)
    })

    it('still organizes normally', async () => {
      sinon.stub(LibraryItemScanner, 'scanLibraryItem').resolves(3)
      sinon.stub(Database.libraryItemModel, 'getExpandedById').resolves(null)
      sinon.stub(Database, 'resetLibraryIssuesFilterData').resolves()
      const res = fakeRes()
      await LibraryItemController.organize.bind(apiRouter)(organizeReq({ path: '/lib/loose' }), res)
      expect(res.statusCode).to.equal(200)
      expect(fs.move.firstCall.args.slice(0, 2)).to.deep.equal(['/lib/loose', '/lib/An Author/The Book'])
      expect(Watcher.removeIgnoreDir.callCount).to.equal(2)
    })
  })

  describe('placeholders', () => {
    let series
    let libraryId

    beforeEach(async () => {
      const library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })
      libraryId = library.id
      series = await Database.seriesModel.create({ name: 'A Series', libraryId })
    })

    const req = (params) => ({ params, series, libraryItems: [], user: { username: 'root', canUpdate: true, checkCanAccessLibraryItem: () => true } })

    it('promoting succeeds even when announcing the new item throws', async () => {
      const placeholder = await Database.seriesPlaceholderModel.create({ seriesId: series.id, title: 'Book Two', sequence: '2', source: 'manual' })
      sinon.stub(SocketAuthority, 'libraryItemEmitter').throws(new Error('socket down'))
      const res = fakeRes()
      await SeriesController.promotePlaceholder.bind(apiRouter)(req({ placeholderId: placeholder.id }), res)
      expect(res.statusCode).to.equal(200)
      expect(res.body.libraryItemId).to.be.a('string')
      expect(await Database.seriesPlaceholderModel.count()).to.equal(0)
      expect(await Database.libraryItemModel.count()).to.equal(1)
    })

    it('demoting succeeds even when announcing the removal throws', async () => {
      const placeholder = await Database.seriesPlaceholderModel.create({ seriesId: series.id, title: 'Book Two', sequence: '2', source: 'manual' })
      const promoted = fakeRes()
      sinon.stub(SocketAuthority, 'libraryItemEmitter').returns()
      await SeriesController.promotePlaceholder.bind(apiRouter)(req({ placeholderId: placeholder.id }), promoted)
      SocketAuthority.libraryItemEmitter.throws(new Error('socket down'))
      const res = fakeRes()
      await SeriesController.demotePlaceholder.bind(apiRouter)(req({ libraryItemId: promoted.body.libraryItemId }), res)
      expect(res.statusCode).to.equal(200)
      expect(await Database.libraryItemModel.count()).to.equal(0)
      expect(await Database.seriesPlaceholderModel.count()).to.equal(1)
    })

    it('a promoted placeholder (no folder) keeps its cover in the metadata directory', () => {
      global.ServerSettings = { storeCoverWithItem: true }
      global.MetadataPath = '/metadata'
      expect(CoverManager.getCoverDirectory({ id: 'li_p', isFile: false, path: null })).to.equal('/metadata/items/li_p')
      expect(CoverManager.getCoverDirectory({ id: 'li_r', isFile: false, path: '/lib/A/B' })).to.equal('/lib/A/B')
    })
  })

  describe('deleting a library item', () => {
    it('removes its listening log', async () => {
      const user = await Database.userModel.create({ username: 'u', pash: 'x', type: 'user', isActive: true })
      const event = (libraryItemId) =>
        Database.playbackEventModel.recordEvents({
          userId: user.id,
          mediaItemId: '11111111-1111-4111-8111-111111111111',
          mediaItemType: 'book',
          libraryItemId,
          events: [{ eventType: 'play', currentTime: 1, source: 'server', createdAt: new Date() }]
        })
      const gone = '22222222-2222-4222-8222-222222222222'
      const kept = '33333333-3333-4333-8333-333333333333'
      await event(gone)
      await event(kept)
      sinon.stub(require('../../../server/managers/RssFeedManager'), 'closeFeedForEntityId').resolves()
      sinon.stub(require('../../../server/managers/CacheManager'), 'purgeCoverCache').resolves()
      sinon.stub(SocketAuthority, 'emitter').returns()
      global.MetadataPath = null
      await apiRouter.handleDeleteLibraryItem(gone, ['11111111-1111-4111-8111-111111111111'], 'lib')
      const left = await Database.playbackEventModel.findAll()
      expect(left.map((e) => e.libraryItemId)).to.deep.equal([kept])
    })
  })
})
