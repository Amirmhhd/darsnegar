# ASR manual test (smallest useful check, ~3 minutes)

Run after the WASM files are vendored (see `../NOTICE.md`) and Builder A's
shell can load the extension unpacked. This is the part Node cannot prove:
MV3 CSP, offscreen worker, tab capture, real Persian speech.

1. `chrome://extensions` → Developer mode → Load unpacked → `extension/`.
   No CSP/WASM errors in the extension's error log.
2. Open any Persian speech video tab (e.g. a recorded lecture), click the
   DarsNegar action, press Start in the side panel.
3. First run only: progress bar climbs to ~37.8 MB total (fa model + VAD),
   then "ready". Partial Persian text appears while the teacher speaks;
   final segments land at pauses with timestamps.
4. Say/play a sentence with «این در امتحان می‌آید» — it must appear in a
   final segment (flagging itself is Builder A's side).
5. Stop. Panel shows final segment; no audio keeps playing from the
   extension; Chrome Task Manager shows the extension's memory drop back.
6. Start again on the same tab: **no download** (IndexedDB cache), ready in
   seconds, transcription resumes. This proves cache + teardown + re-init.
7. Optional corruption check: DevTools → Application → IndexedDB →
   `darsnegar-asr` → flip a byte in the stored model, reload extension,
   Start. Expect a console warning + automatic re-download, not a crash.

Failures to report back verbatim: any `error` message text from the worker,
whether partials appear but finals never do (eou/flush issue), and the
`stats` lag/dropped values during a busy moment.
