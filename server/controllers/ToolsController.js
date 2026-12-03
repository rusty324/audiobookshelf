const { Request, Response, NextFunction } = require('express')
const Logger = require('../Logger')
const Database = require('../Database')

/**
 * @typedef RequestUserObject
 * @property {import('../models/User')} user
 *
 * @typedef {Request & RequestUserObject} RequestWithUser
 *
 * @typedef RequestEntityObject
 * @property {import('../models/LibraryItem')} libraryItem
 *
 * @typedef {RequestWithUser & RequestEntityObject} RequestWithLibraryItem
 */

class ToolsController {
  constructor() {}

  /**
   * POST: /api/tools/item/:id/encode-m4b
   * Start an audiobook merge to m4b task
   *
   * @this import('../routers/ApiRouter')
   *
   * @param {RequestWithLibraryItem} req
   * @param {Response} res
   */
  async encodeM4b(req, res) {
    if (req.libraryItem.isMissing || req.libraryItem.isInvalid) {
      Logger.error(`[MiscController] encodeM4b: library item not found or invalid ${req.params.id}`)
      return res.status(404).send('Audiobook not found')
    }

    if (!req.libraryItem.isBook) {
      Logger.error(`[MiscController] encodeM4b: Invalid library item ${req.params.id}: not a book`)
      return res.status(400).send('Invalid library item: not a book')
    }

    if (!req.libraryItem.hasAudioTracks) {
      Logger.error(`[MiscController] encodeM4b: Invalid audiobook ${req.params.id}: no audio tracks`)
      return res.status(400).send('Invalid audiobook: no audio tracks')
    }

    if (this.abMergeManager.getPendingTaskByLibraryItemId(req.libraryItem.id)) {
      Logger.error(`[MiscController] encodeM4b: Audiobook ${req.params.id} is already processing`)
      return res.status(400).send('Audiobook is already processing')
    }

    const options = req.query || {}
    Logger.info(`[ToolsController] encodeM4b: Starting audiobook merge for "${req.libraryItem.media.title}" with options: ${JSON.stringify(options)}`)
    this.abMergeManager.startAudiobookMerge(req.user.id, req.libraryItem, options)

    res.sendStatus(200)
  }

  /**
   * DELETE: /api/tools/item/:id/encode-m4b
   * Cancel a running m4b merge task
   *
   * @this import('../routers/ApiRouter')
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async cancelM4bEncode(req, res) {
    const workerTask = this.abMergeManager.getPendingTaskByLibraryItemId(req.params.id)
    if (!workerTask) return res.sendStatus(404)

    this.abMergeManager.cancelEncode(workerTask.task)

    res.sendStatus(200)
  }

  /**
   * POST: /api/tools/item/:id/embed-metadata
   * Start audiobook embed task
   *
   * @this import('../routers/ApiRouter')
   *
   * @param {RequestWithLibraryItem} req
   * @param {Response} res
   */
  async embedAudioFileMetadata(req, res) {
    if (req.libraryItem.isMissing || !req.libraryItem.hasAudioTracks || !req.libraryItem.isBook) {
      Logger.error(`[ToolsController] Invalid library item`)
      return res.sendStatus(400)
    }

    if (this.audioMetadataManager.getIsLibraryItemQueuedOrProcessing(req.libraryItem.id)) {
      Logger.error(`[ToolsController] Library item (${req.libraryItem.id}) is already in queue or processing`)
      return res.status(400).send('Library item is already in queue or processing')
    }

    const options = {
      forceEmbedChapters: req.query.forceEmbedChapters === '1',
      backup: req.query.backup === '1'
    }
    this.audioMetadataManager.updateMetadataForItem(req.user.id, req.libraryItem, options)
    res.sendStatus(200)
  }

  /**
   * POST: /api/tools/batch/embed-metadata
   * Start batch audiobook embed task
   *
   * @this import('../routers/ApiRouter')
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async batchEmbedMetadata(req, res) {
    const libraryItemIds = req.body.libraryItemIds || []
    if (!libraryItemIds.length) {
      return res.status(400).send('Invalid request payload')
    }

    const libraryItems = []
    for (const libraryItemId of libraryItemIds) {
      const libraryItem = await Database.libraryItemModel.getExpandedById(libraryItemId)
      if (!libraryItem) {
        Logger.error(`[ToolsController] Batch embed metadata library item (${libraryItemId}) not found`)
        return res.sendStatus(404)
      }

      // Check user can access this library item
      if (!req.user.checkCanAccessLibraryItem(libraryItem)) {
        Logger.error(`[ToolsController] Batch embed metadata library item (${libraryItemId}) not accessible to user "${req.user.username}"`)
        return res.sendStatus(403)
      }

      if (libraryItem.isMissing || !libraryItem.hasAudioTracks || !libraryItem.isBook) {
        Logger.error(`[ToolsController] Batch embed invalid library item (${libraryItemId})`)
        return res.sendStatus(400)
      }

      if (this.audioMetadataManager.getIsLibraryItemQueuedOrProcessing(libraryItemId)) {
        Logger.error(`[ToolsController] Batch embed library item (${libraryItemId}) is already in queue or processing`)
        return res.status(400).send('Library item is already in queue or processing')
      }

      libraryItems.push(libraryItem)
    }

    const options = {
      forceEmbedChapters: req.query.forceEmbedChapters === '1',
      backup: req.query.backup === '1'
    }
    this.audioMetadataManager.handleBatchEmbed(req.user.id, libraryItems, options)
    res.sendStatus(200)
  }

  /**
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   * @param {NextFunction} next
   */
  /**
   * Fork: split options as sent by the clients, from a JSON body
   *
   * @param {RequestWithLibraryItem} req
   * @returns {import('../managers/SplitManager').SplitOptions}
   */
  static getSplitOptions(req) {
    const body = req.body || {}
    return {
      mode: body.mode,
      value: body.value == null ? undefined : Number(body.value),
      snapToChapters: !!body.snapToChapters,
      // On unless turned off
      mergeMatter: body.mergeMatter !== false,
      mergeShortChapters: body.mergeShortChapters !== false,
      groupByStory: !!body.groupByStory
    }
  }

