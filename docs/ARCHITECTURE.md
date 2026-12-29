# DarsNegar architecture

Scope: MV3 Chrome extension, minimum Chrome **116** (see "Why 116" below).
This doc is the contract the builders code against. The ASR worker's internal
contract with TinyASR lives in `docs/asr-integration.md`; the message shapes
below are the agreed interface between the shell and the ASR worker.

## Components

| Component | Context | Owns | Must never own |
|---|---|---|---|
| Service worker (SW) | MV3 background | Action-click handling, `tabCapture.getMediaStreamId`, offscreen create/close, slide-capture timer, session state transitions | Audio, DOM, long-lived globals, transcript data in memory |
| Offscreen document | Hidden extension page | The captured `MediaStream`, `AudioContext`, audio reroute to speakers, session clock, ASR worker lifecycle | Extension APIs other than `chrome.runtime` (it doesn't have them) |
| AudioWorklet | Audio rendering thread | Downmix to mono, resample to 16 kHz, emit ~100–250 ms Float32 chunks | Allocation in `process()`, unbounded buffering |
| ASR worker | Dedicated worker (from offscreen) | TinyASR WASM, model download/cache, streaming decode, partial/final segments | UI, slide logic |
| Side panel | Extension page (RTL) | Start/Stop, live transcript, flags, slide thumbnails, export, settings | Being the only place segments are stored (panel can close mid-class) |
| IndexedDB | Extension origin storage | Sessions, segments, slides (JPEG blobs), cached model pack | — |
| `chrome.storage.local` | Extension storage | Settings only (keyword list, toggles) | Transcript/slides (10 MB quota; wrong tool) |

## Message flow

Start sequence (order matters — see traps 1 and 2):

1. User clicks the toolbar icon **on the class tab** → SW `action.onClicked`
   (invocation grants `activeTab` for that tab) → SW opens the side panel.
2. User clicks **Start** in the panel → panel sends `{type:'start', tabId,
   windowId}` to SW.
3. SW ensures the offscreen document exists (`runtime.getContexts` check +
   single in-flight `createDocument` promise), with reasons
   `['USER_MEDIA', 'WORKERS']`.
4. SW calls `tabCapture.getMediaStreamId({targetTabId})` and immediately
   sends the stream ID to the offscreen document.
5. Offscreen calls `getUserMedia` with the stream ID, builds the audio
   graph (below), starts the session clock, spawns/initialises the ASR
   worker, and replies `{type:'recording', sessionId}`.
6. SW starts the slide timer (~8 s) and marks the session recording in
   persisted state (not just a global).

Steady state:

- Worklet → offscreen → ASR worker: `{type:'audio', pcm:Float32Array,
  t0}` with the buffer **transferred**, not copied.
- ASR worker → offscreen → panel + IndexedDB: `{type:'partial', text,
  tStart}`, `{type:'final', text, tStart, tEnd, words?}`,
  `{type:'stats', lagMs, droppedMs}`, `{type:'error', message}`.
  Finals are written to IndexedDB by the offscreen document (or SW), **not**
  only displayed in the panel — closing the panel must not lose transcript.
- SW slide tick: verify the class tab is still the active tab of its window
  (`tabs.query({active:true, windowId})` and ID match) → only then
  `tabs.captureVisibleTab(windowId, {format:'jpeg', quality:~70})` →
  downscale → perceptual hash → if different from last kept slide, store
  JPEG blob + timestamp in IndexedDB; notify panel with a thumbnail.
- Keyword flagging runs on **final** segments (normalize Arabic/Persian
  characters and ZWNJ before matching). A flagged segment records ±1 segment
  context and the nearest slide ID at export time.

ASR worker interface (agreed, do not change silently):

- IN: `{type:'init', model}`, `{type:'audio', pcm, t0}`,
  `{type:'flush'}`, `{type:'stop'}`
- OUT: `{type:'ready'}`, `{type:'progress', loaded, total}`,
  `{type:'partial', text, tStart}`, `{type:'final', text, tStart, tEnd,
  words?}`, `{type:'error', message}`, `{type:'stats', lagMs, droppedMs}`

Session clock: milliseconds since recording start, owned by the offscreen
document. Every segment, slide, and flag timestamp uses this clock.

Stop sequence: see teardown checklist.

## MV3 lifecycle traps

### 1. Invocation: the Start button alone may not grant capture

`tabCapture` "can only be called after the user invokes an extension, such as
by clicking the extension's action button", and `getMediaStreamId`'s
`targetTabId` only accepts tabs the extension has been granted `activeTab`
for [1][2]. The gestures that grant `activeTab` are executing the action, a
context-menu item, a keyboard shortcut, or an omnibox suggestion [3] —
clicking a button inside the side panel is **not** on that list. So the flow
must be: toolbar-icon click on the class tab first (grants `activeTab`,
opens panel), then Start. If the user opens the panel on another tab, switches
to the class tab, and presses Start, capture can legitimately fail — surface
a plain "click the DarsNegar icon on the class tab first" message, don't
retry-loop. Builders: verify on a real Chrome whether
`sidePanel.setPanelBehavior({openPanelOnActionClick:true})` still delivers
the invocation/`activeTab` grant and whether `action.onClicked` fires in that
mode; pick the mode that provably grants capture, even if it means opening
the panel programmatically from `onClicked` (`sidePanel.open` needs a user
gesture, which the action click is [4]).

### 2. Stream IDs expire in seconds and are single-use

The `streamId` "can only be used once and expires after a few seconds" [1].
Therefore: create the offscreen document **before** calling
`getMediaStreamId`, and consume the ID immediately. In particular, the
first-run model download (~34 MiB) must never sit between
`getMediaStreamId` and `getUserMedia` — preload the model before capture
starts, or secure the stream and reroute audio first and let the model load
while audio chunks are dropped-with-accounting (bounded, surfaced via
`stats.droppedMs`), never queued unboundedly.

### 3. tabCapture mutes the tab; rerouting is mandatory

"When a MediaStream is obtained for a tab, audio in that tab will no longer
be played to the user" [1]. The offscreen document must route
`MediaStreamSource → AudioContext.destination` so Amir keeps hearing the
class. Worst failure mode in the whole extension: capture succeeds, reroute
doesn't (e.g. `AudioContext` stuck `suspended` in the unfocused offscreen
document), and the class goes silent. Guard: check `audioContext.state`
after `resume()`; if not `running`, stop the tracks immediately (restoring
normal tab audio) and show an error. Never leave a muted tab behind a
"recording" UI.

