"""Tests for the WhisperX transcript-to-EPUB matcher (no whisperx needed)."""

import random

from epub_audio_sync.models import TextFragment
from epub_audio_sync.aligner import (
    TimedWord, load_words, match_fragments, match_tokens, save_words,
    tokenize, words_from_whisperx,
)

WORD_MS = 300
VOCAB = [f"w{i}" for i in range(400)]


def make_book(n_sentences=300, seed=1):
    """Random sentences as TextFragments, plus the token list per sentence."""
    rng = random.Random(seed)
    frags, sent_tokens, pos = [], [], 0
    for i in range(n_sentences):
        toks = [rng.choice(VOCAB) for _ in range(rng.randint(6, 14))]
        text = " ".join(toks).capitalize() + "."
        frags.append(TextFragment(i, text, pos, pos + len(text)))
        sent_tokens.append(toks)
        pos += len(text) + 1
    return frags, sent_tokens


def narrate(sent_tokens, skip=(), errors=0.0, intro=0, seed=2):
    """Simulate a transcript. Returns (words, true_start_ms per spoken sentence)."""
    rng = random.Random(seed)
    words, truth, t = [], {}, 0
    for _ in range(intro):
        words.append(TimedWord("welcome", t, t + WORD_MS))
        t += WORD_MS
    for i, toks in enumerate(sent_tokens):
        if i in skip:
            continue
        truth[i] = t
        for tok in toks:
            if rng.random() < errors:
                tok = "mishear" + tok
            words.append(TimedWord(tok + ",", t, t + WORD_MS))  # ASR adds punctuation
            t += WORD_MS
    return words, truth


def test_tokenize_normalizes_case_punctuation_and_apostrophes():
    assert tokenize("Don’t STOP, well-known!") == ["don't", "stop", "well", "known"]


def test_match_tokens_is_monotone_and_exact_on_identical_input():
    toks = [f"t{i % 37}x{i}" for i in range(200)]
    m = match_tokens(toks, toks)
    assert m == [(i, i) for i in range(200)]


def test_perfect_transcript_times_every_sentence_exactly():
    frags, sents = make_book()
    words, truth = narrate(sents)
    rows = match_fragments(frags, words)
    assert len(rows) == len(frags)
    for r, i in zip(rows, range(len(frags))):
        assert r.audio_start_ms == truth[i]


def test_skipped_sentences_are_left_untimed_and_others_stay_correct():
    frags, sents = make_book()
    skip = set(range(100, 110))
    words, truth = narrate(sents, skip=skip, intro=30)
    rows = {r.char_offset_start: r for r in match_fragments(frags, words)}
    for i, f in enumerate(frags):
        if i in skip:
            assert f.char_start not in rows
        else:
            assert rows[f.char_start].audio_start_ms == truth[i]


def test_asr_errors_degrade_gracefully():
    frags, sents = make_book()
    words, truth = narrate(sents, errors=0.05)
    rows = {r.char_offset_start: r for r in match_fragments(frags, words)}
    assert len(rows) > 0.95 * len(frags)
    # A sentence whose first word was misheard starts one word late at most
    # a few words; never a wild jump.
    for i, f in enumerate(frags):
        if f.char_start in rows:
            assert abs(rows[f.char_start].audio_start_ms - truth[i]) <= 5 * WORD_MS


def test_min_coverage_threshold():
    frags, sents = make_book(n_sentences=60)
    words, _ = narrate(sents)
    # Sentence 30: mishear 2 of every 3 words in the transcript.
    n0 = sum(len(t) for t in sents[:30])
    for k in range(len(sents[30])):
        if k % 3 != 0:
            w = words[n0 + k]
            words[n0 + k] = TimedWord("zz" + w.text, w.start_ms, w.end_ms)
    strict = {r.char_offset_start for r in match_fragments(frags, words, 0.5)}
    loose = {r.char_offset_start for r in match_fragments(frags, words, 0.2)}
    assert frags[30].char_start not in strict
    assert frags[30].char_start in loose


def test_book_scale_runs_fast():
    import time
    frags, sents = make_book(n_sentences=10000)   # ~100k words
    words, truth = narrate(sents, skip=set(range(5000, 5100)), errors=0.03, intro=50)
    t0 = time.time()
    rows = match_fragments(frags, words)
    assert time.time() - t0 < 20
    assert len(rows) > 0.9 * 9900


def test_empty_inputs():
    assert match_fragments([], []) == []
    assert match_tokens([], ["a"]) == []


