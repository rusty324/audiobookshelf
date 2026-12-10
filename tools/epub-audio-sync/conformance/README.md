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

## Real-reader check (`reader/`)

Runs the React client's own `ereaderSecurity.ts` / `sanitizeEbookDocument.ts` and
the foliate-js commit the client pins, in headless Chromium, opens the EPUB the
way `FoliateView.tsx` does (`view.open`, then `attachEpubSecurity`, then
`view.init`), visits every section, and checks the sentences against the DOM the
reader actually rendered.

```bash
npm install && npx playwright install chromium        # once, in this directory
reader/run.sh book.epub sentences.json foliate-js.tar.gz /path/to/audiobookshelf-client-react/src
reader/run.sh ... nosec        # same, without the sanitizer, for comparison
```

`foliate-js.tar.gz` is the tarball from the client's `pnpm-lock.yaml`
(`codeload.github.com/audiobookshelf/foliate-js/tar.gz/<commit>`); check it against
the lockfile's integrity hash. It is not committed here.

Result on the same book (foliate-js `9701196c`, Chromium):

- 18 foliate sections in the same order, with the same non-whitespace text as the
  Python extractor in 18 of 18, with or without the sanitizer (the sanitizer's CSP
  `<meta>` is present in 18 of 18 with it, 0 of 18 without, so it did run).
- 1,966 of 1,966 sentences inside one section resolve to the right text through a
  DOM `Range`. 4 sentences span two sections and were not Range-checked.
- 1,966 of 1,966 round-trip range -> CFI -> range through foliate's own
  `getCFI` / `resolveCFI` and land on the same text at the same start position,
  e.g. `epubcfi(/6/12!/6/68,/1:45,/1:128)`.

## Limits (not tested)

- One book, one browser. Python reads `<head><title>` text and these checks read
  `<body>`; hidden (`display: none`) text, ruby/footnote markup, non-Latin
  scripts, fixed-layout and non-linear spine items are untested.
- Foliate's paginated and scrolled layouts, and a CFI saved by one reader build
  and opened by another, were not exercised; only the rendered section DOM was.
- jsdom-only results (the top-level check) are superseded by the real-reader
  numbers above for anything involving the React client.
