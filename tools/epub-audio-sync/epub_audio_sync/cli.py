"""Command-line interface for the EPUB ↔ audiobook sync tool.

Subcommands:
    sync <epub> <audio>...              run alignment; store in the database and/or export JSON
    gui                                 browser GUI: presets, progress bar, upload to a server
    lookup text  <book_id> <char>       print the audio timestamp (ms)
    lookup audio <book_id> <ms>         print the character offset
    position get <book_id>              print last saved position
    position set <book_id> <char> <ms>  save current position

The heavy alignment step (WhisperX) is imported lazily inside the ``sync``
handler only, so lookups and position commands work without whisperx installed.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import signal
import sys
from typing import Optional

from . import db
from .epub_parser import parse_epub, parse_epub_full, sha256, to_iso2


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="epub_audio_sync",
        description="Synchronize an EPUB ebook with its audiobook (Whispersync-style).",
    )
    parser.add_argument(
        "--db", dest="db_path", default=None,
        help="Path to the SQLite database (default: $SYNC_DB or ./sync.db)",
    )
    parser.add_argument(
        "-v", "--verbose", action="store_true", help="Enable debug logging"
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_sync = sub.add_parser("sync", help="Align an EPUB with an audiobook")
    p_sync.add_argument("epub_path")
    p_sync.add_argument(
        "audio_paths", nargs="+", metavar="audio_path",
        help="Audio file(s), in playing order; several files form one timeline",
    )
    p_sync.add_argument(
        "--offsets-ms", default=None, metavar="N,N,...",
        help="Start offset of each audio file on the combined timeline, in ms "
             "(default: each file starts where the previous one ends, by ffprobe)",
    )
    p_sync.add_argument(
        "--export", default=None, metavar="JSON",
        help="Write the section-based sync map (for a server/reader) to this file",
    )
    p_sync.add_argument(
        "--no-db", action="store_true",
        help="Do not store the result in the SQLite database",
    )
    p_sync.add_argument(
        "--json-events", action="store_true",
        help="Machine mode: print progress/done/error as JSON lines on stdout "
             "(requires --export); exit 143 with a 'canceled' event on SIGTERM",
    )
    p_sync.add_argument("--title", default=None, help="Override the book title")
    p_sync.add_argument("--language", default="eng", help="Language, ISO 639-3 (default: eng)")
    _add_whisperx_args(p_sync)
    p_sync.set_defaults(func=_cmd_sync)

    p_gui = sub.add_parser("gui", help="Open a browser GUI for making and uploading sync maps")
    p_gui.add_argument("--port", type=int, default=8765, help="Port on this machine (default: 8765)")
    p_gui.add_argument("--no-browser", action="store_true", help="Print the address but do not open a browser")
    p_gui.set_defaults(func=_cmd_gui)

    p_lookup = sub.add_parser("lookup", help="Look up a mapping in either direction")
    lookup_sub = p_lookup.add_subparsers(dest="direction", required=True)
    p_lt = lookup_sub.add_parser("text", help="char offset -> audio timestamp (ms)")
    p_lt.add_argument("book_id", type=int)
    p_lt.add_argument("char_offset", type=int)
    p_lt.set_defaults(func=_cmd_lookup_text)
    p_la = lookup_sub.add_parser("audio", help="audio timestamp (ms) -> char offset")
    p_la.add_argument("book_id", type=int)
    p_la.add_argument("timestamp_ms", type=int)
    p_la.set_defaults(func=_cmd_lookup_audio)

    p_pos = sub.add_parser("position", help="Get or set the reading position")
    pos_sub = p_pos.add_subparsers(dest="action", required=True)
    p_pg = pos_sub.add_parser("get", help="Print the last saved position")
    p_pg.add_argument("book_id", type=int)
    p_pg.set_defaults(func=_cmd_position_get)
    p_ps = pos_sub.add_parser("set", help="Save the current position")
    p_ps.add_argument("book_id", type=int)
    p_ps.add_argument("char_offset", type=int)
    p_ps.add_argument("timestamp_ms", type=int)
    p_ps.set_defaults(func=_cmd_position_set)

    return parser


def _add_whisperx_args(p: argparse.ArgumentParser) -> None:
    g = p.add_argument_group("whisperx options")
    g.add_argument("--whisper-model", default="small",
                   help="Whisper model size (default: small; GPU users: large-v3)")
    g.add_argument("--device", default="cpu", help="cpu or cuda (default: cpu)")
    g.add_argument("--compute-type", default="int8",
                   help="int8 on CPU, float16 on GPU (default: int8)")
    g.add_argument("--threads", type=int, default=0,
                   help="CPU threads for Whisper (default: 0 = one per physical "
                        "core, at least 4)")
    g.add_argument("--test-minutes", type=float, default=0, metavar="N",
                   help="Test run: transcribe only the first N minutes and report "
                        "the share of sentences timed there; writes no map, "
                        "database row or transcript cache")
    g.add_argument("--allow-sleep", action="store_true",
                   help="Let the computer sleep while the map is made (by default "
                        "it is kept awake until the run ends; the screen may "
                        "still turn off)")
    g.add_argument("--min-coverage", type=float, default=0.5,
                   help="Fraction of a sentence's words that must match the "
                        "transcript for it to be timed (default: 0.5)")
    g.add_argument("--transcript-cache", default=None, metavar="JSON",
                   help="Reuse/save the transcript here; skips the slow "
                        "transcription step on later runs")


def _emit(event: dict) -> None:
    print(json.dumps(event, separators=(",", ":")), flush=True)


def _parse_offsets(text: Optional[str]) -> Optional[list]:
    if text is None:
        return None
    try:
        return [int(x) for x in text.split(",")]
    except ValueError:
        raise ValueError(f"--offsets-ms must be comma-separated integers, got {text!r}") from None


def _cmd_sync(args) -> int:
    machine = args.json_events
    if machine and not args.export:
        print("--json-events requires --export", file=sys.stderr)
        return 1
    if args.no_db and not args.export:
        print("--no-db without --export would discard the result", file=sys.stderr)
        return 1

    if machine:
        def _on_term(signum, frame):
            _emit({"event": "canceled"})
            raise SystemExit(143)
        signal.signal(signal.SIGTERM, _on_term)

    try:
        return _run_sync(args)
    except SystemExit:
        raise
    except Exception as exc:
        if machine:
            _emit({"event": "error", "message": str(exc)})
        raise


def _disable_telemetry() -> None:
    """Keep the alignment libraries from sending usage statistics.

    pyannote (used by WhisperX for voice detection) reports usage to a remote
    server unless told not to, and so does huggingface_hub. Anything the user
    already set in the environment wins.
    """
    os.environ.setdefault("PYANNOTE_METRICS_ENABLED", "0")
    os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")


def _run_sync(args) -> int:
    _disable_telemetry()
    from .aligner import align, plan_audio
    from .keepawake import keep_awake
    from .syncmap import build_export, write_export
    from . import __version__

    machine = args.json_events
    parsed = parse_epub_full(args.epub_path, language=to_iso2(args.language))
    if not parsed.fragments:
        raise ValueError("No text fragments extracted from EPUB.")
    title = args.title or parsed.title

    audio_files = plan_audio(args.audio_paths, _parse_offsets(args.offsets_ms))

    last = {"stage": None, "pct": -1}

    def on_progress(stage: str, percent: float, file_index: int, file_count: int) -> None:
        pct = int(percent)
        if stage == last["stage"] and pct == last["pct"]:
            return
        last["stage"], last["pct"] = stage, pct
        if machine:
            _emit({"event": "progress", "stage": stage, "percent": pct,
                   "file": file_index, "files": file_count})

    def on_estimate(est: dict) -> None:
        if machine:
            _emit({"event": "estimate", **est})
        else:
            logging.getLogger(__name__).info(
                "So far: %d of %d sentences heard are timed (%.1f%%), first %.0f min",
                est["timed"], est["sentences"], 100 * est["coverage"],
                est.get("audioMs", 0) / 60000)

    test = args.test_minutes and args.test_minutes > 0
    limit_ms = int(args.test_minutes * 60000) if test else None
    with keep_awake(enabled=not args.allow_sleep):
        sync_fragments = align(
            parsed.fragments, audio_files, language=args.language,
            model_name=args.whisper_model, device=args.device,
            compute_type=args.compute_type, min_coverage=args.min_coverage,
            transcript_cache=args.transcript_cache, progress=on_progress,
            threads=args.threads or None, limit_ms=limit_ms, on_estimate=on_estimate,
        )
    if not sync_fragments:
        raise ValueError("Alignment produced no usable fragments.")

    if test:
        from .aligner import estimate_coverage
        est = estimate_coverage(parsed.fragments, sync_fragments)
        if machine:
            _emit({"event": "done", "test": True, "testMinutes": args.test_minutes,
                   "export": None, "bookId": None, **est})
        else:
            print(f"Test run ({args.test_minutes:g} min): {est['timed']} of "
                  f"{est['sentences']} sentences timed ({100 * est['coverage']:.1f}%)")
        return 0

    text_sha = sha256(parsed.canonical_text)
    doc = None
    if args.export:
        doc = build_export(
            parsed.sections, parsed.fragments, sync_fragments, audio_files, text_sha,
            generator={"tool": "epub-audio-sync", "version": __version__,
                       "engine": "whisperx", "model": args.whisper_model,
                       "language": args.language},
        )
        write_export(args.export, doc)
        logging.getLogger(__name__).info("Wrote sync map to %s", args.export)

    book_id = None
    if not args.no_db:
        conn = db.connect(args.db_path)
        try:
            book_id = db.upsert_book(
                conn, title=title, epub_path=args.epub_path,
                audio_path="\n".join(args.audio_paths),
                canonical_text=parsed.canonical_text, text_sha256=text_sha,
            )
            count = db.replace_sync_map(conn, book_id, sync_fragments)
            logging.getLogger(__name__).info(
                "Stored %d sync fragments for book %d (%s)", count, book_id, title)
        finally:
            conn.close()

    if machine:
        _emit({"event": "done", "export": args.export, "bookId": book_id,
               "sentences": len(parsed.fragments), "timed": len(sync_fragments),
               "coverage": doc["coverage"] if doc else None})
    elif book_id is not None:
        print(book_id)
    return 0


def _cmd_gui(args) -> int:
    from .gui.server import run_gui

    return run_gui(port=args.port, open_browser=not args.no_browser)


def _cmd_lookup_text(args) -> int:
    conn = db.connect(args.db_path)
    try:
        if db.get_book(conn, args.book_id) is None:
            print(f"No book with id {args.book_id}.", file=sys.stderr)
            return 1
        result = db.text_to_audio(conn, args.book_id, args.char_offset)
        return _print_or_missing(result, "No sync data for this book.")
    finally:
        conn.close()


def _cmd_lookup_audio(args) -> int:
    conn = db.connect(args.db_path)
    try:
        if db.get_book(conn, args.book_id) is None:
            print(f"No book with id {args.book_id}.", file=sys.stderr)
            return 1
        result = db.audio_to_text(conn, args.book_id, args.timestamp_ms)
        return _print_or_missing(result, "No sync data for this book.")
    finally:
        conn.close()


def _cmd_position_get(args) -> int:
    conn = db.connect(args.db_path)
    try:
        row = db.get_position(conn, args.book_id)
        if row is None:
            print(f"No saved position for book {args.book_id}.", file=sys.stderr)
            return 1
        print(f"char_offset={row['char_offset']} "
              f"audio_timestamp_ms={row['audio_timestamp_ms']} "
              f"updated_at={row['updated_at']}")
        return 0
    finally:
        conn.close()


def _cmd_position_set(args) -> int:
    conn = db.connect(args.db_path)
    try:
        if db.get_book(conn, args.book_id) is None:
            print(f"No book with id {args.book_id}.", file=sys.stderr)
            return 1
        db.set_position(conn, args.book_id, args.char_offset, args.timestamp_ms)
        print(f"Saved position for book {args.book_id}.")
        return 0
    finally:
        conn.close()


def _print_or_missing(result: Optional[int], missing_msg: str) -> int:
    if result is None:
        print(missing_msg, file=sys.stderr)
        return 1
    print(result)
    return 0


def main(argv: Optional[list] = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(levelname)s %(name)s: %(message)s",
        stream=sys.stderr,
    )
    try:
        return args.func(args)
    except ImportError as exc:
        # Most likely whisperx (or a system dep such as ffmpeg) is missing.
        print(f"Missing dependency: {exc}. Install alignment deps: "
              f"pip install -r requirements-align.txt",
              file=sys.stderr)
        return 1
    except Exception as exc:
        # Covers OSError, corrupt EPUBs (zipfile.BadZipFile, EpubException),
        # bad values, and alignment failures with a clean one-line message.
        if args.verbose:
            raise
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":  # pragma: no cover
    raise SystemExit(main())
