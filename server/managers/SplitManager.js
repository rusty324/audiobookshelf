const Path = require('path')
const { spawn } = require('child_process')
const { v4: uuidv4 } = require('uuid')
const fs = require('../libs/fsExtra')
const archiver = require('../libs/archiver')
const Logger = require('../Logger')
const TaskManager = require('./TaskManager')
const Task = require('../objects/Task')
const SocketAuthority = require('../SocketAuthority')
const ffmpegHelpers = require('../utils/ffmpegHelpers')
const { sanitizeFilename } = require('../utils/fileUtils')
const { planSplit } = require('../utils/splitPlanner')
const { decodeAudio, durationsMatch } = require('../utils/m4bVerification')
const { describeSplit, zipName, buildReadme } = require('../utils/splitReadme')
const Database = require('../Database')

/**
 * Splits a single-file audiobook into smaller m4b files and offers them as a
 * zip download. The library is never changed: the parts are cut by copying
 * the audio (no re-encoding) into a work folder, checked, zipped, and the zip
 * is kept for a week so it can be downloaded again, then deleted.
 *
 * Each split lives in <metadata>/splits/<split id>/ with a manifest.json
 * describing it and the zip next to it.
 */

/** How long a finished zip stays available */
const KEEP_FOR_MS = 7 * 24 * 60 * 60 * 1000
/** How often expired zips are looked for */
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000
/** Containers the audio can be copied from without re-encoding */
const SPLITTABLE_EXTENSIONS = ['.m4b', '.m4a', '.mp4']

/**
 * @typedef SplitOptions
 * @property {'count'|'duration'|'size'|'chapters'} mode
 * @property {number} [value]
 * @property {boolean} [snapToChapters]
 * @property {boolean} [mergeMatter] chapters mode: front/end matter stays with the first/last real chapter
 * @property {boolean} [mergeShortChapters] chapters mode: chapters under 30 s stay with the next one
 * @property {boolean} [groupByStory] chapters mode: files never span two anthology stories, and sit in a folder per story
 *
 * @typedef SplitManifest
 * @property {string} id
 * @property {string} libraryItemId
 * @property {string} title
 * @property {string} userId
 * @property {number} createdAt
 * @property {number} expiresAt
 * @property {SplitOptions} options
 * @property {string} description how it was split, in words
 * @property {{ filename: string, start: number, end: number, duration: number, size: number, story: string|null }[]} parts filename is the path inside the zip
 * @property {string} zipFilename
 * @property {number} zipSize
 */

/** @returns {Promise<SplitManifest|null>} null when missing or unreadable */
async function readManifest(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'))
  } catch {
    return null
  }
}

class SplitManager {
  constructor() {
    /** @type {Map<string, Task>} libraryItemId -> running split */
    this.pendingTasks = new Map()
    this.cleanupInterval = null
  }

  get splitsDir() {
    return Path.join(global.MetadataPath, 'splits')
  }

  async init() {
    await fs.ensureDir(this.splitsDir)
    await this.removeExpired()
    this.cleanupInterval = setInterval(() => this.removeExpired(), CLEANUP_INTERVAL_MS)
    this.cleanupInterval.unref?.()
  }

  /**
   * Why this item can't be split, or null when it can
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @returns {string|null}
   */
  getUnsplittableReason(libraryItem) {
    if (!libraryItem.isBook) return 'Only audiobooks can be split'
    if (libraryItem.isMissing || libraryItem.isInvalid) return 'The audiobook is missing or invalid'
    const audioFiles = libraryItem.media.includedAudioFiles || []
    if (audioFiles.length !== 1) return 'Only audiobooks made of a single audio file can be split'
    const ext = Path.extname(audioFiles[0].metadata.path).toLowerCase()
    if (!SPLITTABLE_EXTENSIONS.includes(ext)) return 'Only m4b, m4a and mp4 audiobooks can be split'
    if (this.pendingTasks.has(libraryItem.id)) return 'This audiobook is already being split'
    return null
  }

  /**
   * The cut plan for the item, without cutting anything
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {SplitOptions} options
   */
  async planForItem(libraryItem, options) {
    const audioFile = libraryItem.media.includedAudioFiles[0]
    const stories = await this.getStories(libraryItem)
    const stat = await fs.stat(audioFile.metadata.path).catch(() => null)
    const coverSize = await this.getCoverSize(libraryItem)
    return planSplit({
      duration: audioFile.duration,
      fileSize: stat?.size || audioFile.metadata.size,
      chapters: libraryItem.media.chapters,
      mode: options.mode,
      value: Number(options.value),
      snapToChapters: !!options.snapToChapters,
      mergeMatter: options.mergeMatter !== false,
      mergeShortChapters: options.mergeShortChapters !== false,
      stories,
      groupByStory: !!options.groupByStory,
      // Every part carries the cover and the tags; 16 kB covers the tags and chapter list
      overheadBytes: coverSize + 16 * 1024
    })
  }

