import http from 'http'; import fs from 'fs'; import path from 'path'
import { createRequire } from 'module'; const require = createRequire(import.meta.url)
const { chromium } = require('playwright')
const root = process.cwd()
const types = { '.js': 'text/javascript', '.html': 'text/html', '.json': 'application/json', '.epub': 'application/epub+zip', '.css': 'text/css', '.mjs': 'text/javascript' }
const server = http.createServer((q, r) => {
  const p = path.join(root, decodeURIComponent(q.url.split('?')[0].replace(/^\/$/, '/page.html')))
  if (!p.startsWith(root) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { r.writeHead(404); return r.end() }
  r.writeHead(200, { 'content-type': types[path.extname(p)] || 'application/octet-stream' }); fs.createReadStream(p).pipe(r)
}).listen(0)
const port = server.address().port
const browser = await chromium.launch()
const page = await browser.newPage()
const logs = []; page.on('console', (m) => logs.push(m.type() + ': ' + m.text().slice(0, 200))); page.on('pageerror', (e) => logs.push('pageerror: ' + e.message.slice(0, 300)))
await page.goto(`http://localhost:${port}/` + (process.argv[2] === 'nosec' ? '?nosec' : ''))
let res
try { res = await page.evaluate(() => window.run()) } catch (e) { console.log('RUN FAILED', e.message.slice(0, 500)); console.log(logs.slice(0, 15).join('\n')); process.exit(1) }
fs.writeFileSync(process.argv[2] === 'nosec' ? 'result_nosec.json' : 'result.json', JSON.stringify(res))
console.log('foliate sections:', res.sections.length, '| total non-ws chars:', res.total, '| sentences:', res.sentences)
console.log(`sentences resolved to correct text via Range in live reader DOM: ${res.rangeOk}/${res.inSection} (within a section); failures ${res.rangeBadCount}`, res.rangeBad)
console.log(`CFI round trip (range -> CFI -> range, via foliate): ${res.cfiOk}/${res.inSection}`, res.cfiBad)
console.log('sample sentence -> CFI:', res.sampleCfi)
console.log('sections with sanitizer CSP meta:', res.sections.filter((s) => s.csp).length, '/', res.sections.length)
console.log('console:', logs.filter((l) => !l.startsWith('log')).slice(0, 8))
await browser.close(); server.close()
