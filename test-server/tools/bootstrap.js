#!/usr/bin/env node
/*
 * Sets up a fresh test instance: creates the root user, a book library and a
 * podcast library on the generated test library, scans both and prints what
 * was found. Runs inside the container (Node 18+, no dependencies):
 *
 *   node bootstrap.js [baseUrl]        default http://127.0.0.1:80
 *
 * Env: ABS_TEST_USER (default root), ABS_TEST_PASSWORD (default abs-test),
 *      ABS_TEST_LIBRARY_ROOT (default /testlibrary)
 *
 * Safe to re-run: it skips the root user if one exists and libraries that
 * already exist by name, then rescans.
 */
const base = (process.argv[2] || 'http://127.0.0.1:80').replace(/\/$/, '')
const username = process.env.ABS_TEST_USER || 'root'
const password = process.env.ABS_TEST_PASSWORD || 'abs-test'
const libRoot = process.env.ABS_TEST_LIBRARY_ROOT || '/testlibrary'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function http(method, path, body, token) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined
  })
  const text = await res.text()
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`)
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

async function waitForServer() {
  for (let i = 0; i < 120; i++) {
    try {
      return await http('GET', '/status')
    } catch {
      await sleep(1000)
    }
  }
  throw new Error(`server at ${base} did not answer /status within 120 s`)
}

async function main() {
  const status = await waitForServer()
  console.log(`Server ${status.serverVersion} at ${base}`)
  if (!status.isInit) {
    await http('POST', '/init', { newRoot: { username, password } })
    console.log(`Created root user "${username}"`)
  }
  const login = await http('POST', '/login', { username, password })
  const token = login.user.accessToken || login.user.token
  if (!token) throw new Error('login returned no token')

  const { libraries } = await http('GET', '/api/libraries', null, token)
  const wanted = [
    { name: 'Test Audiobooks', mediaType: 'book', icon: 'audiobookshelf', folders: [{ fullPath: `${libRoot}/audiobooks` }] },
    { name: 'Test Podcasts', mediaType: 'podcast', icon: 'podcast', folders: [{ fullPath: `${libRoot}/podcasts` }] }
  ]
  const libs = []
  for (const w of wanted) {
    let lib = libraries.find((l) => l.name === w.name)
    if (!lib) {
      lib = await http('POST', '/api/libraries', w, token)
      console.log(`Created library "${w.name}"`)
    }
    libs.push(lib)
  }

  for (const lib of libs) {
    await http('POST', `/api/libraries/${lib.id}/scan?force=1`, null, token)
    // The scan runs in the background; wait until the item count stops changing
    let last = -1
    let stable = 0
    for (let i = 0; i < 60 && stable < 3; i++) {
      await sleep(2000)
      const r = await http('GET', `/api/libraries/${lib.id}/items?limit=0`, null, token)
      stable = r.total === last ? stable + 1 : 0
      last = r.total
    }
    const r = await http('GET', `/api/libraries/${lib.id}/items?limit=100`, null, token)
    console.log(`\n${lib.name}: ${r.total} items`)
    for (const it of r.results) {
      const m = it.media.metadata
      const dur = it.media.duration ? `${Math.round(it.media.duration)} s` : it.media.ebookFormat ? 'ebook' : '-'
      const series = m.seriesName ? `  [${m.seriesName}]` : ''
      console.log(`  ${(m.title || '?').padEnd(36)} ${(m.authorName || '').padEnd(36)} ${dur}${series}`)
    }
  }
  console.log(`\nSign in with ${username} / ${password}`)
}

main().catch((e) => {
  console.error(e.message)
  process.exit(1)
})
