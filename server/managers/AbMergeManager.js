const Path = require('path')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const TaskManager = require('./TaskManager')
const Task = require('../objects/Task')
const ffmpegHelpers = require('../utils/ffmpegHelpers')
const Ffmpeg = require('../libs/fluentFfmpeg')
const SocketAuthority = require('../SocketAuthority')
const { isWritable, copyToExisting } = require('../utils/fileUtils')
const TrackProgressMonitor = require('../objects/TrackProgressMonitor')
const { verifyMergedFile, measureAudioFiles, remapChaptersToTracks } = require('../utils/m4bVerification')
const { getM4bBookName, buildM4bFilename, getAvailableFilepath } = require('../utils/m4bFilename')

/**
 * @typedef AbMergeEncodeOptions
 * @property {string} codec
 * @property {string} channels
 * @property {string} bitrate
 */

class AbMergeManager {
  constructor() {
    this.itemsCacheDir = Path.join(global.MetadataPath, 'cache/items')

    /** @type {Task[]} */
    this.pendingTasks = []
  }

  /**
   *
   * @param {string} libraryItemId
   * @returns {Task|null}
   */
  getPendingTaskByLibraryItemId(libraryItemId) {
    return this.pendingTasks.find((t) => t.task.data.libraryItemId === libraryItemId)
  }

  /**
   * Cancel and fail running task
   *
   * @param {Task} task
   * @returns {Promise<void>}
   */
  cancelEncode(task) {
    const taskFailedString = {
      text: 'Task canceled by user',
      key: 'MessageTaskCanceledByUser'
    }
    task.setFailed(taskFailedString)
    return this.removeTask(task, true)
  }

  /**
   *
   * @param {string} userId
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {AbMergeEncodeOptions} [options={}]
   */
  async startAudiobookMerge(userId, libraryItem, options = {}) {
    const task = new Task()

    // Only used when the book has no usable name
    const fallbackName = libraryItem.isFile ? Path.basename(libraryItem.path, Path.extname(libraryItem.path)) : Path.basename(libraryItem.path)
    const authorNames = libraryItem.media.authors?.map((au) => au.name) || []
    const bookName = getM4bBookName({ path: libraryItem.path, isFile: libraryItem.isFile, title: libraryItem.media.title, authorNames })
    const targetFilename = buildM4bFilename(bookName, authorNames, fallbackName)
    const itemCachePath = Path.join(this.itemsCacheDir, libraryItem.id)
    const tempFilepath = Path.join(itemCachePath, targetFilename)
    const ffmetadataPath = Path.join(itemCachePath, 'ffmetadata.txt')
    const libraryItemDir = libraryItem.isFile ? Path.dirname(libraryItem.path) : libraryItem.path
    const taskData = {
      libraryItemId: libraryItem.id,
      libraryItemDir,
      userId,
      originalTrackPaths: libraryItem.media.includedAudioFiles.map((t) => t.metadata.path),
      inos: libraryItem.media.includedAudioFiles.map((f) => f.ino),
      tempFilepath,
      targetFilename,
      targetFilepath: Path.join(libraryItemDir, targetFilename),
      itemCachePath,
      ffmetadataObject: ffmpegHelpers.getFFMetadataObject(libraryItem, 1),
      chapters: libraryItem.media.chapters?.map((c) => ({ ...c })),
      coverPath: libraryItem.media.coverPath,
      ffmetadataPath,
      duration: libraryItem.media.duration,
      encodeOptions: options
    }

    const taskTitleString = {
      text: 'Encoding M4b',
      key: 'MessageTaskEncodingM4b'
    }
    const taskDescriptionString = {
      text: `Encoding audiobook "${libraryItem.media.title}" into a single m4b file.`,
      key: 'MessageTaskEncodingM4bDescription',
      subs: [libraryItem.media.title]
    }
    task.setData('encode-m4b', taskTitleString, taskDescriptionString, false, taskData)
    TaskManager.addTask(task)
    Logger.info(`Start m4b encode for ${libraryItem.id} - TaskId: ${task.id}`)

    if (!(await fs.pathExists(taskData.itemCachePath))) {
      await fs.mkdir(taskData.itemCachePath)
    }

    this.runAudiobookMerge(libraryItem, task, options || {})
  }

