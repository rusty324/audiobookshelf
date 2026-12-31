const { expect } = require('chai')
const Path = require('path')
const os = require('os')
const fs = require('fs')

const { getM4bBookName, buildM4bFilename, getAvailableFilepath } = require('../../../server/utils/m4bFilename')

describe('m4bFilename', () => {
  describe('getM4bBookName', () => {
    const book = { path: '/audiobooks/Brandon Sanderson/Mistborn/Book 01 - The Final Empire', isFile: false, title: 'Mistborn: The Final Empire', authorNames: ['Brandon Sanderson'] }

    it("uses the name of the book's folder", () => {
      expect(getM4bBookName(book)).to.equal('Book 01 - The Final Empire')
      expect(buildM4bFilename(getM4bBookName(book), book.authorNames)).to.equal('Book 01 - The Final Empire_Brandon Sanderson.m4b')
    })

    it('uses the title for a loose file in the library folder', () => {
      expect(getM4bBookName({ ...book, path: '/audiobooks/final empire.mp3', isFile: true })).to.equal(book.title)
    })

    it("uses the title when the folder is the author's", () => {
      expect(getM4bBookName({ ...book, path: '/audiobooks/brandon sanderson' })).to.equal(book.title)
      expect(getM4bBookName({ ...book, path: '/audiobooks/Terry Pratchett, Neil Gaiman', authorNames: ['Terry Pratchett', 'Neil Gaiman'] })).to.equal(book.title)
    })

    it('uses the folder name when the book has no authors', () => {
      expect(getM4bBookName({ path: '/audiobooks/Beowulf (Heaney)', isFile: false, title: 'Beowulf' })).to.equal('Beowulf (Heaney)')
    })
  })

  describe('buildM4bFilename', () => {
    it('joins the title and the first two authors', () => {
      expect(buildM4bFilename('Good Omens', ['Terry Pratchett', 'Neil Gaiman', 'Third Author'])).to.equal('Good Omens_Terry Pratchett_Neil Gaiman.m4b')
    })

    it('leaves out missing authors', () => {
      expect(buildM4bFilename('All Systems Red', ['Martha Wells'])).to.equal('All Systems Red_Martha Wells.m4b')
      expect(buildM4bFilename('Beowulf', [])).to.equal('Beowulf.m4b')
      expect(buildM4bFilename('Beowulf')).to.equal('Beowulf.m4b')
    })

    it('removes characters that are not allowed in filenames', () => {
      expect(buildM4bFilename('Who? What/Where: "Now"', ['A\\B', 'C|D'])).to.equal('Who WhatWhere - Now_AB_CD.m4b')
    })

    it('does not start with a dot, which the scanner would ignore', () => {
      expect(buildM4bFilename('...And Justice', ['J. R. R. Tolkien'])).to.equal('And Justice_J. R. R. Tolkien.m4b')
    })

    it('uses the fallback when the title is empty after cleaning', () => {
      expect(buildM4bFilename('???', ['Someone'], 'Folder')).to.equal('Folder_Someone.m4b')
      expect(buildM4bFilename(null, [], '')).to.equal('Audiobook.m4b')
    })

    it('crops a long title and keeps the authors', () => {
      const name = buildM4bFilename('word '.repeat(60), ['Terry Pratchett', 'Neil Gaiman'])
      expect(name.length).to.be.at.most(100)
      expect(name).to.match(/word_Terry Pratchett_Neil Gaiman\.m4b$|wor?d?_Terry Pratchett_Neil Gaiman\.m4b$/)
    })

    it('crops the authors when they alone are too long, keeping part of the title', () => {
      const name = buildM4bFilename('t'.repeat(80), ['a'.repeat(90), 'b'.repeat(90)])
      expect(name).to.equal('t'.repeat(40) + '_' + 'a'.repeat(55) + '.m4b')
    })

    it('stays under the filesystem byte limit for multi-byte titles', () => {
      const name = buildM4bFilename('本'.repeat(200), ['村上春樹'])
      expect(Buffer.byteLength(name)).to.be.at.most(230)
      expect(name.endsWith('_村上春樹.m4b')).to.equal(true)
      expect(name).to.not.include('\ufffd')
    })
  })

  describe('getAvailableFilepath', () => {
    let dir
    beforeEach(() => {
      dir = fs.mkdtempSync(Path.join(os.tmpdir(), 'm4bname-'))
    })
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

    it('uses the name when it is free', async () => {
      expect(await getAvailableFilepath(dir, 'Book.m4b', Path.join(dir, '01.mp3'))).to.equal(Path.join(dir, 'Book.m4b'))
    })

    it('replaces the track being encoded', async () => {
      fs.writeFileSync(Path.join(dir, 'Book.m4b'), '')
      expect(await getAvailableFilepath(dir, 'Book.m4b', Path.join(dir, 'Book.m4b'))).to.equal(Path.join(dir, 'Book.m4b'))
    })

    it('numbers the name when unrelated files have it', async () => {
      fs.writeFileSync(Path.join(dir, 'Book.m4b'), '')
      fs.writeFileSync(Path.join(dir, 'Book (2).m4b'), '')
      expect(await getAvailableFilepath(dir, 'Book.m4b', Path.join(dir, '01.mp3'))).to.equal(Path.join(dir, 'Book (3).m4b'))
    })
  })
})
