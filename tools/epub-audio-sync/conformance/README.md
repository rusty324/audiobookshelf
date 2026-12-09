# DOM conformance check

Checks that the sentences the Python tool extracts can be located in an EPUB's
real DOM, which is what a reader needs in order to turn a sync-map position into
something it can show. It matters because the Python extractor and a browser do
not produce byte-identical text.

```bash
pip install -r ../requirements.txt && npm install
python dump_sentences.py book.epub sentences.json
node check_dom.mjs book.epub sentences.json
```

`check_dom.mjs` walks every spine document's text nodes with a `TreeWalker`,
indexes the non-whitespace characters, resolves each sentence to a DOM `Range`,
and compares `range.toString()` with the sentence (ignoring whitespace).

## Result on one book (*All Systems Red*, 18 spine documents)

- Raw text differs in 13 of 18 documents, always whitespace only: Python puts a
  space at inline tag boundaries (`here .`, `WOKE UP ,`, `( sanitary`).
- Non-whitespace content is identical (142,214 characters on both sides), so
  positions are defined as *counts of non-whitespace characters*, which both
  sides agree on.
- 1,970 of 1,970 sentences resolve to the right DOM text; 4 span two documents.

## Limits (not tested)

- jsdom, not the reader. The React client sanitizes the document
  (`sanitizeEbookDocument.ts`) and foliate-js builds its own sections, so the same
  check must be run against what the reader actually renders.
- One book. Python reads `<head><title>` text and a browser check on `<body>`
  does not; hidden (`display: none`) text, ruby/footnote markup and non-Latin
  scripts are untested.
- CFI conversion is not covered: this stops at a DOM text node and offset.
