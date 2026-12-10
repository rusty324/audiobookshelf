const { expect } = require('chai')
const { validateSyncMap } = require('../../../server/utils/syncMap')

const good = () => ({
  version: 1,
  generator: { tool: 'epub-audio-sync', version: '0.1.0', model: 'small', ignored: { nested: true } },
  ebook: { textSha256: 'AB'.repeat(32), sections: 2 },
  audio: {
    durationMs: 10000,
    files: [
      { name: 'a.mp3', offsetMs: 0, durationMs: 6000 },
      { name: 'b.mp3', offsetMs: 6000, durationMs: 4000 }
    ]
  },
  coverage: 0.9,
  sections: [
    {
      href: 'OEBPS/c1.xhtml',
      nsLength: 100,
      fragments: [
        [0, 40, 0, 2000],
        [40, 100, 2000, 5000]
      ]
    },
    { href: 'OEBPS/c2.xhtml', nsLength: 50, fragments: [[0, 50, 6000, 9000]] }
  ]
})
const opts = {
  entryNames: new Set(['OEBPS/c1.xhtml', 'OEBPS/c2.xhtml']),
  audioDurationMs: 10000,
  tracks: [
    { startOffsetMs: 0, durationMs: 6000 },
    { startOffsetMs: 6000, durationMs: 4000 }
  ]
}
const error = (doc, o = opts) => validateSyncMap(doc, o).error

describe('syncMap.validateSyncMap', () => {
  it('accepts a good map and keeps only known fields', () => {
    const doc = good()
    doc.extra = 'x'
    doc.sections[0].extra = 'x'
    const { doc: out, error: err } = validateSyncMap(doc, opts)
    expect(err).to.be.undefined
    expect(out.extra).to.be.undefined
    expect(out.sections[0].extra).to.be.undefined
    expect(out.generator).to.deep.equal({ tool: 'epub-audio-sync', version: '0.1.0', model: 'small' })
    expect(out.ebook.textSha256).to.equal('ab'.repeat(32))
    expect(out.sections).to.have.length(2)
  })

  it('accepts a section with no fragments, as long as the book has some', () => {
    const doc = good()
    doc.sections.push({ href: 'OEBPS/c2.xhtml', nsLength: 0, fragments: [] })
    doc.sections[2].href = 'OEBPS/c3.xhtml'
    expect(error(doc, { ...opts, entryNames: new Set([...opts.entryNames, 'OEBPS/c3.xhtml']) })).to.be.undefined
    const empty = good()
    empty.sections.forEach((s) => (s.fragments = []))
    expect(error(empty)).to.match(/no fragments/)
  })

  it('rejects the wrong version and non-objects', () => {
    expect(error(null)).to.match(/JSON object/)
    expect(error([])).to.match(/JSON object/)
    expect(error({ ...good(), version: 2 })).to.match(/version/)
  })

  it('rejects sections that are not files in the ebook', () => {
    const doc = good()
    doc.sections[1].href = 'OEBPS/nope.xhtml'
    expect(error(doc)).to.match(/not a file in this ebook/)
  })

  it('rejects duplicate hrefs', () => {
    const doc = good()
    doc.sections[1].href = doc.sections[0].href
    expect(error(doc, { ...opts, entryNames: null })).to.match(/twice/)
  })

  it('rejects positions outside the section, empty ranges and overlaps', () => {
    let doc = good()
    doc.sections[0].fragments[1][1] = 101
    expect(error(doc)).to.match(/outside 0-100/)
    doc = good()
    doc.sections[0].fragments[0] = [10, 10, 0, 100]
    expect(error(doc)).to.match(/outside/)
    doc = good()
    doc.sections[0].fragments[1] = [30, 100, 2000, 5000]
    expect(error(doc)).to.match(/overlap/)
  })

  it('rejects fragments that are not four integers', () => {
    const doc = good()
    doc.sections[0].fragments[0] = [0, 40, 0, 2000.5]
    expect(error(doc)).to.match(/four integers/)
    doc.sections[0].fragments[0] = [0, 40, 0]
    expect(error(doc)).to.match(/four integers/)
  })

  it('rejects times that go backwards or leave the audiobook', () => {
    let doc = good()
    doc.sections[1].fragments[0] = [0, 50, 4000, 9000]
    expect(error(doc)).to.match(/goes back/)
    doc = good()
    doc.sections[1].fragments[0] = [0, 50, 6000, 5999]
    expect(error(doc)).to.match(/outside the audiobook/)
    doc = good()
    doc.sections[1].fragments[0] = [0, 50, 6000, 12100]
    expect(error(doc)).to.match(/outside the audiobook/)
  })

  it('allows word times a little past the end of the audio', () => {
    const doc = good()
    doc.sections[1].fragments[0] = [0, 50, 6000, 11500]
    expect(error(doc)).to.be.undefined
  })

  it('rejects a map for audio of a different length', () => {
    expect(error(good(), { ...opts, audioDurationMs: 20000 })).to.match(/10000 ms but this audiobook is 20000/)
  })

  it('checks the audio files against the server tracks', () => {
    expect(error(good(), { ...opts, tracks: [opts.tracks[0]] })).to.match(/2 audio files but this audiobook has 1/)
    expect(error(good(), { ...opts, tracks: [opts.tracks[0], { startOffsetMs: 7500, durationMs: 2500 }] })).to.match(/starts at 6000 ms/)
    const noFiles = good()
    delete noFiles.audio.files
    expect(error(noFiles)).to.match(/multi-file/)
    expect(error(noFiles, { ...opts, tracks: [{ startOffsetMs: 0, durationMs: 10000 }] })).to.be.undefined
  })

  it('rejects a coverage outside 0 to 1', () => {
    expect(error({ ...good(), coverage: 1.2 })).to.match(/coverage/)
    expect(error({ ...good(), coverage: '0.9' })).to.match(/coverage/)
  })

  it('rejects maps with too many fragments', () => {
    const doc = good()
    doc.sections[0].fragments = Array.from({ length: 200001 }, () => [0, 1, 0, 1])
    expect(error(doc)).to.match(/more than 200000 fragments/)
  })
})