  /**
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {Task} task
   * @param {AbMergeEncodeOptions} encodingOptions
   */
  async runAudiobookMerge(libraryItem, task, encodingOptions) {
    // Make sure the target directory is writable
    if (!(await isWritable(task.data.libraryItemDir))) {
      Logger.error(`[AbMergeManager] Target directory is not writable: ${task.data.libraryItemDir}`)
      const taskFailedString = {
        text: 'Target directory is not writable',
        key: 'MessageTaskTargetDirectoryNotWritable'
      }
      task.setFailed(taskFailedString)
      this.removeTask(task, true)
      return
    }

    this.pendingTasks.push({
      id: task.id,
      task
    })

    // The progress bar is split between the steps. Measuring and verifying
    // decode the audio, which is much faster than encoding it
    const measureFraction = 0.1
    const encodeFraction = 0.75
    const embedFraction = 0.03
    const verifyFraction = 1 - measureFraction - encodeFraction - embedFraction

    // Measure how long each file really plays. The lengths stored by the scan
    // come from file headers and can be far too short (VBR MP3s without a Xing
    // header, files replaced without a rescan). ffmpeg's concat demuxer places
    // each file at the end of the previous one's length, so short lengths make
    // it overlap the files and write a short m4b.
    const audioFiles = libraryItem.media.includedAudioFiles
    const storedDurations = audioFiles.map((t) => t.duration)
    let measuredDurations
    try {
      const measured = await measureAudioFiles(task.data.originalTrackPaths, {
        expectedDurations: storedDurations,
        onProgress: (fraction) => SocketAuthority.adminEmitter('task_progress', { libraryItemId: libraryItem.id, progress: 100 * fraction * measureFraction }),
        onProcess: (handle) => {
          if (handle) task.data.ffmpeg = handle
          else delete task.data.ffmpeg
        }
      })
      if (measured.failedPath) {
        task.setFailed({ text: `Could not read audio file ${Path.basename(measured.failedPath)}`, key: 'MessageTaskM4bCouldNotReadAudioFile', subs: [Path.basename(measured.failedPath)] })
        this.removeTask(task, true)
        return
      }
      measuredDurations = measured.durations
    } catch (error) {
      delete task.data.ffmpeg
      if (error.message === 'FFMPEG_CANCELED' || task.isFailed) {
        Logger.info(`[AbMergeManager] Task cancelled ${task.id}`)
        return
      }
      Logger.error(`[AbMergeManager] Failed to measure audio files`, error)
      task.setFailed({ text: 'Failed to merge audio files', key: 'MessageTaskFailedToMergeAudioFiles' })
      this.removeTask(task, true)
      return
    }
    if (task.isFailed) {
      Logger.info(`[AbMergeManager] Task cancelled ${task.id}`)
      return
    }
    const measuredTotal = measuredDurations.reduce((a, b) => a + b, 0)
    const offTracks = measuredDurations.filter((d, i) => Math.abs(d - (storedDurations[i] || 0)) > 1).length
    if (offTracks) {
      Logger.warn(`[AbMergeManager] ${offTracks} of ${audioFiles.length} audio files play for a different length than the library has stored (library ${task.data.duration}s, measured ${measuredTotal}s). Using the measured lengths.`)
      const { chapters, remapped } = remapChaptersToTracks(task.data.chapters, storedDurations, measuredDurations)
      if (remapped) {
        Logger.warn(`[AbMergeManager] Chapters follow the audio files, so they were moved to the measured file lengths`)
        task.data.chapters = chapters
      }
    }
    task.data.duration = measuredTotal
    const tracksToMerge = audioFiles.map((t, i) => ({ index: t.index, metadata: t.metadata, duration: measuredDurations[i] }))

    // Create ffmetadata file
    if (!(await ffmpegHelpers.writeFFMetadataFile(task.data.ffmetadataObject, task.data.chapters, task.data.ffmetadataPath))) {
      Logger.error(`[AudioMetadataManager] Failed to write ffmetadata file for audiobook "${task.data.libraryItemId}"`)
      const taskFailedString = {
        text: 'Failed to write metadata file',
        key: 'MessageTaskFailedToWriteMetadataFile'
      }
      task.setFailed(taskFailedString)
      this.removeTask(task, true)
      return
    }

    let mergeStderr = ''
    try {
      const trackProgressMonitor = new TrackProgressMonitor(
        measuredDurations,
        (trackIndex) => SocketAuthority.adminEmitter('track_started', { libraryItemId: libraryItem.id, ino: task.data.inos[trackIndex] }),
        (trackIndex, progressInTrack, taskProgress) => {
          SocketAuthority.adminEmitter('track_progress', { libraryItemId: libraryItem.id, ino: task.data.inos[trackIndex], progress: progressInTrack })
          SocketAuthority.adminEmitter('task_progress', { libraryItemId: libraryItem.id, progress: 100 * measureFraction + taskProgress * encodeFraction })
        },
        (trackIndex) => SocketAuthority.adminEmitter('track_finished', { libraryItemId: libraryItem.id, ino: task.data.inos[trackIndex] })
      )
      task.data.ffmpeg = new Ffmpeg()
      mergeStderr = await ffmpegHelpers.mergeAudioFiles(tracksToMerge, task.data.duration, task.data.itemCachePath, task.data.tempFilepath, encodingOptions, (progress) => trackProgressMonitor.update(progress), task.data.ffmpeg)
      delete task.data.ffmpeg
      trackProgressMonitor.finish()
    } catch (error) {
      if (error.message === 'FFMPEG_CANCELED') {
        Logger.info(`[AbMergeManager] Task cancelled ${task.id}`)
      } else {
        Logger.error(`[AbMergeManager] mergeAudioFiles failed`, error)
        const taskFailedString = {
          text: 'Failed to merge audio files',
          key: 'MessageTaskFailedToMergeAudioFiles'
        }
        task.setFailed(taskFailedString)
        this.removeTask(task, true)
      }
      return
    }

    // Write metadata to merged file
    try {
      task.data.ffmpeg = new Ffmpeg()
      await ffmpegHelpers.addCoverAndMetadataToFile(
        task.data.tempFilepath,
        task.data.coverPath,
        task.data.ffmetadataPath,
        1,
        'audio/mp4',
        (progress) => {
          Logger.debug(`[AbMergeManager] Embedding metadata progress: ${100 * (measureFraction + encodeFraction) + progress * embedFraction}`)
          SocketAuthority.adminEmitter('task_progress', { libraryItemId: libraryItem.id, progress: 100 * (measureFraction + encodeFraction) + progress * embedFraction })
        },
        task.data.ffmpeg
      )
      delete task.data.ffmpeg
    } catch (error) {
      if (error.message === 'FFMPEG_CANCELED') {
        Logger.info(`[AbMergeManager] Task cancelled ${task.id}`)
      } else {
        Logger.error(`[AbMergeManager] Failed to embed metadata in file "${task.data.tempFilepath}"`)
        const taskFailedString = {
          text: `Failed to embed metadata in file ${Path.basename(task.data.tempFilepath)}`,
          key: 'MessageTaskFailedToEmbedMetadataInFile',
          subs: [Path.basename(task.data.tempFilepath)]
        }
        task.setFailed(taskFailedString)
        this.removeTask(task, true)
      }
      return
    }

    // Check the m4b before the original tracks are moved away: ffmpeg can
    // finish without an error and still write a file much shorter than the book
    let verification
    try {
      verification = await verifyMergedFile({
        filepath: task.data.tempFilepath,
        expectedDuration: task.data.duration,
        expectedChapterCount: task.data.chapters?.length || 0,
        inputPaths: task.data.originalTrackPaths,
        inputsMeasured: true,
        onProgress: (fraction) => {
          SocketAuthority.adminEmitter('task_progress', { libraryItemId: libraryItem.id, progress: 100 * (measureFraction + encodeFraction + embedFraction + fraction * verifyFraction) })
        },
        onProcess: (handle) => {
          if (handle) task.data.ffmpeg = handle
          else delete task.data.ffmpeg
        }
      })
    } catch (error) {
      delete task.data.ffmpeg
      if (error.message === 'FFMPEG_CANCELED') {
        Logger.info(`[AbMergeManager] Task cancelled ${task.id}`)
        return
      }
      Logger.error(`[AbMergeManager] Failed to verify "${task.data.tempFilepath}"`, error)
      verification = { ok: false, reason: { text: 'Verification failed: the m4b file could not be checked. The original audio files were not changed.', key: 'MessageTaskM4bVerifyUnreadable', subs: [] } }
    }
    // Canceled between two checks, when no ffmpeg was running to be killed
    if (task.isFailed) {
      Logger.info(`[AbMergeManager] Task cancelled ${task.id}`)
      return
    }
    if (!verification.ok) {
      Logger.error(`[AbMergeManager] ${verification.reason.text}`)
      const timestampWarnings = (mergeStderr?.match(/Non-monotonic DTS|Queue input is backward in time/g) || []).length
      if (timestampWarnings) {
        Logger.error(`[AbMergeManager] ffmpeg reported ${timestampWarnings} timestamp warnings while merging. The track lengths in the library may not match the files; rescanning the book may help.`)
      }
      task.setFailed(verification.reason)
      this.removeTask(task, true)
      return
    }
    Logger.info(`[AbMergeManager] Verified "${task.data.tempFilepath}": plays for ${verification.duration}s, ${verification.chapterCount} chapters, no decoding errors`)

    // Move library item tracks to cache
    for (const [index, trackPath] of task.data.originalTrackPaths.entries()) {
      const trackFilename = Path.basename(trackPath)
      let moveToPath = Path.join(task.data.itemCachePath, trackFilename)

      // If the track is the same as the temp file, we need to rename it to avoid overwriting it
      if (task.data.tempFilepath === moveToPath) {
        const trackExtname = Path.extname(task.data.tempFilepath)
        const newTrackFilename = Path.basename(task.data.tempFilepath, trackExtname) + '.backup' + trackExtname
        moveToPath = Path.join(task.data.itemCachePath, newTrackFilename)
      }

      Logger.debug(`[AbMergeManager] Backing up original track "${trackPath}" to ${moveToPath}`)
      if (index === 0) {
        // copy the first track to the cache directory
        await fs.copy(trackPath, moveToPath).catch((err) => {
          Logger.error(`[AbMergeManager] Failed to copy track "${trackPath}" to "${moveToPath}"`, err)
        })
      } else {
        // move the rest of the tracks to the cache directory
        await fs.move(trackPath, moveToPath, { overwrite: true }).catch((err) => {
          Logger.error(`[AbMergeManager] Failed to move track "${trackPath}" to "${moveToPath}"`, err)
        })
      }
    }

    // The other tracks are moved away by now, so a file that still has the target
    // name is not part of this encode (an excluded track, or another book when
    // the library has loose files). Don't replace it.
    task.data.targetFilepath = await getAvailableFilepath(task.data.libraryItemDir, task.data.targetFilename, task.data.originalTrackPaths[0])
    task.data.targetFilename = Path.basename(task.data.targetFilepath)

    // Move m4b to target, preserving the original track's permissions
    Logger.debug(`[AbMergeManager] Moving m4b from ${task.data.tempFilepath} to ${task.data.targetFilepath}`)
    try {
      await copyToExisting(task.data.tempFilepath, task.data.originalTrackPaths[0])
      await fs.rename(task.data.originalTrackPaths[0], task.data.targetFilepath)
      await fs.remove(task.data.tempFilepath)
    } catch (err) {
      Logger.error(`[AbMergeManager] Failed to move m4b from ${task.data.tempFilepath} to ${task.data.targetFilepath}`, err)
      const taskFailedString = {
        text: 'Failed to move m4b file',
        key: 'MessageTaskFailedToMoveM4bFile'
      }
      task.setFailed(taskFailedString)
      this.removeTask(task, true)
      return
    }

    // Remove ffmetadata file
    await fs.remove(task.data.ffmetadataPath)

    task.setFinished()
    await this.removeTask(task, false)
    Logger.info(`[AbMergeManager] Ab task finished ${task.id}`)
  }

