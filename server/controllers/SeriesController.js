const { Request, Response, NextFunction } = require('express')
const Logger = require('../Logger')
const SocketAuthority = require('../SocketAuthority')
const Database = require('../Database')

const RssFeedManager = require('../managers/RssFeedManager')

const libraryItemsBookFilters = require('../utils/queries/libraryItemsBookFilters')
const seriesPlaceholders = require('../utils/seriesPlaceholders')
const anthologyStories = require('../utils/anthologyStories')
const seriesReadingOrders = require('../utils/seriesReadingOrders')
const hardcoverSeries = require('../utils/hardcoverSeries')
const { getTitleIgnorePrefix } = require('../utils/index')
const Hardcover = require('../providers/Hardcover')

const hardcover = new Hardcover()

/** Cap on how many placeholders one bulk request may add. */
const MaxBulkPlaceholders = 300

/**
 * @typedef RequestUserObject
 * @property {import('../models/User')} user
 *
 * @typedef {Request & RequestUserObject} RequestWithUser
 *
 * @typedef RequestEntityObject
 * @property {import('../models/Series')} series
 *
 * @typedef {RequestWithUser & RequestEntityObject} SeriesControllerRequest
 */

/**
 * The books the requesting user can see in this series, reduced to the fields
 * placeholder matching needs.
 *
 * Module scope rather than a class method on purpose: routes here are
 * registered with `.bind(this)` where `this` is the ApiRouter, so `this` inside
 * a controller method is not the controller and `this.helper()` would throw.
 *
 * @param {SeriesControllerRequest} req
 * @returns {{ sequence: string, title: string }[]}
 */
function getBooksInSeriesForMatching(req) {
  return (req.libraryItemsInSeries || []).map((libraryItem) => ({
    sequence: libraryItem.series?.sequence || '',
    title: libraryItem.media?.title || libraryItem.title || ''
  }))
}

/**
 * Anthology stories placed in this series that the requesting user can see.
 *
 * A story is visible exactly when its book is: the same library, explicit
 * and tag rules as User.checkCanAccessLibraryItem, applied to the book that
 * holds the story. The series' own book list (libraryItemsInSeries) cannot be
 * used for this, because an anthology is often not itself in the series its
 * stories are placed in.
 *
 * @param {SeriesControllerRequest} req
 * @returns {Promise<{ id: string, title: string, sequence: string, startTime: number, endTime: number, libraryItemId: string, bookTitle: string, kind: 'anthology'|'boxSet', author: string, narrator: string }[]>}
 */
async function getAccessibleStoriesForSeries(req) {
  const stories = await Database.anthologyStoryModel.findAll({
    where: { seriesId: req.series.id },
    include: [
      { model: Database.anthologyStoryCreditModel, as: 'credit', attributes: ['author', 'narrator'] },
      {
        model: Database.bookModel,
        attributes: ['id', 'title', 'explicit', 'tags', 'publishedYear', 'publishedDate'],
        include: [
          { model: Database.libraryItemModel, attributes: ['id', 'libraryId'] },
          { model: Database.boxSetModel, attributes: ['bookId'] }
        ]
      }
    ]
  })
  return stories
    .filter((story) => {
      const libraryItem = story.book?.libraryItem
      if (!libraryItem) return false
      // checkCanAccessLibraryItem reads libraryId plus media.explicit and media.tags
      return req.user.checkCanAccessLibraryItem({ libraryId: libraryItem.libraryId, media: story.book })
    })
    .map((story) => ({
      id: story.id,
      title: story.title,
      sequence: story.sequence || '',
      startTime: story.startTime,
      endTime: story.endTime,
      libraryItemId: story.book.libraryItem.id,
      bookTitle: story.book.title,
      // A box set's stories are whole books
      kind: story.book.boxSet ? 'boxSet' : 'anthology',
      // The story's own credits; empty means the same as its book
      author: story.credit?.author || '',
      narrator: story.credit?.narrator || '',
      // The anthology's, used for publication order
      publishedYear: story.book.publishedYear || null,
      publishedDate: story.book.publishedDate || null
    }))
}

/**
 * Everything the library already covers in this series: its books, plus
 * anthology stories placed in it. Placeholder matching uses this so that a
 * story at 2.5 counts as owning slot 2.5.
 *
 * @param {SeriesControllerRequest} req
 * @returns {Promise<{ sequence: string, title: string }[]>}
 */
