const { DataTypes, Model } = require('sequelize')

/**
 * A hand-made reading order for a series: chronological (in-story) order, or
 * a custom order. Series and publication order are derived from metadata the
 * library already has, so only these two are stored.
 *
 * One row per series and order type. `entries` is the ordered list of
 * references to the series' books, anthology stories and placeholders, as
 * `{ type, id }` where `id` is the library item id for a book. Entries are
 * matched at read time: a reference to something since removed is skipped, and
 * something added to the series later goes at the end in series order, so the
 * stored list never needs fixing up when the library changes.
 *
 * A separate table for the same reason as SeriesPlaceholder: the fork can add
 * tables (sequelize.sync creates missing ones) but not columns. Shared by every
 * user who can see the series, like the rest of a series' metadata.
 */
class SeriesReadingOrder extends Model {
  constructor(values, options) {
    super(values, options)

    /** @type {UUIDV4} */
    this.id
    /** @type {UUIDV4} */
    this.seriesId
    /** @type {'chronological'|'custom'} */
    this.orderType
    /** @type {{ type: 'book'|'story'|'placeholder', id: string }[]} */
    this.entries
    /** @type {Date} */
    this.createdAt
    /** @type {Date} */
    this.updatedAt
  }

  /**
   * @param {string} seriesId
   * @returns {Promise<SeriesReadingOrder[]>}
   */
  static getForSeries(seriesId) {
    return this.findAll({ where: { seriesId } })
  }

  /**
   * @param {string} seriesId
   * @param {string} orderType
   * @returns {Promise<SeriesReadingOrder|null>}
   */
  static getForSeriesAndType(seriesId, orderType) {
    return this.findOne({ where: { seriesId, orderType } })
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
        orderType: {
          type: DataTypes.STRING,
          allowNull: false
        },
        entries: {
          type: DataTypes.JSON,
          allowNull: false,
          defaultValue: []
        }
      },
      {
        sequelize,
        modelName: 'seriesReadingOrder',
        indexes: [
          {
            name: 'series_reading_orders_series_type',
            unique: true,
            fields: ['seriesId', 'orderType']
          }
        ]
      }
    )

    const { series } = sequelize.models
    series.hasMany(SeriesReadingOrder, {
      onDelete: 'CASCADE'
    })
    SeriesReadingOrder.belongsTo(series)
  }
}

module.exports = SeriesReadingOrder
