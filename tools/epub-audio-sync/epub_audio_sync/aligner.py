"""Alignment via speech recognition (WhisperX) plus text matching.

The aligner *listens* to the audio instead of forcing the known text onto it:

1. :func:`transcribe` runs WhisperX (Whisper ASR + wav2vec2 word alignment) and
   returns word-level timestamps. ``whisperx`` is imported lazily, so the rest
   of the tool and the test suite work without torch installed.
2. :func:`match_fragments` aligns the transcript's word sequence against the
   EPUB's word sequence and gives every EPUB sentence the timestamps of the
   transcript words it matched. This step is pure Python and unit-tested.

Because matching tolerates differences, sentences the narrator skipped, added
or read differently simply end up with no timing (a gap) instead of dragging the
rest of the alignment off course. (Forced aligners such as Aeneas, which this
tool used earlier, drift on real audiobook/ebook pairs: see the README.)

Matching strategy (keeps the cost near-linear on book-length input):

* Find word 5-grams that occur exactly once in both texts ("anchors").
* Keep the longest chain of anchors that is in order in both texts (LIS).
* Diff only the gaps between anchors with :class:`difflib.SequenceMatcher`.
"""

from __future__ import annotations

import bisect
import json
import logging
import os
import re
import subprocess
from dataclasses import asdict, dataclass, replace
from difflib import SequenceMatcher
from typing import Callable, Dict, List, Optional, Sequence, Tuple

from .epub_parser import to_iso2
from .models import AudioFile, SyncFragment, TextFragment

log = logging.getLogger(__name__)

_TOKEN_RE = re.compile(r"[^\W_]+(?:['’][^\W_]+)*", re.UNICODE)

ANCHOR_N = 5
# Largest gap (len_a * len_b) handed to SequenceMatcher; bigger gaps are left
# unmatched rather than risking minutes of quadratic diffing.
MAX_GAP_CELLS = 4_000_000


@dataclass(frozen=True)
class TimedWord:
    """One recognized word with its audio time range in milliseconds."""

    text: str
    start_ms: int
    end_ms: int


def tokenize(text: str) -> List[str]:
    """Lowercase word tokens; apostrophes normalized, punctuation dropped."""
    return [m.group().lower().replace("’", "'") for m in _TOKEN_RE.finditer(text)]


# --------------------------------------------------------------------------
# Transcription (needs whisperx)
# --------------------------------------------------------------------------

class _WholeSegmentSplitter:
    """Stand-in for NLTK's Punkt splitter: treats each segment as one sentence."""

    def span_tokenize(self, text: str):
        return [(0, len(text))] if text else []


def _ensure_sentence_splitter() -> None:
    """Work around WhisperX failing when NLTK's Punkt data is unusable.

    ``whisperx.align`` loads a Punkt sentence splitter only to subdivide
    segments. It breaks if the data cannot be downloaded (offline/firewalled
    hosts) or if the installed NLTK refuses to load it ("Security Violation").
    We only consume word timestamps, so when loading fails we substitute a
    splitter that returns each segment whole. Word timings are unaffected.
    """
    import whisperx.alignment as wa

    try:
        wa.nltk_load("tokenizers/punkt_tab/english.pickle")
    except Exception as exc:
        log.warning("NLTK Punkt unavailable (%s); using whole-segment splitter",
                    type(exc).__name__)
        wa.nltk_load = lambda *_a, **_k: _WholeSegmentSplitter()


# progress(stage, overall_percent 0-100, file_index (1-based), file_count)
ProgressFn = Callable[[str, float, int, int], None]

# Share of one file's time attributed to transcription vs. word alignment.
_TRANSCRIBE_SHARE = 0.8


def probe_duration_ms(path: str) -> int:
    """Duration of an audio file in milliseconds, via ffprobe."""
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=nw=1:nk=1", path],
            capture_output=True, text=True, check=True,
        ).stdout.strip()
        return int(round(float(out) * 1000))
    except FileNotFoundError:
        raise RuntimeError("ffprobe not found; install ffmpeg") from None
    except (subprocess.CalledProcessError, ValueError) as exc:
        raise RuntimeError(f"could not read the duration of {path}: {exc}") from None


