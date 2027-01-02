"""Presets and option validation for the GUI.

A preset is only a bundle of the three options that matter most for speed,
memory and accuracy. The form fields stay editable; changing one switches the
dropdown to "Custom".

The GPU presets are untested guesses from the libraries' documentation (no GPU
was available while writing this), so they are labelled as such in the UI.
"""

from __future__ import annotations

import hashlib
import os
import re
from pathlib import Path
from typing import Dict, List, Optional

PRESETS: List[dict] = [
    {
        "id": "cpu-fast",
        "label": "CPU – fast (small)",
        "description": "Works anywhere. About 7x real time on 4 cores, so a 3 hour book takes roughly half an hour.",
        "options": {"whisperModel": "small", "device": "cpu", "computeType": "int8"},
    },
    {
        "id": "cpu-better",
        "label": "CPU – better (medium)",
        "description": "More accurate on difficult narration, noticeably slower than small.",
        "options": {"whisperModel": "medium", "device": "cpu", "computeType": "int8"},
    },
    {
        "id": "gpu-4gb",
        "label": "GPU, 4 GB VRAM (small) – untested",
        "description": "For cards like the GTX 1650. int8_float16 keeps memory low; use int8 if it errors.",
        "options": {"whisperModel": "small", "device": "cuda", "computeType": "int8_float16"},
    },
    {
        "id": "gpu-8gb",
        "label": "GPU, 8 GB+ VRAM (medium) – untested",
        "description": "A larger model on a mid-range card.",
        "options": {"whisperModel": "medium", "device": "cuda", "computeType": "float16"},
    },
    {
        "id": "gpu-best",
        "label": "GPU, 10 GB+ VRAM (large-v3) – untested",
        "description": "Best accuracy; needs a large card.",
        "options": {"whisperModel": "large-v3", "device": "cuda", "computeType": "float16"},
    },
]

DEFAULT_PRESET = "cpu-fast"
DEVICES = ("cpu", "cuda")
COMPUTE_TYPES = ("int8", "int8_float16", "float16", "float32")
MODELS = ("tiny", "base", "small", "medium", "large-v2", "large-v3")
AUDIO_EXTENSIONS = (".m4b", ".m4a", ".mp3", ".mp4", ".aac", ".flac", ".ogg", ".opus", ".wav", ".wma")
DEFAULTS = {
    "whisperModel": "small",
    "device": "cpu",
    "computeType": "int8",
    "language": "eng",
    "minCoverage": 0.5,
    "reuseTranscript": True,
    "threads": 0,
    "testMinutes": 0,
}
MAX_TEST_MINUTES = 600
MAX_THREADS = 256


class RequestError(ValueError):
    """The request is invalid; the message is shown to the user."""


def _existing_file(value, label: str, extensions: Optional[tuple] = None) -> str:
    if not isinstance(value, str) or not value:
        raise RequestError(f"{label} is required")
    path = Path(value)
    if not path.is_file():
        raise RequestError(f"{label} was not found: {value}")
    if extensions and path.suffix.lower() not in extensions:
        raise RequestError(f"{label} must be one of {', '.join(extensions)}")
    return str(path)


def validate_job(body: dict) -> Dict[str, object]:
    """Check a job request and return normalized values. Raises RequestError."""
    if not isinstance(body, dict):
        raise RequestError("Invalid request")
    epub = _existing_file(body.get("epub"), "The EPUB", (".epub",))
    audio_in = body.get("audio")
    if not isinstance(audio_in, list) or not audio_in:
        raise RequestError("Choose at least one audio file")
    audio = [_existing_file(a, "An audio file") for a in audio_in]

    output = body.get("output")
    if not isinstance(output, str) or not output.strip():
        raise RequestError("Choose where to save the sync map")
    out_path = Path(output)
    if out_path.suffix.lower() != ".json":
        raise RequestError("The sync map file name must end in .json")
    if not out_path.parent.is_dir():
        raise RequestError(f"The folder for the sync map does not exist: {out_path.parent}")

    opts = {**DEFAULTS, **(body.get("options") or {})}
    model = str(opts["whisperModel"])
    if not re.fullmatch(r"[A-Za-z0-9._-]{1,40}", model):
        raise RequestError("Invalid model name")
    if opts["device"] not in DEVICES:
        raise RequestError("Device must be cpu or cuda")
    if opts["computeType"] not in COMPUTE_TYPES:
        raise RequestError("Invalid compute type")
    language = str(opts["language"]).strip().lower()
    if not re.fullmatch(r"[a-z]{3}", language):
        raise RequestError("Language must be a three letter ISO 639-3 code, e.g. eng")
    try:
        min_coverage = float(opts["minCoverage"])
    except (TypeError, ValueError):
        raise RequestError("Minimum coverage must be a number") from None
    if not 0 <= min_coverage <= 1:
        raise RequestError("Minimum coverage must be between 0 and 1")
    try:
        threads = int(opts["threads"] or 0)
    except (TypeError, ValueError):
        raise RequestError("CPU threads must be a whole number") from None
    if not 0 <= threads <= MAX_THREADS:
        raise RequestError(f"CPU threads must be between 0 (automatic) and {MAX_THREADS}")
    try:
        test_minutes = float(opts["testMinutes"] or 0)
    except (TypeError, ValueError):
        raise RequestError("Test run length must be a number of minutes") from None
    if not 0 <= test_minutes <= MAX_TEST_MINUTES:
        raise RequestError(f"Test run length must be between 0 (whole book) and {MAX_TEST_MINUTES} minutes")
    return {
        "epub": epub, "audio": audio, "output": str(out_path),
        "model": model, "device": opts["device"], "computeType": opts["computeType"],
        "language": language, "minCoverage": min_coverage,
        "reuseTranscript": bool(opts["reuseTranscript"]),
        "threads": threads,
        "testMinutes": test_minutes,
    }


def transcript_cache_path(job: Dict[str, object]) -> Path:
    """Cache file name tied to everything the transcript depends on.

    The tool itself reuses any cache file it is given without checking it, so
    the fingerprint (audio files, model, language) goes in the name: changing
    any of them cannot silently reuse an old transcript. The compute type and
    device do not change the words materially and are left out on purpose.
    """
    h = hashlib.sha256()
    for a in job["audio"]:
        st = os.stat(a)
        h.update(f"{os.path.abspath(a)}|{st.st_size}|{int(st.st_mtime)}\n".encode())
    h.update(f"{job['model']}|{job['language']}".encode())
    out = Path(job["output"])
    return out.with_name(f"{out.stem}.transcript.{h.hexdigest()[:10]}.json")


def build_command(job: Dict[str, object], python: str) -> List[str]:
    """argv for the existing machine-mode ``sync`` command."""
    out = Path(job["output"])
    cmd = [
        python, "-m", "epub_audio_sync", "sync", job["epub"], *job["audio"],
        "--export", str(out), "--no-db", "--json-events",
        "--language", job["language"], "--whisper-model", job["model"],
        "--device", job["device"], "--compute-type", job["computeType"],
        "--min-coverage", str(job["minCoverage"]),
    ]
    if job.get("testMinutes"):
        cmd += ["--test-minutes", f"{job['testMinutes']:g}"]
    if job.get("threads"):
        cmd += ["--threads", str(job["threads"])]
    if job["reuseTranscript"]:
        cmd += ["--transcript-cache", str(transcript_cache_path(job))]
    return cmd