  /**
   * The book's anthology stories as time ranges (fork feature)
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @returns {Promise<{ title: string, start: number, end: number }[]>}
   */
  async getStories(libraryItem) {
    if (!libraryItem.isBook || !Database.anthologyStoryModel) return []
    const stories = await Database.anthologyStoryModel.getForBook(libraryItem.media.id).catch(() => [])
    return stories.map((s) => ({ title: s.title, start: s.startTime, end: s.endTime }))
  }

  async getCoverSize(libraryItem) {
    const coverPath = libraryItem.media.coverPath
    if (!coverPath) return 0
    const stat = await fs.stat(coverPath).catch(() => null)
    return stat?.size || 0
  }

  /**
   * Start a split task. Resolves once the task has started, not when it finishes.
   *
   * @param {import('../models/User')} user
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {SplitOptions} options
   * @returns {Promise<{ task: Task } | { error: string }>}
   */
  async startSplit(user, libraryItem, options) {
    const reason = this.getUnsplittableReason(libraryItem)
    if (reason) return { error: reason }
    const plan = await this.planForItem(libraryItem, options)
    if (plan.error) return { error: plan.error }

    const id = uuidv4()
    const dir = Path.join(this.splitsDir, id)
    const task = new Task()
    task.setData('split-audiobook', { text: 'Splitting audiobook', key: 'MessageTaskSplittingAudiobook' }, { text: `Splitting "${libraryItem.media.title}" into ${plan.parts.length} files`, key: 'MessageTaskSplittingAudiobookDescription', subs: [libraryItem.media.title, String(plan.parts.length)] }, false, { libraryItemId: libraryItem.id, splitId: id })
    TaskManager.addTask(task)
    this.pendingTasks.set(libraryItem.id, task)

    this.runSplit(task, user, libraryItem, options, plan.parts, dir).catch((error) => {
      Logger.error(`[SplitManager] Split ${id} failed unexpectedly`, error)
      this.failTask(task, libraryItem.id, dir, 'Failed to split the audiobook', 'MessageTaskSplitFailed')
    })
    return { task }
  }

