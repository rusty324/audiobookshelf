import copy
import json

import pytest
from ebooklib import epub

from epub_audio_sync import aligner, cli, syncmap
from epub_audio_sync.epub_parser import parse_epub_full
from epub_audio_sync.models import AudioFile, SyncFragment


def make_epub(path, chapters):
    book = epub.EpubBook()
    book.set_identifier("id")
    book.set_title("Tiny")
    book.set_language("en")
    items = []
    for i, body in enumerate(chapters):
        c = epub.EpubHtml(title=f"c{i}", file_name=f"c{i}.xhtml", lang="en")
        c.content = f"<html><body>{body}</body></html>"
        book.add_item(c)
        items.append(c)
    book.toc = items
    book.add_item(epub.EpubNcx())
    book.add_item(epub.EpubNav())
    book.spine = ["nav"] + items
    epub.write_epub(str(path), book)


@pytest.fixture
def tiny(tmp_path):
    p = tmp_path / "tiny.epub"
    make_epub(p, ["<p>Hello there. How are you?</p>", "<p>Fine, thanks. Bye now.</p>"])
    return str(p)


def timed_rows(fragments, skip=()):
    rows = []
    for f in fragments:
        if f.index in skip:
            continue
        rows.append(SyncFragment(f.char_start, f.char_end, f.index * 1000, f.index * 1000 + 900))
    return rows


AUDIO = [AudioFile("/a/one.mp3", 0, 3000), AudioFile("/a/two.mp3", 3000, 3000)]


def test_build_export_maps_sections(tiny):
    parsed = parse_epub_full(tiny, language="en")
    texts = [s.text for s in parsed.sections if s.ns_length]
    assert len(texts) >= 2
    doc = syncmap.build_export(parsed.sections, parsed.fragments,
                               timed_rows(parsed.fragments), AUDIO, "ab" * 32)
    assert syncmap.check_export(doc) == []
    assert doc["coverage"] == 1.0
    assert doc["audio"]["durationMs"] == 6000
    assert [f["name"] for f in doc["audio"]["files"]] == ["one.mp3", "two.mp3"]
    total = sum(len(s["fragments"]) for s in doc["sections"])
    assert total == len(parsed.fragments)
    for s in doc["sections"]:
        if s["fragments"]:
            assert s["fragments"][-1][1] <= s["nsLength"]


def test_untimed_sentences_lower_coverage(tiny):
    parsed = parse_epub_full(tiny, language="en")
    doc = syncmap.build_export(parsed.sections, parsed.fragments,
                               timed_rows(parsed.fragments, skip={1}), AUDIO, "x")
    assert doc["coverage"] == round((len(parsed.fragments) - 1) / len(parsed.fragments), 4)


def test_mismatched_text_is_rejected(tiny):
    parsed = parse_epub_full(tiny, language="en")
    bad = list(parsed.sections)
    from epub_audio_sync.models import Section
    bad[-1] = Section(bad[-1].href, bad[-1].text + " extra words")
    with pytest.raises(ValueError, match="non-whitespace"):
        syncmap.build_export(bad, parsed.fragments, timed_rows(parsed.fragments), AUDIO, "x")


def test_check_export_flags_problems(tiny):
    parsed = parse_epub_full(tiny, language="en")
    doc = syncmap.build_export(parsed.sections, parsed.fragments,
                               timed_rows(parsed.fragments), AUDIO, "x")
    sec = next(s for s in doc["sections"] if len(s["fragments"]) >= 1)
    bad = copy.deepcopy(doc)
    bsec = next(s for s in bad["sections"] if s["href"] == sec["href"])
    bsec["fragments"][0][1] = bsec["nsLength"] + 5
    assert any("outside" in p for p in syncmap.check_export(bad))
    bad = copy.deepcopy(doc)
    bad["audio"]["durationMs"] = 10
    assert any("invalid for duration" in p for p in syncmap.check_export(bad))
    bad = copy.deepcopy(doc)
    bad["version"] = 99
    assert any("version" in p for p in syncmap.check_export(bad))


def test_write_export_roundtrip(tiny, tmp_path):
    parsed = parse_epub_full(tiny, language="en")
    doc = syncmap.build_export(parsed.sections, parsed.fragments,
                               timed_rows(parsed.fragments), AUDIO, "x")
    out = tmp_path / "m.json"
    syncmap.write_export(str(out), doc)
    assert json.loads(out.read_text(encoding="utf-8")) == doc


def test_plan_audio(monkeypatch):
    durs = {"a": 1000, "b": 2500}
    monkeypatch.setattr(aligner, "probe_duration_ms", lambda p: durs[p])
    files = aligner.plan_audio(["a", "b"])
    assert [(f.offset_ms, f.duration_ms) for f in files] == [(0, 1000), (1000, 2500)]
    files = aligner.plan_audio(["a", "b"], [0, 1200])
    assert files[1].offset_ms == 1200
    with pytest.raises(ValueError):
        aligner.plan_audio(["a", "b"], [0])
    with pytest.raises(ValueError):
        aligner.plan_audio(["a", "b"], [500, 100])
    with pytest.raises(ValueError):
        aligner.plan_audio([])


