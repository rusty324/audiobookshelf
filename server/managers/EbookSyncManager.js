const Path = require('path')
const os = require('os')
const { spawn } = require('child_process')
const fs = require('../libs/fsExtra')
const StreamZip = require('../libs/nodeStreamZip')
const Logger = require('../Logger')
const TaskManager = require('./TaskManager')
const LinkedEbookManager = require('./LinkedEbookManager')
const Task = require('../objects/Task')
const SocketAuthority = require('../SocketAuthority')
const Database = require('../Database')
const { validateSyncMap } = require('../utils/syncMap')

/**
 * Makes and stores ebook/audiobook sync maps (fork feature, see
 * tools/epub-audio-sync/INTEGRATION_PLAN.md).
 *
 * Alignment is done by an external command (EPUB_SYNC_COMMAND), because the
 * tool needs Python with WhisperX, which cannot be installed in the Alpine
 * image. The command is run as `<command> sync <epub> <audio>... --export <file>
 * --json-events ...`, prints JSON lines on stdout (progress, done, error) and
 * writes the map to the file. Without the variable the feature is off.
 *
 * One alignment runs at a time; the rest wait in a queue.
 */

const PROGRESS_EVENT = 'task_progress'
/** Seconds the command gets to stop after being told to, before it is killed */
const KILL_AFTER_MS = 10 * 1000
const STDERR_LINES_KEPT = 30
const DEFAULT_TIMEOUT_MINUTES = 12 * 60

/**
 * Split a command line into words. A JSON array is taken as it is, otherwise
 * words are separated by spaces and can be quoted with ' or ".
 *
 * @param {string} text
 * @returns {string[]}
 */
function parseCommand(text) {
  const trimmed = (text || '').trim()
  if (!trimmed) return []
  if (trimmed.startsWith('[')) {
    try {
      const list = JSON.parse(trimmed)
      if (Array.isArray(list) && list.every((w) => typeof w === 'string')) return list
    } catch {}
    return []
  }
  const words = []
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g
  let m
  while ((m = re.exec(trimmed))) words.push(m[1] ?? m[2] ?? m[3])
  return words
}

/**
 * @typedef SyncJob
 * @property {string} libraryItemId
 * @property {Task} task
 * @property {string} title
 * @property {string} epubPath
 * @property {string} ebookFileIno
 * @property {{ path: string, startOffsetMs: number, durationMs: number }[]} tracks
 * @property {string} language
 * @property {string} model
 * @property {'queued'|'running'} state
 * @property {number} percent
 * @property {import('child_process').ChildProcess|null} child
 * @property {boolean} canceled
 */

class EbookSyncManager {
  constructor() {
    /** @type {SyncJob[]} waiting jobs, oldest first */
    this.queue = []
    /** @type {SyncJob|null} */
    this.current = null
  }

  get workDir() {
    return Path.join(global.MetadataPath, 'syncmaps')
  }

  /** @returns {string[]} the configured command, empty when the feature is off */
  get command() {
    return parseCommand(process.env.EPUB_SYNC_COMMAND)
  }

  /** @returns {SyncJob|null} the queued or running job of an item */
  getJob(libraryItemId) {
    if (this.current?.libraryItemId === libraryItemId) return this.current
    return this.queue.find((j) => j.libraryItemId === libraryItemId) || null
  }

  /**
   * What the item has to make a map from. Pure: reads only the item.
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @returns {{ epubPath: string|null, ebookFileIno: string|null, tracks: { path: string, startOffsetMs: number, durationMs: number }[], audioDurationMs: number }}
   */
  static getSources(libraryItem) {
    const media = libraryItem.media
    const ebook = libraryItem.isBook ? media.ebookFile : null
    const isEpub = !!ebook && (ebook.ebookFormat || '').toLowerCase() === 'epub'
    const tracks = libraryItem.isBook ? media.getTracklist(libraryItem.id).map((t) => ({ path: t.metadata.path, startOffsetMs: Math.round(t.startOffset * 1000), durationMs: Math.round(t.duration * 1000) })) : []
    const audioDurationMs = tracks.length ? tracks.at(-1).startOffsetMs + tracks.at(-1).durationMs : 0
    return { epubPath: isEpub ? ebook.metadata.path : null, ebookFileIno: ebook?.ino ? String(ebook.ino) : null, tracks, audioDurationMs }
  }

  /**
   * The item's ebook and audio now, for working out whether a map is stale
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @returns {{ ebookFileIno: string|null, audioDurationMs: number }}
   */
  static getCurrentState(libraryItem) {
    const { ebookFileIno, audioDurationMs } = EbookSyncManager.getSources(libraryItem)
    return { ebookFileIno, audioDurationMs }
  }

  /**
   * Why a map cannot be made for this item, or null when it can
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @returns {string|null}
   */
  getUnavailableReason(libraryItem) {
    if (!libraryItem.isBook) return 'Only books can have a sync map'
    if (libraryItem.isMissing || libraryItem.isInvalid) return 'The book is missing or invalid'
    const { epubPath, tracks } = EbookSyncManager.getSources(libraryItem)
    if (!epubPath) return 'The book needs an EPUB ebook'
    if (!tracks.length) return 'The book needs an audiobook'
    return null
  }