### 4. Service worker suspension

Chrome terminates the SW after ~30 s of inactivity; receiving an event or
calling an extension API resets the timer; a single request over 5 minutes
is also killed [5]. Consequences:

- **No state in globals.** Recording state, target tab/window IDs, session
  ID: persist (IndexedDB / `storage.session` / `storage.local`) and re-read
  on wake. Event listeners registered synchronously at top level [5].
- **The slide timer is the weak point.** A `setInterval` in the SW dies with
  it. While slides are being captured every ~8 s, each `captureVisibleTab`
  call is an extension API call and resets the idle timer — but when the
  class tab is inactive we deliberately skip capture, so nothing resets the
  timer, the SW suspends, and slides would never resume. Fix with one of:
  (a) a lightweight heartbeat message from the offscreen document to the SW
  every ~20 s while recording (an incoming event resets the timer [5]) —
  legitimate here because recording is genuinely active work, not idle
  keepalive; or (b) `chrome.alarms` as a ≥30 s watchdog that re-arms the
  slide loop (alarms survive SW death; minimum period 30 s since Chrome
  120 [5]). Prefer (a) + persisted state so even a killed SW recovers on
  the next heartbeat/panel message. Do not use busy-loop keepalives.
- Timers longer than the idle window belong in the offscreen document or
  alarms, not the SW.

