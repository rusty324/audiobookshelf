"""Tests for the local web GUI backend (no browser, no WhisperX)."""

import http.server
import json
import sys
import textwrap
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

import pytest

from epub_audio_sync.gui import presets, server


# --- helpers -----------------------------------------------------------------

@pytest.fixture
def files(tmp_path):
    epub = tmp_path / "Book.epub"
    epub.write_bytes(b"x")
    a1, a2 = tmp_path / "part1.mp3", tmp_path / "part2.mp3"
    a1.write_bytes(b"a")
    a2.write_bytes(b"b")
    return epub, a1, a2, tmp_path


def request_body(files, **over):
    epub, a1, a2, tmp = files
    body = {"epub": str(epub), "audio": [str(a1), str(a2)], "output": str(tmp / "Book.syncmap.json"), "options": {}}
    body.update(over)
    return body


# --- validation and command ----------------------------------------------------

def test_validate_defaults_and_command(files):
    job = presets.validate_job(request_body(files))
    assert (job["model"], job["device"], job["computeType"], job["language"]) == ("small", "cpu", "int8", "eng")
    cmd = presets.build_command(job, "py")
    assert cmd[:5] == ["py", "-m", "epub_audio_sync", "sync", job["epub"]]
    assert job["audio"][0] in cmd and job["audio"][1] in cmd
    for flag in ("--export", "--no-db", "--json-events", "--transcript-cache"):
        assert flag in cmd
    assert cmd[cmd.index("--device") + 1] == "cpu"


@pytest.mark.parametrize("change, message", [
    ({"epub": "/nope.epub"}, "not found"),
    ({"audio": []}, "at least one audio"),
    ({"audio": ["/nope.mp3"]}, "not found"),
    ({"output": "out.txt"}, "end in .json"),
    ({"output": "/no/such/dir/x.json"}, "does not exist"),
    ({"options": {"device": "tpu"}}, "cpu or cuda"),
    ({"options": {"computeType": "int4"}}, "compute type"),
    ({"options": {"whisperModel": "small; rm -rf /"}}, "model name"),
    ({"options": {"language": "english"}}, "three letter"),
    ({"options": {"minCoverage": 2}}, "between 0 and 1"),
    ({"options": {"minCoverage": "abc"}}, "must be a number"),
])
def test_validate_rejects(files, change, message):
    with pytest.raises(presets.RequestError, match=message):
        presets.validate_job(request_body(files, **change))


def test_epub_extension_is_checked(files):
    epub, a1, _, _ = files
    with pytest.raises(presets.RequestError, match=r"\.epub"):
        presets.validate_job(request_body(files, epub=str(a1)))


def test_cache_name_depends_on_audio_model_and_language(files):
    base = presets.validate_job(request_body(files))
    other_model = presets.validate_job(request_body(files, options={"whisperModel": "medium"}))
    other_lang = presets.validate_job(request_body(files, options={"language": "fra"}))
    only_first = presets.validate_job(request_body(files, audio=[str(files[1])]))
    same_compute = presets.validate_job(request_body(files, options={"computeType": "float32"}))
    names = {presets.transcript_cache_path(j).name for j in (base, other_model, other_lang, only_first)}
    assert len(names) == 4
    assert presets.transcript_cache_path(base) == presets.transcript_cache_path(same_compute)
    # changing the audio file on disk changes the name too
    before = presets.transcript_cache_path(base)
    files[1].write_bytes(b"changed-and-longer")
    assert presets.transcript_cache_path(presets.validate_job(request_body(files))) != before


def test_reuse_off_omits_cache_flag(files):
    job = presets.validate_job(request_body(files, options={"reuseTranscript": False}))
    assert "--transcript-cache" not in presets.build_command(job, "py")


def test_presets_are_valid_options():
    ids = [p["id"] for p in presets.PRESETS]
    assert presets.DEFAULT_PRESET in ids and len(ids) == len(set(ids))
    for p in presets.PRESETS:
        assert p["options"]["device"] in presets.DEVICES
        assert p["options"]["computeType"] in presets.COMPUTE_TYPES
        assert p["options"]["whisperModel"] in presets.MODELS


