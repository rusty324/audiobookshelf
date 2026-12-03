const chai = require('chai')
const expect = chai.expect

const { planSplit, MAX_PARTS } = require('../../../server/utils/splitPlanner')

// A 10-hour book with chapters of uneven length (in minutes): 50, 70, 40, 90, 30, 60, 80, 45, 35
const chapterMinutes = [50, 70, 40, 90, 30, 60, 80, 45, 35]
const chapters = () => {
  let t = 0
  return chapterMinutes.map((m, i) => {
    const c = { id: i, start: t * 60, end: (t + m) * 60, title: `Chapter ${i + 1}` }
    t += m
    return c
  })
}
const duration = 500 * 60 // sum of chapterMinutes
const fileSize = 300 * 1000 * 1000 // 300 MB, 10 kB/s
const starts = (plan) => plan.parts.map((p) => p.start / 60)

describe('splitPlanner', () => {
  describe('count mode', () => {
    it('cuts into equal parts', () => {
      const plan = planSplit({ duration, fileSize, chapters: chapters(), mode: 'count', value: 4 })
      expect(plan.parts.map((p) => p.duration / 60)).to.deep.equal([125, 125, 125, 125])
    })

    it('with snapping, ends each part on the chapter before the equal cut', () => {
      const plan = planSplit({ duration, fileSize, chapters: chapters(), mode: 'count', value: 4, snapToChapters: true })
      // Equal cuts at 125, 250, 375 min; chapter starts 0,50,120,160,250,280,340,420,465
      expect(starts(plan)).to.deep.equal([0, 120, 250, 340])
    })

    it('rejects a count below 2 or above the maximum', () => {
      expect(planSplit({ duration, fileSize, mode: 'count', value: 1 }).error).to.match(/at least 2/)
      expect(planSplit({ duration, fileSize, mode: 'count', value: 2.5 }).error).to.match(/whole number/)
      expect(planSplit({ duration, fileSize, mode: 'count', value: MAX_PARTS + 1 }).error).to.match(/at most/)
    })
  })

  describe('duration mode', () => {
    it('without snapping, makes equal parts under the limit instead of full parts and a stub', () => {
      // 500 min at max 80: 7 parts of 71.4 min, not 6 of 80 and one of 20
      const plan = planSplit({ duration, fileSize, chapters: chapters(), mode: 'duration', value: 80 * 60 })
      expect(plan.parts).to.have.length(7)
      for (const p of plan.parts) expect(p.duration).to.be.at.most(80 * 60)
    })

    it('with snapping, ends each part on the last chapter that fits', () => {
      const plan = planSplit({ duration, fileSize, chapters: chapters(), mode: 'duration', value: 120 * 60, snapToChapters: true })
      expect(starts(plan)).to.deep.equal([0, 120, 160, 280, 340, 420])
      for (const p of plan.parts) expect(p.duration).to.be.at.most(120 * 60)
    })

    it('with snapping, cuts inside a chapter that is longer than the limit', () => {
      // Chapter 4 runs 160-250 min, longer than 80
      const plan = planSplit({ duration, fileSize, chapters: chapters(), mode: 'duration', value: 80 * 60, snapToChapters: true })
      expect(starts(plan).slice(0, 4)).to.deep.equal([0, 50, 120, 160])
      expect(starts(plan)[4]).to.equal(240) // 160 + 80, mid-chapter
      for (const p of plan.parts) expect(p.duration).to.be.at.most(80 * 60)
    })

    it('rejects a limit the book is already under', () => {
      expect(planSplit({ duration, fileSize, mode: 'duration', value: duration }).error).to.match(/already shorter/)
    })
  })

  describe('size mode', () => {
    it('keeps every part under the size limit, with the cover counted in every part', () => {
      const overheadBytes = 500 * 1000
      const maxBytes = 70 * 1000 * 1000
      const plan = planSplit({ duration, fileSize, chapters: chapters(), mode: 'size', value: maxBytes, overheadBytes })
      expect(plan.parts.length).to.equal(5)
      for (const p of plan.parts) expect(p.estimatedSize).to.be.below(maxBytes)
    })

    it('with snapping, ends parts on chapters and stays under the limit', () => {
      const maxBytes = 72 * 1000 * 1000 // 2 hours at 10 kB/s, less the safety margin
      const plan = planSplit({ duration, fileSize, chapters: chapters(), mode: 'size', value: maxBytes, snapToChapters: true })
      for (const p of plan.parts) expect(p.estimatedSize).to.be.below(maxBytes)
      // 72 MB less the 2% margin is 117.6 min at 10 kB/s, so each part ends on the last chapter start within that
      expect(starts(plan)).to.deep.equal([0, 50, 160, 250, 340, 420])
    })

    it('rejects a limit the file is already under', () => {
      expect(planSplit({ duration, fileSize, mode: 'size', value: fileSize }).error).to.match(/already smaller/)
    })
  })

  describe('chapters mode', () => {
    it('makes one part per chapter with that chapter inside it', () => {
      const plan = planSplit({ duration, fileSize, chapters: chapters(), mode: 'chapters' })
      expect(plan.parts).to.have.length(9)
      expect(plan.parts[3]).to.include({ start: 160 * 60, end: 250 * 60 })
      expect(plan.parts[3].chapters).to.deep.equal([{ start: 0, end: 90 * 60, title: 'Chapter 4' }])
    })

    it('needs more than one chapter', () => {
      expect(planSplit({ duration, fileSize, chapters: [{ start: 0, end: duration, title: 'All' }], mode: 'chapters' }).error).to.match(/only one chapter/)
    })
  })

  describe('chapters inside each part', () => {
    it('rebases chapters to the part and clips the ones cut in half', () => {
      const plan = planSplit({ duration, fileSize, chapters: chapters(), mode: 'count', value: 4 })
      // Part 2 runs 125-250 min: the end of chapter 3 (120-160) and all of chapter 4 (160-250)
      expect(plan.parts[1].chapters).to.deep.equal([
        { start: 0, end: 35 * 60, title: 'Chapter 3' },
        { start: 35 * 60, end: 125 * 60, title: 'Chapter 4' }
      ])
    })

    it('names the chapter after the part when the book has none', () => {
      const plan = planSplit({ duration, fileSize, mode: 'count', value: 2 })
      expect(plan.parts[1].chapters).to.deep.equal([{ start: 0, end: 250 * 60, title: 'Part 2' }])
    })

    it('covers the whole book without gaps or overlaps', () => {
      for (const options of [{ mode: 'count', value: 7, snapToChapters: true }, { mode: 'duration', value: 33 * 60 }, { mode: 'size', value: 41 * 1000 * 1000, snapToChapters: true }, { mode: 'chapters' }]) {
        const { parts } = planSplit({ duration, fileSize, chapters: chapters(), ...options })
        expect(parts[0].start).to.equal(0)
        expect(parts.at(-1).end).to.equal(duration)
        for (let i = 1; i < parts.length; i++) expect(parts[i].start).to.equal(parts[i - 1].end)
      }
    })
  })

  it('rejects an unknown mode and a book without a duration', () => {
    expect(planSplit({ duration, fileSize, mode: 'pages', value: 3 }).error).to.match(/Unknown split mode/)
    expect(planSplit({ duration: 0, fileSize, mode: 'count', value: 3 }).error).to.match(/no duration/)
  })
})