  /**
   * Why the server cannot make maps at all, or null when it can
   * @returns {string|null}
   */
  getDisabledReason() {
    if (!this.command.length) return 'Sync map generation is not set up on this server (EPUB_SYNC_COMMAND is not set). A map made elsewhere can still be uploaded.'
    return null
  }

  /**
   * Queue the making of an item's map. Resolves once it is queued.
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {{ language?: string, model?: string }} [options]
   * @returns {{ task: Task } | { error: string }}
   */
  start(libraryItem, options = {}) {
    const disabled = this.getDisabledReason()
    if (disabled) return { error: disabled }
    const reason = this.getUnavailableReason(libraryItem)
    if (reason) return { error: reason }
    if (this.getJob(libraryItem.id)) return { error: 'A sync map is already being made for this book' }

    const { epubPath, ebookFileIno, tracks } = EbookSyncManager.getSources(libraryItem)
    const title = libraryItem.media.title || 'Book'
    const task = new Task()
    task.setData('sync-ebook', { text: 'Syncing ebook with audiobook' }, { text: `Aligning "${title}"` }, false, { libraryItemId: libraryItem.id })
    TaskManager.addTask(task)

    /** @type {SyncJob} */
    const job = {
      libraryItemId: libraryItem.id,
      task,
      title,
      epubPath,
      ebookFileIno,
      tracks,
      language: options.language || process.env.EPUB_SYNC_LANGUAGE || 'eng',
      model: options.model || process.env.EPUB_SYNC_MODEL || 'small',
      state: 'queued',
      percent: 0,
      child: null,
      canceled: false
    }
    this.queue.push(job)
    this.runNext()
    return { task }
  }

  /**
   * Cancel an item's queued or running job
   *
   * @param {string} libraryItemId
   * @returns {boolean} whether there was one
   */
  cancel(libraryItemId) {
    const job = this.getJob(libraryItemId)
    if (!job) return false
    job.canceled = true
    if (job.state === 'queued') {
      this.queue = this.queue.filter((j) => j !== job)
      this.failJob(job, 'Task canceled by user')
      return true
    }
    this.stopChild(job)
    return true
  }

