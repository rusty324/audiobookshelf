# Integration plan: ebook ↔ audiobook sync in the server and React client

Status: **proposal, not started.** Scope as agreed: the React client only (not the
Vue client), and **no follow mode** (no auto-scrolling or sentence highlighting
while audio plays). Sync is by explicit jumps: *Listen from here* and
*Read from here*.

## What already exists (and what it proves)

| Piece | State |
|---|---|
| `tools/epub-audio-sync` aligner: WhisperX transcript matched to EPUB sentences | Merged. On *All Systems Red* (198 min, one book): 98.4% of sentences timed, 28 min on 4 CPU cores. |
| Position scheme: **count of non-whitespace characters** | Merged and checked (`conformance/`). The Python extractor and a browser DOM differ in whitespace only, so raw character offsets cannot be used. |
| Real-reader check (React client's sanitizer + pinned foliate-js, headless Chromium) | Merged. 1,966/1,966 sentences resolve to the right text; 1,966/1,966 round-trip range → CFI → range through foliate's own `getCFI` / `resolveCFI`. |
| Server, API, React client | **Nothing yet.** |

Everything below the Python tool is new. All evidence so far is from one book.

## Constraints found in the code

1. **No migrations on this fork.** `FORK_CHANGES.md` records that the fork stays on
   upstream's version, migrations are semver-gated, so a new migration would never
   run. `Database.buildModels()` ends in `sequelize.sync()`, which creates missing
   *tables* but never adds columns. So the sync data goes in a **new table**
   (as `AnthologyStory` does), not new columns on `books`. Later changes to that
   table's columns would need a different approach, so the shape must be right
   the first time (see "Data format").
2. **Fork routes** are registered with `forkRoute(...)` in `ApiRouter.js`
   (error wrapper), next to upstream routes. Tools-style long jobs use
   `TaskManager` + `Task` (see `SplitManager`).
3. **Progress is one row per user and book** (`MediaProgress`: `currentTime`,
   `ebookLocation`, `ebookProgress` together). Position sync does not need a new
   progress concept.
4. **React client plumbing that exists:** `FoliateView` (foliate-js wrapper),
   `EreaderContext.openEreader(...)`, `MediaContext.playItem({ libraryItem,
   startTime })`, server actions in `src/app/actions/*` over `src/lib/api.ts`,
   `next-intl` strings with a hardcoded-string check (`pnpm check`).

## Decision needed first: where does alignment run?

The aligner needs Python, PyTorch, ffmpeg, and model downloads (a few GB), and
28 min of CPU for a 3-hour book. The server image is Node.

| Option | What it means | Cost |
|---|---|---|
| **A. External CLI + upload (recommended for v1)** | You run `epub_audio_sync` on any machine (GPU box, laptop); it uploads the result to the server via an API. The server only stores, validates and serves sync maps. | No PyTorch in the Docker image; the server work is small and fully testable. Generating is a manual step. |
| B. Python sidecar inside the server image | The server shells out to the tool as a background `Task` with progress. | Image grows by gigabytes; CPU load on the NAS; Python/model packaging on every platform you ship. |
| C. Separate worker container | Same code, own image, talks to the server API. | Extra deployment piece; best long-term if you want one-click generation. |

A can grow into B or C later without changing the stored format or any client code.
The rest of this plan assumes **A**.

## Data format (the part that must be right the first time)

One sync map per library item, stored in a new table (e.g. `ebookSyncMaps`):
`id`, `libraryItemId` (unique), `ebookFileIno`, `textSha256`, `audioDurationMs`,
`generator` (JSON: tool version, model, language), `coverage`, `createdAt`,
`updatedAt`, `data` (JSON text, see below). Putting rarely-queried detail in a JSON
column leaves room to change it without altering the table.

```json
{
  "version": 1,
  "sections": [
    { "href": "OEBPS/part0003.html", "nsLength": 15259,
      "fragments": [[0, 61, 31100, 35200], [61, 140, 35200, 41800]] }
  ]
}
```

`fragments` rows are `[nsStart, nsEnd, startMs, endMs]`, with offsets in
**non-whitespace characters within that section** and times in **ms on the whole
audiobook's timeline** (`MediaProgress.currentTime` is in seconds, so convert).

Why per section, with `href`:
- The client can go from a reader position to a map entry without opening every
  section of the book (it only knows the open section's text; global offsets would
  require counting every section).
- `href` matches foliate's `section.id`, which is how the harness lined sections
  up (18 of 18 here). Matching by href is safer than by index.
- A sentence that spans two sections is clipped to its starting section
  (4 of 1,970 in the test book).

`nsLength` per section lets the server and client sanity-check the map against the
file. `textSha256` and `ebookFileIno` let the UI say "this map is for a different
ebook file" if the ebook is replaced. The map is small: a similar row format measured about 68 KB raw / 22 KB
gzipped for the test book (this exact format is not yet measured).

**Multi-file audiobooks:** times are on the combined timeline, so the CLI must
add each track's start offset (from ffprobe durations, in the server's track
order). Not built yet, and the test book is a single m4b, so this is the least
tested part of the plan. Include it in v1 only if your library has many
multi-file books.

## Phase 1: tool changes (`tools/epub-audio-sync`)

- `sync` writes the section-based JSON above (`--export sync-map.json`), still
  stores to its SQLite DB.