# --- file browser -----------------------------------------------------------

def test_list_directory_filters_and_hides(tmp_path):
    (tmp_path / "b.epub").write_text("x")
    (tmp_path / "a.MP3").write_text("x")
    (tmp_path / "n.txt").write_text("x")
    (tmp_path / ".hidden.epub").write_text("x")
    (tmp_path / "sub").mkdir()
    names = lambda kind: [e["name"] for e in server.list_directory(str(tmp_path), kind)["entries"]]
    assert names("epub") == ["sub", "b.epub"]
    assert names("audio") == ["sub", "a.MP3"]
    assert names("dir") == ["sub"]
    assert set(names("any")) == {"sub", "a.MP3", "b.epub", "n.txt"}
    assert server.list_directory(str(tmp_path), "epub")["parent"] == str(tmp_path.parent)


def test_list_directory_error(tmp_path):
    with pytest.raises(presets.RequestError, match="Cannot open"):
        server.list_directory(str(tmp_path / "missing"))


# --- job runner -----------------------------------------------------------------

def fake_builder(script: str):
    def build(job, python):
        return [sys.executable, "-u", "-c", textwrap.dedent(script)]
    return build


def wait_for(runner, states, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        snap = runner.snapshot()
        if snap["state"] in states:
            return snap
        time.sleep(0.05)
    raise AssertionError(f"still {runner.snapshot()['state']}")


JOB = {"epub": "/x/Book.epub", "audio": ["a", "b"], "output": "/x/out.json"}


def test_runner_done_tracks_progress():
    r = server.JobRunner(command_builder=fake_builder("""
        import json
        for stage, p in (("transcribe", 10), ("align", 60), ("match", 100)):
            print(json.dumps({"event": "progress", "stage": stage, "percent": p, "file": 2, "files": 2}))
        print(json.dumps({"event": "done", "sentences": 10, "timed": 9, "coverage": 0.9}))
    """))
    r.start(JOB)
    snap = wait_for(r, {"done", "error"})
    assert snap["state"] == "done" and snap["percent"] == 100 and snap["stage"] == "match"
    assert snap["result"] == {"sentences": 10, "timed": 9, "coverage": 0.9}
    assert snap["title"] == "Book"
    # a finished job frees the slot
    r.start(JOB)
    wait_for(r, {"done", "error"})


def test_runner_error_message_from_event():
    r = server.JobRunner(command_builder=fake_builder("""
        import json, sys
        print(json.dumps({"event": "error", "message": "boom"}))
        sys.exit(1)
    """))
    r.start(JOB)
    snap = wait_for(r, {"error"})
    assert snap["error"] == "boom"


def test_runner_error_falls_back_to_stderr_line():
    r = server.JobRunner(command_builder=fake_builder("""
        import sys
        print("Missing dependency: whisperx", file=sys.stderr)
        sys.exit(1)
    """))
    r.start(JOB)
    snap = wait_for(r, {"error"})
    assert "Missing dependency" in snap["error"]
    assert any("Missing dependency" in line for line in snap["log"])


def test_runner_exit_zero_without_done_event_is_an_error():
    r = server.JobRunner(command_builder=fake_builder("print('hello')"))
    r.start(JOB)
    assert wait_for(r, {"done", "error"})["state"] == "error"


def test_runner_rejects_second_job_and_can_cancel():
    r = server.JobRunner(command_builder=fake_builder("import time; time.sleep(60)"))
    r.start(JOB)
    with pytest.raises(presets.RequestError, match="already running"):
        r.start(JOB)
    r.cancel()
    assert wait_for(r, {"canceled", "done", "error"})["state"] == "canceled"
    with pytest.raises(presets.RequestError, match="No job"):
        r.cancel()


# --- HTTP guard ---------------------------------------------------------------

@pytest.fixture
def gui():
    srv = server.GuiServer("127.0.0.1", 0, "secret-token", server.JobRunner(command_builder=fake_builder("print(1)")))
    srv.environment = {"ffmpeg": True, "whisperx": True, "cuda": False, "gpu": None}
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    yield srv
    srv.shutdown()
    srv.server_close()


def call(srv, path, method="GET", body=None, headers=None, token="secret-token"):
    h = {"X-GUI-Token": token} if token is not None else {}
    h.update(headers or {})
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"http://127.0.0.1:{srv.server_address[1]}{path}", data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req) as resp:
            return resp.status, resp.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