def plan_audio(
    paths: Sequence[str], offsets_ms: Optional[Sequence[int]] = None
) -> List[AudioFile]:
    """Place audio files on one timeline, in the order given.

    Without ``offsets_ms`` each file starts where the previous one ends (using
    ffprobe durations). Pass the offsets when a player/server already defines
    them, so times match its timeline exactly.
    """
    if not paths:
        raise ValueError("no audio files given")
    if offsets_ms is not None:
        if len(offsets_ms) != len(paths):
            raise ValueError(
                f"{len(offsets_ms)} offsets given for {len(paths)} audio files")
        if any(o < 0 for o in offsets_ms) or list(offsets_ms) != sorted(offsets_ms):
            raise ValueError("offsets must be non-negative and in increasing order")
    files: List[AudioFile] = []
    cursor = 0
    for i, path in enumerate(paths):
        duration = probe_duration_ms(path)
        offset = int(offsets_ms[i]) if offsets_ms is not None else cursor
        files.append(AudioFile(path=path, offset_ms=offset, duration_ms=duration))
        cursor = offset + duration
    return files


def shift_words(words: Sequence[TimedWord], offset_ms: int) -> List[TimedWord]:
    """Move word times by ``offset_ms`` (to place a file on the combined timeline)."""
    return [TimedWord(w.text, w.start_ms + offset_ms, w.end_ms + offset_ms)
            for w in words]


def overall_percent(files: Sequence[AudioFile], index: int, within: float) -> float:
    """Overall progress (0-100) when file ``index`` is ``within`` (0-1) done.

    Files are weighted by duration, so a long file moves the bar more.
    """
    total = sum(f.duration_ms for f in files) or 1
    done = sum(f.duration_ms for f in files[:index]) + files[index].duration_ms * within
    return max(0.0, min(100.0, 100.0 * done / total))


# Long files are decoded and transcribed in chunks so memory stays small: a
# whole 20 hour book decoded at once needs several copies of a 4.5 GB array.
# Each chunk is decoded with some padding on both sides so words at a boundary
# keep their context; only words that start inside the chunk proper are kept.
_SAMPLE_RATE = 16000
CHUNK_S = 30 * 60
CHUNK_PAD_S = 15


def chunk_spans(duration_s: float, chunk_s: float = CHUNK_S,
                pad_s: float = CHUNK_PAD_S) -> List[Tuple[float, float, float, float]]:
    """Split ``duration_s`` into chunks.

    Returns ``(keep_start, keep_end, decode_start, decode_end)`` in seconds.
    The keep ranges tile ``[0, duration_s)`` without gaps or overlap; the
    decode ranges add ``pad_s`` on each side, clamped to the file.
    """
    spans = []
    start = 0.0
    while start < duration_s or not spans:
        end = min(start + chunk_s, duration_s)
        spans.append((start, end, max(0.0, start - pad_s), min(duration_s, end + pad_s)))
        if end >= duration_s:
            break
        start = end
    return spans


def decode_audio(path: str, start_s: float, length_s: Optional[float]):
    """Decode part of a file to 16 kHz mono float32 (what WhisperX expects).

    ``length_s=None`` decodes to the end of the file, so audio past a too-short
    probed duration (e.g. a VBR MP3 without a Xing header) is not lost.
    """
    import numpy as np

    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-ss", f"{start_s:.3f}"]
    if length_s is not None:
        cmd += ["-t", f"{length_s:.3f}"]
    cmd += ["-i", path, "-f", "f32le", "-ac", "1", "-ar", str(_SAMPLE_RATE), "-"]
    try:
        out = subprocess.run(cmd, capture_output=True, check=True).stdout
    except FileNotFoundError:
        raise RuntimeError("ffmpeg not found; install ffmpeg") from None
    except subprocess.CalledProcessError as exc:
        raise RuntimeError(f"ffmpeg could not decode {path}: "
                           f"{exc.stderr.decode(errors='replace').strip()}") from None
    # bytearray: a writable buffer, so torch.from_numpy does not warn.
    return np.frombuffer(bytearray(out), np.float32)


