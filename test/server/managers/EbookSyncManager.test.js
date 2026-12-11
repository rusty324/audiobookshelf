const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')
const Path = require('path')
const os = require('os')
const zlib = require('zlib')

const fs = require('../../../server/libs/fsExtra')
const archiver = require('../../../server/libs/archiver')
const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const SocketAuthority = require('../../../server/SocketAuthority')
const ApiRouter = require('../../../server/routers/ApiRouter')
const ApiCacheManager = require('../../../server/managers/ApiCacheManager')
const Auth = require('../../../server/Auth')
const EbookSyncManager = require('../../../server/managers/EbookSyncManager')
const LibraryItemController = require('../../../server/controllers/LibraryItemController')

function fakeRes() {
  const res = { statusCode: 200, body: undefined, headers: {} }
  res.status = (c) => ((res.statusCode = c), res)
  res.sendStatus = (c) => ((res.statusCode = c), res)
  res.set = (k, v) => ((res.headers[k] = v), res)
  res.send = (b) => ((res.body = b), res)
  res.json = (b) => ((res.body = b), res)
  return res
}

/**
 * Stands in for the Python tool. FAKE_MODE: ok (default), fail, hang, badmap, silent
 */
const FAKE_TOOL = `
const fs = require('fs')
const a = process.argv.slice(2)
const val = (flag) => a[a.indexOf(flag) + 1]
const out = val('--export')
const offsets = val('--offsets-ms').split(',').map(Number)
const mode = process.env.FAKE_MODE || 'ok'
const emit = (e) => console.log(JSON.stringify(e))
process.on('SIGTERM', () => { emit({ event: 'canceled' }); process.exit(143) })
if (a[0] !== 'sync' || !a.includes('--json-events') || !a.includes('--no-db')) { console.error('bad args ' + a.join(' ')); process.exit(2) }
emit({ event: 'progress', stage: 'transcribe', percent: 40, file: 0, files: 1 })
if (mode === 'hang') { setInterval(() => {}, 1000); return }
if (mode === 'fail') { emit({ event: 'error', message: 'model exploded' }); process.exit(1) }
const total = Number(process.env.FAKE_TOTAL_MS)
const doc = {
  version: 1, generator: { tool: 'fake' }, ebook: { textSha256: '', sections: 1 },
  audio: { durationMs: total, files: offsets.map((o, i) => ({ name: 'f' + i, offsetMs: o, durationMs: (offsets[i + 1] ?? total) - o })) },
  coverage: 0.5,
  sections: [{ href: 'OEBPS/c1.xhtml', nsLength: 100, fragments: [[0, 50, 0, 1000]] }]
}
if (mode === 'badmap') doc.sections[0].fragments = [[0, 500, 0, 1000]]
fs.writeFileSync(out, JSON.stringify(doc))
if (mode !== 'silent') emit({ event: 'done', export: out })
`

function writeZip(file, names) {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(file)
    const archive = archiver('zip')
    output.on('close', resolve)
    archive.on('error', reject)
    archive.pipe(output)
    for (const n of names) archive.append('<html/>', { name: n })
    archive.finalize()
  })
}

const until = async (check, ms = 5000) => {
  const start = Date.now()
  while (!(await check())) {
    if (Date.now() - start > ms) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 10))
  }
}

