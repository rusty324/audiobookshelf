"""Local web GUI for the sync tool (standard library only).

``python -m epub_audio_sync gui`` starts a small HTTP server on this machine and
opens it in the browser. It never listens on the network: it binds to
127.0.0.1, every API call needs a random token that is only in the URL printed
at start-up, and requests whose Host or Origin is not this server are refused
(which blocks other web pages from driving the file browser or starting jobs).

Alignment runs as the tool's own ``sync`` command in a subprocess and the
progress bar follows that command's JSON events, so the GUI adds no new way of
producing maps.
"""

from __future__ import annotations

import collections
import json
import os
import secrets
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Callable, Dict, List, Optional

from .. import __version__
from . import presets
from ..aligner import default_threads

STATIC_DIR = Path(__file__).parent / "static"
TOOL_ROOT = Path(__file__).resolve().parents[2]  # directory containing epub_audio_sync/
MAX_BODY = 1 << 20
LOG_LINES = 60
HISTORY_ITEMS = 50  # finished runs shown in the GUI
MAX_QUEUE = 100


# --- filesystem browsing -----------------------------------------------------

def list_directory(path: Optional[str], kind: str = "any") -> dict:
    """List one directory for the file picker.

    ``kind`` filters files: "epub", "audio", "json" or "dir" (directories only).
    An empty path means the home folder; on Windows ``@drives`` lists drives.
    """
    if path == "@drives" and os.name == "nt":
        import string
        drives = [f"{d}:\\" for d in string.ascii_uppercase if os.path.exists(f"{d}:\\")]
        return {"path": "@drives", "parent": None,
                "entries": [{"name": d, "path": d, "isDir": True, "size": 0} for d in drives]}
    p = Path(path).expanduser() if path else Path.home()
    try:
        p = p.resolve()
        names = sorted(os.listdir(p), key=str.lower)
    except OSError as exc:
        raise presets.RequestError(f"Cannot open {p}: {exc.strerror or exc}") from None
    wanted = {"epub": (".epub",), "audio": presets.AUDIO_EXTENSIONS, "json": (".json",)}.get(kind)
    dirs, files = [], []
    for name in names:
        if name.startswith("."):
            continue
        full = p / name
        try:
            is_dir = full.is_dir()
            size = 0 if is_dir else full.stat().st_size
        except OSError:
            continue
        if is_dir:
            dirs.append({"name": name, "path": str(full), "isDir": True, "size": 0})
        elif kind != "dir" and (wanted is None or full.suffix.lower() in wanted):
            files.append({"name": name, "path": str(full), "isDir": False, "size": size})
    parent = str(p.parent) if p.parent != p else ("@drives" if os.name == "nt" else None)
    return {"path": str(p), "parent": parent, "entries": dirs + files}


# --- capabilities ------------------------------------------------------------

def probe_environment() -> dict:
    """Which of whisperx / ffmpeg / a CUDA GPU are available. Slow (imports torch)."""
    info = {"ffmpeg": bool(shutil.which("ffmpeg")), "whisperx": False, "cuda": None, "gpu": None}
    code = (
        "import importlib.util, json\n"
        "out = {'whisperx': importlib.util.find_spec('whisperx') is not None, 'cuda': None, 'gpu': None}\n"
        "try:\n"
        "    import torch\n"
        "    out['cuda'] = bool(torch.cuda.is_available())\n"
        "    if out['cuda']:\n"
        "        out['gpu'] = torch.cuda.get_device_name(0)\n"
        "except Exception:\n"
        "    pass\n"
        "print(json.dumps(out))\n"
    )
    try:
        r = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True, text=True, timeout=120)
        info.update(json.loads(r.stdout.strip().splitlines()[-1]))
    except Exception:
        pass
    return info


# --- the one running job -----------------------------------------------------