def test_index_needs_no_token_but_api_does(gui):
    status, body = call(gui, "/", token=None)
    assert status == 200 and b"epub-audio-sync" in body
    assert call(gui, "/api/config", token=None)[0] == 401
    assert call(gui, "/api/config", token="wrong")[0] == 401
    status, body = call(gui, "/api/config")
    cfg = json.loads(body)
    assert status == 200 and cfg["defaultPreset"] == presets.DEFAULT_PRESET and cfg["environment"]["ffmpeg"] is True


def test_foreign_host_and_origin_are_refused(gui):
    # DNS rebinding: a different Host header must not reach the API even with the token
    assert call(gui, "/api/config", headers={"Host": "evil.example"})[0] == 403
    assert call(gui, "/", headers={"Host": "evil.example"}, token=None)[0] == 403
    assert call(gui, "/api/config", headers={"Origin": "http://evil.example"})[0] == 403
    port = gui.server_address[1]
    assert call(gui, "/api/config", headers={"Origin": f"http://localhost:{port}"})[0] == 200


def test_api_errors_are_json(gui, tmp_path):
    status, body = call(gui, "/api/job", "POST", {"epub": "/nope.epub"})
    assert status == 400 and "not found" in json.loads(body)["error"]
    assert call(gui, "/api/nothing")[0] == 404
    assert call(gui, "/api/fs?path=" + str(tmp_path / "missing"))[0] == 400
    assert call(gui, "/api/job", "DELETE")[0] == 400


def test_full_job_over_http(gui, files):
    status, body = call(gui, "/api/job", "POST", request_body(files))
    assert status == 200 and json.loads(body)["state"] == "running"
    end = time.time() + 15
    while time.time() < end and json.loads(call(gui, "/api/job")[1])["state"] == "running":
        time.sleep(0.05)
    assert json.loads(call(gui, "/api/job")[1])["state"] == "error"  # fake command printed no done event


def test_non_loopback_host_is_refused():
    assert server.run_gui(host="0.0.0.0", open_browser=False) == 1


# --- talking to an Audiobookshelf server -------------------------------------------

class FakeAbs(http.server.BaseHTTPRequestHandler):
    seen = []

    def log_message(self, *a):
        pass

    def _reply(self, code, payload):
        data = json.dumps(payload).encode() if not isinstance(payload, bytes) else payload
        self.send_response(code)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _handle(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else b""
        FakeAbs.seen.append((self.command, self.path, self.headers.get("Authorization"), body))
        auth = self.headers.get("Authorization")
        if auth == "Bearer bad":
            return self._reply(401, b"no")
        if auth == "Bearer user":
            return self._reply(403, b"no")
        if self.path == "/api/libraries":
            return self._reply(200, {"libraries": [{"id": "l1", "name": "Books", "mediaType": "book"}, {"id": "l2", "name": "Pods", "mediaType": "podcast"}]})
        if self.path.startswith("/api/libraries/l1/search"):
            return self._reply(200, {"book": [{"libraryItem": {"id": "i1", "media": {"ebookFormat": "epub", "metadata": {"title": "All Systems Red", "authorName": "Martha Wells"}}}}]})
        if self.command == "PUT" and self.path == "/api/items/i1/sync-map":
            return self._reply(200, {"createdAt": 1, "coverage": 0.98, "stale": False})
        self._reply(404, b"missing")

    do_GET = do_PUT = _handle


@pytest.fixture
def fake_abs():
    FakeAbs.seen = []
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeAbs)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{srv.server_address[1]}"
    srv.shutdown()
    srv.server_close()