describe('splitPlanner chapters mode merging', () => {
  // [title, seconds]
  const book = (spec) => {
    let t = 0
    const chapters = spec.map(([title, seconds], i) => {
      const c = { id: i, start: t, end: t + seconds, title }
      t += seconds
      return c
    })
    return { chapters, duration: t, fileSize: t * 10000 }
  }
  const files = (plan) => plan.parts.map((p) => p.chapters.map((c) => c.title).join(' + '))

  const typical = () =>
    book([
      ['Opening Credits', 25],
      ['Dedication', 15],
      ['Prologue', 900],
      ['Part One', 4],
      ['Chapter 1', 1800],
      ['Chapter 2', 1500],
      ['Part Two', 6],
      ['Chapter 3', 2000],
      ['Epilogue', 700],
      ['Acknowledgments', 120],
      ['About the Author', 60],
      ['Closing Credits', 40]
    ])

  it('by default keeps front matter with the prologue, end matter with the epilogue, and part headings with the next chapter', () => {
    const plan = planSplit({ ...typical(), mode: 'chapters' })
    expect(files(plan)).to.deep.equal(['Opening Credits + Dedication + Prologue', 'Part One + Chapter 1', 'Chapter 2', 'Part Two + Chapter 3', 'Epilogue + Acknowledgments + About the Author + Closing Credits'])
  })

  it('names each file after its longest chapter', () => {
    const plan = planSplit({ ...typical(), mode: 'chapters' })
    expect(plan.parts.map((p) => p.title)).to.deep.equal(['Prologue', 'Chapter 1', 'Chapter 2', 'Chapter 3', 'Epilogue'])
  })

  it('makes one file per chapter with both toggles off', () => {
    const plan = planSplit({ ...typical(), mode: 'chapters', mergeMatter: false, mergeShortChapters: false })
    expect(plan.parts).to.have.length(12)
  })

  it('can merge only the short chapters, or only the matter', () => {
    expect(files(planSplit({ ...typical(), mode: 'chapters', mergeMatter: false }))[0]).to.equal('Opening Credits + Dedication + Prologue') // both under 30 s
    expect(files(planSplit({ ...typical(), mode: 'chapters', mergeShortChapters: false }))).to.include.members(['Part One', 'Part Two'])
  })

  it('keeps long matter as its own file, and the short matter after it goes with it', () => {
    const plan = planSplit({
      ...book([
        ['Introduction', 1500],
        ['Chapter 1', 1800],
        ['Chapter 2', 1800],
        ['Afterword', 1200],
        ['Appendix', 300],
        ['End Credits', 30]
      ]),
      mode: 'chapters'
    })
    expect(files(plan)).to.deep.equal(['Introduction', 'Chapter 1', 'Chapter 2', 'Afterword + Appendix + End Credits'])
  })

  it('does not treat chapters in the middle of the book as matter', () => {
    const plan = planSplit({
      ...book([
        ['Chapter 1', 1800],
        ['Credits', 60],
        ['Chapter 2', 1800]
      ]),
      mode: 'chapters'
    })
    expect(files(plan)).to.deep.equal(['Chapter 1', 'Credits', 'Chapter 2'])
  })

  it('leaves a book that is all matter alone, and merges a short last chapter backwards', () => {
    // Nothing but front matter: there is no real chapter to attach it to
    expect(
      files(
        planSplit({
          ...book([
            ['Dedication', 60],
            ['Foreword', 600]
          ]),
          mode: 'chapters'
        })
      )
    ).to.deep.equal(['Dedication', 'Foreword'])
    // Credits after the only real content join it, which leaves nothing to split
    expect(
      planSplit({
        ...book([
          ['Introduction', 600],
          ['Credits', 60]
        ]),
        mode: 'chapters'
      }).error
    ).to.match(/would not split/)
    expect(
      files(
        planSplit({
          ...book([
            ['Chapter 1', 600],
            ['Chapter 2', 600],
            ['The End', 5]
          ]),
          mode: 'chapters',
          mergeMatter: false
        })
      )
    ).to.deep.equal(['Chapter 1', 'Chapter 2 + The End'])
  })
})

