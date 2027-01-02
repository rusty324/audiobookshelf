"""Tests for the sleep blocker (platform calls are not made for real)."""

import subprocess

from epub_audio_sync import keepawake


def test_disabled_does_nothing(monkeypatch):
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **k: (_ for _ in ()).throw(AssertionError))
    with keepawake.keep_awake(enabled=False) as active:
        assert active is False


def test_helper_commands(monkeypatch):
    monkeypatch.setattr(keepawake.shutil, "which", lambda name: "/usr/bin/" + name)
    assert keepawake._helper_command("darwin", 42) == ["caffeinate", "-i", "-w", "42"]
    linux = keepawake._helper_command("linux", 42)
    assert linux[0] == "systemd-inhibit" and "--pid=42" in linux
    monkeypatch.setattr(keepawake.shutil, "which", lambda name: None)
    assert keepawake._helper_command("linux", 42) is None


def test_helper_is_started_and_stopped(monkeypatch):
    events = []

    class FakeProc:
        def __init__(self, cmd, **kw):
            events.append(("start", cmd[0]))
        def poll(self):
            return None
        def terminate(self):
            events.append(("stop",))
        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr(keepawake.sys, "platform", "linux")
    monkeypatch.setattr(keepawake.shutil, "which", lambda name: "/usr/bin/" + name)
    monkeypatch.setattr(keepawake.subprocess, "Popen", FakeProc)
    with keepawake.keep_awake() as active:
        assert active is True
        assert events == [("start", "systemd-inhibit")]
    assert events[-1] == ("stop",)


def test_missing_blocker_still_runs(monkeypatch):
    monkeypatch.setattr(keepawake.sys, "platform", "linux")
    monkeypatch.setattr(keepawake.shutil, "which", lambda name: None)
    ran = []
    with keepawake.keep_awake() as active:
        ran.append(active)
    assert ran == [False]