def test_abs_libraries_search_and_upload(fake_abs, tmp_path):
    assert server.abs_libraries(fake_abs, "tok") == [{"id": "l1", "name": "Books"}]
    items = server.abs_search(fake_abs, "tok", "l1", "all systems & red")
    assert items == [{"id": "i1", "title": "All Systems Red", "author": "Martha Wells", "hasEbook": True}]
    assert "q=all+systems+%26+red" in FakeAbs.seen[-1][1]  # query is encoded
    m = tmp_path / "m.json"
    m.write_text(json.dumps({"version": 1, "sections": []}))
    out = server.abs_upload_map(fake_abs, "tok", "i1", str(m))
    assert out["coverage"] == 0.98
    method, path, auth, body = FakeAbs.seen[-1]
    assert (method, path, auth) == ("PUT", "/api/items/i1/sync-map", "Bearer tok")
    assert json.loads(body) == {"version": 1, "sections": []}


def test_abs_error_messages(fake_abs, tmp_path):
    with pytest.raises(server.AbsError, match="401"):
        server.abs_libraries(fake_abs, "bad")
    with pytest.raises(server.AbsError, match="admin"):
        server.abs_libraries(fake_abs, "user")
    with pytest.raises(server.AbsError, match="Could not reach"):
        server.abs_libraries("http://127.0.0.1:1", "tok")
    with pytest.raises(server.AbsError, match="http"):
        server.abs_libraries("example.com", "tok")
    with pytest.raises(server.AbsError, match="token"):
        server.abs_libraries(fake_abs, "")
    bad = tmp_path / "bad.json"
    bad.write_text("not json")
    with pytest.raises(server.AbsError, match="not a valid sync map"):
        server.abs_upload_map(fake_abs, "tok", "i1", str(bad))
    with pytest.raises(server.AbsError, match="not found"):
        server.abs_upload_map(fake_abs, "tok", "i1", str(tmp_path / "none.json"))


def test_item_id_is_url_encoded(fake_abs, tmp_path):
    m = tmp_path / "m.json"
    m.write_text("{}")
    with pytest.raises(server.AbsError, match="404"):
        server.abs_upload_map(fake_abs, "tok", "../../admin", str(m))
    assert FakeAbs.seen[-1][1] == "/api/items/..%2F..%2Fadmin/sync-map"


def test_map_summary(tmp_path):
    ok = tmp_path / "m.json"
    ok.write_text(json.dumps({"version": 1, "coverage": 0.9, "sections": [1, 2], "audio": {"durationMs": 5}}))
    assert server.map_summary(str(ok))["sections"] == 2
    bad = tmp_path / "b.json"
    bad.write_text(json.dumps({"hello": 1}))
    with pytest.raises(presets.RequestError, match="sync map"):
        server.map_summary(str(bad))


def test_telemetry_is_off_by_default_but_user_choice_wins(monkeypatch):
    from epub_audio_sync import cli
    monkeypatch.delenv("PYANNOTE_METRICS_ENABLED", raising=False)
    monkeypatch.delenv("HF_HUB_DISABLE_TELEMETRY", raising=False)
    cli._disable_telemetry()
    import os
    assert os.environ["PYANNOTE_METRICS_ENABLED"] == "0" and os.environ["HF_HUB_DISABLE_TELEMETRY"] == "1"
    monkeypatch.setenv("PYANNOTE_METRICS_ENABLED", "1")
    cli._disable_telemetry()
    assert os.environ["PYANNOTE_METRICS_ENABLED"] == "1"


def test_threads_option_is_validated_and_passed(tmp_path):
    from epub_audio_sync.gui import presets
    epub = tmp_path / "b.epub"; epub.write_bytes(b"x")
    audio = tmp_path / "a.mp3"; audio.write_bytes(b"x")
    body = {"epub": str(epub), "audio": [str(audio)], "output": str(tmp_path / "m.json"),
            "options": {"threads": 10, "reuseTranscript": False}}
    job = presets.validate_job(body)
    cmd = presets.build_command(job, "python")
    assert cmd[cmd.index("--threads") + 1] == "10"
    body["options"]["threads"] = 0
    assert "--threads" not in presets.build_command(presets.validate_job(body), "python")
    import pytest
    for bad in (-1, 999, "lots"):
        body["options"]["threads"] = bad
        with pytest.raises(presets.RequestError):
            presets.validate_job(body)


# --- queue ----------------------------------------------------------------------