describe('EbookSyncManager', () => {
  let dir, script, epubPath, manager, apiRouter, libraryId, folderId
  const TOTAL_MS = 7000

  /** A book with an EPUB and one or two audio files, in the database */
  async function makeBook({ title = 'Book', ino = '111', audio = [4, 3], epub = true } = {}) {
    const audioFiles = audio.map((duration, index) => ({ index: index + 1, ino: `a${index}`, duration, exclude: false, metadata: { path: `/books/${title}/${index}.mp3`, filename: `${index}.mp3` } }))
    const book = await Database.bookModel.create({
      title,
      audioFiles,
      tags: [],
      narrators: [],
      genres: [],
      chapters: [],
      ebookFile: epub ? { ino, ebookFormat: 'epub', metadata: { path: epubPath, filename: 'b.epub' } } : null
    })
    const item = await Database.libraryItemModel.create({ libraryFiles: [], mediaId: book.id, mediaType: 'book', libraryId, libraryFolderId: folderId })
    return Database.libraryItemModel.getExpandedById(item.id)
  }

  beforeEach(async () => {
    global.ServerSettings = {}
    dir = await fs.mkdtemp(Path.join(os.tmpdir(), 'ebooksync-'))
    global.MetadataPath = dir
    script = Path.join(dir, 'fake-tool.js')
    await fs.writeFile(script, FAKE_TOOL)
    epubPath = Path.join(dir, 'book.epub')
    await writeZip(epubPath, ['OEBPS/c1.xhtml', 'OEBPS/c2.xhtml'])

    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    const library = await Database.libraryModel.create({ name: 'L', mediaType: 'book' })
    libraryId = library.id
    folderId = (await Database.libraryFolderModel.create({ path: '/books', libraryId })).id

    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'error')
    sinon.stub(Logger, 'warn')
    sinon.stub(SocketAuthority, 'emitter')
    sinon.stub(SocketAuthority, 'adminEmitter')

    process.env.EPUB_SYNC_COMMAND = JSON.stringify([process.execPath, script])
    process.env.FAKE_TOTAL_MS = String(TOTAL_MS)
    delete process.env.FAKE_MODE
    manager = new EbookSyncManager()
    apiRouter = new ApiRouter({ auth: new Auth(), apiCacheManager: new ApiCacheManager(), ebookSyncManager: manager })
  })

  afterEach(async () => {
    sinon.restore()
    delete process.env.EPUB_SYNC_COMMAND
    delete process.env.FAKE_MODE
    await fs.remove(dir)
    await Database.sequelize.sync({ force: true })
  })

  // A task is marked finished inside run(), before run() removes its work folder and the
  // manager lets go of the job. Wait for both, or the next step can race the cleanup.
  const finished = (task) => until(() => task.isFinished && manager.current?.task !== task)

  describe('parseCommand', () => {
    it('splits words, honours quotes and JSON arrays', () => {
      const { parseCommand } = EbookSyncManager
      expect(parseCommand('python3 -m epub_audio_sync')).to.deep.equal(['python3', '-m', 'epub_audio_sync'])
      expect(parseCommand(`"/my dir/python" -m 'a b'`)).to.deep.equal(['/my dir/python', '-m', 'a b'])
      expect(parseCommand('["a b", "c"]')).to.deep.equal(['a b', 'c'])
      expect(parseCommand('[oops')).to.deep.equal([])
      expect(parseCommand('')).to.deep.equal([])
      expect(parseCommand(undefined)).to.deep.equal([])
    })
  })

  describe('generation', () => {
    it("runs the command with the book's files and offsets, and stores the validated map", async () => {
      const item = await makeBook()
      const { task, error } = manager.start(item, {})
      expect(error).to.be.undefined
      await finished(task)
      expect(task.isFailed, task.error).to.be.false

      const map = await Database.ebookSyncMapModel.getForItem(item.id)
      expect(map.coverage).to.equal(0.5)
      expect(map.ebookFileIno).to.equal('111')
      expect(map.audioDurationMs).to.equal(TOTAL_MS)
      expect(map.data.audio.files.map((f) => f.offsetMs)).to.deep.equal([0, 4000])
      expect(map.toStatusJSON(EbookSyncManager.getCurrentState(item)).stale).to.be.false
      // Work folder is cleaned up, progress was reported
      expect(await fs.readdir(Path.join(dir, 'syncmaps'))).to.deep.equal([])
      expect(SocketAuthority.adminEmitter.calledWith('task_progress', sinon.match({ libraryItemId: item.id, progress: 40 }))).to.be.true
      expect(manager.getJob(item.id)).to.be.null
    })

    it('replaces an earlier map', async () => {
      const item = await makeBook()
      for (let i = 0; i < 2; i++) {
        const { task } = manager.start(item, {})
        await finished(task)
        expect(task.isFailed).to.be.false
      }
      expect(await Database.ebookSyncMapModel.count()).to.equal(1)
    })

    it("fails with the tool's own message when it reports an error", async () => {
      process.env.FAKE_MODE = 'fail'
      const item = await makeBook()
      const { task } = manager.start(item, {})
      await finished(task)
      expect(task.isFailed).to.be.true
      expect(task.error).to.equal('model exploded')
      expect(await Database.ebookSyncMapModel.count()).to.equal(0)
    })

    it('rejects a map that does not fit the book instead of storing it', async () => {
      process.env.FAKE_MODE = 'badmap'
      const item = await makeBook()
      const { task } = manager.start(item, {})
      await finished(task)
      expect(task.isFailed).to.be.true
      expect(task.error).to.match(/rejected.*outside 0-100/)
      expect(await Database.ebookSyncMapModel.count()).to.equal(0)
    })

    it('fails when the command ends without reporting it is done', async () => {
      process.env.FAKE_MODE = 'silent'
      const item = await makeBook()
      const { task } = manager.start(item, {})
      await finished(task)
      expect(task.isFailed).to.be.true
      expect(await Database.ebookSyncMapModel.count()).to.equal(0)
    })

    it('fails clearly when the command does not exist', async () => {
      process.env.EPUB_SYNC_COMMAND = '/no/such/command'
      const item = await makeBook()
      const { task } = manager.start(item, {})
      await finished(task)
      expect(task.error).to.match(/was not found/)
    })

    it('says why it cannot start', async () => {
      const item = await makeBook()
      delete process.env.EPUB_SYNC_COMMAND
      expect(manager.start(item, {}).error).to.match(/EPUB_SYNC_COMMAND/)
      process.env.EPUB_SYNC_COMMAND = JSON.stringify([process.execPath, script])
      expect(manager.start(await makeBook({ title: 'NoEbook', epub: false }), {}).error).to.match(/needs an EPUB/)
      expect(manager.start(await makeBook({ title: 'NoAudio', audio: [] }), {}).error).to.match(/needs an audiobook/)
    })

    it('runs one at a time, and a second request for the same book is refused', async () => {
      process.env.FAKE_MODE = 'hang'
      const a = await makeBook({ title: 'A' })
      const b = await makeBook({ title: 'B' })
      const first = manager.start(a, {})
      const second = manager.start(b, {})
      expect(manager.getJob(a.id).state).to.equal('running')
      expect(manager.getJob(b.id).state).to.equal('queued')
      expect(manager.start(a, {}).error).to.match(/already being made/)

      // Canceling the running one lets the queued one start
      process.env.FAKE_MODE = 'ok'
      expect(manager.cancel(a.id)).to.be.true
      await finished(first.task)
      expect(first.task.isFailed).to.be.true
      expect(first.task.error).to.match(/canceled/)
      await finished(second.task)
      expect(second.task.isFailed, second.task.error).to.be.false
    })

    it('cancels a queued job without running it', async () => {
      process.env.FAKE_MODE = 'hang'
      const a = await makeBook({ title: 'A' })
      const b = await makeBook({ title: 'B' })
      const first = manager.start(a, {})
      const second = manager.start(b, {})
      expect(manager.cancel(b.id)).to.be.true
      expect(second.task.isFailed).to.be.true
      expect(manager.getJob(b.id)).to.be.null
      expect(manager.cancel(b.id)).to.be.false
      manager.cancel(a.id)
      await finished(first.task)
    })
  })

  describe('importMap (upload)', () => {
    const doc = (overrides = {}) => ({
      version: 1,
      generator: {},
      ebook: { textSha256: '' },
      audio: {
        durationMs: TOTAL_MS,
        files: [
          { name: 'a', offsetMs: 0, durationMs: 4000 },
          { name: 'b', offsetMs: 4000, durationMs: 3000 }
        ]
      },
      coverage: 1,
      sections: [{ href: 'OEBPS/c2.xhtml', nsLength: 10, fragments: [[0, 10, 0, 100]] }],
      ...overrides
    })

    it('stores a good map and refuses one for another timeline or file', async () => {
      const item = await makeBook()
      expect((await manager.importMap(item.id, doc())).map).to.exist
      expect((await manager.importMap(item.id, doc({ audio: { durationMs: 99999 } }))).error).to.match(/this audiobook is 7000 ms/)
      expect((await manager.importMap(item.id, doc({ sections: [{ href: 'OEBPS/zzz.xhtml', nsLength: 1, fragments: [[0, 1, 0, 1]] }] }))).error).to.match(/not a file in this ebook/)
      expect((await manager.importMap('00000000-0000-4000-8000-000000000000', doc())).error).to.match(/no longer exists/)
    })
  })

  describe('controller', () => {
    const user = (admin) => ({ id: 'u', isAdminOrUp: admin })
    const call = async (name, item, { admin = true, body, headers = {} } = {}) => {
      const res = fakeRes()
      await LibraryItemController[name].call(apiRouter, { libraryItem: item, user: user(admin), body, headers }, res)
      return res
    }

    it('keeps every write to admins', async () => {
      const item = await makeBook()
      for (const name of ['generateSyncMap', 'cancelSyncMap', 'uploadSyncMap', 'deleteSyncMap']) {
        const res = await call(name, item, { admin: false, body: {} })
        expect(res.statusCode, name).to.equal(403)
      }
      expect(await Database.ebookSyncMapModel.count()).to.equal(0)
      expect(manager.getJob(item.id)).to.be.null
    })

    it('lets any user read the map and its status', async () => {
      const item = await makeBook()
      expect((await call('getSyncMap', item, { admin: false })).statusCode).to.equal(404)
      let status = (await call('getSyncMapStatus', item, { admin: false })).body
      expect(status).to.include({ exists: false, canManage: false, canGenerate: true })

      const { task } = manager.start(item, {})
      await finished(task)

      const res = await call('getSyncMap', item, { admin: false })
      const body = JSON.parse(res.body)
      expect(body.version).to.equal(1)
      expect(body.sections[0].href).to.equal('OEBPS/c1.xhtml')
      expect(body.status.stale).to.be.false

      const gz = await call('getSyncMap', item, { admin: false, headers: { 'accept-encoding': 'gzip, deflate' } })
      expect(gz.headers['Content-Encoding']).to.equal('gzip')
      expect(JSON.parse(zlib.gunzipSync(gz.body))).to.deep.equal(body)

      status = (await call('getSyncMapStatus', item, { admin: false })).body
      expect(status.exists).to.be.true
      expect(status.map.coverage).to.equal(0.5)
      expect(status.map.stale).to.be.false
    })

    it('reports a map as stale when the ebook or the audio changed, and keeps it', async () => {
      const item = await makeBook()
      await finished(manager.start(item, {}).task)

      const newEbook = await makeBook({ title: 'Book', ino: '222' })
      let status = (await call('getSyncMapStatus', { ...newEbook, id: item.id, media: newEbook.media, isBook: true, isMissing: false, isInvalid: false })).body
      expect(status.map.staleReasons).to.deep.equal(['ebook'])

      const longer = await makeBook({ title: 'Book', audio: [4, 30] })
      status = (await call('getSyncMapStatus', { ...longer, id: item.id, media: longer.media, isBook: true, isMissing: false, isInvalid: false })).body
      expect(status.map.staleReasons).to.deep.equal(['audio'])
      expect(status.exists).to.be.true
    })

    it('uploads, refuses bad maps with 400, and deletes', async () => {
      const item = await makeBook()
      const good = {
        version: 1,
        audio: {
          durationMs: TOTAL_MS,
          files: [
            { name: 'a', offsetMs: 0, durationMs: 4000 },
            { name: 'b', offsetMs: 4000, durationMs: 3000 }
          ]
        },
        coverage: 1,
        sections: [{ href: 'OEBPS/c1.xhtml', nsLength: 5, fragments: [[0, 5, 0, 10]] }]
      }
      let res = await call('uploadSyncMap', item, { body: { ...good, version: 7 } })
      expect(res.statusCode).to.equal(400)
      expect(await Database.ebookSyncMapModel.count()).to.equal(0)

      res = await call('uploadSyncMap', item, { body: good })
      expect(res.statusCode).to.equal(200)
      expect(res.body.stale).to.be.false
      expect(await Database.ebookSyncMapModel.count()).to.equal(1)

      expect((await call('deleteSyncMap', item)).statusCode).to.equal(200)
      expect((await call('deleteSyncMap', item)).statusCode).to.equal(404)
    })

    it('refuses an upload while a map is being made', async () => {
      process.env.FAKE_MODE = 'hang'
      const item = await makeBook()
      const res = await call('generateSyncMap', item, { body: { language: 'fra' } })
      expect(res.statusCode).to.equal(200)
      expect((await call('uploadSyncMap', item, { body: {} })).statusCode).to.equal(409)
      expect((await call('generateSyncMap', item, { body: { language: 'not a language' } })).statusCode).to.equal(400)
      expect((await call('cancelSyncMap', item)).statusCode).to.equal(200)
      await until(() => !manager.getJob(item.id))
      expect((await call('cancelSyncMap', item)).statusCode).to.equal(404)
    })

    it('is deleted with its library item', async () => {
      const item = await makeBook()
      await finished(manager.start(item, {}).task)
      expect(await Database.ebookSyncMapModel.count()).to.equal(1)
      await Database.libraryItemModel.destroy({ where: { id: item.id } })
      expect(await Database.ebookSyncMapModel.count()).to.equal(0)
    })
  })
})
