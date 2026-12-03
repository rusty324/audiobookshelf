/**
 * Decides where to cut a single-file audiobook into smaller files.
 *
 * Modes:
 *   count     value = number of files, cut into equal lengths
 *   duration  value = longest a file may be, in seconds
 *   size      value = largest a file may be, in bytes
 *   chapters  one file per chapter (value unused); with groupByStory, files never span two
 *             anthology stories and are grouped by story
 *   stories   one file per anthology story, keeping its chapters (value unused)
 *
 * snapToChapters moves each cut back to the last chapter start before it, so
 * files end on a chapter and never exceed the limit. A chapter longer than
 * the limit still has to be cut inside the chapter.
 */

/** Shortest file the planner makes, in seconds */
const MIN_PART_SECONDS = 1
/** Most files a split may produce (file names are numbered to three digits) */
const MAX_PARTS = 999
/** Size mode aims this much under the limit: bitrates vary a little through a book */
const SIZE_SAFETY = 0.98

const MODES = ['count', 'duration', 'size', 'chapters', 'stories']

/** Chapters shorter than this ("Part One" headings) join the chapter after them */
const SHORT_CHAPTER_SECONDS = 30
/** Front or end matter longer than this is real content and keeps its own file */
const MATTER_MAX_SECONDS = 10 * 60

// Titles are matched after leading track numbers and punctuation are removed ("01 - Opening Credits")
const FRONT_MATTER =
  /^(opening credits|intro(ductory)? credits|credits|title( page)?|copyright|dedication|epigraph|acknowledge?ments|foreword|forward|preface|introduction|intro\b|author'?s note|a note (from|on|about)|note (from|to) the (author|reader)|publisher'?s note|(editor|translator|author|series editor)'?s?'? (introduction|preface|foreword|note)|about this (audio)?book|(table of )?contents|cast( of characters)?|dramatis personae|maps?\b|front matter|praise for)/
const END_MATTER =
  /^(closing credits|end credits|credits|acknowledge?ments|afterword|appendi(x|ces)|glossary|about the (authors?|narrators?|publisher)|author'?s note|a note (from|on|about)|note from the author|also by|other (books|titles) by|bibliography|end ?notes|notes\b|index\b|copyright|end matter|back matter|preview|excerpt|bonus|sneak peek|coming soon|thank you|thanks for listening|the end\b|end of (the )?book)/

/** Title without leading numbering, lowercase, with curly apostrophes made straight */
function normalizeTitle(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/^(track|chapter)?\s*[\d\s.\-\u2013\u2014:_)(\]\[]*/, '')
    .trim()
}
const isFrontMatter = (title) => FRONT_MATTER.test(normalizeTitle(title))
const isEndMatter = (title) => END_MATTER.test(normalizeTitle(title))

const round = (seconds) => Math.round(seconds * 1000) / 1000

/**
 * @typedef {{ start: number, end: number, title?: string }} Chapter
 * @typedef {{ index: number, start: number, end: number, duration: number, estimatedSize: number, title: string, story: { index: number, title: string } | null, chapters: { start: number, end: number, title: string }[] }} PlannedPart
 */

/**
 * Chapter starts strictly inside the book, sorted and without duplicates
 *
 * @param {Chapter[]} chapters
 * @param {number} duration
 */
function chapterBoundaries(chapters, duration) {
  const starts = (chapters || []).map((c) => Number(c.start)).filter((s) => Number.isFinite(s) && s >= MIN_PART_SECONDS && s <= duration - MIN_PART_SECONDS)
  return [...new Set(starts.map(round))].sort((a, b) => a - b)
}

/** The last boundary in (after + MIN_PART_SECONDS, atMost], or null */
function lastBoundaryBetween(boundaries, after, atMost) {
  let found = null
  for (const b of boundaries) {
    if (b > atMost + 1e-6) break
    if (b >= after + MIN_PART_SECONDS) found = b
  }
  return found
}

/**
 * @typedef {{ start: number, title: string, isStory: boolean }} Unit
 * A stretch of the book that is one file unless merged: a chapter, or in stories mode a whole story
 */

/**
 * Cuts between units, keeping front matter with the first real unit, end matter with the last,
 * and very short chapters with the next one. Stories are always real units.
 *
 * @param {Unit[]} units sorted, contiguous from the first one's start to `duration`
 * @param {number} duration
 * @param {{ mergeMatter: boolean, mergeShortChapters: boolean, betweenStories?: boolean }} options
 *   betweenStories: also merge matter in the middle of the book (an anthology's introductions and afterwords)
 */