  /**
   * Fork: GET /api/tools/item/:id/splits
   * Whether the item can be split, the split running on it, and its zips ready to download
   *
   * @this import('../routers/ApiRouter')
   *
   * @param {RequestWithLibraryItem} req
   * @param {Response} res
   */
  async getItemSplits(req, res) {
    const running = this.splitManager.pendingTasks.get(req.libraryItem.id)
    res.json({
      unsplittableReason: running ? null : this.splitManager.getUnsplittableReason(req.libraryItem),
      runningTask: running ? running.toJSON() : null,
      // Fork anthologies: the story presets are offered when the book has stories
      storyCount: (await this.splitManager.getStories(req.libraryItem)).length,
      splits: await this.splitManager.getSplits(req.libraryItem.id)
    })
  }

  /**
   * Fork: POST /api/tools/item/:id/split/plan
   * Where a split would cut, without cutting anything
   *
   * @this import('../routers/ApiRouter')
   *
   * @param {RequestWithLibraryItem} req
   * @param {Response} res
   */
  async planSplit(req, res) {
    const reason = this.splitManager.getUnsplittableReason(req.libraryItem)
    if (reason) return res.status(400).send(reason)
    const plan = await this.splitManager.planForItem(req.libraryItem, ToolsController.getSplitOptions(req))
    // Options that don't work for this book are an answer, not a failed request
    if (plan.error) return res.json({ error: plan.error })
    res.json({
      parts: plan.parts.map((p) => ({ index: p.index, start: p.start, end: p.end, duration: p.duration, estimatedSize: p.estimatedSize, title: p.title, story: p.story?.title || null, chapters: p.chapters.map((c) => c.title) }))
    })
  }

  /**
   * Fork: POST /api/tools/item/:id/split
   * Start splitting a single-file audiobook into a zip of smaller m4b files
   *
   * @this import('../routers/ApiRouter')
   *
   * @param {RequestWithLibraryItem} req
   * @param {Response} res
   */
  async startSplit(req, res) {
    const options = ToolsController.getSplitOptions(req)
    Logger.info(`[ToolsController] startSplit: "${req.libraryItem.media.title}" with options ${JSON.stringify(options)}`)
    const result = await this.splitManager.startSplit(req.user, req.libraryItem, options)
    if (result.error) return res.status(400).send(result.error)
    res.json({ task: result.task.toJSON() })
  }

  /**
   * Fork: DELETE /api/tools/item/:id/split
   * Cancel the item's running split
   *
   * @this import('../routers/ApiRouter')
   *
   * @param {RequestWithLibraryItem} req
   * @param {Response} res
   */
  async cancelSplit(req, res) {
    if (!this.splitManager.cancelSplit(req.libraryItem.id)) return res.status(404).send('No split is running for this audiobook')
    res.sendStatus(200)
  }

  /**
   * Fork: GET /api/tools/splits/:splitId/download
   *
   * @this import('../routers/ApiRouter')
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async downloadSplit(req, res) {
    const split = await this.splitManager.getSplit(req.params.splitId)
    if (!split) return res.status(404).send('This download has expired or does not exist')
    Logger.info(`[ToolsController] User "${req.user.username}" downloading split "${split.manifest.zipFilename}"`)
    res.download(split.zipPath, split.manifest.zipFilename, (error) => {
      if (error && !res.headersSent) {
        Logger.error(`[ToolsController] Failed to send split "${split.zipPath}"`, error)
        res.status(error.code === 'ENOENT' ? 404 : 500).send('Download failed')
      }
    })
  }

  /**
   * Fork: DELETE /api/tools/splits/:splitId
   * Delete a split's zip before it expires
   *
   * @this import('../routers/ApiRouter')
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   */
  async deleteSplit(req, res) {
    if (!(await this.splitManager.removeSplit(req.params.splitId))) return res.status(404).send('This download has expired or does not exist')
    res.sendStatus(200)
  }

  async middleware(req, res, next) {
    if (!req.user.isAdminOrUp) {
      Logger.error(`[LibraryItemController] Non-root user "${req.user.username}" attempted to access tools route`)
      return res.sendStatus(403)
    }

    if (req.params.id) {
      const item = await Database.libraryItemModel.getExpandedById(req.params.id)
      if (!item?.media) return res.sendStatus(404)

      // Check user can access this library item
      if (!req.user.checkCanAccessLibraryItem(item)) {
        return res.sendStatus(403)
      }

      req.libraryItem = item
    }

    next()
  }
}
module.exports = new ToolsController()
