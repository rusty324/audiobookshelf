const { DataTypes, Model } = require('sequelize')

/**
 * The sync map of a library item: which part of the audiobook is read at each
 * place in the ebook (fork feature, see tools/epub-audio-sync/INTEGRATION_PLAN.md).
 *
 * A separate table rather than new columns: sequelize.sync() creates missing
 * tables on this fork but never adds columns, and migrations are version gated.
 * The rarely queried detail lives in `data` (JSON) so its shape can grow
 * without changing the table.
 *
 * One row per library item. Deleting the item deletes the row.
 */
class EbookSyncMap extends Model {
  constructor(values, options) {
    super(values, options)

    /** @type {UUIDV4} */
    this.id
    /** @type {UUIDV4} */
    this.libraryItemId
    /** @type {string} inode of the ebook file the map was made for */
    this.ebookFileIno
    /** @type {string} */
    this.textSha256
    /** @type {number} duration of the audiobook the map was made for */
    this.audioDurationMs
    /** @type {Object} tool, version, model, language */
    this.generator
    /** @type {number} share of sentences with a time, 0 to 1 */
    this.coverage
    /** @type {Object} the version 1 sync map document */
    this.data
    /** @type {Date} */
    this.createdAt
    /** @type {Date} */
    this.updatedAt
  }

  /**
   * @param {string} libraryItemId
   * @returns {Promise<EbookSyncMap|null>}
   */
  static getForItem(libraryItemId) {
    return this.findOne({ where: { libraryItemId } })
  }

  /**
   * Store the map for an item, replacing any earlier one
   *
   * @param {string} libraryItemId
   * @param {{ ebookFileIno: string, textSha256: string, audioDurationMs: number, generator: Object, coverage: number, data: Object }} values
   * @returns {Promise<EbookSyncMap>}
   */
  static async setForItem(libraryItemId, values) {
    const existing = await this.getForItem(libraryItemId)
    if (existing) return existing.update(values)
    return this.create({ ...values, libraryItemId })
  }

  /**
   * What the item page needs, without the map itself
   *
   * @param {{ ebookFileIno: string|null, audioDurationMs: number }} current the item's ebook and audio now
   */
  toStatusJSON(current) {
    const stale = []
    if (current.ebookFileIno !== this.ebookFileIno) stale.push('ebook')
    if (Math.abs(current.audioDurationMs - this.audioDurationMs) > EbookSyncMap.DurationToleranceMs) stale.push('audio')
    return {
      createdAt: this.updatedAt?.getTime?.() ?? null,
      coverage: this.coverage,
      generator: this.generator || {},
      audioDurationMs: this.audioDurationMs,
      stale: stale.length > 0,
      staleReasons: stale
    }
  }

  /**
   * Initialize model
   * @param {import('../Database').sequelize} sequelize
   */
  static init(sequelize) {
    super.init(
      {
        id: {
          type: DataTypes.UUID,
          defaultValue: DataTypes.UUIDV4,
          primaryKey: true
        },
        ebookFileIno: DataTypes.STRING,
        textSha256: DataTypes.STRING,
        audioDurationMs: DataTypes.INTEGER,
        generator: DataTypes.JSON,
        coverage: DataTypes.FLOAT,
        data: DataTypes.JSON
      },
      {
        sequelize,
        modelName: 'ebookSyncMap',
        indexes: [{ name: 'ebook_sync_maps_library_item', fields: ['libraryItemId'], unique: true }]
      }
    )

    const { libraryItem } = sequelize.models

    libraryItem.hasOne(EbookSyncMap, { onDelete: 'CASCADE' })
    EbookSyncMap.belongsTo(libraryItem)
  }
}

/** How far the audiobook's length may differ from the map's before the map counts as stale */
EbookSyncMap.DurationToleranceMs = 5000

module.exports = EbookSyncMap