- Section/`href` and local non-whitespace offsets come from the same extractor as
  today; extend `epub_parser.py` to keep per-document text and hrefs (the
  concatenation it does now loses them).
- `upload <book.json> --server URL --token T --item ID` (or `--export` then curl).
- Multiple audio files, in order, with offsets (see above).
- Tests: format round-trip; section clipping; golden fixture produced from the
  test book's sentences (not the book itself; it cannot be committed).

## Phase 2: server (`rusty324/audiobookshelf`)

- New model `EbookSyncMap` (table via `sequelize.sync()`; registered in
  `Database.buildModels()`).
- Routes (fork routes, same item-access middleware as `/items/:id/stories`):
  - `GET /api/items/:id/sync-map`: the map for users who can access the item;
    gzip; 404 if none.
  - `GET /api/items/:id/sync-map/status`: small payload for the item page (exists,
    coverage, generator, stale flag).
  - `PUT /api/items/:id/sync-map`: upload; **admin / update permission**.
  - `DELETE /api/items/:id/sync-map`: same permission.
- Validation on upload (the real work): size cap, schema, sorted/non-overlapping
  fragments, `nsStart < nsEnd <= nsLength`, times monotonic and within
  `audioDurationMs ± tolerance`, hrefs that exist in the item's ebook.
  Reject rather than store a map that would send readers to wrong places.
- Staleness: compare `ebookFileIno` and, where cheap, the ebook's size/mtime;
  mark stale instead of deleting.
- Delete the map when the library item is removed.
- Tests under `test/server`: validator (good and malformed maps), permissions,
  stale detection. Update `FORK_CHANGES.md`.

## Phase 3: React client (`rusty324/audiobookshelf-client-react`)

New code, in order of dependence:

1. **`src/lib/syncMap.ts`**: pure functions, no DOM:
   `audioMsToPosition(map, ms) → { href, nsOffset }`,
   `positionToAudioMs(map, href, nsOffset) → ms`. Binary search over fragments;
   positions in a gap resolve to the nearest fragment (as the Python queries do).
2. **`src/lib/ereader/syncPosition.ts`**: DOM bridge, the algorithm the
   conformance harness already validated: walk text nodes (skipping
   `script`/`style`), index non-whitespace characters,
   `rangeToNsOffset(doc, range)` and `nsOffsetToRange(doc, offset)`.
3. **`FoliateViewHandle`** gains `getSyncPosition()` (from the current
   `relocate`/visible range start) and `goToSyncPosition({ href, nsOffset })`
   (find the section by href, `renderer.goTo({ index, anchor })`).
4. **`EreaderContext.openEreader`** gets an optional `startAt` that overrides
   resume-from-progress.
5. **UI**:
   - Reader toolbar: *Listen from here* (when a map exists and the item has audio):
     position → ms → `playItem({ libraryItem, startTime })`.
   - Player secondary toolbar: *Read from here*: ms → position →
     `openEreader({ startAt })`.
   - Item page: small sync status (coverage %, stale warning); admin-only remove.
   - Server actions + `api.ts` types for the four routes.
   - Strings in the existing locale files; run `pnpm check`.
6. **Tests:** Cypress specs (the repo's only runner) for the pure `syncMap.ts`
   functions; keep the conformance harness as the regression test for the DOM
   bridge. Avoid adding a new test runner unless you want one.

No follow mode, no automatic progress writes. A jump changes the *other*
medium's position only when the user asks for it.

## Open decisions for you

1. **Where alignment runs:** A (CLI + upload; recommended), B, or C.
2. **Multi-file audiobooks in v1?** Needed if your library has many; adds ffprobe
   offset handling and untested ground.
3. **After *Listen from here*:** keep the reader open, or close it? (Suggest close.)
4. **Who may upload/delete maps:** admins only (suggested) or any user with update
   permission.
5. **Stale maps:** hide the buttons, or keep them with a warning?

## Risks and unknowns

- **One book tested.** Hidden text, ruby/footnotes, non-Latin scripts, fixed-layout,
  and non-linear spine items are untried. The first thing to do with a second book
  is rerun `conformance/` on it before trusting the format.
- **WhisperX accuracy** was spot-checked against its own transcript, not a
  hand-timed reference. Expect errors where the narrator ad-libs, reads numbers
  ("1984"), or the EPUB differs from the audio. Untimed sentences degrade to the
  nearest timed one.
- **Chromium only** for the DOM and CFI check. The client runs in other browsers.
- **foliate-js version:** the reader's CFI depends on the pinned foliate-js
  (`9701196c`). A foliate update that changes how it builds CFIs does not affect
  stored maps (they store non-whitespace offsets, not CFIs) but does change what
  `getCFI` returns; the conformance harness is the check to rerun.
- **Compute:** CPU WhisperX is ~7× real time with the `small` model; large models
  and GPUs are untested here.

## Suggested PR sequence

1. Tool: JSON export (+ multi-file offsets if chosen). Draft PR in `audiobookshelf`.
2. Server: model, routes, validation, tests, `FORK_CHANGES.md`.
3. React: `syncMap.ts` and `syncPosition.ts` with tests.
4. React: reader/player buttons, item-page status, strings.
5. Re-run the conformance harness and a manual end-to-end pass on the test book,
   then on a second book.