async function getCoveredEntriesForSeries(req) {
  const stories = await getAccessibleStoriesForSeries(req)
  return [...getBooksInSeriesForMatching(req), ...anthologyStories.storiesAsCoveredEntries(stories)]
}

class SeriesController {
  constructor() {}

  /**
   * @deprecated
   * /api/series/:id
   *
   * TODO: Update mobile app to use /api/libraries/:id/series/:seriesId API route instead
   * Series are not library specific so we need to know what the library id is
   *
   * @param {SeriesControllerRequest} req
   * @param {Response} res
   */
  async findOne(req, res) {
    const include = (req.query.include || '')
      .split(',')
      .map((v) => v.trim())
      .filter((v) => !!v)

    const seriesJson = req.series.toOldJSON()

    // Add progress map with isFinished flag
    if (include.includes('progress')) {
      const libraryItemsInSeries = req.libraryItemsInSeries
      const libraryItemsFinished = libraryItemsInSeries.filter((li) => {
        return req.user.getMediaProgress(li.media.id)?.isFinished
      })
      seriesJson.progress = {
        libraryItemIds: libraryItemsInSeries.map((li) => li.id),
        libraryItemIdsFinished: libraryItemsFinished.map((li) => li.id),
        isFinished: libraryItemsFinished.length === libraryItemsInSeries.length
      }
    }

    if (include.includes('rssfeed')) {
      const feedObj = await RssFeedManager.findFeedForEntityId(seriesJson.id)
      seriesJson.rssFeed = feedObj?.toOldJSONMinified() || null
    }

    res.json(seriesJson)
  }

  /**
   * TODO: Currently unused in the client, should check for duplicate name
   *
   * @param {SeriesControllerRequest} req
   * @param {Response} res
   */
  async update(req, res) {
    const keysToUpdate = ['name', 'description']
    const payload = {}
    for (const key of keysToUpdate) {
      if (req.body[key] !== undefined && typeof req.body[key] === 'string') {
        payload[key] = req.body[key]
      }
    }
    if (!Object.keys(payload).length) {
      return res.status(400).send('No valid fields to update')
    }
    req.series.set(payload)
    if (req.series.changed()) {
      await req.series.save()
      SocketAuthority.libraryEmitter('series_updated', req.series.toOldJSON(), req.series.libraryId)
    }
    res.json(req.series.toOldJSON())
  }

  /**
   * GET /api/series/:id/placeholders
   *
   * Placeholders for books in this series that are not in the library.
   * Entries the library already covers are filtered out here rather than
   * deleted, so a placeholder resolves itself once the real book is scanned
   * in and nothing has to be cleaned up.
   *
   * @param {SeriesControllerRequest} req
   * @param {Response} res
   */
  async getPlaceholders(req, res) {
    const placeholders = await Database.seriesPlaceholderModel.getForSeries(req.series.id)
    const booksInSeries = await getCoveredEntriesForSeries(req)
    const unfulfilled = seriesPlaceholders.filterUnfulfilled(
      placeholders.map((p) => p.toJSONForClient()),
      booksInSeries,
      req.series.name
    )
    res.json({
      placeholders: unfulfilled,
      // Total includes entries now covered by the library, so the client can
      // say how many have been filled in rather than silently dropping them.
      total: placeholders.length
    })
  }

  /**
   * POST /api/series/:id/placeholders
   *
   * @param {SeriesControllerRequest} req
   * @param {Response} res
   */
  async createPlaceholder(req, res) {
    const input = seriesPlaceholders.sanitizePlaceholderInput(req.body)
    if (!input) {
      return res.status(400).send('Invalid placeholder')
    }

    const booksInSeries = await getCoveredEntriesForSeries(req)
    if (seriesPlaceholders.conflictsWithLibrary(input, booksInSeries, req.series.name)) {
      return res.status(409).send('A book matching this placeholder is already in the library')
    }

    const existing = await Database.seriesPlaceholderModel.getForSeries(req.series.id)
    if (seriesPlaceholders.isDuplicate(input, existing, req.series.name)) {
      return res.status(409).send('A placeholder for this book already exists')
    }

    const placeholder = await Database.seriesPlaceholderModel.create({
      seriesId: req.series.id,
      title: input.title,
      subtitle: input.subtitle,
      sequence: input.sequence,
      authorName: input.authorName,
      source: input.source
    })
    Logger.info(`[SeriesController] Added placeholder "${input.title}" to series "${req.series.name}"`)
    res.json(placeholder.toJSONForClient())
  }