### 5. Offscreen document: exactly one, runtime API only

An installed extension can have only **one** offscreen document open at a
time (per profile), its URL must be a bundled static HTML file, and
`chrome.runtime` is the only extension API available inside it [6]. So:

- Guard creation with `runtime.getContexts` + a cached in-flight promise;
  a second `createDocument` while one exists throws. Double-clicking Start
  must be idempotent.
- The offscreen document cannot call `tabs.captureVisibleTab`,
  `tabCapture`, or `storage` — anything needing those goes through the SW
  via `runtime` messages.
- Reasons determine lifespan: `AUDIO_PLAYBACK` closes after 30 s without
  audio; other reasons have no lifetime limit [6]. Use
  `['USER_MEDIA', 'WORKERS']` (multiple reasons allowed since Chrome 115;
  `WORKERS` covers spawning the ASR worker [7]). Do **not** add
  `AUDIO_PLAYBACK` — a quiet stretch of class must not close the document.
- Offscreen lifetime is independent of the SW [6]: if the SW dies, audio
  and transcription continue; if the offscreen document dies, everything
  stops — detect via port disconnect / track `ended` and finalize the
  session cleanly.

### 6. captureVisibleTab: active tab only, 2/second, needs activeTab

`captureVisibleTab(windowId)` captures "the visible area of the currently
active tab in the specified window" — it takes a **window**, not a tab — and
requires `<all_urls>` or `activeTab` permission [8]. The rate cap is
`MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND = 2` [8]; our ~8 s cadence is far
under it, but retries must still respect it (no tight retry on error).

Two traps:

- **Wrong-tab screenshots.** If Amir switches tabs, calling
  `captureVisibleTab` would screenshot whatever tab is now active. Always
  check `tabs.query({active:true, windowId})` first and skip the tick
  unless the active tab ID is the class tab. Skipping is silent; never
  screenshot other tabs.
- **activeTab revocation.** `activeTab` access "lasts while the user is on
  that page, and is revoked when the user navigates away or closes the tab"
  (since M72: until navigation to a different origin) [3]. Audio capture is
  maintained across navigations [1], but slide capture can start failing
  after the class page navigates to another origin (e.g. joining via a
  redirect, teacher reloading into a different host) even though
  transcription keeps working. Handle capture errors as "slides paused —
  click the DarsNegar icon on the class tab to resume slides", not as a
  fatal session error. This is the price of not requesting `<all_urls>`;
  requesting `<all_urls>` instead would be a much broader permission for a
  narrow feature — don't.

Also: request `{format:'jpeg', quality}` explicitly. The default PNG data
URL of a full-HD tab is several MB of base64 string per tick; JPEG at
quality ~70 plus immediate downscale keeps the transient small. Decode/
downscale/hash in a context with canvas (`OffscreenCanvas` in SW or
offscreen doc); don't ship multi-MB data URLs through runtime messages if
avoidable, and never retain them.

### 7. CSP: WASM needs `wasm-unsafe-eval`, code must be bundled

Since Chrome 103, extensions using WebAssembly must explicitly add
`'wasm-unsafe-eval'` to `extension_pages` in `content_security_policy` [9]:

```json
"content_security_policy": {
  "extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self';"
}
```

MV3 also requires all extension logic to be in the package [10]: the TinyASR
**WASM binary and JS glue are bundled** in the extension; only the model
**weights** (data, not code) are downloaded from Hugging Face. If the CSP
is tightened further (e.g. `default-src 'self'`), make sure `worker-src`,
worklet loading, and `connect-src` for the Hugging Face hosts still permit
the ASR worker, AudioWorklet module, and the one model fetch — test the
exact shipped CSP, not a looser dev one. Blob-URL workers are a common CSP
casualty; prefer a bundled worker file.

### 8. Model download: host permissions and redirects