function cutsForUnits(units, duration, { mergeMatter, mergeShortChapters, betweenStories = false }) {
  const n = units.length
  const length = (i) => (i + 1 < n ? units[i + 1].start : duration) - units[i].start
  const isMatter = (i, test) => !units[i].isStory && test(units[i].title)
  // joinNext[i]: unit i goes in the same file as unit i+1; joinPrev[i]: with unit i-1
  const joinNext = new Array(n).fill(false)
  const joinPrev = new Array(n).fill(false)

  if (mergeShortChapters) {
    for (let i = 0; i < n; i++) {
      if (units[i].isStory || length(i) >= SHORT_CHAPTER_SECONDS) continue
      if (i < n - 1) joinNext[i] = true
      else if (i > 0) joinPrev[i] = true
    }
  }

  if (mergeMatter) {
    // Leading run of front matter, unless the whole book is "front matter"
    let front = 0
    while (front < n && isMatter(front, isFrontMatter)) front++
    if (front < n) {
      for (let i = 0; i < front; i++) if (length(i) <= MATTER_MAX_SECONDS) joinNext[i] = true
    }
    // Trailing run of end matter; a long one keeps its own file and takes the short ones after it
    let end = n - 1
    while (end >= 0 && isMatter(end, isEndMatter)) end--
    if (end >= 0) {
      for (let i = end + 1; i < n; i++) if (length(i) <= MATTER_MAX_SECONDS) joinPrev[i] = true
    }
    // Between stories: an introduction belongs to the story after it, an afterword to the one before
    if (betweenStories || units.some((u) => u.isStory)) {
      for (let i = front; i <= end; i++) {
        if (units[i].isStory || length(i) > MATTER_MAX_SECONDS) continue
        if (isEndMatter(units[i].title) && i > 0) joinPrev[i] = true
        else if (isFrontMatter(units[i].title) && i < n - 1) joinNext[i] = true
      }
    }
  }

  const cuts = []
  for (let i = 1; i < n; i++) {
    if (joinPrev[i] || joinNext[i - 1]) continue
    if (units[i].start < MIN_PART_SECONDS || duration - units[i].start < MIN_PART_SECONDS) continue
    cuts.push(round(units[i].start))
  }
  return [...new Set(cuts)]
}

/** Chapters as units, sorted */
function chapterUnits(chapters, duration) {
  return (chapters || [])
    .map((c) => ({ start: Number(c.start), title: c.title, isStory: false }))
    .filter((c) => Number.isFinite(c.start) && c.start < duration)
    .sort((a, b) => a.start - b.start)
}

/**
 * Stories as units, with the audio between them (credits, introductions) as chapter units
 *
 * @param {{ start: number, end: number, title: string }[]} stories sorted, not overlapping
 */
function storyUnits(stories, chapters, duration) {
  const units = []
  const addGap = (from, to) => {
    if (to - from < MIN_PART_SECONDS) return
    const inGap = chapterUnits(chapters, duration)
      .map((c, i, all) => ({ ...c, end: i + 1 < all.length ? all[i + 1].start : duration }))
      .filter((c) => Math.min(c.end, to) - Math.max(c.start, from) >= MIN_PART_SECONDS)
      .map((c) => ({ start: Math.max(c.start, from), title: c.title, isStory: false }))
    units.push(...(inGap.length ? inGap : [{ start: from, title: 'Part', isStory: false }]))
  }
  let cursor = 0
  for (const story of stories) {
    addGap(cursor, story.start)
    units.push({ start: Math.max(story.start, cursor), title: story.title, isStory: true })
    cursor = Math.max(cursor, story.end)
  }
  addGap(cursor, duration)
  units[0].start = 0
  return units
}

/** Stories inside the book, sorted, clipped, without overlaps */
function cleanStories(stories, duration) {
  const sorted = (stories || [])
    .map((s) => ({ start: Math.max(0, Number(s.start)), end: Math.min(duration, Number(s.end)), title: s.title || 'Story' }))
    .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end - s.start >= MIN_PART_SECONDS)
    .sort((a, b) => a.start - b.start)
  const result = []
  for (const story of sorted) {
    if (result.length && story.start < result.at(-1).end) continue
    result.push(story)
  }
  return result
}