  /**
   * PATCH /api/series/:id/placeholders/:placeholderId
   *
   * @param {SeriesControllerRequest} req
   * @param {Response} res
   */
  async updatePlaceholder(req, res) {
    const placeholder = await Database.seriesPlaceholderModel.findOne({
      where: { id: req.params.placeholderId, seriesId: req.series.id }
    })
    if (!placeholder) return res.sendStatus(404)

    const input = seriesPlaceholders.sanitizePlaceholderInput({
      title: req.body.title ?? placeholder.title,
      subtitle: req.body.subtitle ?? placeholder.subtitle,
      sequence: req.body.sequence ?? placeholder.sequence,
      authorName: req.body.authorName ?? placeholder.authorName,
      source: placeholder.source
    })
    if (!input) {
      return res.status(400).send('Invalid placeholder')
    }

    placeholder.set({
      title: input.title,
      subtitle: input.subtitle,
      sequence: input.sequence,
      authorName: input.authorName
    })
    if (placeholder.changed()) {
      await placeholder.save()
    }
    res.json(placeholder.toJSONForClient())
  }

  /**
   * GET /api/series/:id/placeholder-suggestions
   *
   * Ask Hardcover what is in this series and return the entries that are
   * neither in the library nor already recorded. Read-only on purpose: the
   * data is third-party and imperfect, so nothing is written until the user
   * picks from it.
   *
   * @param {SeriesControllerRequest} req
   * @param {Response} res
   */
  async getPlaceholderSuggestions(req, res) {
    // A GET, so placeholderMiddleware does not gate it, but it spends a
    // third-party API call and is only actionable by someone who can add
    // placeholders - so require the same permission here.
    if (!req.user.canUpdate) {
      Logger.warn(`[SeriesController] User "${req.user.username}" attempted a placeholder lookup without permission`)
      return res.sendStatus(403)
    }

    const token = Database.serverSettings.hardcoverApiKey
    if (!token) {
      return res.status(400).send('No Hardcover API token configured')
    }

    const result = await hardcover.getSeriesProposals(req.series.name, token)
    if (!result) {
      return res.status(502).send('Could not look up this series on Hardcover')
    }

    const booksInSeries = await getCoveredEntriesForSeries(req)
    const existing = await Database.seriesPlaceholderModel.getForSeries(req.series.id)
    const suggestions = hardcoverSeries.filterNewProposals(result.proposals, booksInSeries, existing, req.series.name)

    res.json({
      suggestions,
      matchedSeriesName: result.series.name,
      // Lets the client say "that is the complete series" rather than implying
      // it when the series is still being written
      isCompleted: result.isCompleted,
      totalInSeries: result.proposals.length
    })
  }

  /**
   * POST /api/series/:id/placeholders/bulk
   *
   * Add several placeholders at once, which is how a whole series gets filled
   * in. Entries that conflict with the library or duplicate an existing
   * placeholder are skipped rather than failing the request, so a partly
   * redundant selection still does something useful.
   *
   * @param {SeriesControllerRequest} req
   * @param {Response} res
   */
  async createPlaceholdersBulk(req, res) {
    const submitted = req.body?.placeholders
    if (!Array.isArray(submitted) || !submitted.length) {
      return res.status(400).send('No placeholders provided')
    }
    if (submitted.length > MaxBulkPlaceholders) {
      return res.status(400).send(`Too many placeholders, maximum is ${MaxBulkPlaceholders}`)
    }

    const booksInSeries = await getCoveredEntriesForSeries(req)
    const existing = (await Database.seriesPlaceholderModel.getForSeries(req.series.id)).map((p) => ({ title: p.title, sequence: p.sequence }))

    const toCreate = []
    let skipped = 0
    for (const entry of submitted) {
      const input = seriesPlaceholders.sanitizePlaceholderInput(entry)
      if (!input) {
        skipped++
        continue
      }
      // Compare against what is already accepted in this same batch too,
      // otherwise a duplicated entry in one request would be written twice
      if (seriesPlaceholders.conflictsWithLibrary(input, booksInSeries, req.series.name) || seriesPlaceholders.isDuplicate(input, existing, req.series.name)) {
        skipped++
        continue
      }
      existing.push({ title: input.title, sequence: input.sequence })
      toCreate.push({
        seriesId: req.series.id,
        title: input.title,
        subtitle: input.subtitle,
        sequence: input.sequence,
        authorName: input.authorName,
        source: input.source
      })
    }

    if (toCreate.length) {
      await Database.seriesPlaceholderModel.bulkCreate(toCreate)
      Logger.info(`[SeriesController] Added ${toCreate.length} placeholders to series "${req.series.name}"`)
    }

    res.json({ added: toCreate.length, skipped })
  }

