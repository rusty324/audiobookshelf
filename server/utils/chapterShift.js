/**
 * Moving a chapter's start to a new time from the player.
 *
 * Chapter markers that are off are usually off for every chapter after them
 * too (an intro of a different length, a re-encoded file), so the chapter
 * moves to the new time and every later chapter moves by the same amount,
 * keeping its length. The chapter before it absorbs the difference: its end
 * becomes the new start. The book's last chapter keeps its end, the end of
 * the book.
 */

/** Chapter times are compared and stored to the millisecond */
const round = (seconds) => Math.round(seconds * 1000) / 1000

/**
 * @param {{ id: number, title: string, start: number, end: number }[]} chapters - in playback order
 * @param {number} index - chapter to move; the first chapter always starts at 0, so never 0
 * @param {number} newStart - seconds
 * @param {number} [duration] - book length in seconds, when known
 * @returns {{ chapters: object[], delta: number } | { error: string }}
 */
function shiftChapterStart(chapters, index, newStart, duration) {
  if (!Array.isArray(chapters) || !chapters.length) return { error: 'This book has no chapters' }
  if (!Number.isInteger(index) || index < 0 || index >= chapters.length) return { error: 'Invalid chapter' }
  if (index === 0) return { error: 'The first chapter always starts at 0' }
  if (typeof newStart !== 'number' || !Number.isFinite(newStart) || newStart < 0) return { error: 'Invalid start time' }

  const start = round(newStart)
  const delta = round(start - chapters[index].start)
  const previous = chapters[index - 1]
  const last = chapters[chapters.length - 1]
  const bookEnd = Number.isFinite(duration) && duration > 0 ? round(Math.min(last.end, duration)) : last.end

  // The chapter before keeps a positive length
  if (start <= previous.start) {
    return { error: `"${chapters[index].title}" cannot start before "${previous.title}" starts` }
  }
  // Every moved chapter still starts before the end of the book
  const lastShiftedStart = round(last.start + delta)
  if (lastShiftedStart >= bookEnd) {
    return { error: `Moving "${chapters[index].title}" that far would push "${last.title}" past the end of the book` }
  }

  const shifted = chapters.map((chapter, i) => {
    if (i < index - 1) return { ...chapter }
    if (i === index - 1) return { ...chapter, end: start }
    const isLast = i === chapters.length - 1
    return {
      ...chapter,
      start: round(chapter.start + delta),
      end: isLast ? bookEnd : round(chapters[i + 1].start + delta)
    }
  })

  return { chapters: shifted, delta }
}

module.exports = { shiftChapterStart }