/**
 * Extra cuts so no file holds parts of two stories. Merged matter may still join a story's
 * file; where a file would reach into the next story, it is cut where the earlier story
 * ends, so the audio between two stories (an introduction) goes with the story after it.
 */
function separateStories(cuts, stories, duration) {
  const result = new Set(cuts)
  const edges = [0, ...cuts, duration]
  for (let i = 0; i < edges.length - 1; i++) {
    const [start, end] = [edges[i], edges[i + 1]]
    const touched = stories.filter((s) => Math.min(s.end, end) - Math.max(s.start, start) >= MIN_PART_SECONDS)
    for (let k = 0; k < touched.length - 1; k++) {
      const cut = round(touched[k].end)
      if (cut - start >= MIN_PART_SECONDS && end - cut >= MIN_PART_SECONDS) result.add(cut)
    }
  }
  return [...result].sort((a, b) => a - b)
}

/** The story a part belongs to: the one it overlaps most */
function storyForPart(stories, start, end) {
  let best = null
  let bestOverlap = 0
  stories.forEach((story, i) => {
    const overlap = Math.min(story.end, end) - Math.max(story.start, start)
    if (overlap > bestOverlap) {
      bestOverlap = overlap
      best = { index: i + 1, title: story.title }
    }
  })
  return best
}

/** Cuts for parts no longer than maxSeconds */
function cutsForMaxDuration(duration, maxSeconds, boundaries, snap) {
  if (!snap) {
    // Equal lengths, as many files as needed: 13h at max 80 min is 10 files of 78 min, not 9 full ones and a stub
    const count = Math.ceil(duration / maxSeconds - 1e-9)
    return cutsForCount(duration, count, boundaries, false)
  }
  const cuts = []
  let cursor = 0
  while (duration - cursor > maxSeconds + 1e-6) {
    const limit = cursor + maxSeconds
    const cut = lastBoundaryBetween(boundaries, cursor, limit) ?? limit
    // A sliver left at the end stays with the last file rather than becoming a file of its own
    if (duration - cut < MIN_PART_SECONDS) break
    cuts.push(round(cut))
    cursor = cut
    if (cuts.length > MAX_PARTS) break
  }
  return cuts
}

/** Cuts for `count` files of equal length, or ending on the chapter before each equal cut */
function cutsForCount(duration, count, boundaries, snap) {
  const cuts = []
  let previous = 0
  for (let k = 1; k < count; k++) {
    const ideal = (duration * k) / count
    const cut = (snap && lastBoundaryBetween(boundaries, previous, ideal)) || ideal
    if (cut - previous < MIN_PART_SECONDS || duration - cut < MIN_PART_SECONDS) continue
    cuts.push(round(cut))
    previous = cut
  }
  return cuts
}

/**
 * The chapters inside [start, end), moved to start at 0. Slivers of a chapter
 * under a second at a part's edge are dropped; a part without any chapter
 * gets one named after the part.
 */
function chaptersForPart(chapters, start, end, fallbackTitle) {
  const inPart = []
  for (const c of chapters || []) {
    const s = Math.max(Number(c.start), start)
    const e = Math.min(Number(c.end), end)
    if (e - s < 1) continue
    inPart.push({ start: round(s - start), end: round(e - start), title: c.title || fallbackTitle })
  }
  if (!inPart.length) return [{ start: 0, end: round(end - start), title: fallbackTitle }]
  // No gaps: the first chapter starts the part and the last one ends it
  inPart[0].start = 0
  inPart[inPart.length - 1].end = round(end - start)
  return inPart
}

/**
 * @param {Object} params
 * @param {number} params.duration length of the book in seconds
 * @param {number} params.fileSize size of the book's audio file in bytes
 * @param {Chapter[]} [params.chapters]
 * @param {string} params.mode one of MODES
 * @param {number} [params.value] count, seconds or bytes, depending on mode
 * @param {boolean} [params.snapToChapters]
 * @param {boolean} [params.mergeMatter] chapters mode: keep front/end matter with the first/last real chapter (default on)
 * @param {boolean} [params.mergeShortChapters] chapters mode: keep chapters under 30 s with the next one (default on)
 * @param {{ start: number, end: number, title: string }[]} [params.stories] the book's anthology stories
 * @param {boolean} [params.groupByStory] chapters mode: never put two stories in one file
 * @param {number} [params.overheadBytes] bytes every part carries regardless of length (cover, metadata)
 * @returns {{ parts: PlannedPart[] } | { error: string }}
 */
