# درس‌نگار DarsNegar — extension shell (Builder A)

Chrome MV3 extension: live on-device Persian transcription of the class tab
(TinyASR WASM in `src/asr/`, Builder B), ⭐ flagging of important moments,
deduplicated slide screenshots, study-pack export for Muse.
**Untested on Amir's PC until he loads it unpacked.**

Load: `chrome://extensions` → Developer mode → Load unpacked → this folder.
Then: click the DarsNegar toolbar icon **on the class tab** (this grants
capture and opens the side panel) → ▶ شروع ضبط.

## Layout

- `src/background/service-worker.js` — action click → panel, tabCapture
  stream ID, offscreen lifecycle, slide loop, flagging, IndexedDB writes.
  State in `chrome.storage.session`; survives SW suspension.
- `src/offscreen/` — tab-audio stream, reroute to speakers, AudioWorklet
  (downmix + resample to 16 kHz mono, 150 ms chunks), ASR worker host,
  session clock, bounded audio queue (drop-oldest + droppedMs stats).
- `src/sidepanel/` — RTL Persian-first UI, no framework.
- `src/lib/` — pure logic (keywords, hash, queue, export, zip, time) +
  IndexedDB module. `src/asr/` is Builder B's; do not edit from here.
- `tests/` — `node --test tests/*.test.js` (no dependencies).

## Permissions, each justified

| Permission | Why |
|---|---|
| `tabCapture` | Get the class tab's audio stream ID after Amir's click. |
| `activeTab` | Capture + `captureVisibleTab` slides, only for the tab Amir invoked the extension on. No `<all_urls>`. |
| `offscreen` | MV3 home for the audio stream + ASR worker (reasons `USER_MEDIA`, `WORKERS`). |
| `sidePanel` | The UI. |
| `storage` | Settings (`storage.local`) + session state (`storage.session`). |
| `unlimitedStorage` | ~38 MB model cache + slide JPEGs in IndexedDB must not be evicted under storage pressure. Panel also calls `navigator.storage.persist()`. |
| host: `huggingface.co`, `*.hf.co` | One-time model download only (resolve URL redirects to `*.hf.co` CDN). Nothing is ever uploaded; no other hosts. Mirrored in CSP `connect-src`. |

CSP `extension_pages`: `script-src 'self' 'wasm-unsafe-eval'` (TinyASR WASM),
`worker-src 'self'`, narrow `connect-src` above. **No COOP/COEP manifest
keys** — COOP same-origin can move the offscreen document to another process
and break the process-bound tabCapture stream ID (Builder B note).

## Traps handled (docs/ARCHITECTURE.md)

1. Invocation: panel opens programmatically from `action.onClicked` (not
   `openPanelOnActionClick`), so the click that grants `activeTab` is ours;
   wrong-order Start gets a plain Persian error, no retry loop.
2. Stream IDs single-use/expire in seconds: offscreen doc + session are
   created **before** `getMediaStreamId`; worker `init` is posted in
   parallel with consuming the ID; model download never blocks audio.
   Panel open auto-prepares the model (progress shown).
3. Slides: active-tab ID verified before every `captureVisibleTab` (never
   screenshots other tabs); `activeTab` revocation → "slides paused, click
   the icon" state, transcription unaffected.
4. SW suspension: offscreen heartbeat/stats every 2 s while recording
   drives the slide loop; all state persisted, no globals as truth.
5. Muted-class guard: `AudioContext.state === 'running'` asserted after
   `resume()`; on failure tracks stop immediately, restoring tab audio.
6. Offscreen reasons `['USER_MEDIA','WORKERS']`, never `AUDIO_PLAYBACK`;
   single in-flight `createDocument`, double-Start idempotent.
7. Segments/slides persist from the SW, not the panel; closing the panel
   mid-class loses nothing.
8. `unlimitedStorage` + `storage.persist()`; slide cap 600/session,
   segment cap 20000, quota errors surfaced in UI.
9. In-panel session deletion (sessions tab, 🗑) with cascade delete.

## Assumptions on the ASR contract

- Worker file is a **classic** worker at `src/asr/worker.js` (as Builder B
  shipped it); instantiated without `{type:'module'}`.
- Audio sent before `ready` is retained/dropped by the worker per its
  stats; our bounded queue only adds backpressure when lag is high.
- `stop` drains and posts `{type:'stopped'}` as its very last message
  (after the final segment + final stats; stop-when-idle and double-stop
  also ack). The offscreen stop waiter resolves only on that ack (bounded
  4 s timeout fallback); next start sends `init` again, and an `init`
  sent during stop is queued by the worker and starts right after the
  ack, so progress/ready may arrive after `stopped` on quick restart.
  Worker stays warm in the offscreen doc between classes until
  "آزاد کردن مدل" closes it.
- TinyASR WASM is vendored in `src/asr/` (see `src/asr/NOTICE.md`). If
  worker init errors, the panel shows the plain error, phase unwedges to
  idle for retry, and a mid-recording worker crash stops the session
  cleanly and restores tab audio; no silent failure, no zombie recording.

## Known limits

- Screenshots only while the class tab is active/visible; `chrome://` and
  protected pages cannot be captured.
- Export is the Muse handoff (zip/md/json/copy); live answer drafting is
  phase 2. Never auto-posts anything.
- Icons are generated placeholders.
