"""Lightweight data structures shared across the tool.

These are plain dataclasses with no I/O so they can be imported anywhere
(including in tests) without pulling in ebooklib, whisperx, or a database.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class TextFragment:
    """A single sentence extracted from the EPUB.

    ``char_start`` / ``char_end`` are offsets into the *canonical text* — the
    normalized, newline-joined sentence stream that the aligner matches
    against and that is stored in the database. The half-open range ``[char_start, char_end)``
    slices exactly to ``text`` within that canonical string.
    """

    index: int
    text: str
    char_start: int
    char_end: int


@dataclass(frozen=True)
class Section:
    """One EPUB spine document: its path inside the package and its text.

    ``href`` is the manifest path relative to the package file. It is the same
    string ebooklib calls ``get_name()`` and foliate-js calls ``section.id``, so a
    reader can find the section by it. ``text`` is whitespace-normalized visible
    text of the document body.
    """

    href: str
    text: str

    @property
    def ns_length(self) -> int:
        """Number of non-whitespace characters (the unit sync positions use)."""
        return sum(1 for c in self.text if not c.isspace())


@dataclass(frozen=True)
class AudioFile:
    """One audiobook file on the combined timeline.

    ``offset_ms`` is where this file starts within the whole audiobook, so a time
    inside the file maps to ``offset_ms + time_in_file``.
    """

    path: str
    offset_ms: int
    duration_ms: int


@dataclass
class SyncFragment:
    """A mapping between a character range and an audio time range (ms)."""

    char_offset_start: int
    char_offset_end: int
    audio_start_ms: int
    audio_end_ms: int


@dataclass(frozen=True)
class Book:
    id: int
    title: str
    epub_path: str
    audio_path: str