def test_shift_words_and_overall_percent():
    w = [aligner.TimedWord("hi", 10, 20)]
    s = aligner.shift_words(w, 100)
    assert (s[0].start_ms, s[0].end_ms) == (110, 120)
    files = [AudioFile("a", 0, 1000), AudioFile("b", 1000, 3000)]
    assert aligner.overall_percent(files, 0, 0.5) == 12.5
    assert aligner.overall_percent(files, 1, 0.0) == 25.0
    assert aligner.overall_percent(files, 1, 1.0) == 100.0


def fake_align(fragments, audio_files, progress=None, **kw):
    assert len(audio_files) == 2
    if progress:
        progress("transcribe", 50.0, 0, 2)
        progress("transcribe", 50.4, 0, 2)  # same integer percent: not re-emitted
        progress("match", 100.0, 1, 2)
    return timed_rows(fragments)


def test_cli_export_and_events(tiny, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(aligner, "probe_duration_ms", lambda p: 3000)
    monkeypatch.setattr(aligner, "align", fake_align)
    out = tmp_path / "map.json"
    rc = cli.main(["sync", tiny, "a.mp3", "b.mp3", "--export", str(out),
                   "--no-db", "--json-events"])
    assert rc == 0
    events = [json.loads(l) for l in capsys.readouterr().out.splitlines()]
    assert [e["event"] for e in events] == ["progress", "progress", "done"]
    assert events[-1]["coverage"] == 1.0
    doc = json.loads(out.read_text(encoding="utf-8"))
    assert syncmap.check_export(doc) == []


def test_cli_stores_in_db(tiny, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(aligner, "probe_duration_ms", lambda p: 3000)
    monkeypatch.setattr(aligner, "align", fake_align)
    rc = cli.main(["--db", str(tmp_path / "x.db"), "sync", tiny, "a.mp3", "b.mp3"])
    assert rc == 0
    assert capsys.readouterr().out.strip() == "1"


def test_cli_rejects_bad_flag_combos(tiny, capsys):
    assert cli.main(["sync", tiny, "a.mp3", "--json-events"]) == 1
    assert cli.main(["sync", tiny, "a.mp3", "--no-db"]) == 1


def test_cli_error_event(tiny, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(aligner, "probe_duration_ms", lambda p: 3000)

    def boom(*a, **k):
        raise RuntimeError("model exploded")
    monkeypatch.setattr(aligner, "align", boom)
    rc = cli.main(["sync", tiny, "a.mp3", "b.mp3", "--export", str(tmp_path / "m.json"),
                   "--no-db", "--json-events"])
    assert rc != 0
    last = json.loads(capsys.readouterr().out.splitlines()[-1])
    assert last == {"event": "error", "message": "model exploded"}


def test_cli_test_run_reports_estimates_and_writes_nothing(tmp_path, monkeypatch, capsys):
    """End to end through the CLI with transcription faked from the book text."""
    import json
    from epub_audio_sync import aligner, cli
    from epub_audio_sync.aligner import TimedWord

    epub = tmp_path / "book.epub"
    make_epub(str(epub), ["<p>" + " ".join(
        f"Sentence number {i} says something rather different each time {i}." for i in range(40)) + "</p>"])

    def fake_transcribe(files, *a, limit_ms=None, on_chunk=None, **k):
        from epub_audio_sync.epub_parser import parse_epub_full
        text = " ".join(f.text for f in parse_epub_full(str(epub)).fragments)
        words = [TimedWord(w, i * 300, i * 300 + 200) for i, w in enumerate(text.split())]
        half = words[: len(words) // 2]
        if on_chunk:
            on_chunk(half)
        return half

    monkeypatch.setattr(aligner, "transcribe", fake_transcribe)
    monkeypatch.setattr(aligner, "plan_audio", lambda paths, offsets=None: [
        aligner.AudioFile(path=paths[0], offset_ms=0, duration_ms=3_600_000)])
    out = tmp_path / "map.json"
    code = cli.main(["sync", str(epub), "audio.m4b", "--export", str(out), "--no-db",
                     "--json-events", "--test-minutes", "30", "--allow-sleep"])
    assert code == 0 and not out.exists()
    events = [json.loads(l) for l in capsys.readouterr().out.splitlines() if l.startswith("{")]
    est = [e for e in events if e["event"] == "estimate"]
    done = [e for e in events if e["event"] == "done"][0]
    assert est and est[0]["coverage"] == 1.0
    assert done["test"] is True and done["coverage"] == 1.0 and done["sentences"] >= 15