  /**
   * POST /api/series/:id/placeholders/:placeholderId/promote
   *
   * Turn a placeholder into a real library item with no files behind it, so
   * it shows up everywhere books do - the library grid in series order,
   * search, the author page - rather than only in the series panel.
   *
   * The item is marked in `extraData` so the scanner and the issue sweep skip
   * it; see utils/seriesPlaceholders.isPlaceholderLibraryItem. Reversible via
   * the demote route below.
   *
   * @param {SeriesControllerRequest} req
   * @param {Response} res
   */
  async promotePlaceholder(req, res) {
    const placeholder = await Database.seriesPlaceholderModel.findOne({
      where: { id: req.params.placeholderId, seriesId: req.series.id }
    })
    if (!placeholder) return res.sendStatus(404)

    const booksInSeries = await getCoveredEntriesForSeries(req)
    if (seriesPlaceholders.conflictsWithLibrary({ title: placeholder.title, sequence: placeholder.sequence }, booksInSeries, req.series.name)) {
      return res.status(409).send('A book matching this placeholder is already in the library')
    }

    let libraryItemId = null
    const transaction = await Database.sequelize.transaction()
    try {
      const book = await Database.bookModel.create(
        {
          title: placeholder.title,
          titleIgnorePrefix: getTitleIgnorePrefix(placeholder.title),
          subtitle: placeholder.subtitle,
          narrators: [],
          audioFiles: [],
          chapters: [],
          tags: [],
          genres: []
        },
        { transaction }
      )

      const libraryItem = await Database.libraryItemModel.create(
        {
          libraryId: req.series.libraryId,
          mediaId: book.id,
          mediaType: 'book',
          // No path, ino or libraryFiles: there is nothing on disk. isMissing
          // stays false deliberately - this item is not broken, it is empty.
          isFile: false,
          isMissing: false,
          isInvalid: false,
          libraryFiles: [],
          title: placeholder.title,
          titleIgnorePrefix: getTitleIgnorePrefix(placeholder.title),
          authorNamesFirstLast: placeholder.authorName || null,
          authorNamesLastFirst: placeholder.authorName || null,
          extraData: { [seriesPlaceholders.PlaceholderExtraDataKey]: true }
        },
        { transaction }
      )

      await Database.bookSeriesModel.create(
        {
          bookId: book.id,
          seriesId: req.series.id,
          sequence: placeholder.sequence || null
        },
        { transaction }
      )

      await placeholder.destroy({ transaction })
      await transaction.commit()
      libraryItemId = libraryItem.id
    } catch (error) {
      await transaction.rollback()
      Logger.error(`[SeriesController] Failed to promote placeholder: ${error.message}`)
      return res.status(500).send('Failed to promote placeholder')
    }

    // Past the commit, on purpose outside the try above: a throw in here used
    // to reach that catch, whose rollback() of a finished transaction throws
    // in turn - an unhandled rejection, which exits the server (Server.js).
    Logger.info(`[SeriesController] Promoted placeholder "${placeholder.title}" to a library item in series "${req.series.name}"`)
    try {
      // Same event the scanner emits for a new item, so open bookshelves pick
      // it up without a reload
      const expanded = await Database.libraryItemModel.getExpandedById(libraryItemId)
      if (expanded) SocketAuthority.libraryItemEmitter('item_added', expanded)
    } catch (error) {
      Logger.warn(`[SeriesController] Promoted placeholder but failed to announce it: ${error.message}`)
    }
    res.json({ libraryItemId })
  }

