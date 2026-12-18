/**
 * Reading orders for a series beyond series order: publication order, derived
 * from each book's published year and date, and two hand-made orders,
 * chronological and custom, stored as lists of entry references.
 *
 * Kept free of database and request access so the rules can be unit tested
 * against plain objects.
 */

/** Every order the series page offers. 'series' is the default. */
const ReadingOrderTypes = ['series', 'publication', 'chronological', 'custom']

/** The orders a user arranges by hand, and so the ones stored. */
const StoredReadingOrderTypes = ['chronological', 'custom']

const EntryTypes = ['book', 'story', 'placeholder']

/** Well past any real series, books plus stories plus placeholders. */
const MaxEntries = 2000
const MaxIdLength = 64

/**
 * Library item sort keys for the series book grid, one per order other than
 * series order (which is the grid's default). The grid can show only books, so
 * stories and placeholders in a stored order are ignored there.
 */
const GridSortKeys = {
  publication: 'seriesOrder.publication',
  chronological: 'seriesOrder.chronological',
  custom: 'seriesOrder.custom'
}

/**
 * @param {string} order
 * @returns {boolean}
 */
function isStoredOrderType(order) {
  return StoredReadingOrderTypes.includes(order)
}

/**
 * The key an entry is matched by. Books are keyed by library item id, since
 * that is what the client links to and what the book grid sorts.
 *
 * @param {{ type: string, id?: string, libraryItemId?: string }} entry
 * @returns {string}
 */
function entryKey(entry) {
  if (entry.type === 'book') return `book:${entry.libraryItemId ?? entry.id}`
  return `${entry.type}:${entry.id}`
}

/**
 * Validate and clean an order's entry list from a request body.
 * Duplicates are dropped, keeping the first.
 *
 * @param {unknown} input
 * @returns {{ entries: { type: string, id: string }[] } | { error: string }}
 */
function sanitizeOrderEntries(input) {
  if (!Array.isArray(input)) return { error: 'entries must be an array' }
  if (input.length > MaxEntries) return { error: `A reading order can have at most ${MaxEntries} entries` }

  const seen = new Set()
  const entries = []
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') return { error: 'Each entry must be an object' }
    const type = raw.type
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    // Not echoed back: the type is user input
    if (!EntryTypes.includes(type)) return { error: `Each entry type must be one of ${EntryTypes.join(', ')}` }
    if (!id || id.length > MaxIdLength) return { error: 'Each entry needs an id' }

    const entry = { type, id }
    const key = entryKey(entry)
    if (seen.has(key)) continue
    seen.add(key)
    entries.push(entry)
  }
  return { entries }
}

/**
 * Arrange entries (already in series order) by a stored list of references.
 *
 * References to entries that no longer exist are skipped. Entries the list
 * does not mention, such as a book added after the order was saved, follow
 * the listed ones in series order, so the order never hides anything.
 *
 * @template {{ type: string }} T
 * @param {T[]} entries in series order
 * @param {{ type: string, id: string }[]} storedRefs
 * @returns {T[]}
 */
function applyStoredOrder(entries, storedRefs) {
  const byKey = new Map(entries.map((entry) => [entryKey(entry), entry]))
  const ordered = []
  const used = new Set()
  for (const ref of Array.isArray(storedRefs) ? storedRefs : []) {
    const key = entryKey(ref)
    const entry = byKey.get(key)
    if (!entry || used.has(key)) continue
    used.add(key)
    ordered.push(entry)
  }
  for (const entry of entries) {
    if (!used.has(entryKey(entry))) ordered.push(entry)
  }
  return ordered
}

/**
 * A published year as a number, or null when there is none. Matches the
 * book grid's `CAST(publishedYear AS INTEGER)`.
 *
 * @param {unknown} publishedYear
 * @returns {number|null}
 */
function parsePublishedYear(publishedYear) {
  if (publishedYear === null || publishedYear === undefined) return null
  const year = parseInt(String(publishedYear).trim(), 10)
  return Number.isFinite(year) ? year : null
}

/**
 * Sort entries (already in series order) by publication: published year, then
 * published date, then series order. An entry with no year, which includes
 * every placeholder, goes after all dated ones; so does a missing date within
 * a year. A story takes its anthology's year and date.
 *
 * This is the same rule as the book grid's SQL sort, so the grid and the
 * reading order list agree.
 *
 * @template {{ publishedYear?: string|null, publishedDate?: string|null }} T
 * @param {T[]} entries in series order
 * @returns {T[]}
 */
function sortByPublication(entries) {
  const nullsLast = (a, b) => {
    if (a === b) return 0
    if (a === null) return 1
    if (b === null) return -1
    return a < b ? -1 : 1
  }
  return entries
    .map((entry, index) => ({
      entry,
      index,
      year: parsePublishedYear(entry.publishedYear),
      date: typeof entry.publishedDate === 'string' && entry.publishedDate.trim() ? entry.publishedDate.trim() : null
    }))
    .sort((a, b) => nullsLast(a.year, b.year) || nullsLast(a.date, b.date) || a.index - b.index)
    .map(({ entry }) => entry)
}

/**
 * The library item ids a stored order puts first in the book grid, in order.
 *
 * @param {{ type: string, id: string }[]} storedRefs
 * @returns {string[]}
 */
function bookIdsInOrder(storedRefs) {
  if (!Array.isArray(storedRefs)) return []
  const seen = new Set()
  const ids = []
  for (const ref of storedRefs) {
    if (ref?.type !== 'book' || typeof ref.id !== 'string' || seen.has(ref.id)) continue
    seen.add(ref.id)
    ids.push(ref.id)
  }
  return ids
}

module.exports = {
  ReadingOrderTypes,
  StoredReadingOrderTypes,
  GridSortKeys,
  MaxEntries,
  isStoredOrderType,
  entryKey,
  sanitizeOrderEntries,
  applyStoredOrder,
  parsePublishedYear,
  sortByPublication,
  bookIdsInOrder
}