class JobRunner:
    """Runs one ``sync`` subprocess at a time and tracks its progress.

    Jobs added with :meth:`enqueue` wait in a queue and start one after another
    as each run ends (done, failed or canceled). Canceling stops only the
    running job; the queue carries on. Finished runs are kept in ``history``.
    """

    def __init__(self, python: str = sys.executable,
                 command_builder: Callable[[dict, str], List[str]] = presets.build_command):
        self._python = python
        self._build = command_builder
        self._lock = threading.Lock()
        self._proc: Optional[subprocess.Popen] = None
        self._state: dict = {"state": "idle"}
        self._log: collections.deque = collections.deque(maxlen=LOG_LINES)
        self._cancel = False
        self._queue: List[dict] = []
        self._history: collections.deque = collections.deque(maxlen=HISTORY_ITEMS)
        self._next_id = 1
        self._closed = False

    @staticmethod
    def _describe(job: dict) -> dict:
        return {"title": Path(job["epub"]).stem, "output": job["output"],
                "model": job.get("model"), "device": job.get("device"),
                "testMinutes": job.get("testMinutes") or 0}

    def snapshot(self) -> dict:
        with self._lock:
            s = dict(self._state)
            s["log"] = list(self._log)
            if s.get("state") == "running":
                s["elapsedSec"] = int(time.time() - s["startedAt"])
            s["queue"] = [{"id": q["id"], **self._describe(q["job"])} for q in self._queue]
            s["history"] = list(self._history)
            return s

    def enqueue(self, job: dict) -> dict:
        """Start ``job`` now if nothing is running, else put it in the queue."""
        with self._lock:
            busy = self._proc is not None or bool(self._queue)
            if busy:
                if len(self._queue) >= MAX_QUEUE:
                    raise presets.RequestError(f"The queue is full ({MAX_QUEUE} books)")
                self._queue.append({"id": self._next_id, "job": job})
                self._next_id += 1
        if busy:
            return self.snapshot()
        return self.start(job)

    def remove_queued(self, item_id: Optional[int] = None) -> dict:
        """Remove one queued job by id, or all of them when ``item_id`` is None."""
        with self._lock:
            if item_id is None:
                self._queue.clear()
            else:
                before = len(self._queue)
                self._queue = [q for q in self._queue if q["id"] != item_id]
                if len(self._queue) == before:
                    raise presets.RequestError("That book is no longer in the queue")
        return self.snapshot()

    def start(self, job: dict) -> dict:
        with self._lock:
            if self._proc is not None:
                raise presets.RequestError("A job is already running")
            self._log.clear()
            self._cancel = False
            self._state = {"state": "running", "stage": "starting", "percent": 0, "file": 1,
                           "files": len(job["audio"]), "startedAt": time.time(), "test": bool(job.get("testMinutes")),
                           "output": job["output"], "title": Path(job["epub"]).stem}
            env = dict(os.environ, PYTHONUNBUFFERED="1", PYTHONIOENCODING="utf-8")
            self._proc = subprocess.Popen(
                self._build(job, self._python), cwd=str(TOOL_ROOT), env=env,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                encoding="utf-8", errors="replace",
            )
            proc = self._proc
        threading.Thread(target=self._read_stdout, args=(proc,), daemon=True).start()
        threading.Thread(target=self._read_stderr, args=(proc,), daemon=True).start()
        threading.Thread(target=self._wait, args=(proc,), daemon=True).start()
        return self.snapshot()

    def cancel(self) -> dict:
        with self._lock:
            proc = self._proc
            if proc is None:
                raise presets.RequestError("No job is running")
            self._cancel = True
        proc.terminate()  # SIGTERM on POSIX: the tool reports "canceled" and exits
        threading.Thread(target=self._kill_later, args=(proc,), daemon=True).start()
        return self.snapshot()

    @staticmethod
    def _kill_later(proc: subprocess.Popen, grace: float = 10.0) -> None:
        try:
            proc.wait(timeout=grace)
        except subprocess.TimeoutExpired:
            proc.kill()

    def shutdown(self) -> None:
        with self._lock:
            self._closed = True
            self._queue.clear()
            proc = self._proc
        if proc is not None:
            proc.kill()

    def _read_stdout(self, proc: subprocess.Popen) -> None:
        for line in proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except ValueError:
                event = None
            if not isinstance(event, dict):  # plain text, or JSON that is not an event
                self._log.append(line)
                continue
            with self._lock:
                kind = event.get("event")
                if kind == "progress":
                    self._state.update(stage=event.get("stage"), percent=event.get("percent", 0),
                                       file=event.get("file", 1), files=event.get("files", 1))
                elif kind == "estimate":
                    self._state["estimate"] = {k: event.get(k) for k in ("sentences", "timed", "coverage", "audioMs")}
                elif kind == "done":
                    self._state["result"] = {k: event.get(k) for k in ("sentences", "timed", "coverage", "test", "testMinutes") if k in event}
                elif kind == "error":
                    self._state["error"] = str(event.get("message", "Unknown error"))

    def _read_stderr(self, proc: subprocess.Popen) -> None:
        for line in proc.stderr:
            line = line.rstrip()
            if line:
                self._log.append(line)

    def _wait(self, proc: subprocess.Popen) -> None:
        code = proc.wait()
        with self._lock:
            st = self._state
            if self._cancel:
                st["state"] = "canceled"
            elif code == 0 and "result" in st:
                st["state"], st["percent"] = "done", 100
            else:
                st["state"] = "error"
                st.setdefault("error", self._log[-1] if self._log else f"The sync command exited with code {code}")
            st["elapsedSec"] = int(time.time() - st["startedAt"])
            self._proc = None
            self._history.appendleft({
                "title": st.get("title"), "output": st.get("output"), "state": st["state"], "test": st.get("test", False),
                "result": st.get("result"), "error": st.get("error"),
                "elapsedSec": st["elapsedSec"], "finishedAt": time.time()})
        self._start_next()

    def _start_next(self) -> None:
        """Start the next queued job, skipping any that fail to start."""
        while True:
            with self._lock:
                if self._closed or self._proc is not None or not self._queue:
                    return
                job = self._queue.pop(0)["job"]
            try:
                self.start(job)
                return
            except Exception as exc:  # e.g. a file was moved while it waited
                with self._lock:
                    self._history.appendleft({
                        **self._describe(job), "state": "error", "result": None,
                        "error": f"Could not start: {exc}", "elapsedSec": 0,
                        "finishedAt": time.time()})