def test_words_from_whisperx_skips_unaligned_words():
    segs = [{"words": [
        {"word": "Hello", "start": 0.5, "end": 0.9},
        {"word": "1984"},                      # numeral: no timing
        {"word": "world", "start": 1.0, "end": 1.4},
    ]}]
    assert words_from_whisperx(segs) == [
        TimedWord("Hello", 500, 900), TimedWord("world", 1000, 1400)
    ]


def test_transcript_cache_roundtrip(tmp_path):
    words = [TimedWord("a", 0, 10), TimedWord("b", 10, 20)]
    p = str(tmp_path / "t.json")
    save_words(words, p)
    assert load_words(p) == words


def test_whole_segment_splitter_fallback():
    from epub_audio_sync.aligner import _WholeSegmentSplitter
    sp = _WholeSegmentSplitter()
    assert sp.span_tokenize("One. Two.") == [(0, 9)]
    assert sp.span_tokenize("") == []


def test_chunk_spans_tile_the_file_with_padding():
    from epub_audio_sync.aligner import chunk_spans
    spans = chunk_spans(4000.0, chunk_s=1800, pad_s=15)
    assert [(a, b) for a, b, _, _ in spans] == [(0, 1800), (1800, 3600), (3600, 4000)]
    assert spans[0][2:] == (0.0, 1815)
    assert spans[1][2:] == (1785, 3615)
    assert spans[2][2:] == (3585, 4000.0)
    assert chunk_spans(0.0) == [(0.0, 0.0, 0.0, 0.0)]
    assert len(chunk_spans(1800.0, chunk_s=1800)) == 1


def test_keep_words_in_uses_start_time():
    from epub_audio_sync.aligner import TimedWord, keep_words_in
    ws = [TimedWord("a", 990, 1010), TimedWord("b", 1000, 1200), TimedWord("c", 2000, 2100)]
    assert [w.text for w in keep_words_in(ws, 1000, 2000)] == ["b"]


def test_decode_audio_reads_a_slice(tmp_path):
    import shutil, subprocess
    import pytest
    if not shutil.which("ffmpeg"):
        pytest.skip("ffmpeg not installed")
    from epub_audio_sync.aligner import decode_audio
    wav = tmp_path / "t.wav"
    subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=d=5",
                    "-ar", "16000", str(wav)], check=True)
    assert abs(len(decode_audio(str(wav), 1.0, 2.0)) - 32000) <= 16
    assert abs(len(decode_audio(str(wav), 3.0, None)) - 32000) <= 16


def test_transcribe_stitches_chunks_without_gaps_or_repeats(monkeypatch):
    """Fake WhisperX: one word per second of decoded audio, named by its
    absolute second, so stitched output must be exactly 0..duration-1."""
    import sys, types
    import numpy as np
    from epub_audio_sync import aligner
    from epub_audio_sync.models import AudioFile

    decoded = {}

    def fake_decode(path, start_s, length_s):
        n = int(((length_s if length_s is not None else 100.0 - start_s)) * 16000)
        audio = np.zeros(n, np.float32)
        decoded[id(audio)] = start_s
        return audio

    class Model:
        def transcribe(self, audio, **kw):
            start = decoded[id(audio)]
            secs = len(audio) // 16000
            return {"segments": [{"words": [
                {"word": f"w{int(start) + s}", "start": s, "end": s + 0.5}
                for s in range(secs)]}], "_audio": audio}

    fake = types.SimpleNamespace(
        load_model=lambda *a, **k: Model(),
        load_align_model=lambda **k: (None, None),
        align=lambda segs, *a, **k: {"segments": segs})
    monkeypatch.setitem(sys.modules, "whisperx", fake)
    monkeypatch.setattr(aligner, "decode_audio", fake_decode)
    monkeypatch.setattr(aligner, "_ensure_sentence_splitter", lambda: None)
    monkeypatch.setattr(aligner, "CHUNK_S", 30)
    monkeypatch.setattr(aligner, "CHUNK_PAD_S", 5)
    monkeypatch.setattr(aligner.chunk_spans, "__defaults__", (30, 5))

    files = [AudioFile(path="a", offset_ms=0, duration_ms=100_000),
             AudioFile(path="b", offset_ms=100_000, duration_ms=100_000)]
    words = aligner.transcribe(files)
    assert [w.text for w in words] == [f"w{s}" for s in range(100)] * 2
    assert [w.start_ms for w in words] == [s * 1000 for s in range(200)]
