const { expect } = require('chai')

const { sanitizeOrderEntries, applyStoredOrder, sortByPublication, bookIdsInOrder, entryKey, MaxEntries } = require('../../../server/utils/seriesReadingOrders')

// Alcatraz in series order: books 1-5, a placeholder at 6 not in the library
const book = (n, publishedYear = null, publishedDate = null) => ({ type: 'book', libraryItemId: `li${n}`, title: `Book ${n}`, sequence: String(n), publishedYear, publishedDate })
const story = (id, sequence, publishedYear = null) => ({ type: 'story', id, title: `Story ${id}`, sequence, libraryItemId: 'anthology', publishedYear, publishedDate: null })
const placeholder = (id, sequence) => ({ type: 'placeholder', id, title: `Missing ${id}`, sequence })

describe('seriesReadingOrders', () => {
  describe('entryKey', () => {
    it('keys a book by its library item id, whether given as an entry or a stored reference', () => {
      expect(entryKey(book(1))).to.equal('book:li1')
      expect(entryKey({ type: 'book', id: 'li1' })).to.equal('book:li1')
      expect(entryKey(story('s1', '2.5'))).to.equal('story:s1')
    })
  })

  describe('sanitizeOrderEntries', () => {
    it('keeps type and id only, trimmed, and drops duplicates after the first', () => {
      const { entries, error } = sanitizeOrderEntries([
        { type: 'book', id: ' li2 ', title: 'ignored' },
        { type: 'story', id: 's1' },
        { type: 'book', id: 'li2' },
        { type: 'placeholder', id: 'p1' }
      ])
      expect(error).to.be.undefined
      expect(entries).to.deep.equal([
        { type: 'book', id: 'li2' },
        { type: 'story', id: 's1' },
        { type: 'placeholder', id: 'p1' }
      ])
    })

    it('accepts an empty list', () => {
      expect(sanitizeOrderEntries([]).entries).to.deep.equal([])
    })

    it('rejects anything that is not a list of typed ids', () => {
      expect(sanitizeOrderEntries(undefined).error).to.be.a('string')
      expect(sanitizeOrderEntries({}).error).to.be.a('string')
      expect(sanitizeOrderEntries(['li1']).error).to.be.a('string')
      expect(sanitizeOrderEntries([{ type: 'author', id: 'a1' }]).error).to.be.a('string')
      expect(sanitizeOrderEntries([{ type: 'book', id: '' }]).error).to.be.a('string')
      expect(sanitizeOrderEntries([{ type: 'book', id: 5 }]).error).to.be.a('string')
      expect(sanitizeOrderEntries([{ type: 'book', id: 'x'.repeat(65) }]).error).to.be.a('string')
    })

    it('does not echo a rejected type back, since the message is sent to the client', () => {
      const { error } = sanitizeOrderEntries([{ type: '<img src=x onerror=alert(1)>', id: 'li1' }])
      expect(error).to.be.a('string')
      expect(error).to.not.include('<')
    })

    it('caps the list length', () => {
      const tooMany = Array.from({ length: MaxEntries + 1 }, (_, i) => ({ type: 'book', id: `li${i}` }))
      expect(sanitizeOrderEntries(tooMany).error).to.be.a('string')
    })
  })

  describe('applyStoredOrder', () => {
    const seriesOrder = [book(1), book(2), story('s1', '2.5'), book(3), placeholder('p4', '4')]

    it('puts entries in the stored order', () => {
      const stored = [
        { type: 'story', id: 's1' },
        { type: 'book', id: 'li3' },
        { type: 'book', id: 'li1' },
        { type: 'placeholder', id: 'p4' },
        { type: 'book', id: 'li2' }
      ]
      expect(applyStoredOrder(seriesOrder, stored).map(entryKey)).to.deep.equal(['story:s1', 'book:li3', 'book:li1', 'placeholder:p4', 'book:li2'])
    })

    it('adds entries the stored order does not list after it, in series order', () => {
      const stored = [{ type: 'book', id: 'li3' }]
      expect(applyStoredOrder(seriesOrder, stored).map(entryKey)).to.deep.equal(['book:li3', 'book:li1', 'book:li2', 'story:s1', 'placeholder:p4'])
    })

    it('skips stored references to entries that are gone, and repeats', () => {
      const stored = [
        { type: 'book', id: 'deleted' },
        { type: 'book', id: 'li2' },
        { type: 'book', id: 'li2' }
      ]
      expect(applyStoredOrder(seriesOrder, stored).map(entryKey)).to.deep.equal(['book:li2', 'book:li1', 'story:s1', 'book:li3', 'placeholder:p4'])
    })

    it('leaves series order alone with nothing stored', () => {
      expect(applyStoredOrder(seriesOrder, undefined)).to.deep.equal(seriesOrder)
    })
  })

  describe('sortByPublication', () => {
    it('orders by year, then date, keeping series order for ties', () => {
      // A prequel (5) published first; 2 and 3 in the same year, 3 earlier in it
      const entries = [book(1, '2007'), book(2, '2008', '2008-10-01'), book(3, '2008', '2008-03-01'), book(4, '2009'), book(5, '2005')]
      expect(sortByPublication(entries).map((e) => e.sequence)).to.deep.equal(['5', '1', '3', '2', '4'])
    })

    it('puts undated entries, including placeholders, last in series order', () => {
      const entries = [book(1), book(2, '2010'), placeholder('p3', '3'), book(4, '2001')]
      expect(sortByPublication(entries).map(entryKey)).to.deep.equal(['book:li4', 'book:li2', 'book:li1', 'placeholder:p3'])
    })

    it('within a year, puts an entry without a date after the dated ones, as the grid does', () => {
      const entries = [book(1, '2008'), book(2, '2008', '2008-05-01')]
      expect(sortByPublication(entries).map((e) => e.sequence)).to.deep.equal(['2', '1'])
    })

    it('places a story by its anthology year', () => {
      const entries = [book(1, '2011'), story('s1', '1.5', '2020'), book(2, '2012')]
      expect(sortByPublication(entries).map(entryKey)).to.deep.equal(['book:li1', 'book:li2', 'story:s1'])
    })

    it('treats a year that is not a number as undated', () => {
      const entries = [book(1, 'unknown'), book(2, '1999')]
      expect(sortByPublication(entries).map((e) => e.sequence)).to.deep.equal(['2', '1'])
    })
  })

  describe('bookIdsInOrder', () => {
    it('lists the books only, once each', () => {
      const stored = [
        { type: 'story', id: 's1' },
        { type: 'book', id: 'li3' },
        { type: 'placeholder', id: 'p1' },
        { type: 'book', id: 'li1' },
        { type: 'book', id: 'li3' }
      ]
      expect(bookIdsInOrder(stored)).to.deep.equal(['li3', 'li1'])
      expect(bookIdsInOrder(null)).to.deep.equal([])
    })
  })
})
