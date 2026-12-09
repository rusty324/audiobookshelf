"""Tests for the WhisperX transcript-to-EPUB matcher (no whisperx needed)."""

import random

from epub_audio_sync.compare import compare_alignments
from epub_audio_sync.models import SyncFragment, TextFragment
from epub_audio_sync.whisperx_aligner import (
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


def test_compare_alignments_reports_agreement():
    a = [SyncFragment(0, 5, 1000, 2000), SyncFragment(6, 9, 3000, 4000),
         SyncFragment(10, 12, 5000, 6000)]
    b = [SyncFragment(0, 5, 1100, 2000), SyncFragment(6, 9, 9000, 9500)]
    s = compare_alignments(a, b)
    assert (s["fragments_a"], s["fragments_b"], s["fragments_common"]) == (3, 2, 2)
    assert s["max_abs_ms"] == 6000
    assert s["within_500ms"] == 0.5
    assert compare_alignments(a, [])["fragments_common"] == 0


def test_whole_segment_splitter_fallback():
    from epub_audio_sync.whisperx_aligner import _WholeSegmentSplitter
    sp = _WholeSegmentSplitter()
    assert sp.span_tokenize("One. Two.") == [(0, 9)]
    assert sp.span_tokenize("") == []