  /**
   * @param {Task} task
   * @param {import('../models/User')} user
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {SplitOptions} options
   * @param {import('../utils/splitPlanner').PlannedPart[]} parts
   * @param {string} dir
   */
  async runSplit(task, user, libraryItem, options, parts, dir) {
    const workDir = Path.join(dir, 'work')
    await fs.ensureDir(workDir)
    const source = libraryItem.media.includedAudioFiles[0].metadata.path
    const title = libraryItem.media.title || 'Audiobook'
    const baseName = sanitizeFilename(title) || 'Audiobook'
    const digits = Math.max(2, String(parts.length).length)
    const ffmetadataBase = ffmpegHelpers.getFFMetadataObject(libraryItem, parts.length)
    const coverPath = (await fs.pathExists(libraryItem.media.coverPath || '')) ? libraryItem.media.coverPath : null
    const totalDuration = parts.at(-1).end
    const progress = (fraction) => SocketAuthority.adminEmitter('task_progress', { libraryItemId: libraryItem.id, taskId: task.id, action: task.action, progress: Math.round(fraction * 1000) / 10 })
    const isCanceled = () => task.isFailed

    // 1. Cut: copying is fast, so it is a small share of the progress
    const files = []
    for (const part of parts) {
      if (isCanceled()) return
      const number = String(part.index).padStart(digits, '0')
      // Chapter and story files are named after their chapter or story; the others are numbered parts
      const named = options.mode === 'chapters' || options.mode === 'stories'
      const label = named ? part.title : `Part ${number}`
      const filename = sanitizeFilename(named ? `${number} - ${label}.m4b` : `${baseName} - ${label}.m4b`)
      // Grouped by story: "02 - The Second Story/07 - Chapter 3.m4b"
      const folder = options.mode === 'chapters' && options.groupByStory && part.story ? sanitizeFilename(`${String(part.story.index).padStart(2, '0')} - ${part.story.title}`) : null
      const output = Path.join(workDir, `${number}.m4b`)
      const metadataPath = Path.join(workDir, `part-${number}.ffmetadata`)
      const tags = { ...ffmetadataBase, title: named ? label : `${title} - Part ${part.index} of ${parts.length}`, track: `${part.index}/${parts.length}` }
      if (!(await ffmpegHelpers.writeFFMetadataFile(tags, part.chapters, metadataPath))) throw new Error('Failed to write metadata file')

      const ok = await this.cutPart(task, source, part, metadataPath, coverPath, output)
      if (isCanceled()) return
      if (!ok) return this.failTask(task, libraryItem.id, dir, `Failed to cut part ${part.index}`, 'MessageTaskSplitCutFailed', [String(part.index)])
      await fs.remove(metadataPath)
      files.push({ filename: folder ? `${folder}/${filename}` : filename, path: output, part })
      progress((0.2 * part.end) / totalDuration)
    }

    // 2. Check every part decodes, and that they add up to the book
    let decodedTotal = 0
    for (const file of files) {
      if (isCanceled()) return
      const decoded = await decodeAudio(file.path, {
        onSpawn: (handle) => (task.data.process = handle),
        onProgress: (seconds) => progress(0.2 + (0.7 * (file.part.start + seconds)) / totalDuration)
      }).catch((error) => (error.message === 'FFMPEG_CANCELED' ? null : Promise.reject(error)))
      delete task.data.process
      if (!decoded || isCanceled()) return
      if (decoded.exitCode !== 0 || decoded.duration === null || decoded.errorCount > 0) {
        Logger.error(`[SplitManager] Part "${file.filename}" failed to decode`, decoded.errors.join('\n'))
        return this.failTask(task, libraryItem.id, dir, `Part ${file.part.index} failed the check: its audio could not be decoded`, 'MessageTaskSplitPartDamaged', [String(file.part.index)])
      }
      file.duration = decoded.duration
      file.size = (await fs.stat(file.path)).size
      decodedTotal += decoded.duration
      if (options.mode === 'size' && file.size > Number(options.value)) {
        return this.failTask(task, libraryItem.id, dir, `Part ${file.part.index} came out larger than the size limit`, 'MessageTaskSplitPartTooLarge', [String(file.part.index)])
      }
    }
    if (!durationsMatch(totalDuration, decodedTotal)) {
      Logger.error(`[SplitManager] Parts play for ${decodedTotal}s in total, the book for ${totalDuration}s`)
      return this.failTask(task, libraryItem.id, dir, 'The parts do not add up to the length of the book', 'MessageTaskSplitLengthMismatch')
    }

    // 3. Zip them with a README (no compression: the audio is already compressed)
    if (isCanceled()) return
    const now = Date.now()
    const zipFilename = sanitizeFilename(zipName(title, options, parts.length, now))
    const zipPath = Path.join(dir, zipFilename)
    const sourceStat = await fs.stat(source).catch(() => null)
    const readmePath = Path.join(workDir, 'README.txt')
    await fs.writeFile(
      readmePath,
      buildReadme({
        id: Path.basename(dir),
        title,
        author: libraryItem.media.authorName,
        sourceFilename: Path.basename(source),
        sourceDuration: libraryItem.media.includedAudioFiles[0].duration,
        sourceSize: sourceStat?.size || 0,
        options,
        createdAt: now,
        files: files.map((f) => ({ zipName: f.filename, part: f.part, duration: f.duration, size: f.size }))
      })
    )
    await this.zipFiles([{ path: readmePath, name: 'README.txt' }, ...files.map((f) => ({ path: f.path, name: f.filename }))], zipPath)
    await fs.remove(workDir)
    if (isCanceled()) return

    /** @type {SplitManifest} */
    const manifest = {
      id: Path.basename(dir),
      libraryItemId: libraryItem.id,
      title,
      userId: user.id,
      createdAt: now,
      expiresAt: now + KEEP_FOR_MS,
      options: {
        mode: options.mode,
        value: options.value == null ? null : Number(options.value),
        snapToChapters: !!options.snapToChapters,
        mergeMatter: options.mergeMatter !== false,
        mergeShortChapters: options.mergeShortChapters !== false,
        groupByStory: !!options.groupByStory
      },
      description: describeSplit(options),
      parts: files.map((f) => ({ filename: f.filename, start: f.part.start, end: f.part.end, duration: f.duration, size: f.size, story: f.part.story?.title || null })),
      zipFilename,
      zipSize: (await fs.stat(zipPath)).size
    }
    await fs.writeFile(Path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2))