Cross-origin `fetch` from extension contexts needs `host_permissions` for
the target hosts [11]. Keep them narrow: the Hugging Face hosts actually
used (resolve URL + its CDN redirect target — verify the real redirect
chain; a permission for `huggingface.co` alone may not cover the final CDN
host). Never `<all_urls>` for this. Download once, verify size (and SHA-256
if upstream publishes one), cache in IndexedDB, show progress, and make a
failed/partial download resumable-or-restartable without corrupting the
cache (write to a temp key, commit on success).

### 9. Storage quotas and eviction

`chrome.storage.local` quota is ~10 MB [12] — settings only. IndexedDB is
subject to normal storage quota and can be evicted under storage pressure
unless the extension requests `unlimitedStorage` (which exempts it from
quota and eviction) or calls `navigator.storage.persist()` [13]. A 34 MiB
model + slide JPEGs is exactly the profile that gets evicted. Decide
explicitly: request `unlimitedStorage` with justification in
`docs/PRIVACY.md`, and still cap slides per session and warn on
`navigator.storage.estimate()` pressure. Extension storage is shared across
SW, panel, and offscreen document [13], so all three can use the same
IndexedDB. Note extension storage is **not** cleared when the user clears
browsing data [13] — deletion must be an in-extension feature (see PRIVACY).

### 10. Tab lifecycle during recording

Capture is maintained across page navigations in the tab and stops when the
tab is closed or the stream is closed by the extension [1]. Listen for track
`ended` and `tabs.onRemoved` for the class tab: finalize the session
(flush ASR, persist, teardown) instead of leaving a zombie "recording"
state. `chrome://` and other restricted pages can't be captured and don't
grant `activeTab` [3] — detect and explain, don't throw raw errors at Amir.

### Why Chrome 116 minimum

`tabCapture.getMediaStreamId` from a service worker + consuming the stream
ID in an offscreen document landed in Chrome 116 [14]; `sidePanel.open`
also needs 116 [4]; the Side Panel API itself is 114+ [4]. Set
`"minimum_chrome_version": "116"` so older Chrome fails with a clear
message instead of half-working.

## Storage schema (IndexedDB, extension origin)

Database `darsnegar`, versioned; migrations must not wipe sessions.

- `sessions`: `{id, startedAt (wall clock), endedAt?, tabTitle?, status:
  'recording'|'done'|'interrupted', segmentCount, slideCount, flaggedCount}`
  — title only if available via the invocation grant; never require the
  broad `tabs` permission just for a title.
- `segments`: `{id, sessionId, tStart, tEnd, text, flagged, flagWords[]}`
  index on `(sessionId, tStart)`. Finals only; partials are UI-only.
- `slides`: `{id, sessionId, t (session clock), hash, jpeg: Blob, width,
  height}` index on `(sessionId, t)`. Cap per session (e.g. 300) with a
  visible warning when the cap is hit; oldest-unflagged eviction only with
  user consent, never silent deletion of flagged slides.
- `modelCache`: `{modelId, bytes: Blob/ArrayBuffer, size, sha256?, fetchedAt,
  version}` — written atomically (temp key → commit).

Settings in `chrome.storage.local`: keyword list, slide interval, toggles.
Nothing else.

## Teardown checklist (Stop, tab closed, error, panel closed ≠ stop)

Closing the side panel does **not** stop recording. Stop/tab-close/error
must, in order, idempotently:

- [ ] Stop slide timer / heartbeat; clear alarms if used.
- [ ] Send `{type:'flush'}` then `{type:'stop'}` to ASR worker; await final
      segments with a bounded timeout (don't hang teardown on a stuck
      worker).
- [ ] Persist final segments; mark session `done`/`interrupted`.
- [ ] Stop all `MediaStream` tracks (this restores normal tab audio).
- [ ] Disconnect worklet/source nodes; `audioContext.close()`.
- [ ] Terminate ASR worker; revoke any object URLs (thumbnails, export).
- [ ] Close offscreen document (`offscreen.closeDocument()`).
- [ ] Remove tab/window listeners for the session; clear persisted
      recording state; reset action badge/icon.
