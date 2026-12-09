// usage: node check_dom.mjs book.epub sentences.json  (see README.md)
import fs from 'fs'; import JSZip from 'jszip'; import { JSDOM } from 'jsdom'
const zip = await JSZip.loadAsync(fs.readFileSync(process.argv[2]))
const sentences = JSON.parse(fs.readFileSync(process.argv[3]))
const parse = (s, type) => new JSDOM(s, { contentType: type }).window.document
const container = parse(await zip.file('META-INF/container.xml').async('string'), 'application/xml')
const opfPath = container.querySelector('rootfile').getAttribute('full-path')
const opf = parse(await zip.file(opfPath).async('string'), 'application/xml')
const base = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : ''
const manifest = {}
for (const it of opf.getElementsByTagName('item')) manifest[it.getAttribute('id')] = it.getAttribute('href')
// Build a global index of non-whitespace chars -> (doc, text node, offset in node)
const docs = []; const idx = []   // idx[g] = {d, node, off}
for (const ref of opf.getElementsByTagName('itemref')) {
  const href = manifest[ref.getAttribute('idref')]; if (!href) continue
  const doc = parse(await zip.file(base + href).async('string'), 'application/xhtml+xml')
  for (const el of doc.querySelectorAll('script, style')) el.remove()
  const d = docs.length; docs.push(doc)
  const walker = doc.createTreeWalker(doc.body, 4 /* SHOW_TEXT */)
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const t = n.nodeValue
    for (let i = 0; i < t.length; i++) if (!/\s/.test(t[i])) idx.push({ d, node: n, off: i })
  }
}
console.log('docs', docs.length, 'non-ws chars in DOM', idx.length)
const strip = (s) => s.replace(/\s+/g, '')
let ok = 0, bad = [], crossDoc = 0
for (const [i, s] of sentences.entries()) {
  const a = idx[s.nsStart], b = idx[s.nsEnd - 1]
  if (!a || !b) { bad.push([i, 'out of range']); continue }
  if (a.d !== b.d) { crossDoc++; }
  // Resolve to a DOM range exactly as a reader would (same-document sentences only)
  if (a.d === b.d) {
    const r = docs[a.d].createRange()
    r.setStart(a.node, a.off); r.setEnd(b.node, b.off + 1)
    if (strip(r.toString()) === strip(s.text)) ok++; else bad.push([i, strip(r.toString()).slice(0, 40), strip(s.text).slice(0, 40)])
  } else {
    // spans two documents: check the concatenation instead
    const got = idx.slice(s.nsStart, s.nsEnd).map((x) => x.node.nodeValue[x.off]).join('')
    if (got === strip(s.text)) ok++; else bad.push([i, 'cross-doc mismatch'])
  }
}
console.log(`sentences resolved to the right DOM text: ${ok}/${sentences.length}; cross-document sentences: ${crossDoc}; failures: ${bad.length}`)
console.log(bad.slice(0, 5))