# --- talking to an Audiobookshelf server ---------------------------------------

class AbsError(Exception):
    pass


def abs_request(server: str, token: str, method: str, path: str, body: Optional[bytes] = None,
                timeout: float = 60) -> object:
    if not isinstance(server, str) or not server.lower().startswith(("http://", "https://")):
        raise AbsError("The server address must start with http:// or https://")
    if not token or not isinstance(token, str):
        raise AbsError("An API token is required")
    url = server.rstrip("/") + path
    req = urllib.request.Request(url, data=body, method=method, headers={
        "Authorization": f"Bearer {token}", "Content-Type": "application/json", "Accept": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace").strip()[:300]
        if exc.code == 401:
            raise AbsError("The server rejected the API token (401)") from None
        if exc.code == 403:
            raise AbsError("That account is not allowed to do this; sync maps need an admin (403)") from None
        raise AbsError(f"The server answered {exc.code}: {detail}") from None
    except (urllib.error.URLError, OSError, ValueError) as exc:
        reason = getattr(exc, "reason", exc)
        raise AbsError(f"Could not reach the server: {reason}") from None
    try:
        return json.loads(raw) if raw else {}
    except ValueError:
        return {}


def abs_libraries(server: str, token: str) -> List[dict]:
    data = abs_request(server, token, "GET", "/api/libraries")
    return [{"id": lib["id"], "name": lib.get("name", lib["id"])}
            for lib in data.get("libraries", []) if lib.get("mediaType") == "book"]


def abs_search(server: str, token: str, library_id: str, query: str) -> List[dict]:
    q = urllib.parse.urlencode({"q": query, "limit": 12})
    data = abs_request(server, token, "GET", f"/api/libraries/{urllib.parse.quote(library_id, safe='')}/search?{q}")
    out = []
    for entry in data.get("book", []):
        item = entry.get("libraryItem", {})
        meta = (item.get("media") or {}).get("metadata") or {}
        out.append({"id": item.get("id"), "title": meta.get("title") or "(untitled)",
                    "author": meta.get("authorName") or "",
                    "hasEbook": bool((item.get("media") or {}).get("ebookFormat"))})
    return [o for o in out if o["id"]]


def abs_upload_map(server: str, token: str, item_id: str, map_path: str) -> dict:
    p = Path(map_path)
    if not p.is_file():
        raise AbsError(f"The sync map file was not found: {map_path}")
    try:
        body = p.read_bytes()
        json.loads(body)
    except (OSError, ValueError):
        raise AbsError("That file is not a valid sync map (not JSON)") from None
    return abs_request(server, token, "PUT", f"/api/items/{urllib.parse.quote(item_id, safe='')}/sync-map",
                       body=body, timeout=120)  # type: ignore[return-value]


def map_summary(path: str) -> dict:
    p = Path(path)
    if not p.is_file():
        raise presets.RequestError(f"File not found: {path}")
    try:
        doc = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise presets.RequestError("That file is not valid JSON") from None
    if not isinstance(doc, dict) or doc.get("version") != 1 or "sections" not in doc:
        raise presets.RequestError("That does not look like a sync map (version 1)")
    return {"path": str(p), "sizeBytes": p.stat().st_size, "coverage": doc.get("coverage"),
            "sections": len(doc["sections"]),
            "durationMs": (doc.get("audio") or {}).get("durationMs")}


# --- HTTP ------------------------------------------------------------------------

class GuiServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, host: str, port: int, token: str, runner: JobRunner):
        super().__init__((host, port), _Handler)
        self.token = token
        self.runner = runner
        self.environment: Optional[dict] = None

    @property
    def allowed_hosts(self) -> set:
        port = self.server_address[1]
        return {f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"}


class _Handler(BaseHTTPRequestHandler):
    server: GuiServer
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # keep the console quiet
        pass

    # plumbing
    def _send(self, status: int, payload=None, content_type: str = "application/json",
              raw: Optional[bytes] = None) -> None:
        data = raw if raw is not None else json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type + ("; charset=utf-8" if "text" in content_type else ""))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'")
        self.end_headers()
        self.wfile.write(data)

    def _guard(self, needs_token: bool) -> bool:
        if self.headers.get("Host", "") not in self.server.allowed_hosts:
            self._send(403, {"error": "Forbidden host"})
            return False
        origin = self.headers.get("Origin")
        if origin and origin.split("://", 1)[-1] not in self.server.allowed_hosts:
            self._send(403, {"error": "Forbidden origin"})
            return False
        if needs_token and not secrets.compare_digest(self.headers.get("X-GUI-Token", ""), self.server.token):
            self._send(401, {"error": "Missing or wrong token; open the address printed in the terminal"})
            return False
        return True

    def _body(self) -> dict:
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BODY:
            raise presets.RequestError("Request too large")
        if not n:
            return {}
        try:
            body = json.loads(self.rfile.read(n))
        except ValueError:
            raise presets.RequestError("Invalid JSON") from None
        if not isinstance(body, dict):
            raise presets.RequestError("Invalid request")
        return body

    def _dispatch(self, method: str) -> None:
        parsed = urllib.parse.urlparse(self.path)
        route = parsed.path
        if method == "GET" and route in ("/", "/index.html"):
            if self._guard(False):
                self._send(200, content_type="text/html", raw=(STATIC_DIR / "index.html").read_bytes())
            return
        if not route.startswith("/api/") or not self._guard(True):
            if not route.startswith("/api/"):
                self._send(404, {"error": "Not found"})
            return
        query = urllib.parse.parse_qs(parsed.query)
        try:
            self._api(method, route, query)
        except presets.RequestError as exc:
            self._send(400, {"error": str(exc)})
        except AbsError as exc:
            self._send(502, {"error": str(exc)})
        except Exception as exc:  # never leave the browser hanging
            self._send(500, {"error": f"Unexpected error: {exc}"})

    def _api(self, method: str, route: str, query: dict) -> None:
        runner = self.server.runner
        if method == "GET" and route == "/api/config":
            return self._send(200, {
                "version": __version__, "presets": presets.PRESETS, "defaultPreset": presets.DEFAULT_PRESET,
                "defaults": presets.DEFAULTS, "devices": presets.DEVICES, "computeTypes": presets.COMPUTE_TYPES,
                "models": presets.MODELS, "environment": self.server.environment,
                "home": str(Path.home()), "platform": os.name,
                "cpu": {"logical": os.cpu_count(), "autoThreads": default_threads()}})
        if method == "GET" and route == "/api/fs":
            return self._send(200, list_directory((query.get("path") or [""])[0], (query.get("kind") or ["any"])[0]))
        if method == "GET" and route == "/api/job":
            return self._send(200, runner.snapshot())
        if method == "POST" and route == "/api/job":
            return self._send(200, runner.start(presets.validate_job(self._body())))
        if method == "POST" and route == "/api/queue":
            return self._send(200, runner.enqueue(presets.validate_job(self._body())))
        if method == "DELETE" and route == "/api/queue":
            raw = (query.get("id") or [None])[0]
            try:
                item_id = int(raw) if raw is not None else None
            except ValueError:
                raise presets.RequestError("Invalid queue item") from None
            return self._send(200, runner.remove_queued(item_id))
        if method == "DELETE" and route == "/api/job":
            return self._send(200, runner.cancel())
        if method == "POST" and route == "/api/map-info":
            return self._send(200, map_summary(str(self._body().get("path", ""))))
        body = self._body() if method == "POST" else {}
        if method == "POST" and route == "/api/abs/libraries":
            return self._send(200, {"libraries": abs_libraries(body.get("server"), body.get("token"))})
        if method == "POST" and route == "/api/abs/search":
            return self._send(200, {"items": abs_search(body.get("server"), body.get("token"),
                                                       str(body.get("libraryId", "")), str(body.get("q", "")))})
        if method == "POST" and route == "/api/abs/upload":
            return self._send(200, abs_upload_map(body.get("server"), body.get("token"),
                                                  str(body.get("itemId", "")), str(body.get("path", ""))))
        self._send(404, {"error": "Not found"})

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")

    def do_DELETE(self):
        self._dispatch("DELETE")


def run_gui(host: str = "127.0.0.1", port: int = 8765, open_browser: bool = True) -> int:
    if host not in ("127.0.0.1", "localhost", "::1"):
        print("The GUI only listens on this machine (127.0.0.1).", file=sys.stderr)
        return 1
    token = secrets.token_urlsafe(18)
    try:
        server = GuiServer(host, port, token, JobRunner())
    except OSError as exc:
        print(f"Cannot listen on port {port}: {exc.strerror or exc}. Try --port.", file=sys.stderr)
        return 1
    url = f"http://127.0.0.1:{server.server_address[1]}/?t={token}"
    threading.Thread(target=lambda: setattr(server, "environment", probe_environment()), daemon=True).start()
    print(f"epub-audio-sync GUI: {url}\nPress Ctrl+C to stop.", flush=True)
    if open_browser:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.runner.shutdown()
        server.server_close()
    return 0