- [ ] Verify: class tab audio plays normally with no reroute, Chrome's
      capture indicator is gone, a second Start works immediately.

Every step must tolerate already-torn-down state (double Stop, Stop after
tab close, Stop after offscreen crash).

## Memory budget, 2-hour class

Design targets, to be measured on Amir's PC (Chrome Task Manager,
Shift+Esc) — not yet measured:

| Item | Math | Budget |
|---|---|---|
| PCM chunks in flight | 16 kHz mono Float32 = 64 KB/s; 250 ms chunk = 16 KB. Queue cap 10 s of audio | ≤ ~1 MB; drop-oldest + `droppedMs` beyond that. **Never retain raw audio** — 2 h would be ~460 MB |
| Transcript | ~2 h speech ≈ 15k words, ~1–2k segments | < 2 MB RAM + IndexedDB |
| Slides kept | Tick every 8 s = 900 captures; dedupe keeps only changes (expect tens, cap 300). Downscaled JPEG ~100–300 KB each | IndexedDB ~5–60 MB worst case; RAM: thumbnails only, object URLs revoked on render-out |
| Capture transient | One JPEG data URL + decode bitmap at a time | Few MB, freed each tick; no accumulation |
| Model + WASM heap | ~34 MiB pack; WASM heap typically a multiple of model size | Budget 150–300 MB for ASR worker; measure actual peak, report in asr-integration doc |
| Panel DOM | 1–2k segment rows | Virtualize or cap rendered rows (e.g. last 300 + flags); full text lives in IndexedDB |

Rules that keep this bounded: transferable buffers for PCM, bounded queues
everywhere with drop-oldest + surfacing, no per-tick string/blob retention,
revoke object URLs, and a 10-minute soak check in the test plan before any
2-hour claim.

## Sources (Chrome for Developers)

1. tabCapture API — invocation requirement, tab muting + reroute, stream ID
   single-use/expiry, capture across navigations:
   https://developer.chrome.com/docs/extensions/reference/api/tabCapture
2. `targetTabId` limited to `activeTab`-granted tabs (same page as [1]).
3. activeTab permission — granting gestures, revocation on navigation,
   restricted pages:
   https://developer.chrome.com/docs/extensions/develop/concepts/activeTab
4. Side Panel API (114+), `sidePanel.open` user gesture (116):
   https://developer.chrome.com/blog/chrome-116-beta-whats-new-for-extensions
5. Extension service worker lifecycle — 30 s idle, 5 min request cap,
   timers, globals lost:
   https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle
6. Offscreen API — one document, runtime-only, reasons/lifespan:
   https://developer.chrome.com/docs/extensions/reference/api/offscreen
7. Offscreen `WORKERS` reason + multiple reasons (115):
   https://developer.chrome.com/docs/extensions/whats-new
8. tabs API — `captureVisibleTab` active-tab/window semantics, permission,
   `MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND = 2`:
   https://developer.chrome.com/docs/extensions/mv2/reference/tabs
9. WASM in MV3 requires `wasm-unsafe-eval` (Chrome 103):
   https://developer.chrome.com/docs/extensions/whats-new
10. MV3 CSP / bundled code:
    https://developer.chrome.com/docs/extensions/develop/migrate/improve-security
11. Cross-origin requests need host permissions:
    https://developer.chrome.com/docs/extensions/develop/concepts/network-requests
12. `chrome.storage.local` ~10 MB quota:
    https://developer.chrome.com/docs/extensions/reference/api/storage
13. Extension storage, IndexedDB sharing, eviction, `unlimitedStorage`:
    https://developer.chrome.com/docs/extensions/develop/concepts/storage-and-cookies
14. tabCapture in service worker + offscreen consumption (Chrome 116):
    https://developer.chrome.com/docs/extensions/how-to/web-platform/screen-capture
