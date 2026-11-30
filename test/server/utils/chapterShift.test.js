const chai = require('chai')
const expect = chai.expect

const { shiftChapterStart } = require('../../../server/utils/chapterShift')

// Four 60s chapters in a 240s book
const chapters = () => [
  { id: 0, title: 'One', start: 0, end: 60 },
  { id: 1, title: 'Two', start: 60, end: 120 },
  { id: 2, title: 'Three', start: 120, end: 180 },
  { id: 3, title: 'Four', start: 180, end: 240 }
]

describe('chapterShift', () => {
  describe('shiftChapterStart', () => {
    it('moves the chapter later and shifts every later chapter by the same amount', () => {
      const result = shiftChapterStart(chapters(), 1, 70, 240)
      expect(result.delta).to.equal(10)
      expect(result.chapters.map((c) => [c.start, c.end])).to.deep.equal([
        [0, 70],
        [70, 130],
        [130, 190],
        [190, 240]
      ])
    })

    it('moves the chapter earlier and shifts later chapters back, keeping their lengths', () => {
      const result = shiftChapterStart(chapters(), 2, 112.5, 240)
      expect(result.delta).to.equal(-7.5)
      expect(result.chapters.map((c) => [c.start, c.end])).to.deep.equal([
        [0, 60],
        [60, 112.5],
        [112.5, 172.5],
        [172.5, 240]
      ])
    })

    it('leaves chapters before the previous one untouched and keeps ids and titles', () => {
      const result = shiftChapterStart(chapters(), 3, 185, 240)
      expect(result.chapters[0]).to.deep.equal({ id: 0, title: 'One', start: 0, end: 60 })
      expect(result.chapters[1]).to.deep.equal({ id: 1, title: 'Two', start: 60, end: 120 })
      expect(result.chapters[2]).to.deep.equal({ id: 2, title: 'Three', start: 120, end: 185 })
      expect(result.chapters[3]).to.deep.equal({ id: 3, title: 'Four', start: 185, end: 240 })
    })

    it('keeps the last chapter ending at the end of the book', () => {
      const earlier = shiftChapterStart(chapters(), 1, 50, 240)
      expect(earlier.chapters[3]).to.include({ start: 170, end: 240 })
    })

    it('can move a chapter past where the next one used to start', () => {
      // A badly placed marker can be off by more than a chapter
      const long = chapters()
      long[3].end = 400
      const result = shiftChapterStart(long, 1, 125, 400)
      expect(result.chapters.map((c) => [c.start, c.end])).to.deep.equal([
        [0, 125],
        [125, 185],
        [185, 245],
        [245, 400]
      ])
    })

    it('does not leave floating point noise in the times', () => {
      const result = shiftChapterStart(chapters(), 1, 60.1 + 0.2, 240)
      expect(result.chapters[1].start).to.equal(60.3)
      expect(result.chapters[2].start).to.equal(120.3)
    })

    it('refuses to move the first chapter, which always starts at 0', () => {
      expect(shiftChapterStart(chapters(), 0, 5, 240).error).to.match(/first chapter/)
    })

    it('refuses a start at or before the previous chapter start', () => {
      expect(shiftChapterStart(chapters(), 2, 60, 240).error).to.match(/cannot start before "Two"/)
      expect(shiftChapterStart(chapters(), 2, 30, 240).error).to.match(/cannot start before/)
    })

    it('refuses a move that would push the last chapter past the end of the book', () => {
      expect(shiftChapterStart(chapters(), 1, 120, 240).error).to.match(/past the end of the book/)
    })

    it('uses the last chapter end as the book end when the duration is unknown', () => {
      expect(shiftChapterStart(chapters(), 1, 120).error).to.match(/past the end/)
      expect(shiftChapterStart(chapters(), 1, 70).chapters[3].end).to.equal(240)
    })

    it('rejects bad input', () => {
      expect(shiftChapterStart([], 1, 5).error).to.match(/no chapters/)
      expect(shiftChapterStart(chapters(), 9, 5).error).to.match(/Invalid chapter/)
      expect(shiftChapterStart(chapters(), 1.5, 5).error).to.match(/Invalid chapter/)
      expect(shiftChapterStart(chapters(), 1, -1).error).to.match(/Invalid start/)
      expect(shiftChapterStart(chapters(), 1, NaN).error).to.match(/Invalid start/)
      expect(shiftChapterStart(chapters(), 1, '70').error).to.match(/Invalid start/)
    })

    it('reports a zero delta when the start is unchanged', () => {
      const result = shiftChapterStart(chapters(), 1, 60, 240)
      expect(result.delta).to.equal(0)
      expect(result.chapters).to.deep.equal(chapters())
    })
  })
})
