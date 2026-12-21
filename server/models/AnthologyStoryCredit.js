const { DataTypes, Model } = require('sequelize')

/**
 * The author and narrator of one anthology story or box-set book, where they
 * differ from the book that holds it. No row, or an empty field, means "same
 * as the book", so a story follows later edits to its book's credits.
 *
 * Free text rather than links to author records: a story is not a library
 * item, and linking would put authors in the library who own no book.
 *
 * A separate table rather than columns on anthologyStories, because
 * sequelize.sync() creates missing tables on this fork but never adds
 * columns to existing ones. Rows go with their story.
 */
class AnthologyStoryCredit extends Model {
  constructor(values, options) {
    super(values, options)

    /** @type {UUIDV4} */
    this.anthologyStoryId
    /** @type {string|null} */
    this.author
    /** @type {string|null} */
    this.narrator
  }

  /**
   * Initialize model
   * @param {import('../Database').sequelize} sequelize
   */
  static init(sequelize) {
    super.init(
      {
        anthologyStoryId: {
          type: DataTypes.UUID,
          primaryKey: true
        },
        author: DataTypes.STRING,
        narrator: DataTypes.STRING
      },
      {
        sequelize,
        modelName: 'anthologyStoryCredit'
      }
    )

    const { anthologyStory } = sequelize.models

    anthologyStory.hasOne(AnthologyStoryCredit, { foreignKey: 'anthologyStoryId', as: 'credit', onDelete: 'CASCADE' })
    AnthologyStoryCredit.belongsTo(anthologyStory, { foreignKey: 'anthologyStoryId' })
  }
}

module.exports = AnthologyStoryCredit