  /** Ask the command to stop, then kill it if it does not */
  stopChild(job) {
    const child = job.child
    if (!child || child.exitCode !== null) return
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), KILL_AFTER_MS)
    timer.unref?.()
  }

  runNext() {
    if (this.current || !this.queue.length) return
    const job = this.queue.shift()
    this.current = job
    job.state = 'running'
    this.run(job)
      .catch((error) => {
        Logger.error(`[EbookSyncManager] Job for "${job.title}" failed unexpectedly`, error)
        this.failJob(job, 'Failed to make the sync map')
      })
      .finally(() => {
        this.current = null
        this.runNext()
      })
  }

  failJob(job, text) {
    if (!job.task.isFinished) {
      job.task.setFailed({ text })
      TaskManager.taskFinished(job.task)
    }
  }

  emitProgress(job) {
    SocketAuthority.adminEmitter(PROGRESS_EVENT, { libraryItemId: job.libraryItemId, taskId: job.task.id, action: job.task.action, progress: job.percent })
  }

  /** @param {SyncJob} job */
  async run(job) {
    const dir = Path.join(this.workDir, job.task.id)
    const outFile = Path.join(dir, 'map.json')
    try {
      await fs.ensureDir(dir)
      if (job.canceled) return this.failJob(job, 'Task canceled by user')
      const [program, ...baseArgs] = this.command
      const args = [...baseArgs, 'sync', job.epubPath, ...job.tracks.map((t) => t.path), '--offsets-ms', job.tracks.map((t) => t.startOffsetMs).join(','), '--export', outFile, '--no-db', '--json-events', '--language', job.language, '--whisper-model', job.model]
      const result = await this.runCommand(job, program, args)
      if (job.canceled) return this.failJob(job, 'Task canceled by user')
      if (result.error) return this.failJob(job, result.error)

      const raw = await fs.readFile(outFile, 'utf8').catch(() => null)
      if (!raw) return this.failJob(job, 'The command finished but wrote no sync map')
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        return this.failJob(job, 'The command wrote a sync map that is not valid JSON')
      }
      const imported = await this.importMap(job.libraryItemId, parsed)
      if (imported.error) {
        Logger.error(`[EbookSyncManager] Sync map for "${job.title}" was rejected: ${imported.error}`)
        return this.failJob(job, `The sync map was rejected: ${imported.error}`)
      }
      job.percent = 100
      this.emitProgress(job)
      job.task.setFinished({ text: `Synced "${job.title}" (${Math.round(imported.map.coverage * 100)}% of sentences timed)` })
      TaskManager.taskFinished(job.task)
      SocketAuthority.adminEmitter('sync_map_ready', { libraryItemId: job.libraryItemId })
      Logger.info(`[EbookSyncManager] Stored sync map for "${job.title}", coverage ${imported.map.coverage}`)
    } finally {
      await fs.remove(dir).catch((error) => Logger.error(`[EbookSyncManager] Failed to remove "${dir}"`, error))
    }
  }

  /**
   * Run the command to the end, following its events
   *
   * @param {SyncJob} job
   * @returns {Promise<{ error?: string }>}
   */
  runCommand(job, program, args) {
    return new Promise((resolve) => {
      const env = { ...process.env }
      // Keep downloaded models with the rest of the server's data
      if (!env.HF_HOME) env.HF_HOME = Path.join(this.workDir, 'models')
      let child
      try {
        child = spawn(program, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
      } catch (error) {
        return resolve({ error: `Could not start the sync command: ${error.message}` })
      }
      job.child = child
      // Canceled while starting up
      if (job.canceled) this.stopChild(job)
      // Lower priority so the server stays responsive
      try {
        if (child.pid) os.setPriority(child.pid, 10)
      } catch {}

      const timeoutMinutes = Number(process.env.EPUB_SYNC_TIMEOUT_MINUTES) || DEFAULT_TIMEOUT_MINUTES
      let timedOut = false
      const timer = setTimeout(
        () => {
          timedOut = true
          this.stopChild(job)
        },
        timeoutMinutes * 60 * 1000
      )
      timer.unref?.()

      let lastError = null
      let sawDone = false
      let buffer = ''
      const stderrTail = []
      const onLine = (line) => {
        let event
        try {
          event = JSON.parse(line)
        } catch {
          return
        }
        if (event.event === 'progress' && Number.isFinite(event.percent)) {
          const percent = Math.max(0, Math.min(100, event.percent))
          if (percent !== job.percent) {
            job.percent = percent
            this.emitProgress(job)
          }
        } else if (event.event === 'error' && typeof event.message === 'string') {
          lastError = event.message.slice(0, 500)
        } else if (event.event === 'done') {
          sawDone = true
        }
      }
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        buffer += chunk
        let nl
        while ((nl = buffer.indexOf('\n')) >= 0) {
          onLine(buffer.slice(0, nl))
          buffer = buffer.slice(nl + 1)
        }
      })
      child.stderr.setEncoding('utf8').on('data', (chunk) => {
        for (const line of chunk.split('\n')) {
          if (!line.trim()) continue
          stderrTail.push(line)
          if (stderrTail.length > STDERR_LINES_KEPT) stderrTail.shift()
        }
      })
      child.on('error', (error) => {
        clearTimeout(timer)
        job.child = null
        resolve({ error: error.code === 'ENOENT' ? `The sync command "${program}" was not found` : `Could not run the sync command: ${error.message}` })
      })
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        job.child = null
        if (buffer.trim()) onLine(buffer)
        if (code === 0 && sawDone) return resolve({})
        if (stderrTail.length) Logger.error(`[EbookSyncManager] Command output for "${job.title}":\n${stderrTail.join('\n')}`)
        if (job.canceled) return resolve({ error: 'Task canceled by user' })
        if (timedOut) return resolve({ error: `The sync command took longer than ${timeoutMinutes} minutes and was stopped` })
        resolve({ error: lastError || `The sync command failed (${signal ? `signal ${signal}` : `exit code ${code}`})` })
      })
    })
  }

  /**
   * Check a sync map against the item as it is now, and store it
   *
   * @param {string} libraryItemId
   * @param {any} doc the parsed sync map
   * @returns {Promise<{ error: string }|{ map: import('../models/EbookSyncMap') }>}
   */
  async importMap(libraryItemId, doc) {
    const libraryItem = await Database.libraryItemModel.getExpandedById(libraryItemId)
    if (!libraryItem?.media) return { error: 'The book no longer exists' }
    await LinkedEbookManager.refresh(libraryItem)
    const reason = this.getUnavailableReason(libraryItem)
    if (reason) return { error: reason }
    const { epubPath, ebookFileIno, tracks, audioDurationMs } = EbookSyncManager.getSources(libraryItem)

    const entryNames = await listEpubEntries(epubPath)
    if (!entryNames) return { error: 'The ebook could not be read' }

    const result = validateSyncMap(doc, { entryNames, audioDurationMs, tracks })
    if (result.error) return { error: result.error }

    const map = await Database.ebookSyncMapModel.setForItem(libraryItemId, {
      ebookFileIno,
      textSha256: result.doc.ebook.textSha256,
      audioDurationMs: result.doc.audio.durationMs,
      generator: result.doc.generator,
      coverage: result.doc.coverage,
      data: result.doc
    })
    return { map }
  }
}

/**
 * Names of the files inside an EPUB, or null when it cannot be read
 *
 * @param {string} epubPath
 * @returns {Promise<Set<string>|null>}
 */
async function listEpubEntries(epubPath) {
  const zip = new StreamZip.async({ file: epubPath })
  try {
    return new Set(Object.keys(await zip.entries()))
  } catch (error) {
    Logger.error(`[EbookSyncManager] Failed to read "${epubPath}"`, error)
    return null
  } finally {
    await zip.close().catch(() => {})
  }
}

module.exports = EbookSyncManager
module.exports.parseCommand = parseCommand
