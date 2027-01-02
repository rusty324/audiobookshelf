# epub-audio-sync

A standalone Python CLI that synchronizes an EPUB ebook with its audiobook —
like Amazon's Whispersync. It transcribes the narration, matches the transcript
to the ebook text, and lets you map any character position in the text to a
timestamp in the audio (and back), so you can switch between reading and
listening without losing your place.

This tool is self-contained under `tools/epub-audio-sync/` and shares nothing
with the surrounding audiobookshelf (Node.js) codebase.

## How it works

```
EPUB ──ebooklib+BeautifulSoup──▶ sentences (with char offsets)
                                        │
audio ──WhisperX (Whisper + wav2vec2)──▶ words with timestamps
                                        │
                                        ▼
              match transcript words to EPUB words (anchored diff)
                                        │
                                        ▼
                 char range ↔ audio time range  ──▶  SQLite
                                        │
                                        ▼
              text_to_audio() / audio_to_text() queries
```

1. **Parse** the EPUB in spine (reading) order, strip markup, and split into
   sentences with [`pysbd`](https://github.com/nipunsadvilkar/pySBD).
2. **Track offsets**: sentences are joined with newlines into a *canonical text*;
   each sentence records its `[char_start, char_end)` range in that text.
3. **Transcribe** the audio with [WhisperX](https://github.com/m-bain/whisperX):
   Whisper speech recognition plus wav2vec2 word-level timing.
4. **Match** the transcript to the EPUB words: find word 5-grams that occur once
   in both texts (anchors), keep the longest in-order chain, then diff only the
   gaps with `difflib`. Each sentence takes the timing of the words it matched.
   A sentence needs at least half its words matched (`--min-coverage`) to be
   timed; sentences the narrator skipped or changed are left untimed instead of
   throwing the rest of the alignment off.
5. **Store** each sentence's char range ↔ audio time range (ms) in SQLite.

### What a `char_offset` means

A `char_offset` is an index into a book's **canonical text**: the normalized,
newline-joined sentence stream that was aligned and stored. Offsets are Python
string (Unicode code-point) positions — not raw EPUB bytes and not UTF-16 code
units. The canonical text is saved on the `books` row (with a SHA-256 and
length) so any offset can be resolved back to its exact substring. If you feed
these offsets to a JavaScript reader (which uses UTF-16), convert accordingly
for text containing astral characters.

## Install

Core (parsing + lookups + tests) — works anywhere, no GPU:

```bash
cd tools/epub-audio-sync
pip install -r requirements.txt
```

Alignment (only needed for `sync`) also needs WhisperX, which has no release for
Python 3.14 yet (pip then fails on `ctranslate2==4.4.0`). Use Python 3.13 in a
virtual environment, e.g. on Windows `py install 3.13`, `py -V:3.13 -m venv .venv`,
then activate it. WhisperX installs PyTorch
(a large download), and `ffmpeg` on the PATH. A GPU is faster but not required.

```bash
pip install -r requirements-align.txt
python -m epub_audio_sync sync book.epub book.m4b \
    --transcript-cache book.transcript.json   # reuse: skips transcription
```

Options: `--whisper-model` (default `small`; `large-v3` on a GPU), `--device`
(`cpu`/`cuda`), `--compute-type` (`int8` on CPU, `float16` on GPU),
`--min-coverage`, `--language`, `--threads` (CPU threads for Whisper; default
one per physical core, at least 4, where WhisperX on its own uses 4),
`--allow-sleep`.

While a map is being made (from the command line or the GUI) the computer is
kept from going to sleep; the screen can still turn off. This uses
`SetThreadExecutionState` on Windows, `caffeinate` on macOS and
`systemd-inhibit` on Linux, and is released when the run ends, fails or is
canceled. Pass `--allow-sleep` to turn it off.

## Desktop GUI: make maps on your own computer, upload to the server

If your Audiobookshelf server has no GPU (or no aligner installed), make the map
on a desktop and upload it. The GUI does both in a browser window:

On Windows you can also double-click `start-gui.cmd` in this folder: it uses the
`.venv` next to it when there is one, opens the browser, and keeps running in
its window (close the window to stop the GUI).

```bash
source .venv/Scripts/activate
python -m epub_audio_sync gui          # opens http://127.0.0.1:8765/?t=<token>
python -m epub_audio_sync gui --no-browser --port 9000
```

1. **Files**: pick the EPUB and the audio file(s) (several files are one timeline,
   so put them in playing order). The sync map is saved next to the EPUB by default.
2. **Settings**: *CPU threads* (0 = automatic, one per physical core) and a *preset* menu (CPU fast / better, GPU 4 GB / 8 GB / 10 GB+) fills
   the model, device and compute type; every field stays editable, and editing one
   switches the menu to *Custom*. "Reuse the transcript" skips the slow transcription
   when you re-run with the same audio, model and language (the cache file name holds
   a fingerprint of those, so changing any of them re-transcribes).
3. **Make the map**: a progress bar follows the tool's own progress events
   (transcribing, timing each word, matching), with elapsed time, a log and **Cancel**.
   It reports how many sentences were timed; under 90% usually means the wrong
   files or a heavily abridged/changed text.
   After each 30-minute chunk it shows an estimate: the share of sentences timed
   between the first and last sentence heard so far. After an hour of audio this
   is enough to catch the wrong book, edition or file order; problems later in
   the book only show when the run gets there. *Test run: first N minutes* stops
   after that much audio and reports the same number without saving a map
   (handy for comparing models on the same hour; the transcript cache is not
   used). Command line: `--test-minutes N`.
   **Add to queue** instead saves the current files and settings as one book and
   clears the files for the next one; queued books run one after another (the
   computer is kept awake during each run). Cancel stops only the running book.
   A *Finished* list shows each result with a button to pick its map for upload.
   The queue lives in the GUI process, so closing the GUI drops books that have
   not started.
4. **Upload**: server address and an API token of an **admin** account, then choose
   the library and book. The upload goes through the same checks as the server API.
   You can also upload a map you made earlier by choosing its file.

How it is kept safe: the GUI listens on `127.0.0.1` only, every request needs the
random token in the printed address, and requests with another `Host`/`Origin` are
refused, so other web pages cannot use it to browse your files or start jobs.
Your ebook and audio never leave the computer; the only network use is the one-off
model download and the upload. Usage telemetry of the libraries it uses (pyannote,
Hugging Face Hub) is switched off unless you set those variables yourself.

**Windows with an NVIDIA GPU** (not tested by the author, who had no GPU or Windows
machine): run everything inside WSL2 (Ubuntu) with a current NVIDIA Windows driver,
install a CUDA build of PyTorch first (see pytorch.org for the command that matches
your driver), then `pip install -r requirements-align.txt` and `sudo apt install ffmpeg`.
Open the printed address in your Windows browser; your Windows drives are under
`/mnt/c/...` in the file picker. On a 4 GB card start with the *GPU, 4 GB* preset and
switch the compute type to `int8` if it runs out of memory. The GPU presets are
untested guesses from the libraries' documentation.

## Measured results

Measured on one book (*All Systems Red*, 198 min, 31.8k words, 1,970 sentences;
CPU only, 4 cores, WhisperX `small` int8):

| | |
|---|---|
| Transcription | 28 min for the whole book (about 7x real time) |
| Sentences timed | 1,939 of 1,970 (98.4%); 5 untimed sentences fall inside the covered range (all 3-word sentences like "Ratthi sighed."), 26 lie before the first / after the last timed one (not inspected; probably front and back matter) |
| Matching step | 0.13 s |
| Transcript cache | 1.8 MB JSON (320 KB gzipped), about 59 bytes per word |

Accuracy of the word times was only spot-checked against the transcript text,
not against a hand-timed reference, and this is one book. Only the `small` model
on CPU has been tried.

Known gaps: numerals ("1984" vs "nineteen eighty-four") never match;
transcription is not resumable. Audio is decoded and transcribed in 30-minute
chunks (with 15 s of overlap for context), so a 20+ hour file needs only a few
hundred MB for audio; before this, a 21-hour book failed with "Unable to
allocate 4.46 GiB".

### Why not Aeneas

This tool originally used Aeneas (TTS + DTW forced alignment) and it was removed
after a comparison on the same book. Run as one task over the whole 198-minute
audiobook it took 67 s but drifted: within 1 s for the first ~25 min, 75 s off at
25%, and 3-4 min off from the midpoint to the end. A spot check showed the audio
at an Aeneas-placed late sentence was a passage from much earlier in the book.
It also pinned the first sentence to 0 s because the audio opens with a 31 s
spoken Audible intro that is not in the EPUB, which WhisperX skips. When given
only the matching text for a 10-minute clip, the two agreed closely (median start
difference 60 ms), so the problem is mismatch between audio and text, which real
audiobook/ebook pairs always have. Splitting the book into chapters first might
have helped Aeneas; that was not tried.

Environment notes: `whisperx` needs NLTK Punkt data for sentence splitting; when it cannot be
loaded (offline, or NLTK 3.10 refusing it) `transcribe()` falls back to treating
each segment as one sentence, which does not change word times. If model
downloads fail behind a proxy, try `HF_HUB_DISABLE_XET=1`.

## Usage

Run as a module:

```bash
python -m epub_audio_sync [--db PATH] [-v] <command> ...
```

The database path defaults to `$SYNC_DB` or `./sync.db`.

| Command | Description |
| --- | --- |
| `sync <epub_path> <audio_path>... [--title T] [--language eng] [--transcript-cache JSON] [--offsets-ms N,N] [--export MAP.json] [--no-db] [--json-events]` | Align one or more audio files (played in the order given, as one timeline) and populate the DB (prints the new `book_id`), and/or write the section-based sync map used by the server/reader (`--export`). |
| `lookup text <book_id> <char_offset>` | Print the audio timestamp (ms) for a character offset. |
| `lookup audio <book_id> <timestamp_ms>` | Print the character offset for an audio timestamp. |
| `position get <book_id>` | Print the last saved reading position. |
| `position set <book_id> <char_offset> <timestamp_ms>` | Save the current reading position. |

Example:

```bash
BOOK_ID=$(python -m epub_audio_sync sync book.epub book.m4b)
python -m epub_audio_sync lookup text  "$BOOK_ID" 12000   # -> e.g. 431200  (ms)
python -m epub_audio_sync lookup audio "$BOOK_ID" 431200  # -> e.g. 11987   (char)
python -m epub_audio_sync position set "$BOOK_ID" 12000 431200
python -m epub_audio_sync position get "$BOOK_ID"
```

Lookups print just the number to stdout (script-friendly); logs and warnings go
to stderr. Exit code is `1` when there is no mapping / book / saved position.

### Sync map export and machine mode

`--export MAP.json` writes the version-1 sync map described in
`INTEGRATION_PLAN.md`: per EPUB section, `[nsStart, nsEnd, startMs, endMs]`
rows where offsets count non-whitespace characters and times are on the
whole-audiobook timeline. The tool refuses to write a map whose sentence text
does not match the sections' text, and re-checks the invariants before writing.

For multi-file audiobooks pass every file in playing order. Offsets default to
cumulative ffprobe durations; pass `--offsets-ms` to use the player's own.

`--json-events` (requires `--export`) prints JSON lines on stdout for a
supervisor: `{"event":"progress","stage","percent",...}`, then
`{"event":"done",...}` or `{"event":"error","message"}`. SIGTERM prints
`{"event":"canceled"}` and exits 143.

## Robustness

- **Gaps** between aligned fragments are preserved; lookups that land in a gap
  return the nearest fragment boundary rather than failing.
- **Overlaps** and zero/negative-duration fragments from alignment are repaired
  (clamped or dropped) with logged warnings — the tool never crashes on messy
  alignment output.
- Re-running `sync` on the same EPUB updates the existing book row and replaces
  its sync map (idempotent).

## Development

```bash
pip install -r requirements.txt pytest
python -m pytest
```

The test suite covers the schema, both query directions (including gap and
overlap handling), the char-offset invariant, and the transcript-to-EPUB matcher
(synthetic transcripts with skipped passages and recognition errors) — all
without requiring WhisperX or a real audio file.
