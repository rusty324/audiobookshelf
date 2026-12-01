const chai = require('chai')
const expect = chai.expect
const Path = require('path')

// Scripts are not compiled into dist-server; mocha runs from the repository root
const { findProblems, isForeignSubfolder } = require(Path.resolve(process.cwd(), 'scripts/check-nested-books.js'))

const track = (relPath) => ({ metadata: { relPath } })
const file = (relPath) => ({ metadata: { relPath } })
const book = (id, path, audio, extra = {}) => ({ id, title: id, libraryName: 'Books', path, isFile: false, isMissing: false, audioFiles: audio.map(track), libraryFiles: audio.map(file), ...extra })

describe('check-nested-books script', () => {
  it('treats CD and Disc folders as part of the book', () => {
    expect(isForeignSubfolder('')).to.equal(false)
    expect(isForeignSubfolder('CD1')).to.equal(false)
    expect(isForeignSubfolder('Disc 02')).to.equal(false)
    expect(isForeignSubfolder('disk3')).to.equal(false)
    expect(isForeignSubfolder('The Hobbit')).to.equal(true)
    expect(isForeignSubfolder('Series/CD1')).to.equal(true)
  })

  it('passes a library where every book has its own folder, including disc folders', () => {
    const items = [book('Eragon', '/a/Paolini/Eragon', ['Eragon.m4b']), book('Discs', '/a/Other/Discs', ['CD1/a.mp3', 'CD2/b.mp3'])]
    expect(findProblems(items)).to.deep.equal([])
  })

  it('flags an author folder that took over the books below it, like the Tolkien folder', () => {
    const tolkien = book('Fellowship', '/a/Tolkien', ['LOTR/Book 1/one.m4b', 'The Hobbit/hobbit.m4b'], {
      isMissing: true,
      libraryFiles: ['LOTR/Book 1/one.m4b', 'The Hobbit/hobbit.m4b', 'metadata.json', 'cover.jpg', 'LOTR/Book 1/metadata.json'].map(file)
    })
    const hobbit = book('The Hobbit', '/a/Tolkien/The Hobbit', ['hobbit.m4b'])
    const [result, ...rest] = findProblems([tolkien, hobbit])
    expect(rest).to.deep.equal([])
    expect(result.id).to.equal('Fellowship')
    expect(result.ownAudio).to.equal(false)
    expect(result.subfoldersWithAudio).to.deep.equal([
      { folder: 'LOTR/Book 1', tracks: 1, alsoItsOwnBook: null },
      { folder: 'The Hobbit', tracks: 1, alsoItsOwnBook: 'The Hobbit' }
    ])
    expect(result.nestedBooks.map((b) => b.title)).to.deep.equal(['The Hobbit'])
    expect(result.strayFiles).to.deep.equal(['metadata.json', 'cover.jpg'])
    expect(result.advice).to.match(/^Leftover item/)
  })

  it('flags a book with its own audio and another book below it, without calling its own files stray', () => {
    const parent = book('Parent', '/a/Author/Parent', ['parent.mp3', 'Extra/x.mp3'], { libraryFiles: ['parent.mp3', 'Extra/x.mp3', 'cover.jpg'].map(file) })
    const [result] = findProblems([parent])
    expect(result.ownAudio).to.equal(true)
    expect(result.strayFiles).to.deep.equal([])
    expect(result.advice).to.match(/own audio AND other folders/)
  })

  it('counts single-file books inside another book folder', () => {
    const parent = book('Series', '/a/Author/Series', [])
    const single = { ...book('Single', '/a/Author/Series/Single.m4b', ['Single.m4b']), isFile: true }
    const [result] = findProblems([parent, single])
    expect(result.nestedBooks.map((b) => b.title)).to.deep.equal(['Single'])
  })

  it('does not confuse folders that only share a name prefix', () => {
    expect(findProblems([book('A', '/a/Author/Book', ['a.mp3']), book('B', '/a/Author/Book 2', ['b.mp3'])])).to.deep.equal([])
  })
})
