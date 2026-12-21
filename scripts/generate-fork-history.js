#!/usr/bin/env node
/**
 * Writes the fork's commit history as JSON, for the "Fork history" tab of the React client's
 * changelog. The fork-images workflow runs it at image build time and ships the file in the image,
 * so the tab shows exactly what the running build contains and needs no network at runtime.
 *
 * One entry per change merged to master: the first-parent history of each repository, minus
 * everything upstream already has (see forkOnly). A pull request merge is listed under its PR title, an upstream
 * sync merge as a sync, and anything committed straight to master under its own subject.
 *
 * Usage:
 *   node scripts/generate-fork-history.js --out <file> \
 *     --repo "server|rusty324/audiobookshelf|<path>|<upstream ref>" \
 *     --repo "client|rusty324/audiobookshelf-client-react|<path>|<upstream ref>"
 *
 * The upstream ref (for example refs/upstream/master, fetched beforehand) may be left empty; then
 * the walk ends at the first pull request merged from someone else's branch, or at --limit.
 *
 * Options:
 *   --limit <n>   Most entries per repository (default 500)
 */
const { execFileSync } = require('child_process')
const fs = require('fs')
const Path = require('path')

const FIELD = '\x1f'
const RECORD = '\x1e'

/**
 * @param {{ hash: string, date: string, subject: string, body: string }} commit
 * @returns {{ hash: string, date: string, title: string, kind: 'pr' | 'sync' | 'commit', pr: number | null, from?: string }}
 */
function describeCommit({ hash, date, subject, body }) {
  const prMatch = subject.match(/^Merge pull request #(\d+) from ([^/\s]+)\//)
  if (prMatch) {
    const title =
      body
        .split('\n')
        .find((line) => line.trim())
        ?.trim() || subject
    return { hash, date, title, kind: 'pr', pr: Number(prMatch[1]), from: prMatch[2] }
  }
  // GitHub "Sync fork" merges: "Merge branch 'advplyr:master' into master"
  if (/^Merge (remote-tracking )?branch '[^']+[:/]master' into master$/.test(subject)) {
    return { hash, date, title: subject, kind: 'sync', pr: null }
  }
  return { hash, date, title: subject, kind: 'commit', pr: null }
}

/**
 * @param {string} output git log output with FIELD/RECORD separators
 */
function parseLog(output) {
  return output
    .split(RECORD)
    .map((record) => record.replace(/^\n/, ''))
    .filter((record) => record.trim())
    .map((record) => {
      const [hash, date, subject, body = ''] = record.split(FIELD)
      return describeCommit({ hash, date, subject, body: body.trim() })
    })
}

/**
 * Cut the list at the first pull request merged from another owner's branch: that is upstream's own
 * history. Normally `--not <upstream ref>` already stops the walk there, but upstream can rewrite
 * history (the React client did in 2026-10), and then its old commits are on no upstream ref.
 *
 * @param {ReturnType<typeof describeCommit>[]} commits newest first
 * @param {string} owner the fork's GitHub owner
 */
function forkOnly(commits, owner) {
  const end = commits.findIndex((commit) => commit.kind === 'pr' && commit.from?.toLowerCase() !== owner.toLowerCase())
  return (end === -1 ? commits : commits.slice(0, end)).map(({ from, ...commit }) => commit)
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
}

/**
 * @param {{ id: string, repo: string, path: string, upstream: string }} source
 * @param {number} limit
 */
function repoHistory({ id, repo, path, upstream }, limit) {
  const args = ['log', '--first-parent', `--max-count=${limit}`, `--format=%H${FIELD}%cI${FIELD}%s${FIELD}%b${RECORD}`, 'HEAD']
  if (upstream) args.push('--not', upstream)
  return {
    id,
    repo,
    head: git(path, ['rev-parse', 'HEAD']).trim(),
    commits: forkOnly(parseLog(git(path, args)), repo.split('/')[0])
  }
}

function parseArgs(argv) {
  const opts = { out: '', limit: 500, repos: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--out') opts.out = argv[++i]
    else if (arg === '--limit') opts.limit = Number(argv[++i])
    else if (arg === '--repo') {
      const [id, repo, path, upstream = ''] = argv[++i].split('|')
      if (!id || !repo || !path) throw new Error(`--repo needs "id|owner/name|path|upstream ref", got "${argv[i]}"`)
      opts.repos.push({ id, repo, path, upstream })
    } else throw new Error(`Unknown argument ${arg}`)
  }
  if (!opts.out || !opts.repos.length) throw new Error('Pass --out and at least one --repo')
  if (!Number.isInteger(opts.limit) || opts.limit < 1) throw new Error('--limit must be a positive integer')
  return opts
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  const history = {
    generatedAt: new Date().toISOString(),
    repos: opts.repos.map((source) => repoHistory(source, opts.limit))
  }
  fs.mkdirSync(Path.dirname(Path.resolve(opts.out)), { recursive: true })
  fs.writeFileSync(opts.out, JSON.stringify(history))
  for (const repo of history.repos) console.log(`${repo.repo}: ${repo.commits.length} entries at ${repo.head.slice(0, 7)}`)
}

if (require.main === module) {
  try {
    main()
  } catch (error) {
    console.error(error.message)
    process.exit(1)
  }
}

module.exports = { describeCommit, parseLog, forkOnly, parseArgs, FIELD, RECORD }
