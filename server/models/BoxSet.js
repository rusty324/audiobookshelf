const { DataTypes, Model } = require('sequelize')

/**
 * Marks a book whose stories are whole books: a box set, such as books 1-3
 * of a series sold as one audiobook.
 *
 * A box set uses the same machinery as an anthology (see AnthologyStory):
 * each contained book is a time range of the box set with its own series and
 * position. Only the wording differs, and the box set itself is left out of
 * the reading order of a series its books are placed in, since they stand in
 * for it there.
 *
 * A row here means "box set"; no row means "anthology". A separate table
 * rather than a column on anthologyStories or books, because
 * sequelize.sync() creates missing tables on this fork but never adds
 * columns to existing ones. A row only means something while the book has
 * stories; saving an empty story list removes it.
 */
class BoxSet extends Model {
  constructor(values, options) {
    super(values, options)

    /** @type {UUIDV4} */
    this.bookId
    /** @type {Date} */
    this.createdAt
    /** @type {Date} */
    this.updatedAt
  }

  /**
   * @param {string} bookId
   * @returns {Promise<boolean>}
   */
  static async isBoxSet(bookId) {
    return (await this.count({ where: { bookId } })) > 0
  }

  /**
   * Initialize model
   * @param {import('../Database').sequelize} sequelize
   */
  static init(sequelize) {
    super.init(
      {
        bookId: {
          type: DataTypes.UUID,
          primaryKey: true
        }
      },
      {
        sequelize,
        modelName: 'boxSet'
      }
    )

    const { book } = sequelize.models

    // Deleting the book deletes the mark
    book.hasOne(BoxSet, { foreignKey: 'bookId', onDelete: 'CASCADE' })
    BoxSet.belongsTo(book, { foreignKey: 'bookId' })
  }
}

module.exports = BoxSet
