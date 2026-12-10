"""The portable sync map: sentences positioned per EPUB section, with audio times.

This is the format a server stores and a reader consumes (version 1)::

    {
      "version": 1,
      "generator": {...},
      "ebook": {"textSha256": "...", "sections": 18},
      "audio": {"durationMs": 11872075,
                "files": [{"name": "book.m4b", "offsetMs": 0, "durationMs": 11872075}]},
      "coverage": 0.984,
      "sections": [
        {"href": "text/part0003.html", "nsLength": 15259,
         "fragments": [[0, 61, 31100, 35200], ...]}
      ]
    }

Fragment rows are ``[nsStart, nsEnd, startMs, endMs]``:

* ``nsStart``/``nsEnd`` count **non-whitespace characters from the start of that
  section** (half-open). Raw character offsets are deliberately not used: this
  tool's text extractor and a browser DOM differ in whitespace only, so only the
  non-whitespace stream is the same on both sides (see ``conformance/``).
* times are milliseconds on the **whole audiobook's** timeline (all files
  concatenated), the same timeline as a player's current time.

A sentence that runs across two sections is clipped to the section it starts in.
"""

from __future__ import annotations

import bisect
import json
import os
from typing import Dict, List, Optional, Sequence

from .models import AudioFile, Section, SyncFragment, TextFragment

FORMAT_VERSION = 1
# Word times can end a hair past the probed duration; allow a little slack.
DURATION_SLACK_MS = 2000


def count_ns(text: str) -> int:
    """Number of non-whitespace characters in ``text``."""
    return sum(1 for c in text if not c.isspace())


def build_export(
    sections: Sequence[Section],
    fragments: Sequence[TextFragment],
    rows: Sequence[SyncFragment],
    audio_files: Sequence[AudioFile],
    text_sha256: str,
    generator: Optional[Dict[str, object]] = None,
) -> Dict[str, object]:
    """Build the version-1 sync map document.

    ``rows`` are the timed sentences (``char_offset_start`` identifies the
    sentence). Raises ``ValueError`` if the sentences and the sections do not
    contain the same non-whitespace text, since positions would then be wrong.
    """
    lengths = [s.ns_length for s in sections]
    starts: List[int] = []
    acc = 0
    for n in lengths:
        starts.append(acc)
        acc += n
    total_section_ns = acc

    timing = {r.char_offset_start: r for r in rows}
    out_frags: List[List[List[int]]] = [[] for _ in sections]

    cursor = 0
    countable = 0
    timed = 0
    for frag in fragments:
        n = count_ns(frag.text)
        g0, g1 = cursor, cursor + n
        cursor = g1
        if n == 0:
            continue
        countable += 1
        row = timing.get(frag.char_start)
        if row is None or g1 > total_section_ns:
            continue
        si = bisect.bisect_right(starts, g0) - 1
        section_end = starts[si] + lengths[si]
        out_frags[si].append(
            [g0 - starts[si], min(g1, section_end) - starts[si],
             int(row.audio_start_ms), int(row.audio_end_ms)]
        )
        timed += 1
    if cursor != total_section_ns:
        raise ValueError(
            f"sentence text has {cursor} non-whitespace characters but the "
            f"sections have {total_section_ns}; positions would be wrong"
        )

    total_ms = max((f.offset_ms + f.duration_ms for f in audio_files), default=0)
    doc: Dict[str, object] = {
        "version": FORMAT_VERSION,
        "generator": dict(generator or {}),
        "ebook": {"textSha256": text_sha256, "sections": len(sections)},
        "audio": {
            "durationMs": total_ms,
            "files": [
                {"name": os.path.basename(f.path), "offsetMs": f.offset_ms,
                 "durationMs": f.duration_ms}
                for f in audio_files
            ],
        },
        "coverage": round(timed / countable, 4) if countable else 0.0,
        "sections": [
            {"href": s.href, "nsLength": lengths[i], "fragments": out_frags[i]}
            for i, s in enumerate(sections)
        ],
    }
    problems = check_export(doc)
    if problems:
        raise ValueError("invalid sync map: " + "; ".join(problems[:3]))
    return doc


def check_export(doc: Dict[str, object]) -> List[str]:
    """Return a list of problems with a sync map (empty means well-formed).

    Checks the invariants a consumer relies on: fragment offsets inside their
    section, in order and non-overlapping, and times non-decreasing and inside
    the audio duration.
    """
    problems: List[str] = []
    if doc.get("version") != FORMAT_VERSION:
        problems.append(f"unsupported version {doc.get('version')!r}")
    duration = (doc.get("audio") or {}).get("durationMs", 0)  # type: ignore[union-attr]
    prev_end_ms = -1
    for section in doc.get("sections", []):  # type: ignore[union-attr]
        href, n = section["href"], section["nsLength"]
        prev_end = 0
        for row in section["fragments"]:
            if len(row) != 4:
                problems.append(f"{href}: row {row!r} is not 4 numbers")
                continue
            ns0, ns1, t0, t1 = row
            if not (0 <= ns0 < ns1 <= n):
                problems.append(f"{href}: offsets {ns0}-{ns1} outside 0-{n}")
            if ns0 < prev_end:
                problems.append(f"{href}: offsets {ns0}-{ns1} overlap the previous row")
            if t0 < 0 or t1 < t0 or (duration and t1 > duration + DURATION_SLACK_MS):
                problems.append(f"{href}: times {t0}-{t1} invalid for duration {duration}")
            if t0 < prev_end_ms:
                problems.append(f"{href}: start {t0} goes back before {prev_end_ms}")
            prev_end = ns1
            prev_end_ms = max(prev_end_ms, t1)
    return problems


def write_export(path: str, doc: Dict[str, object]) -> None:
    """Write the sync map as compact UTF-8 JSON."""
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, ensure_ascii=False, separators=(",", ":"))
