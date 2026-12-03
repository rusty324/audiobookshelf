const chai = require('chai')
const expect = chai.expect

const { describeSplit, zipName, buildReadme, formatSize } = require('../../../server/utils/splitReadme')

describe('splitReadme', () => {
  it('describes each way of splitting in words', () => {
    expect(describeSplit({ mode: 'chapters' })).to.equal('one file per chapter')
    expect(describeSplit({ mode: 'chapters', groupByStory: true })).to.equal('one file per chapter, grouped by story')
    expect(describeSplit({ mode: 'stories' })).to.equal('one file per story')
    expect(describeSplit({ mode: 'duration', value: 80 * 60, snapToChapters: true })).to.equal('up to 80 min per file, ending on chapters')
    expect(describeSplit({ mode: 'duration', value: 2 * 3600 })).to.equal('up to 2 h per file')
    expect(describeSplit({ mode: 'duration', value: 60 * 60 })).to.equal('up to 1 h per file')
    expect(describeSplit({ mode: 'duration', value: 150 * 60 })).to.equal('up to 2 h 30 min per file')
    expect(describeSplit({ mode: 'size', value: 700 * 1024 * 1024, snapToChapters: true })).to.equal('up to 700 MB per file, ending on chapters')
    expect(describeSplit({ mode: 'count', value: 4 })).to.equal('even lengths')
  })

  it('names the zip after the book, how it was split, the file count and the date', () => {
    const createdAt = new Date(2026, 11, 3, 14, 30).getTime()
    expect(zipName('Rivers of London', { mode: 'duration', value: 4800, snapToChapters: true }, 10, createdAt)).to.equal('Rivers of London - up to 80 min per file, ending on chapters (10 files, 2026-12-03).zip')
  })

  it('formats sizes in powers of 1024', () => {
    expect(formatSize(1536)).to.equal('1.5 KB')
    expect(formatSize(700 * 1024 * 1024)).to.equal('700 MB')
  })

  it('lists every file with its place in the book, length, size, story and chapters', () => {
    const readme = buildReadme({
      id: 'abc',
      title: 'Tales',
      author: 'Someone',
      sourceFilename: 'Tales.m4b',
      sourceDuration: 3725,
      sourceSize: 50 * 1024 * 1024,
      options: { mode: 'stories', mergeMatter: true, mergeShortChapters: false },
      createdAt: Date.UTC(2026, 11, 3, 14, 30),
      files: [
        {
          zipName: '01 - First.m4b',
          duration: 1800,
          size: 25 * 1024 * 1024,
          part: {
            start: 0,
            end: 1800,
            story: { index: 1, title: 'First' },
            chapters: [
              { start: 0, end: 30, title: 'Credits' },
              { start: 30, end: 1800, title: 'First' }
            ]
          }
        },
        { zipName: '02 - Second.m4b', duration: 1925, size: 25 * 1024 * 1024, part: { start: 1800, end: 3725, story: { index: 2, title: 'Second' }, chapters: [{ start: 0, end: 1925, title: 'Second' }] } }
      ]
    })
    const lines = readme.split('\r\n')
    expect(lines.slice(0, 2)).to.deep.equal(['Tales', 'by Someone'])
    expect(readme).to.include('Split from:  Tales.m4b (1:02:05, 50 MB)')
    expect(readme).to.include('How:         one file per story')
    expect(readme).to.include('front and end matter with the first and last story: on')
    expect(readme).to.include('chapters under 30 seconds with the next one: off')
    expect(readme).to.include('Files:       2, 1:02:05 in total')
    expect(readme).to.include('2026-12-03 14:30 UTC by Audiobookshelf (split abc)')
    expect(lines.find((l) => l.startsWith('2   02 - Second.m4b'))).to.match(/0:30:00\s+0:32:05\s+25 MB/)
    expect(readme).to.include('Story: First')
    expect(readme).to.include('   0:00:30  First  (0:29:30)')
  })
})