  /**
   * Remove ab merge task
   *
   * @param {Task} task
   * @param {boolean} [removeTempFilepath=false]
   */
  async removeTask(task, removeTempFilepath = false) {
    Logger.info('[AbMergeManager] Removing task ' + task.id)

    const pendingTask = this.pendingTasks.find((d) => d.id === task.id)
    if (pendingTask) {
      this.pendingTasks = this.pendingTasks.filter((d) => d.id !== task.id)
      if (task.data.ffmpeg) {
        Logger.warn(`[AbMergeManager] Killing ffmpeg process for task ${task.id}`)
        task.data.ffmpeg.kill()
        // wait for ffmpeg to exit, so that the output file is unlocked
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
    }

    if (removeTempFilepath) {
      // On failed tasks remove the bad file if it exists
      if (await fs.pathExists(task.data.tempFilepath)) {
        await fs
          .remove(task.data.tempFilepath)
          .then(() => {
            Logger.info('[AbMergeManager] Deleted target file', task.data.tempFilepath)
          })
          .catch((err) => {
            Logger.error('[AbMergeManager] Failed to delete target file', err)
          })
      }
      if (await fs.pathExists(task.data.ffmetadataPath)) {
        await fs
          .remove(task.data.ffmetadataPath)
          .then(() => {
            Logger.info('[AbMergeManager] Deleted ffmetadata file', task.data.ffmetadataPath)
          })
          .catch((err) => {
            Logger.error('[AbMergeManager] Failed to delete ffmetadata file', err)
          })
      }
    }

    TaskManager.taskFinished(task)
  }
}
module.exports = AbMergeManager