  /**
   * DELETE /api/series/:id/promoted/:libraryItemId
   *
   * Turn a promoted placeholder back into a plain placeholder entry. Refuses
   * anything that is not a promoted placeholder, so this can never be used to
   * delete real media.
   *
   * @param {SeriesControllerRequest} req
   * @param {Response} res
   */
  async demotePlaceholder(req, res) {
    const libraryItem = await Database.libraryItemModel.findByPk(req.params.libraryItemId, {
      include: {
        model: Database.bookModel,
        include: { model: Database.bookSeriesModel }
      }
    })
    if (!libraryItem) return res.sendStatus(404)

    if (!seriesPlaceholders.isPlaceholderLibraryItem(libraryItem)) {
      Logger.warn(`[SeriesController] Refusing to demote library item "${libraryItem.id}" - it is not a promoted placeholder`)
      return res.status(400).send('That library item is not a placeholder')
    }

    const bookSeries = libraryItem.media?.bookSeries?.find((bs) => bs.seriesId === req.series.id)
    if (!bookSeries) {
      return res.status(400).send('That library item is not in this series')
    }

    const transaction = await Database.sequelize.transaction()
    try {
      await Database.seriesPlaceholderModel.create(
        {
          seriesId: req.series.id,
          title: libraryItem.media.title,
          subtitle: libraryItem.media.subtitle,
          sequence: bookSeries.sequence || '',
          authorName: libraryItem.authorNamesFirstLast || null,
          source: 'manual'
        },
        { transaction }
      )
      // Destroying the library item cascades to the book and its bookSeries row
      await libraryItem.destroy({ transaction })
      await Database.bookModel.destroy({ where: { id: libraryItem.mediaId }, transaction })
      await transaction.commit()
    } catch (error) {
      await transaction.rollback()
      Logger.error(`[SeriesController] Failed to demote placeholder: ${error.message}`)
      return res.status(500).send('Failed to demote placeholder')
    }

    // Outside the try: see promotePlaceholder
    Logger.info(`[SeriesController] Demoted "${libraryItem.title}" back to a placeholder`)
    try {
      SocketAuthority.libraryItemEmitter('item_removed', libraryItem)
    } catch (error) {
      Logger.warn(`[SeriesController] Demoted placeholder but failed to announce it: ${error.message}`)
    }
    res.sendStatus(200)
  }

  /**
   * GET /api/series/:id/reading-order?order=series|publication|chronological|custom
   *
   * The series in reading order: its books, anthology stories placed in it,
   * and the missing-book placeholders not yet covered by either. This is the
   * one view where an anthology's stories appear at their own positions (2.5,
   * 4.5) rather than at the book's.
   *
   * `order` picks the arrangement, series order by default. A chronological or
   * custom order nobody has saved yet comes back in series order, with
   * `storedOrders` saying which hand-made orders exist.
   *
   * @param {SeriesControllerRequest} req
   * @param {Response} res
   */
  async getReadingOrder(req, res) {
    const order = seriesReadingOrders.ReadingOrderTypes.includes(req.query.order) ? req.query.order : 'series'

    const books = (req.libraryItemsInSeries || []).map((libraryItem) => ({
      libraryItemId: libraryItem.id,
      title: libraryItem.media?.title || libraryItem.title || '',
      sequence: libraryItem.series?.sequence || '',
      publishedYear: libraryItem.media?.publishedYear || null,
      publishedDate: libraryItem.media?.publishedDate || null
    }))
    const stories = await getAccessibleStoriesForSeries(req)

    const covered = [...getBooksInSeriesForMatching(req), ...anthologyStories.storiesAsCoveredEntries(stories)]
    const placeholderRows = await Database.seriesPlaceholderModel.getForSeries(req.series.id)
    const placeholders = seriesPlaceholders.filterUnfulfilled(
      placeholderRows.map((p) => p.toJSONForClient()),
      covered,
      req.series.name
    )

    const storedRows = await Database.seriesReadingOrderModel.getForSeries(req.series.id)
    const stored = Object.fromEntries(storedRows.map((row) => [row.orderType, row.entries]))

    let entries = anthologyStories.buildReadingOrder({ books: anthologyStories.withoutBoxSetsCoveredByStories(books, stories), stories, placeholders })
    if (order === 'publication') {
      entries = seriesReadingOrders.sortByPublication(entries)
    } else if (seriesReadingOrders.isStoredOrderType(order) && stored[order]) {
      entries = seriesReadingOrders.applyStoredOrder(entries, stored[order])
    }

    res.json({
      entries,
      hasStories: stories.length > 0,
      order,
      storedOrders: seriesReadingOrders.StoredReadingOrderTypes.filter((type) => !!stored[type])
    })
  }

