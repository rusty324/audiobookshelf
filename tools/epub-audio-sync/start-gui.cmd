@echo off
rem Double-click to open the epub-audio-sync GUI in your browser.
rem Keep this window open while you use it; closing it stops the GUI.
cd /d "%~dp0"
if exist ".venv\Scripts\python.exe" (
  ".venv\Scripts\python.exe" -m epub_audio_sync gui
) else (
  echo No .venv folder found next to this file, so using the "python" on PATH.
  echo See README.md ^(Install^) if WhisperX is missing.
  python -m epub_audio_sync gui
)
if errorlevel 1 pause