def queue_builder():
    """'slow' outputs wait until a flag file exists; others finish at once."""
    def build(job, python):
        script = textwrap.dedent(f"""
            import json, os, time
            out = {job['output']!r}
            if 'slow' in out:
                while not os.path.exists(out + '.go'):
                    time.sleep(0.05)
            print(json.dumps({{"event": "done", "sentences": 1, "timed": 1, "coverage": 1.0}}))
        """)
        return [sys.executable, "-u", "-c", script]
    return build


def job_named(tmp_path, name):
    return {"epub": f"/x/{name}.epub", "audio": ["a"], "output": str(tmp_path / f"{name}.json")}


def wait_until(pred, timeout=15):
    end = time.time() + timeout
    while time.time() < end:
        if pred():
            return
        time.sleep(0.05)
    raise AssertionError("condition not reached")


def test_queue_runs_jobs_in_order(tmp_path):
    r = server.JobRunner(command_builder=queue_builder())
    first = job_named(tmp_path, "slow1")
    r.enqueue(first)  # idle: starts at once
    snap = r.enqueue(job_named(tmp_path, "b"))
    snap = r.enqueue(job_named(tmp_path, "c"))
    assert snap["state"] == "running" and snap["title"] == "slow1"
    assert [q["title"] for q in snap["queue"]] == ["b", "c"]
    open(first["output"] + ".go", "w").close()
    wait_until(lambda: len(r.snapshot()["history"]) == 3)
    snap = r.snapshot()
    assert [h["title"] for h in snap["history"]] == ["c", "b", "slow1"]  # newest first
    assert all(h["state"] == "done" for h in snap["history"]) and snap["queue"] == []


def test_cancel_stops_only_the_running_job(tmp_path):
    r = server.JobRunner(command_builder=queue_builder())
    r.enqueue(job_named(tmp_path, "slow1"))
    r.enqueue(job_named(tmp_path, "b"))
    r.cancel()
    wait_until(lambda: len(r.snapshot()["history"]) == 2)
    assert [h["state"] for h in r.snapshot()["history"]] == ["done", "canceled"]


def test_remove_from_queue(tmp_path):
    r = server.JobRunner(command_builder=queue_builder())
    slow = job_named(tmp_path, "slow1")
    r.enqueue(slow)
    r.enqueue(job_named(tmp_path, "b"))
    snap = r.enqueue(job_named(tmp_path, "c"))
    b_id = snap["queue"][0]["id"]
    assert [q["title"] for q in r.remove_queued(b_id)["queue"]] == ["c"]
    with pytest.raises(presets.RequestError, match="no longer"):
        r.remove_queued(b_id)
    assert r.remove_queued(None)["queue"] == []
    open(slow["output"] + ".go", "w").close()
    wait_until(lambda: r.snapshot()["history"])
    time.sleep(0.3)
    assert [h["title"] for h in r.snapshot()["history"]] == ["slow1"]


def test_test_minutes_option(tmp_path):
    epub = tmp_path / "b.epub"; epub.write_bytes(b"x")
    audio = tmp_path / "a.mp3"; audio.write_bytes(b"x")
    body = {"epub": str(epub), "audio": [str(audio)], "output": str(tmp_path / "m.json"),
            "options": {"testMinutes": 60}}
    cmd = presets.build_command(presets.validate_job(body), "python")
    assert cmd[cmd.index("--test-minutes") + 1] == "60"
    body["options"]["testMinutes"] = 601
    with pytest.raises(presets.RequestError):
        presets.validate_job(body)


def test_runner_tracks_estimate_and_test_result():
    r = server.JobRunner(command_builder=fake_builder("""
        import json
        print(json.dumps({"event": "estimate", "coverage": 0.9, "timed": 9, "sentences": 10, "audioMs": 1800000}))
        print(json.dumps({"event": "done", "test": True, "testMinutes": 30, "coverage": 0.9, "timed": 9, "sentences": 10}))
    """))
    r.start({**JOB, "testMinutes": 30})
    snap = wait_for(r, {"done", "error"})
    assert snap["estimate"]["audioMs"] == 1800000
    assert snap["result"]["test"] is True and snap["history"][0]["test"] is True