def keep_words_in(words: Sequence[TimedWord], start_ms: int,
                  end_ms: int) -> List[TimedWord]:
    """Words whose start falls in ``[start_ms, end_ms)``."""
    return [w for w in words if start_ms <= w.start_ms < end_ms]


def default_threads() -> int:
    """CPU threads for Whisper: about one per physical core.

    WhisperX uses 4 unless told otherwise, which leaves most of a bigger CPU
    idle. ``os.cpu_count()`` counts hyper-threads, which add little here, so
    take half of it (at least 4).
    """
    return max(4, (os.cpu_count() or 4) // 2)


def transcribe(
    audio_files: Sequence[AudioFile],
    language: str = "eng",
    model_name: str = "small",
    device: str = "cpu",
    compute_type: str = "int8",
    batch_size: int = 8,
    progress: Optional[ProgressFn] = None,
    threads: Optional[int] = None,
    limit_ms: Optional[int] = None,
    on_chunk: Optional[Callable[[Sequence[TimedWord]], None]] = None,
) -> List[TimedWord]:
    """Transcribe audio files into word-level timestamps with WhisperX.

    Files are transcribed one after another (models are loaded once) and each
    file's word times are shifted by its ``offset_ms``, so the result is on the
    whole audiobook's timeline.

    Defaults target CPU. On a GPU use ``device="cuda"``,
    ``compute_type="float16"`` and a larger model. Audio is decoded in
    30-minute chunks (about 120 MB each), so file length does not matter.

    ``limit_ms`` transcribes only the start of the combined timeline (a test
    run). ``on_chunk`` is called with all words so far after each chunk.
    """
    import whisperx  # lazy: pulls in torch

    audio_files, truncated = limit_files(audio_files, limit_ms)
    lang = to_iso2(language)
    count = len(audio_files)
    threads = threads or default_threads()
    log.info("Loading WhisperX model %r on %s (%s, %d CPU threads)", model_name,
             device, compute_type, threads)
    model = whisperx.load_model(model_name, device, compute_type=compute_type,
                                language=lang, threads=threads)
    _ensure_sentence_splitter()
    align_model, metadata = whisperx.load_align_model(language_code=lang,
                                                      device=device)

    def report(stage: str, i: int, within: float) -> None:
        if progress:
            progress(stage, overall_percent(audio_files, i, within), i + 1, count)

    words: List[TimedWord] = []
    for i, af in enumerate(audio_files):
        duration_s = af.duration_ms / 1000
        spans = chunk_spans(duration_s)
        log.info("Transcribing file %d/%d (%.1f minutes, %d chunk(s))...", i + 1,
                 count, duration_s / 60, len(spans))
        report("transcribe", i, 0.0)
        for c, (keep0, keep1, dec0, dec1) in enumerate(spans):
            share0 = (keep0 / duration_s) if duration_s else 0.0
            share = ((keep1 - keep0) / duration_s) if duration_s else 1.0

            def within(stage_pct: float, phase0: float, phase: float,
                       share0=share0, share=share) -> float:
                return share0 + share * (phase0 + phase * stage_pct / 100)

            last = c == len(spans) - 1
            to_end = last and not truncated[i]
            audio = decode_audio(af.path, dec0, None if to_end else dec1 - dec0)
            if len(audio) == 0:
                continue
            log.info("Chunk %d/%d (%.0f-%.0f min)", c + 1, len(spans),
                     keep0 / 60, keep1 / 60)
            result = model.transcribe(
                audio, batch_size=batch_size, language=lang,
                progress_callback=lambda pct, i=i, w=within: report(
                    "transcribe", i, w(pct, 0.0, _TRANSCRIBE_SHARE)))
            aligned = whisperx.align(
                result["segments"], align_model, metadata, audio, device,
                return_char_alignments=False,
                progress_callback=lambda pct, i=i, w=within: report(
                    "align", i, w(pct, _TRANSCRIBE_SHARE, 1 - _TRANSCRIBE_SHARE)))
            chunk_words = shift_words(words_from_whisperx(aligned.get("segments", [])),
                                      int(round(dec0 * 1000)))
            words.extend(shift_words(
                keep_words_in(chunk_words, int(round(keep0 * 1000)),
                              2 ** 62 if to_end else int(round(keep1 * 1000))),
                af.offset_ms))
            del audio, result, aligned
            if on_chunk:
                on_chunk(words)
        report("align", i, 1.0)
    return words


def limit_files(audio_files: Sequence[AudioFile], limit_ms: Optional[int]
                ) -> Tuple[List[AudioFile], List[bool]]:
    """Cut the timeline to its first ``limit_ms`` (None: keep all).

    Returns the files that start before the limit, the last one shortened,
    and for each whether it was shortened.
    """
    if not limit_ms or limit_ms <= 0:
        return list(audio_files), [False] * len(audio_files)
    files: List[AudioFile] = []
    cut: List[bool] = []
    for af in audio_files:
        room = limit_ms - af.offset_ms
        if room <= 0:
            break
        if af.duration_ms > room:
            files.append(replace(af, duration_ms=room))
            cut.append(True)
        else:
            files.append(af)
            cut.append(False)
    return files, cut


def estimate_coverage(text_fragments: Sequence[TextFragment],
                      rows: Sequence[SyncFragment]) -> dict:
    """Share of sentences timed between the first and last sentence heard.

    Used while a book is still being transcribed (and for test runs): only the
    stretch of the book the audio has reached so far counts, and the front
    matter before the first timed sentence is left out, since narrators skip it.
    """
    timed_starts = {r.char_offset_start for r in rows}
    idx = [i for i, tf in enumerate(text_fragments) if tf.char_start in timed_starts]
    if not idx:
        return {"coverage": 0.0, "timed": 0, "sentences": 0}
    span = [tf for tf in text_fragments[idx[0]:idx[-1] + 1] if tokenize(tf.text)]
    timed = sum(1 for tf in span if tf.char_start in timed_starts)
    return {"coverage": round(timed / len(span), 4) if span else 0.0,
            "timed": timed, "sentences": len(span)}


def words_from_whisperx(segments: Sequence[dict]) -> List[TimedWord]:
    """Flatten WhisperX segments to :class:`TimedWord`.

    WhisperX omits ``start``/``end`` on words it could not align (typically
    numerals and symbols); those are skipped here and simply do not anchor.
    """
    words: List[TimedWord] = []
    for seg in segments:
        for w in seg.get("words", []):
            if "start" not in w or "end" not in w or not w.get("word"):
                continue
            words.append(TimedWord(
                text=w["word"],
                start_ms=int(round(float(w["start"]) * 1000)),
                end_ms=int(round(float(w["end"]) * 1000)),
            ))
    return words


def save_words(words: Sequence[TimedWord], path: str) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        json.dump([asdict(w) for w in words], fh)


def load_words(path: str) -> List[TimedWord]:
    with open(path, encoding="utf-8") as fh:
        return [TimedWord(**d) for d in json.load(fh)]


# --------------------------------------------------------------------------
# Matching (pure Python)
# --------------------------------------------------------------------------

def _longest_increasing(pairs: List[Tuple[int, int]]) -> List[Tuple[int, int]]:
    """Longest chain of ``(b, a)`` pairs strictly increasing in both fields.

    ``pairs`` must be sorted by ``b`` and have distinct ``b`` values.
    """
    tails: List[int] = []        # smallest tail `a` for each chain length
    tail_idx: List[int] = []     # index into pairs of that tail
    prev = [-1] * len(pairs)
    for i, (_, a) in enumerate(pairs):
        pos = bisect.bisect_left(tails, a)
        if pos == len(tails):
            tails.append(a)
            tail_idx.append(i)
        else:
            tails[pos] = a
            tail_idx[pos] = i
        prev[i] = tail_idx[pos - 1] if pos > 0 else -1
    chain: List[Tuple[int, int]] = []
    i = tail_idx[-1] if tail_idx else -1
    while i != -1:
        chain.append(pairs[i])
        i = prev[i]
    chain.reverse()
    return chain


def _anchors(b: Sequence[str], a: Sequence[str], n: int) -> List[Tuple[int, int]]:
    """In-order ``(b_pos, a_pos)`` starts of n-grams unique in both texts."""
    if len(b) < n or len(a) < n:
        return []

    def counts(seq):
        seen: Dict[tuple, List[int]] = {}
        for i in range(len(seq) - n + 1):
            seen.setdefault(tuple(seq[i:i + n]), []).append(i)
        return seen

    b_grams, a_grams = counts(b), counts(a)
    pairs = [
        (pos[0], a_grams[g][0])
        for g, pos in b_grams.items()
        if len(pos) == 1 and len(a_grams.get(g, ())) == 1
    ]
    pairs.sort()
    return _longest_increasing(pairs)


def match_tokens(b: Sequence[str], a: Sequence[str],
                 anchor_n: int = ANCHOR_N) -> List[Tuple[int, int]]:
    """Return monotone ``(b_index, a_index)`` pairs of equal tokens."""
    matches: List[Tuple[int, int]] = []

    def diff_gap(b0: int, b1: int, a0: int, a1: int) -> None:
        if b1 <= b0 or a1 <= a0:
            return
        if (b1 - b0) * (a1 - a0) > MAX_GAP_CELLS:
            log.warning("Skipping oversized gap (%d book words x %d audio words)",
                        b1 - b0, a1 - a0)
            return
        sm = SequenceMatcher(None, b[b0:b1], a[a0:a1], autojunk=False)
        for blk in sm.get_matching_blocks():
            for k in range(blk.size):
                matches.append((b0 + blk.a + k, a0 + blk.b + k))

    bc = ac = 0  # first book/audio index not yet covered
    for bp, ap in _anchors(b, a, anchor_n):
        # Overlapping anchors: only take the part past what is already covered.
        skip = max(0, bc - bp, ac - ap)
        if skip >= anchor_n:
            continue
        if skip == 0:
            diff_gap(bc, bp, ac, ap)
        for k in range(skip, anchor_n):
            matches.append((bp + k, ap + k))
        bc, ac = bp + anchor_n, ap + anchor_n
    diff_gap(bc, len(b), ac, len(a))
    return matches


def match_fragments(
    text_fragments: Sequence[TextFragment],
    words: Sequence[TimedWord],
    min_coverage: float = 0.5,
) -> List[SyncFragment]:
    """Give each EPUB sentence the timing of the transcript words it matched.

    A sentence is kept only if at least ``min_coverage`` of its words matched;
    otherwise it is left without timing (a gap), which the query layer bridges
    with nearest-fragment lookup.
    """
    book_tokens: List[str] = []
    frag_ranges: List[Tuple[int, int]] = []
    for tf in text_fragments:
        start = len(book_tokens)
        book_tokens.extend(tokenize(tf.text))
        frag_ranges.append((start, len(book_tokens)))

    audio_tokens: List[str] = []
    audio_times: List[Tuple[int, int]] = []
    for w in words:
        for tok in tokenize(w.text):
            audio_tokens.append(tok)
            audio_times.append((w.start_ms, w.end_ms))

    matched: Dict[int, int] = dict(match_tokens(book_tokens, audio_tokens))
    log.info("Matched %d of %d book words (%d transcript words)",
             len(matched), len(book_tokens), len(audio_tokens))

    rows: List[SyncFragment] = []
    for tf, (t0, t1) in zip(text_fragments, frag_ranges):
        total = t1 - t0
        hits = [matched[i] for i in range(t0, t1) if i in matched]
        if total == 0 or not hits or len(hits) / total < min_coverage:
            continue
        rows.append(SyncFragment(
            char_offset_start=tf.char_start,
            char_offset_end=tf.char_end,
            audio_start_ms=audio_times[hits[0]][0],
            audio_end_ms=audio_times[hits[-1]][1],
        ))
    return rows


def sanitize_fragments(rows: List[SyncFragment]) -> List[SyncFragment]:
    """Repair gaps / overlaps from alignment. Logs warnings, never raises.

    - end < start (zero/negative duration): dropped with a warning.
    - overlap (start < previous end): start clamped up to previous end; if that
      inverts the fragment it is dropped.
    - gap (start > previous end): preserved; queries bridge gaps via nearest
      fragment fallback. Logged at DEBUG since gaps are normal (silence).
    """
    ordered = sorted(rows, key=lambda r: (r.audio_start_ms, r.audio_end_ms))
    cleaned: List[SyncFragment] = []
    prev: Optional[SyncFragment] = None
    for r in ordered:
        if r.audio_end_ms < r.audio_start_ms:
            log.warning(
                "Fragment chars [%d,%d) has end < start (%d < %d); dropping",
                r.char_offset_start, r.char_offset_end,
                r.audio_end_ms, r.audio_start_ms,
            )
            continue
        if prev is not None:
            if r.audio_start_ms < prev.audio_end_ms:
                overlap = prev.audio_end_ms - r.audio_start_ms
                log.warning(
                    "Overlap of %d ms (start %d < previous end %d); clamping",
                    overlap, r.audio_start_ms, prev.audio_end_ms,
                )
                r.audio_start_ms = prev.audio_end_ms
                if r.audio_end_ms < r.audio_start_ms:
                    log.warning(
                        "Fragment chars [%d,%d) collapsed after clamp; dropping",
                        r.char_offset_start, r.char_offset_end,
                    )
                    continue
            elif r.audio_start_ms > prev.audio_end_ms:
                log.debug(
                    "Gap of %d ms between fragments (audio %d -> %d)",
                    r.audio_start_ms - prev.audio_end_ms,
                    prev.audio_end_ms, r.audio_start_ms,
                )
        cleaned.append(r)
        prev = r
    return cleaned


def align(
    text_fragments: List[TextFragment],
    audio_files: Sequence[AudioFile],
    language: str = "eng",
    model_name: str = "small",
    device: str = "cpu",
    compute_type: str = "int8",
    min_coverage: float = 0.5,
    transcript_cache: Optional[str] = None,
    progress: Optional[ProgressFn] = None,
    threads: Optional[int] = None,
    limit_ms: Optional[int] = None,
    on_estimate: Optional[Callable[[dict], None]] = None,
) -> List[SyncFragment]:
    """Transcribe with WhisperX and match to the EPUB text.

    If ``transcript_cache`` names an existing JSON file it is used instead of
    transcribing again (transcription is the slow step; matching takes
    seconds). Otherwise the transcript is written there after transcribing. The
    cache holds times on the combined timeline, so it is only valid for the same
    audio files in the same order.

    ``limit_ms`` makes a test run over the start of the audio only; the cache
    is neither read nor written then. ``on_estimate`` gets
    :func:`estimate_coverage` after each transcribed chunk.
    """
    def on_chunk(words: Sequence[TimedWord]) -> None:
        try:
            est = estimate_coverage(text_fragments,
                                    match_fragments(text_fragments, words, min_coverage))
            est["audioMs"] = words[-1].end_ms if words else 0
            on_estimate(est)
        except Exception as exc:  # an estimate must never stop the run
            log.warning("Could not estimate coverage: %s", exc)

    if limit_ms:
        transcript_cache = None
    if transcript_cache and os.path.exists(transcript_cache):
        log.info("Using cached transcript %s", transcript_cache)
        words = load_words(transcript_cache)
        if progress:
            progress("match", 100.0, len(audio_files), len(audio_files))
    else:
        words = transcribe(audio_files, language, model_name, device, compute_type,
                           progress=progress, threads=threads, limit_ms=limit_ms,
                           on_chunk=on_chunk if on_estimate else None)
        if transcript_cache:
            save_words(words, transcript_cache)
    rows = match_fragments(text_fragments, words, min_coverage)
    return sanitize_fragments(rows)