function planSplit({ duration, fileSize, chapters = [], mode, value, snapToChapters = false, mergeMatter = true, mergeShortChapters = true, stories = [], groupByStory = false, overheadBytes = 0 }) {
  if (!(duration > 0)) return { error: 'The book has no duration' }
  if (!MODES.includes(mode)) return { error: `Unknown split mode "${mode}"` }

  const boundaries = chapterBoundaries(chapters, duration)
  const bookStories = cleanStories(stories, duration)
  const overhead = Math.max(0, overheadBytes || 0)
  // A file smaller than the per-part overhead (a very short book) is all audio as far as the rate goes
  const bytesPerSecond = fileSize > overhead ? (fileSize - overhead) / duration : (fileSize || 0) / duration
  let cuts

  if (mode === 'chapters') {
    if (!boundaries.length) return { error: 'The book has only one chapter' }
    const grouped = groupByStory && bookStories.length > 0
    cuts = cutsForUnits(chapterUnits(chapters, duration), duration, { mergeMatter, mergeShortChapters, betweenStories: grouped })
    if (grouped) cuts = separateStories(cuts, bookStories, duration)
  } else if (mode === 'stories') {
    if (!bookStories.length) return { error: 'The book has no anthology stories' }
    cuts = cutsForUnits(storyUnits(bookStories, chapters, duration), duration, { mergeMatter, mergeShortChapters })
  } else if (mode === 'count') {
    const count = Number(value)
    if (!Number.isInteger(count) || count < 2) return { error: 'The number of files must be a whole number of at least 2' }
    if (count > MAX_PARTS) return { error: `The number of files can be at most ${MAX_PARTS}` }
    if (duration / count < MIN_PART_SECONDS) return { error: 'The book is too short for that many files' }
    cuts = cutsForCount(duration, count, boundaries, snapToChapters)
  } else if (mode === 'duration') {
    const maxSeconds = Number(value)
    if (!(maxSeconds >= 60)) return { error: 'The longest file must be at least 1 minute' }
    if (maxSeconds >= duration) return { error: 'The book is already shorter than that' }
    cuts = cutsForMaxDuration(duration, maxSeconds, boundaries, snapToChapters)
  } else {
    const maxBytes = Number(value)
    if (!(bytesPerSecond > 0)) return { error: 'The size of the audio file is unknown' }
    if (!(maxBytes > overhead)) return { error: 'The largest file size is too small' }
    if (maxBytes >= fileSize) return { error: 'The file is already smaller than that' }
    const maxSeconds = ((maxBytes - overhead) * SIZE_SAFETY) / bytesPerSecond
    if (maxSeconds < MIN_PART_SECONDS) return { error: 'The largest file size is too small' }
    cuts = cutsForMaxDuration(duration, maxSeconds, boundaries, snapToChapters)
  }

  const edges = [0, ...cuts, duration]
  if (edges.length - 1 > MAX_PARTS) return { error: `That would make more than ${MAX_PARTS} files` }
  if (edges.length - 1 < 2) return { error: 'That would not split the book' }

  const parts = []
  for (let i = 0; i < edges.length - 1; i++) {
    const start = round(edges[i])
    const end = round(edges[i + 1])
    const partChapters = chaptersForPart(chapters, start, end, `Part ${i + 1}`)
    // Named after its longest chapter: "Opening Credits + Prologue" is the Prologue file
    const main = partChapters.reduce((longest, c) => (c.end - c.start > longest.end - longest.start ? c : longest), partChapters[0])
    const story = bookStories.length ? storyForPart(bookStories, start, end) : null
    parts.push({
      index: i + 1,
      start,
      end,
      duration: round(end - start),
      estimatedSize: Math.round((end - start) * bytesPerSecond + overhead),
      // Story files are named after the story
      title: mode === 'stories' && story ? story.title : main.title,
      story,
      chapters: partChapters
    })
  }
  return { parts }
}

module.exports = { planSplit, isFrontMatter, isEndMatter, MODES, MAX_PARTS, SIZE_SAFETY, SHORT_CHAPTER_SECONDS, MATTER_MAX_SECONDS }
