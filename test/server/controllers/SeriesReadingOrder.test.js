const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const ApiRouter = require('../../../server/routers/ApiRouter')
const SeriesController = require('../../../server/controllers/SeriesController')
const ApiCacheManager = require('../../../server/managers/ApiCacheManager')
const Auth = require('../../../server/Auth')
const Logger = require('../../../server/Logger')
const libraryItemsBookFilters = require('../../../server/utils/queries/libraryItemsBookFilters')

function fakeRes() {
  const res = { statusCode: 200, body: undefined }
  res.status = (code) => {
    res.statusCode = code
    return res
  }
  res.sendStatus = (code) => {
    res.statusCode = code
    return res
  }
  res.send = (body) => {
    res.body = body
    return res
  }
  res.json = (body) => {
    res.body = body
    return res
  }
  return res
}

describe('Series reading orders', () => {
  let apiRouter
  let library
  let series
  let user
  /** library item ids by series sequence */
  const items = {}

  beforeEach(async () => {
    global.ServerSettings = {}
    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    apiRouter = new ApiRouter({ auth: new Auth(), apiCacheManager: new ApiCacheManager() })
    sinon.stub(Logger, 'info')
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'debug')

    library = await Database.libraryModel.create({ name: 'Books', mediaType: 'book' })
    const folder = await Database.libraryFolderModel.create({ path: '/lib', libraryId: library.id })
    series = await Database.seriesModel.create({ name: 'Alcatraz', libraryId: library.id })

    // Book 3 published first, book 2 undated
    const books = [
      { sequence: '1', publishedYear: '2007' },
      { sequence: '2', publishedYear: null },
      { sequence: '3', publishedYear: '2001' },
      { sequence: '4', publishedYear: '2010' }
    ]
    for (const { sequence, publishedYear } of books) {
      const book = await Database.bookModel.create({ title: `Book ${sequence}`, publishedYear, audioFiles: [], tags: [], narrators: [], genres: [], chapters: [] })
      const item = await Database.libraryItemModel.create({ libraryFiles: [], mediaId: book.id, mediaType: 'book', libraryId: library.id, libraryFolderId: folder.id, title: `Book ${sequence}` })
      await Database.bookSeriesModel.create({ bookId: book.id, seriesId: series.id, sequence })
      items[sequence] = item.id
    }
    await Database.seriesPlaceholderModel.create({ seriesId: series.id, title: 'Book Five', sequence: '5', source: 'manual' })

    user = await Database.userModel.create({ username: 'root', pash: 'x', type: 'root', isActive: true, permissions: Database.userModel.getDefaultPermissionsForUserType('root') })
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.sync({ force: true })
  })

  const gridOrder = async (sort) => {
    const { libraryItems } = await libraryItemsBookFilters.getFilteredLibraryItems(library.id, user, 'series', series.id, sort, false, false, [], 0, 0)
    return libraryItems.map((li) => li.media.series.find((s) => s.id === series.id).bookSeries.sequence)
  }

  const handler = (name) => SeriesController[name].bind(apiRouter)

  const req = async (overrides = {}) => ({
    method: 'GET',
    params: { id: series.id },
    query: {},
    body: {},
    user,
    series,
    libraryItemsInSeries: await libraryItemsBookFilters.getLibraryItemsForSeries(series, user),
    ...overrides
  })

  it('sorts the book grid in publication order, undated last', async () => {
    expect(await gridOrder('seriesOrder.publication')).to.deep.equal(['3', '1', '4', '2'])
  })

  it('sorts the book grid in series order for a stored order nobody has saved', async () => {
    expect(await gridOrder('seriesOrder.custom')).to.deep.equal(['1', '2', '3', '4'])
  })

  it('saves a custom order, and the grid and the list both follow it', async () => {
    const placeholder = await Database.seriesPlaceholderModel.findOne()
    const save = fakeRes()
    await handler('saveReadingOrder')(
      await req({
        method: 'PUT',
        params: { id: series.id, orderType: 'custom' },
        body: {
          entries: [
            { type: 'book', id: items['4'] },
            { type: 'placeholder', id: placeholder.id },
            { type: 'book', id: items['2'] }
          ]
        }
      }),
      save
    )
    expect(save.statusCode).to.equal(200)

    // Unlisted books follow in series order
    expect(await gridOrder('seriesOrder.custom')).to.deep.equal(['4', '2', '1', '3'])
    // The chronological order is separate and still unsaved
    expect(await gridOrder('seriesOrder.chronological')).to.deep.equal(['1', '2', '3', '4'])

    const list = fakeRes()
    await handler('getReadingOrder')(await req({ query: { order: 'custom' } }), list)
    expect(list.body.order).to.equal('custom')
    expect(list.body.storedOrders).to.deep.equal(['custom'])
    expect(list.body.entries.map((e) => e.sequence)).to.deep.equal(['4', '5', '2', '1', '3'])

    // Saving again replaces the order rather than adding a second row
    await handler('saveReadingOrder')(await req({ method: 'PUT', params: { id: series.id, orderType: 'custom' }, body: { entries: [{ type: 'book', id: items['3'] }] } }), fakeRes())
    expect(await Database.seriesReadingOrderModel.count()).to.equal(1)
    expect(await gridOrder('seriesOrder.custom')).to.deep.equal(['3', '1', '2', '4'])

    const del = fakeRes()
    await handler('deleteReadingOrder')(await req({ method: 'DELETE', params: { id: series.id, orderType: 'custom' } }), del)
    expect(del.statusCode).to.equal(200)
    expect(await gridOrder('seriesOrder.custom')).to.deep.equal(['1', '2', '3', '4'])
  })

  it('lists the series in publication order, the placeholder with the undated', async () => {
    const res = fakeRes()
    await handler('getReadingOrder')(await req({ query: { order: 'publication' } }), res)
    expect(res.body.entries.map((e) => e.sequence)).to.deep.equal(['3', '1', '4', '2', '5'])
    expect(res.body.entries[0].publishedYear).to.equal('2001')
  })

  it('defaults to series order for a missing or unknown order', async () => {
    const res = fakeRes()
    await handler('getReadingOrder')(await req({ query: { order: 'nonsense' } }), res)
    expect(res.body.order).to.equal('series')
    expect(res.body.entries.map((e) => e.sequence)).to.deep.equal(['1', '2', '3', '4', '5'])
  })

  it('refuses to save series or publication order, which are derived', async () => {
    const res = fakeRes()
    await handler('saveReadingOrder')(await req({ method: 'PUT', params: { id: series.id, orderType: 'publication' }, body: { entries: [] } }), res)
    expect(res.statusCode).to.equal(400)
  })

  it('refuses a malformed entry list', async () => {
    const res = fakeRes()
    await handler('saveReadingOrder')(await req({ method: 'PUT', params: { id: series.id, orderType: 'custom' }, body: { entries: [{ type: 'book' }] } }), res)
    expect(res.statusCode).to.equal(400)
    expect(await Database.seriesReadingOrderModel.count()).to.equal(0)
  })

  it('removes saved orders with their series', async () => {
    await Database.seriesReadingOrderModel.create({ seriesId: series.id, orderType: 'chronological', entries: [] })
    await Database.bookSeriesModel.destroy({ where: { seriesId: series.id } })
    await series.destroy()
    expect(await Database.seriesReadingOrderModel.count()).to.equal(0)
  })

  it('ignores a reading order sort key outside a series', async () => {
    const { libraryItems } = await libraryItemsBookFilters.getFilteredLibraryItems(library.id, user, null, null, 'seriesOrder.custom', false, false, [], 0, 0)
    expect(libraryItems).to.have.length(4)
  })
})