describe('splitPlanner anthology stories', () => {
  // Opening credits, an editor's introduction, three stories of two chapters each with a short introduction
  // before the second, an afterword, and closing credits
  const spec = [
    ['Opening Credits', 30],
    ["Editor's Introduction", 300],
    ['The First Story: Part 1', 900],
    ['The First Story: Part 2', 800],
    ['Introduction to The Second Story', 60],
    ['The Second Story: Part 1', 1000],
    ['The Second Story: Part 2', 700],
    ['The Third Story: Part 1', 1200],
    ['The Third Story: Part 2', 600],
    ['Afterword', 240],
    ['Closing Credits', 25]
  ]
  const at = (index) => spec.slice(0, index).reduce((t, [, s]) => t + s, 0)
  const chapters = spec.map(([title, seconds], i) => ({ id: i, start: at(i), end: at(i) + seconds, title }))
  const duration = at(spec.length)
  const stories = [
    { title: 'The First Story', start: at(2), end: at(4) },
    { title: 'The Second Story', start: at(5), end: at(7) },
    { title: 'The Third Story', start: at(7), end: at(9) }
  ]
  const base = { duration, fileSize: duration * 10000, chapters, stories }
  const files = (plan) => plan.parts.map((p) => p.chapters.map((c) => c.title).join(' + '))

  it('makes one file per story, keeping matter with the stories next to it', () => {
    const plan = planSplit({ ...base, mode: 'stories' })
    expect(files(plan)).to.deep.equal(["Opening Credits + Editor's Introduction + The First Story: Part 1 + The First Story: Part 2", 'Introduction to The Second Story + The Second Story: Part 1 + The Second Story: Part 2', 'The Third Story: Part 1 + The Third Story: Part 2 + Afterword + Closing Credits'])
    expect(plan.parts.map((p) => p.title)).to.deep.equal(['The First Story', 'The Second Story', 'The Third Story'])
  })

  it('without merging, gives the audio outside stories files of its own', () => {
    const plan = planSplit({ ...base, mode: 'stories', mergeMatter: false, mergeShortChapters: false })
    expect(plan.parts.map((p) => p.title)).to.deep.equal(['Opening Credits', "Editor's Introduction", 'The First Story', 'Introduction to The Second Story', 'The Second Story', 'The Third Story', 'Afterword', 'Closing Credits'])
  })

  it('needs stories', () => {
    expect(planSplit({ ...base, stories: [], mode: 'stories' }).error).to.match(/no anthology stories/)
  })

  it('one file per chapter grouped by story: never puts two stories in one file, and says which story each file is in', () => {
    // A 5-second chapter at the end of the first story would otherwise join the next story's first chapter
    const shortEnd = spec.map((c) => [...c])
    shortEnd[3] = ['The First Story: Coda', 5]
    const at2 = (index) => shortEnd.slice(0, index).reduce((t, [, s]) => t + s, 0)
    const chapters2 = shortEnd.map(([title, seconds], i) => ({ id: i, start: at2(i), end: at2(i) + seconds, title }))
    const stories2 = [
      { title: 'The First Story', start: at2(2), end: at2(4) },
      { title: 'The Second Story', start: at2(5), end: at2(7) }
    ]
    const plan = planSplit({ duration: at2(shortEnd.length), fileSize: 1e8, chapters: chapters2, stories: stories2, mode: 'chapters', groupByStory: true })
    for (const part of plan.parts) {
      const touched = stories2.filter((s) => Math.min(s.end, part.end) - Math.max(s.start, part.start) > 0)
      expect(touched.length, part.title).to.be.at.most(1)
    }
    // The 5-second coda would join the next chapter, which is in the next story: it stays with its own story instead
    expect(plan.parts.find((p) => p.title === 'The First Story: Coda').story).to.deep.equal({ index: 1, title: 'The First Story' })
    expect(plan.parts.find((p) => p.title === 'The Second Story: Part 1').story).to.deep.equal({ index: 2, title: 'The Second Story' })
  })

  it('one file per chapter without grouping still reports the story of each file', () => {
    const plan = planSplit({ ...base, mode: 'chapters' })
    expect(plan.parts.find((p) => p.title === 'The Third Story: Part 2').story).to.deep.equal({ index: 3, title: 'The Third Story' })
    // The credits and the editor's introduction join the first story's first chapter, so that file is in the first story
    expect(plan.parts[0].chapters.map((c) => c.title)).to.deep.equal(['Opening Credits', "Editor's Introduction", 'The First Story: Part 1'])
    expect(plan.parts[0].story).to.deep.equal({ index: 1, title: 'The First Story' })
  })

  it('one file per chapter grouped by story: matter before a story joins that story, like one file per story', () => {
    const plan = planSplit({ ...base, mode: 'chapters', groupByStory: true })
    expect(files(plan)).to.deep.equal(["Opening Credits + Editor's Introduction + The First Story: Part 1", 'The First Story: Part 2', 'Introduction to The Second Story + The Second Story: Part 1', 'The Second Story: Part 2', 'The Third Story: Part 1', 'The Third Story: Part 2 + Afterword + Closing Credits'])
    expect(plan.parts.map((p) => p.story.index)).to.deep.equal([1, 1, 2, 2, 3, 3])
  })
})
