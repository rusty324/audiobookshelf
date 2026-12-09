"""Write the tool's sentences with non-whitespace offsets for the DOM check.

usage: python dump_sentences.py book.epub sentences.json

``nsStart``/``nsEnd`` count non-whitespace characters from the start of the book
(all spine documents concatenated). Counting only non-whitespace characters is
deliberate: the Python extractor inserts a space between every text node (so
``<a>here</a>.`` becomes ``here .``), a browser DOM does not, so raw character
offsets differ between the two while non-whitespace content is identical.
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from epub_audio_sync.epub_parser import parse_epub  # noqa: E402

_, frags, _ = parse_epub(sys.argv[1])
pos, out = 0, []
for f in frags:
    n = len(re.sub(r"\s+", "", f.text))
    out.append({"text": f.text, "nsStart": pos, "nsEnd": pos + n})
    pos += n
json.dump(out, open(sys.argv[2], "w"))
print(f"{len(out)} sentences, {pos} non-whitespace characters")
