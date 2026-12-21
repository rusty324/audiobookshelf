const chai = require('chai')
const expect = chai.expect
const Path = require('path')

// Scripts are not compiled into dist-server; mocha runs from the repository root
const { describeCommit, parseLog, forkOnly, parseArgs, FIELD, RECORD } = require(Path.resolve(process.cwd(), 'scripts/generate-fork-history.js'))

const commit = (subject, body = '') => ({ hash: 'a'.repeat(40), date: '2026-12-20T10:00:00-07:00', subject, body })

describe('generate-fork-history script', () => {
  it('lists a pull request merge under its PR title', () => {
    const entry = describeCommit(commit('Merge pull request #71 from rusty324/claude/project-thread-9l7ppm', '\nBox sets, and author/narrator per story\n\nMore text'))
    expect(entry).to.include({ kind: 'pr', pr: 71, title: 'Box sets, and author/narrator per story', from: 'rusty324' })
  })

  it('falls back to the subject when a PR merge has no body', () => {
    const entry = describeCommit(commit('Merge pull request #5 from rusty324/fix'))
    expect(entry.title).to.equal('Merge pull request #5 from rusty324/fix')
  })

  it('marks GitHub "Sync fork" merges as syncs', () => {
    expect(describeCommit(commit("Merge branch 'advplyr:master' into master")).kind).to.equal('sync')
    expect(describeCommit(commit("Merge branch 'audiobookshelf:master' into master")).kind).to.equal('sync')
    expect(describeCommit(commit("Merge branch 'feature' into master")).kind).to.equal('commit')
  })

  it('lists a direct commit under its subject', () => {
    expect(describeCommit(commit('Fix a typo'))).to.deep.equal({ hash: 'a'.repeat(40), date: '2026-12-20T10:00:00-07:00', title: 'Fix a typo', kind: 'commit', pr: null })
  })

  it('parses git log output with multi-line bodies', () => {
    const log = [`h1${FIELD}2026-12-20T10:00:00Z${FIELD}Merge pull request #2 from me/b${FIELD}Second\n\ndetails\n${RECORD}`, `\nh2${FIELD}2026-12-19T10:00:00Z${FIELD}First commit${FIELD}${RECORD}\n`].join('')
    const entries = parseLog(log)
    expect(entries.map((e) => [e.hash, e.title, e.kind])).to.deep.equal([
      ['h1', 'Second', 'pr'],
      ['h2', 'First commit', 'commit']
    ])
  })

  it('stops at the first pull request merged from another owner', () => {
    const entries = [describeCommit(commit('Merge pull request #6 from rusty324/a', 'Mine')), describeCommit(commit("Merge branch 'advplyr:master' into master")), describeCommit(commit('Direct fix')), describeCommit(commit('Merge pull request #297 from someone/b', 'Upstream')), describeCommit(commit('Older upstream commit'))]
    const kept = forkOnly(entries, 'Rusty324')
    expect(kept.map((e) => e.title)).to.deep.equal(['Mine', "Merge branch 'advplyr:master' into master", 'Direct fix'])
    expect(kept[0]).to.not.have.property('from')
  })

  it('reads --repo specs', () => {
    const opts = parseArgs(['--out', 'x.json', '--repo', 'server|rusty324/audiobookshelf|server|refs/upstream/master', '--repo', 'client|rusty324/c|client-react'])
    expect(opts.repos).to.deep.equal([
      { id: 'server', repo: 'rusty324/audiobookshelf', path: 'server', upstream: 'refs/upstream/master' },
      { id: 'client', repo: 'rusty324/c', path: 'client-react', upstream: '' }
    ])
    expect(() => parseArgs(['--repo', 'server|x'])).to.throw()
  })
})
