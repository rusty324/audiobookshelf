"""Extract sentence fragments from an EPUB with exact character offsets.

The load-bearing invariant of the whole tool lives here: the *canonical text*
returned by :func:`build_fragments` must satisfy, for every fragment ``f``::

    canonical_text[f.char_start:f.char_end] == f.text

That canonical text is exactly what the aligner matches against (one sentence
per line) and what we persist in the database, so the character offsets stored in
``sync_map`` are meaningful against it.
"""

from __future__ import annotations

import hashlib
import logging
import re
from typing import List, NamedTuple, Tuple

from .models import Section, TextFragment

log = logging.getLogger(__name__)

# Fallback sentence splitter used only when pysbd is unavailable. Splits after
# sentence-ending punctuation when followed by whitespace and a likely start of
# a new sentence. Deliberately conservative; pysbd is strongly preferred.
_FALLBACK_SENT_RE = re.compile(r'(?<=[.!?])\s+(?=[\"\'\(\[]?[A-Z0-9])')
_WHITESPACE_RE = re.compile(r"\s+")

# The CLI takes ISO 639-3 language codes ("eng"); pysbd and Whisper take ISO 639-1 ("en").
_ISO3_TO_ISO2 = {
    "eng": "en", "deu": "de", "ger": "de", "fra": "fr", "fre": "fr",
    "ita": "it", "spa": "es", "por": "pt", "nld": "nl", "dut": "nl",
    "pol": "pl", "rus": "ru", "jpn": "ja", "zho": "zh", "chi": "zh",
    "ara": "ar", "dan": "da", "ell": "el", "gre": "el", "hin": "hi",
    "fas": "fa", "per": "fa", "urd": "ur", "bul": "bg", "slk": "sk",
    "hye": "hy", "arm": "hy", "kaz": "kk", "mar": "mr", "mya": "my",
    "bur": "my", "amh": "am",
}


def to_iso2(code: str) -> str:
    """Map an ISO 639-3 language code to a 2-letter code for pysbd and Whisper.

    Unknown codes fall back to "en"; :func:`split_sentences` degrades further
    if pysbd does not support the resulting language.
    """
    code = (code or "").strip().lower()
    if len(code) == 2:
        return code
    return _ISO3_TO_ISO2.get(code, "en")


def sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def normalize_whitespace(text: str) -> str:
    """Collapse all whitespace runs to single spaces and strip the ends.

    Applied before offset computation so offsets match the exact text the aligner
    sees.
    """
    return _WHITESPACE_RE.sub(" ", text).strip()


def split_sentences(text: str, language: str = "en") -> List[str]:
    """Split normalized text into sentences.

    Uses :mod:`pysbd` when available (handles abbreviations, decimals, quotes),
    trying the requested language first and falling back to English if pysbd
    does not support it, then to a simple regex so core parsing still works
    without pysbd at all.
    """
    text = text.strip()
    if not text:
        return []
    try:
        import pysbd  # type: ignore

        try:
            seg = pysbd.Segmenter(language=language, clean=False)
        except Exception:
            log.warning(
                "pysbd does not support language %r; using English rules", language
            )
            seg = pysbd.Segmenter(language="en", clean=False)
        sentences = [s.strip() for s in seg.segment(text)]
    except Exception:  # pragma: no cover - exercised only without pysbd
        log.warning(
            "pysbd unavailable or failed; falling back to regex sentence splitter"
        )
        sentences = [s.strip() for s in _FALLBACK_SENT_RE.split(text)]
    return [s for s in sentences if s]


def build_fragments(sentences: List[str]) -> Tuple[str, List[TextFragment]]:
    """Turn an ordered list of sentences into fragments + canonical text.

    Fragments are joined with ``"\\n"`` (one per line, which keeps the text
    readable and easy to diff); the ``+1`` per fragment in the running cursor
    accounts for that separator so the slice invariant holds exactly.
    """
    fragments: List[TextFragment] = []
    parts: List[str] = []
    cursor = 0
    for sentence in sentences:
        # Fragments must be single-line; normalization
        # already removed newlines, but guard anyway.
        sentence = sentence.replace("\n", " ")
        start = cursor
        end = start + len(sentence)
        fragments.append(
            TextFragment(index=len(fragments), text=sentence,
                         char_start=start, char_end=end)
        )
        parts.append(sentence)
        cursor = end + 1  # +1 for the "\n" join separator
    canonical_text = "\n".join(parts)
    return canonical_text, fragments


def _iter_documents_in_spine_order(book):
    """Yield EPUB document items in reading (spine) order.

    Falls back to natural item order if the spine is empty or unresolved.
    """
    import ebooklib

    docs = list(book.get_items_of_type(ebooklib.ITEM_DOCUMENT))
    items_by_id = {it.get_id(): it for it in docs}
    ordered = []
    for entry in getattr(book, "spine", []) or []:
        idref = entry[0] if isinstance(entry, (list, tuple)) else entry
        item = items_by_id.get(idref)
        if item is not None:
            ordered.append(item)
    return ordered or docs


def extract_sections(book) -> List[Section]:
    """Visible body text of every spine document, in reading order.

    Only ``<body>`` is read (a reader shows the body, not ``<head><title>``), and
    ``script``/``style`` are dropped. Documents with no text are kept (with empty
    text) so the section list lines up with the reader's.
    """
    from bs4 import BeautifulSoup

    sections: List[Section] = []
    for item in _iter_documents_in_spine_order(book):
        soup = BeautifulSoup(item.get_content(), "html.parser")
        for tag in soup(["script", "style"]):
            tag.decompose()
        root = soup.body or soup
        text = normalize_whitespace(root.get_text(separator=" "))
        sections.append(Section(href=item.get_name(), text=text))
    return sections


def extract_text(book) -> str:
    """Concatenate normalized document text across the spine into one string."""
    return normalize_whitespace(" ".join(s.text for s in extract_sections(book) if s.text))


def get_title(book, epub_path: str) -> str:
    """Best-effort title from EPUB metadata, falling back to the file stem."""
    import os

    try:
        meta = book.get_metadata("DC", "title")
        if meta and meta[0] and meta[0][0]:
            return str(meta[0][0]).strip()
    except Exception:
        pass
    return os.path.splitext(os.path.basename(epub_path))[0]


class ParsedEpub(NamedTuple):
    title: str
    fragments: List[TextFragment]
    canonical_text: str
    sections: List[Section]


def parse_epub_full(epub_path: str, language: str = "en") -> ParsedEpub:
    """Parse an EPUB into title, sentence fragments, canonical text and sections.

    ``language`` is a 2-letter code for sentence segmentation (see
    :func:`to_iso2`). Requires ``ebooklib`` and ``beautifulsoup4``.
    """
    from ebooklib import epub

    book = epub.read_epub(epub_path)
    title = get_title(book, epub_path)
    sections = extract_sections(book)
    full_text = normalize_whitespace(" ".join(s.text for s in sections if s.text))
    sentences = split_sentences(full_text, language=language)
    canonical_text, fragments = build_fragments(sentences)
    log.info("Parsed %d sentence fragments from %s", len(fragments), epub_path)
    return ParsedEpub(title, fragments, canonical_text, sections)


def parse_epub(
    epub_path: str, language: str = "en"
) -> Tuple[str, List[TextFragment], str]:
    """Parse an EPUB into ``(title, fragments, canonical_text)``."""
    parsed = parse_epub_full(epub_path, language)
    return parsed.title, parsed.fragments, parsed.canonical_text
