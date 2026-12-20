const { expect } = require('chai')

const { getBusyStatus, isLoopbackAddress, busyStatusHandler } = require('../../../server/utils/busyStatus')
const { decide, EXIT_OK, EXIT_TEMPFAIL } = require('../../../server/utils/updateGateCheck')
const TaskManager = require('../../../server/managers/TaskManager')

const idle = { tasks: [], librariesScanning: [], metadataEmbedsQueued: 0, podcastDownloadsQueued: 0, backupsRunning: 0, sessions: [] }
const now = 1_800_000_000_000

describe('busyStatus', () => {
  describe('getBusyStatus', () => {
    it('is idle with nothing going on', () => {
      expect(getBusyStatus(idle, { now })).to.deep.equal({ busy: false, reasons: [] })
    })

    it('is busy while an m4b encode is running', () => {
      const status = getBusyStatus({ ...idle, tasks: [{ action: 'encode-m4b', isFinished: false }] }, { now })
      expect(status.busy).to.equal(true)
      expect(status.reasons).to.deep.equal(['1 running task(s): encode-m4b'])
    })

    it('ignores tasks that are finished but not yet removed', () => {
      expect(getBusyStatus({ ...idle, tasks: [{ action: 'library-scan', isFinished: true }] }, { now }).busy).to.equal(false)
    })

    it('counts scans, queued embeds, podcast downloads and backups', () => {
      const status = getBusyStatus({ ...idle, librariesScanning: ['lib'], metadataEmbedsQueued: 2, podcastDownloadsQueued: 3, backupsRunning: 1 }, { now })
      expect(status.busy).to.equal(true)
      expect(status.reasons).to.have.length(4)
    })

    it('does not report a scan twice when it is also a task', () => {
      const status = getBusyStatus({ ...idle, librariesScanning: ['lib'], tasks: [{ action: 'library-scan', isFinished: false }] }, { now })
      expect(status.reasons).to.deep.equal(['1 running task(s): library-scan'])
    })

    it('counts a playback session synced inside the window, not a stale one', () => {
      const sessions = [{ updatedAt: now - 60 * 1000 }, { updatedAt: now - 30 * 60 * 1000 }]
      const status = getBusyStatus({ ...idle, sessions }, { now })
      expect(status.reasons).to.deep.equal(['1 playback session(s) active in the last 5 min'])
    })

    it('ignores playback when playbackMinutes is 0', () => {
      expect(getBusyStatus({ ...idle, sessions: [{ updatedAt: now }] }, { now, playbackMinutes: 0 }).busy).to.equal(false)
    })

    it('falls back to the default window for a nonsense playbackMinutes', () => {
      expect(getBusyStatus({ ...idle, sessions: [{ updatedAt: now - 60 * 1000 }] }, { now, playbackMinutes: NaN }).busy).to.equal(true)
    })
  })

  describe('isLoopbackAddress', () => {
    it('accepts loopback forms and rejects others', () => {
      for (const a of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) expect(isLoopbackAddress(a), a).to.equal(true)
      for (const a of ['172.17.0.1', '::ffff:192.168.1.5', '10.0.0.2', undefined, '']) expect(isLoopbackAddress(a), String(a)).to.equal(false)
    })
  })

  describe('busyStatusHandler', () => {
    const server = { playbackSessionManager: { sessions: [] } }
    const call = (remoteAddress, query = {}) => {
      const res = {
        statusCode: 200,
        sendStatus(code) {
          this.statusCode = code
          return this
        },
        json(body) {
          this.body = body
          return this
        }
      }
      busyStatusHandler(server)({ socket: { remoteAddress }, query }, res)
      return res
    }

    afterEach(() => {
      TaskManager.tasks = []
    })

    it('refuses callers that are not on loopback', () => {
      expect(call('172.18.0.1').statusCode).to.equal(403)
    })

    it('reports live tasks from the TaskManager', () => {
      TaskManager.tasks = [{ action: 'encode-m4b', isFinished: false }]
      const res = call('127.0.0.1')
      expect(res.body.busy).to.equal(true)
      TaskManager.tasks = []
      expect(call('::1').body.busy).to.equal(false)
    })
  })
})

describe('updateGateCheck.decide', () => {
  it('lets the update through when the server is idle', () => {
    expect(decide({ ok: true, status: 200, body: { busy: false, reasons: [] } }).code).to.equal(EXIT_OK)
  })

  it('holds the update while busy', () => {
    const result = decide({ ok: true, status: 200, body: { busy: true, reasons: ['1 running task(s): encode-m4b'] } })
    expect(result.code).to.equal(EXIT_TEMPFAIL)
    expect(result.message).to.contain('encode-m4b')
  })

  it('lets the update through when nothing is listening', () => {
    const error = new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })
    expect(decide({ ok: false, error }).code).to.equal(EXIT_OK)
  })

  it('holds the update on anything it cannot read', () => {
    expect(decide({ ok: false, status: 404, body: null }).code).to.equal(EXIT_TEMPFAIL)
    expect(decide({ ok: true, status: 200, body: 'Not JSON' }).code).to.equal(EXIT_TEMPFAIL)
    const timeout = Object.assign(new Error('timed out'), { name: 'TimeoutError' })
    expect(decide({ ok: false, error: timeout }).code).to.equal(EXIT_TEMPFAIL)
  })
})
