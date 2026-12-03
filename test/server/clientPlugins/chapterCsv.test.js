const chai = require('chai')
const expect = chai.expect
const Path = require('path')

// A Vue client module (ES module syntax); mocha runs from the repository root
let csv
before(async () => {
  csv = await import(Path.resolve(process.cwd(), 'client/plugins/chapterCsv.js'))
})

describe('chapterCsv (Vue client)', () => {
  describe('times', () => {
    it('writes h:mm:ss.mmm', () => {
      expect(csv.formatCsvTime(0)).to.equal('0:00:00.000')
      expect(csv.formatCsvTime(3723.5)).to.equal('1:02:03.500')
      expect(csv.formatCsvTime(400000.25)).to.equal('111:06:40.250')
    })

    it('reads hours, minutes and seconds in the usual spellings', () => {
      expect(csv.parseCsvTime('1:02:03')).to.equal(3723)
      expect(csv.parseCsvTime('1:02:03.5')).to.equal(3723.5)
      expect(csv.parseCsvTime('01:02:03,250')).to.equal(3723.25)
      expect(csv.parseCsvTime('62:03')).to.equal(3723)
      expect(csv.parseCsvTime('3723')).to.equal(3723)
      expect(csv.parseCsvTime('3723.5')).to.equal(3723.5)
      expect(csv.parseCsvTime('111:06:40.250')).to.equal(400000.25)
    })

    it('refuses what is not a time', () => {
      for (const bad of ['', 'abc', '1:2:3:4', '1:75:00', '-5', '12:3x']) expect(csv.parseCsvTime(bad), bad).to.equal(null)
    })
  })

  describe('export', () => {
    it('writes a header, numbered rows, end times from the next chapter, and quotes where needed', () => {
      const text = csv.chaptersToCsv(
        [
          { start: 0, end: 90, title: 'Opening, with "credits"' },
          { start: 90, end: 3723.5, title: 'Chapter 1' }
        ],
        3723.5
      )
      expect(text.startsWith('\uFEFF')).to.equal(true)
      expect(text.slice(1).split('\r\n')).to.deep.equal(['#,Start,End,Title', '1,0:00:00.000,0:01:30.000,"Opening, with ""credits"""', '2,0:01:30.000,1:02:03.500,Chapter 1', ''])
    })

    it('makes a safe file name', () => {
      expect(csv.chaptersCsvFilename('Who: A "Story"/Part 1?')).to.equal('Who A Story Part 1 - chapters.csv')
    })
  })

  describe('import', () => {
    const duration = 4000

    it('reads its own export back exactly', () => {
      const chapters = [
        { start: 0, end: 90.25, title: 'Opening, with "credits"' },
        { start: 90.25, end: 1800, title: 'Chapitre un — été' },
        { start: 1800, end: duration, title: 'Line\nbreak' }
      ]
      expect(csv.chaptersFromCsv(csv.chaptersToCsv(chapters, duration), { duration })).to.deep.equal({ chapters })
    })

    it('reads a spreadsheet export: semicolons, decimal commas, no numbering, end column ignored', () => {
      const text = 'Title;Start;End\r\nPrologue;0;0:10:00\r\nChapter 1;0:10:00,5;0:20:00\r\nChapter 2;20:00;\r\n'
      expect(csv.chaptersFromCsv(text, { duration })).to.deep.equal({
        chapters: [
          { start: 0, end: 600.5, title: 'Prologue' },
          { start: 600.5, end: 1200, title: 'Chapter 1' },
          { start: 1200, end: duration, title: 'Chapter 2' }
        ]
      })
    })

    it('reads tab-separated text without a header, with or without a numbering column', () => {
      expect(csv.chaptersFromCsv('0:00\tIntro\n1:30\tPart One\n', { duration }).chapters.map((c) => [c.start, c.title])).to.deep.equal([
        [0, 'Intro'],
        [90, 'Part One']
      ])
      expect(csv.chaptersFromCsv('1,0:00:00,Intro\n2,0:01:30,Part One\n', { duration }).chapters.map((c) => [c.start, c.title])).to.deep.equal([
        [0, 'Intro'],
        [90, 'Part One']
      ])
    })

    it('takes a "Chapter" header column as the title unless it only holds numbers', () => {
      expect(csv.chaptersFromCsv('Chapter,Time\nIntro,0\nOne,60\n', { duration }).chapters.map((c) => c.title)).to.deep.equal(['Intro', 'One'])
      expect(csv.chaptersFromCsv('Chapter,Time,Name\n1,0,Intro\n2,60,One\n', { duration }).chapters.map((c) => c.title)).to.deep.equal(['Intro', 'One'])
    })

    it('names the lines with unreadable start times, counting the header', () => {
      const result = csv.chaptersFromCsv('Start,Title\n0,A\nsoon,B\n1:00,C\nlater,D\n', { duration })
      expect(result.error).to.equal('Unreadable start time on line 3, 5. Use h:mm:ss, mm:ss or seconds.')
    })

    it('explains files it cannot use', () => {
      expect(csv.chaptersFromCsv('', { duration }).error).to.match(/empty/)
      expect(csv.chaptersFromCsv('Title,Author\nA,B\n', { duration }).error).to.match(/No start time column/)
      expect(csv.chaptersFromCsv('Start,Title\n', { duration }).error).to.match(/no chapters/)
    })
  })
})