  /**
   * PUT /api/series/:id/reading-order/:orderType
   *
   * Save a chronological or custom order, replacing any saved before. Body:
   * `{ entries: { type: 'book'|'story'|'placeholder', id: string }[] }`, with a
   * book's id being its library item id. Only checks the shape: an entry that
   * does not belong to the series is ignored when the order is read.
   *
   * @param {SeriesControllerRequest} req
   * @param {Response} res
   */
  async saveReadingOrder(req, res) {
    const orderType = req.params.orderType
    if (!seriesReadingOrders.isStoredOrderType(orderType)) {
      return res.status(400).send(`Only ${seriesReadingOrders.StoredReadingOrderTypes.join(' and ')} orders can be saved`)
    }

    const result = seriesReadingOrders.sanitizeOrderEntries(req.body?.entries)
    if (result.error) return res.status(400).send(result.error)

    const existing = await Database.seriesReadingOrderModel.getForSeriesAndType(req.series.id, orderType)
    if (existing) {
      existing.entries = result.entries
      // JSON columns are not change-tracked by deep comparison
      existing.changed('entries', true)
      await existing.save()
    } else {
      await Database.seriesReadingOrderModel.create({ seriesId: req.series.id, orderType, entries: result.entries })
    }

    Logger.info(`[SeriesController] Saved ${orderType} order for series "${req.series.name}" (${result.entries.length} entries)`)
    res.json({ orderType, entries: result.entries })
  }

  /**
   * DELETE /api/series/:id/reading-order/:orderType
   *
   * Forget a chronological or custom order, so it falls back to series order.
   *
   * @param {SeriesControllerRequest} req
   * @param {Response} res
   */
  async deleteReadingOrder(req, res) {
    const orderType = req.params.orderType
    if (!seriesReadingOrders.isStoredOrderType(orderType)) return res.sendStatus(400)

    await Database.seriesReadingOrderModel.destroy({ where: { seriesId: req.series.id, orderType } })
    res.sendStatus(200)
  }

  /**
   * DELETE /api/series/:id/placeholders/:placeholderId
   *
   * @param {SeriesControllerRequest} req
   * @param {Response} res
   */
  async deletePlaceholder(req, res) {
    const rowsDeleted = await Database.seriesPlaceholderModel.destroy({
      where: { id: req.params.placeholderId, seriesId: req.series.id }
    })
    if (!rowsDeleted) return res.sendStatus(404)
    res.sendStatus(200)
  }

  /**
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   * @param {NextFunction} next
   */
  async middleware(req, res, next) {
    const series = await Database.seriesModel.findByPk(req.params.id)
    if (!series) return res.sendStatus(404)
    if (!req.user.checkCanAccessLibrary(series.libraryId)) {
      Logger.warn(`[SeriesController] User "${req.user.username}" attempted to access series "${series.id}" without access to the library`)
      return res.sendStatus(404)
    }

    /**
     * Filter out any library items not accessible to user
     */
    const libraryItems = await libraryItemsBookFilters.getLibraryItemsForSeries(series, req.user)
    if (!libraryItems.length) {
      Logger.warn(`[SeriesController] User "${req.user.username}" attempted to access series "${series.id}" with no accessible books`)
      return res.sendStatus(404)
    }

    if (req.method == 'DELETE' && !req.user.canDelete) {
      Logger.warn(`[SeriesController] User "${req.user.username}" attempted to delete without permission`)
      return res.sendStatus(403)
    } else if ((req.method == 'PATCH' || req.method == 'POST') && !req.user.canUpdate) {
      Logger.warn(`[SeriesController] User "${req.user.username}" attempted to update without permission`)
      return res.sendStatus(403)
    }

    req.series = series
    req.libraryItemsInSeries = libraryItems
    next()
  }

  /**
   * Access control for the placeholder routes.
   *
   * Same series lookup and accessibility check as `middleware`, but every
   * mutation needs only `canUpdate`. Managing a list of books you do not own
   * is editing library metadata, not deleting library content, so it should
   * not require the stronger `canDelete` that `middleware` applies to DELETE.
   *
   * A series whose only entries are anthology stories the user can see is
   * accessible too, so its reading order can be shown.
   *
   * @param {RequestWithUser} req
   * @param {Response} res
   * @param {NextFunction} next
   */
  async placeholderMiddleware(req, res, next) {
    const series = await Database.seriesModel.findByPk(req.params.id)
    if (!series) return res.sendStatus(404)

    const libraryItems = await libraryItemsBookFilters.getLibraryItemsForSeries(series, req.user)
    req.series = series
    if (!libraryItems.length && !(await getAccessibleStoriesForSeries(req)).length) {
      Logger.warn(`[SeriesController] User "${req.user.username}" attempted to access series "${series.id}" with no accessible books or stories`)
      return res.sendStatus(404)
    }

    if (req.method !== 'GET' && !req.user.canUpdate) {
      Logger.warn(`[SeriesController] User "${req.user.username}" attempted to modify series placeholders without permission`)
      return res.sendStatus(403)
    }

    req.libraryItemsInSeries = libraryItems
    next()
  }
}
module.exports = new SeriesController()