    progress(1)
    task.setFinished({ text: `Split "${title}" into ${parts.length} files, ready to download for 7 days`, key: 'MessageTaskSplitReady', subs: [title, String(parts.length)] })
    TaskManager.taskFinished(task)
    this.pendingTasks.delete(libraryItem.id)
    SocketAuthority.adminEmitter('split_ready', manifest)
    Logger.info(`[SplitManager] Split "${title}" into ${parts.length} files: ${zipPath}`)
  }

  /**
   * Cut one part out of the source by copying the audio, with its own tags, chapters and cover
   *
   * @returns {Promise<boolean>}
   */
  cutPart(task, source, part, metadataPath, coverPath, output) {
    const args = ['-hide_banner', '-nostdin', '-v', 'error', '-y', '-ss', String(part.start), '-t', String(part.duration), '-i', source, '-i', metadataPath]
    if (coverPath) args.push('-i', coverPath)
    args.push('-map', '0:a', '-map_metadata', '1', '-map_chapters', '1')
    if (coverPath) {
      args.push('-map', '2:v', '-disposition:v:0', 'attached_pic')
    } else {
      args.push('-map', '0:v?')
    }
    args.push('-c', 'copy')
    if (coverPath && Path.extname(coverPath).toLowerCase() === '.webp') args.push('-c:v', 'mjpeg')
    args.push('-f', 'mp4', output)

    return new Promise((resolve) => {
      const child = spawn(process.env.FFMPEG_PATH || 'ffmpeg', args, { stdio: ['ignore', 'ignore', 'pipe'] })
      task.data.process = { kill: () => child.kill('SIGKILL') }
      let stderr = ''
      child.stderr.setEncoding('utf8').on('data', (c) => (stderr += c))
      child.on('error', (error) => {
        Logger.error('[SplitManager] Failed to start ffmpeg', error)
        resolve(false)
      })
      child.on('close', (code) => {
        delete task.data.process
        if (code !== 0) Logger.error(`[SplitManager] ffmpeg exited with ${code} cutting part ${part.index}: ${stderr.trim()}`)
        resolve(code === 0)
      })
    })
  }

  /**
   * @param {{ path: string, name: string }[]} files
   * @param {string} zipPath
   */
  zipFiles(files, zipPath) {
    return new Promise((resolve, reject) => {
      const output = fs.createWriteStream(zipPath)
      const archive = archiver('zip', { zlib: { level: 0 } })
      output.on('close', resolve)
      archive.on('warning', reject)
      archive.on('error', reject)
      archive.pipe(output)
      for (const file of files) archive.file(file.path, { name: file.name })
      archive.finalize()
    })
  }

  failTask(task, libraryItemId, dir, text, key, subs = []) {
    if (!task.isFinished) {
      task.setFailed({ text, key, subs })
      TaskManager.taskFinished(task)
    }
    this.pendingTasks.delete(libraryItemId)
    return fs.remove(dir).catch((error) => Logger.error(`[SplitManager] Failed to remove "${dir}"`, error))
  }

  /**
   * Cancel the running split of an item
   *
   * @param {string} libraryItemId
   * @returns {boolean} whether a split was running
   */
  cancelSplit(libraryItemId) {
    const task = this.pendingTasks.get(libraryItemId)
    if (!task) return false
    task.data.process?.kill()
    this.failTask(task, libraryItemId, Path.join(this.splitsDir, task.data.splitId), 'Task canceled by user', 'MessageTaskCanceledByUser')
    return true
  }

  /**
   * Finished splits, newest first
   *
   * @param {string} [libraryItemId] only this item's
   * @returns {Promise<SplitManifest[]>}
   */
  async getSplits(libraryItemId) {
    const entries = await fs.readdir(this.splitsDir).catch(() => [])
    const now = Date.now()
    const manifests = []
    for (const entry of entries) {
      const manifest = await readManifest(Path.join(this.splitsDir, entry, 'manifest.json'))
      if (!manifest || manifest.expiresAt <= now) continue
      if (libraryItemId && manifest.libraryItemId !== libraryItemId) continue
      manifests.push(manifest)
    }
    return manifests.sort((a, b) => b.createdAt - a.createdAt)
  }

  /** @returns {Promise<{ manifest: SplitManifest, zipPath: string }|null>} */
  async getSplit(id) {
    if (!/^[0-9a-f-]{36}$/i.test(id || '')) return null
    const dir = Path.join(this.splitsDir, id)
    const manifest = await readManifest(Path.join(dir, 'manifest.json'))
    if (!manifest || manifest.expiresAt <= Date.now()) return null
    return { manifest, zipPath: Path.join(dir, manifest.zipFilename) }
  }

  async removeSplit(id) {
    const split = await this.getSplit(id)
    if (!split) return false
    await fs.remove(Path.join(this.splitsDir, id))
    return true
  }

  /** Delete expired zips, and folders a crash or restart left without a finished manifest */
  async removeExpired() {
    const entries = await fs.readdir(this.splitsDir).catch(() => [])
    const runningIds = new Set([...this.pendingTasks.values()].map((t) => t.data.splitId))
    const now = Date.now()
    for (const entry of entries) {
      if (runningIds.has(entry)) continue
      const dir = Path.join(this.splitsDir, entry)
      const manifest = await readManifest(Path.join(dir, 'manifest.json'))
      if (manifest && manifest.expiresAt > now) continue
      Logger.info(`[SplitManager] Removing ${manifest ? 'expired' : 'unfinished'} split "${entry}"`)
      await fs.remove(dir).catch((error) => Logger.error(`[SplitManager] Failed to remove "${dir}"`, error))
    }
  }
}
module.exports = SplitManager
module.exports.KEEP_FOR_MS = KEEP_FOR_MS
