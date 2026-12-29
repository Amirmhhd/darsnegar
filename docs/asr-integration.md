# ASR integration — TinyASR WASM in DarsNegar

Builder B's notes. Sources read 2026-12-29 (text only): upstream
`dkaraush/tinyasr` `include/tinyasr.h`, `web/wasm/src/lib.rs`, `web/build.sh`,
`web/index.html` (demo), `README.md`; Hugging Face `TelegramMessenger/TinyASR`
file listing. The demo's glue was studied for API usage; `worker.js` is
original code written against the header contract. No code was taken from
the GPL-3.0 third-party web app that was also looked at.

## Model choice: `fa`, not `en-fa`

Both packs exist on Hugging Face under `models/`:

| Pack | Download (.gz) | Languages | Notes |
|---|---:|---|---|
| `fa.tzf.gz` | 35.8 MB (35,815,690 B) | `fa` | Persian v2 (TZF7): ZWNJ-preserving, colloquial, **native English code-switching** — English terms inside Persian speech are written as English. FLEURS WER 5.5, Common Voice 11.7. This is what the upstream demo ships for Persian. |
| `en-fa.tzf.gz` | 30.1 MB | `en`, `fa` | Smaller/older combined pack, not in the demo's model list; third-party tests show it less accurate. |
| `silero_vad.onnx.gz` | 1.94 MB (1,936,861 B) | — | **Mandatory.** `tinyasr_load` takes the VAD file alongside the model; there is no load without it. Easy to miss — the brief only mentioned the model. |
| `tinypar.tpar.gz` | 715 kB | — | Optional paragraph model. **Not used**: it emits `replace` events that rewrite all committed words, which doesn't fit segment-by-segment export/flagging. |

Crucially, a session takes **exactly one language code** — `en-fa` does not
mean "recognize both at once", it means "pick `en` or `fa` per session".
For a Persian class with English terms, `fa` v2's code-switching is the
right tool. `init {model:'en-fa'}` is still supported in the worker (session
language `fa`) if Amir ever wants the smaller download.

Exact URLs (HF resolve pattern, verified against the HF file listing):

- `https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/fa.tzf.gz`
- `https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/en-fa.tzf.gz`
- `https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/silero_vad.onnx.gz`

Decompressed: fa = 40,114,515 B, VAD = 2,204,103 B (pinned-revision listing;
`main` can move, so the worker treats sizes as expectations, not gates).

## WASM API (what the glue actually calls)

Single-thread builds import **only** `env.now() -> f64 seconds` and export
their memory. Exports used: `memory`, `tinyasr_alloc`, `tinyasr_dealloc`,
`tinyasr_load`, `tinyasr_free`, `tinyasr_session_new`, `tinyasr_session_push`,
`tinyasr_session_finish`, `tinyasr_session_free`, `tinyasr_clock`.

- `tinyasr_alloc(n)` / `tinyasr_dealloc(p, n)` — 16-byte aligned; **same n**
  on free. Every allocation in `worker.js` is freed in a `finally` with the
  identical size; the PCM scratch buffer is reused (grow-only, ≤64 KiB) and
  freed on stop.
- `tinyasr_load(asr, asrLen, vad, vadLen, err, errLen)` — copies both
  buffers (so JS copies are freed immediately after). Corrupt/wrong-version
  model → NULL + reason in `err`, never a crash.
- `tinyasr_session_new(models, lang, tinyasr_clock(), beam=1, lowCpu=0, err, n)`
  — one language code only; list/empty is an error. Beam 1 = greedy
  full-context pass (demo's choice; beam 4 ≈20% slower in WASM).
- `tinyasr_session_push(session, pcmPtr, nSamples)` / `_finish(session)` —
  return a NUL-terminated JSON string **owned by the session, valid only
  until the next call**. The worker decodes a copy before anything else.
  Events:
  - `{type:'commit', words:[{text,start,end,join?}]}` — final words, appended.
  - `{type:'partial', open:[…], tail:[…]}` — replaces previous partial.
  - `{type:'eou', at, p}` — end-of-turn head at a pause; `p>0.5` ends the
    sentence. This is our final-segment boundary.
  - `{type:'replace', words}` — tinypar only; never loaded, ignored defensively.
- Word `start`/`end` are **seconds on the engine's audio timeline**
  (samples pushed into that session ÷ 16000), not wall/session time.
- VAD (Silero) and end-of-turn detection are inside the engine; per-model
  thresholds come from the model file. We feed raw 16 kHz mono Float32 in
  [-1, 1] and do no gating of our own — silence costs little and gating
  risks clipping quiet speech.
- WASM memory growth detaches the old `ArrayBuffer`: the worker never caches
  a memory view across an engine call.

## Threading decision: single-thread relaxed-SIMD, plain SIMD128 fallback

- `tinyasr-relaxed.wasm` (881,201 B): SIMD128 + relaxed-SIMD (int8 dot
  product for the int4 layers; identical results, faster).
- `tinyasr.wasm` (885,977 B): plain SIMD128 fallback.
- Feature-detect exactly like the upstream demo: `WebAssembly.validate()`
  rejects relaxed-SIMD opcodes where unsupported → fall back. Instantiate
  failure also falls back.
- The `-mt` builds import a **shared** memory + host `parallel_for` and need
  `SharedArrayBuffer`, i.e. cross-origin isolation (COOP/COEP) plus nested
  helper workers with their own stacks/TLS. An MV3 offscreen document +
  dedicated worker cannot be assumed cross-origin-isolated, and manifest
  COOP/COEP keys for extension pages are an untested path here. Upstream
  claims ~65× realtime single-threaded WASM on an M5 Pro; even 10× slower on
  Amir's PC is ~6× realtime — plenty for live transcription. MT is a phase-2
  experiment only if lag stats on his PC say otherwise.

## Download & cache design

- First `init`: stream `fa.tzf.gz` + `silero_vad.onnx.gz` with combined
  `progress {loaded, total}` (≈37.8 MB total), gunzip via
  `DecompressionStream`, cache **decompressed** bytes in IndexedDB
  (`darsnegar-asr` / `models`, key `<file>@1`) so later starts skip both
  network and gunzip.
- Integrity: SHA-256 computed at download, stored with the entry, re-verified
  on every cache read. Mismatch → evict + re-download once. Upstream
  publishes no hash to pin against (checked 2026-12-29); `tinyasr_load`
  additionally validates model format/version. `main` is unpinned — if
  upstream ships an incompatible model, load fails with the engine's error
  message surfaced to the UI; bumping `CACHE_VERSION` forces a refresh.
- Resume: a dropped download retries up to 3× with `Range: bytes=N-` when
  the server answers 206, restarts cleanly on 200. Only complete, verified
  files are cached, so killing the browser mid-download = clean re-download
  next time, never a corrupt cache. (No cross-restart partial resume: gzip
  isn't seekable and the complexity isn't worth it for a one-time 38 MB.)
- Cache failure (quota/private mode) is non-fatal: recognition proceeds,
  console warning, re-download next class.
- Nothing is uploaded. The model download is the extension's only network
  traffic, and only on first run.

## Contract behaviour (`extension/src/asr/worker.js`)

- `init` is idempotent; audio arriving during download is queued (bounded)
  and processed once ready, so Builder A can start capture immediately.
- `audio {pcm, t0}`: bounded queue, **8 s max**. Beyond that the oldest
  chunks are dropped, `droppedMs` accumulates, and a `stats` message says
  so. One chunk is pushed per macrotask so incoming messages (and the bound)
  are never stuck behind a long WASM call. Chunks >1 s are sliced.
- Timestamps: each pushed chunk records an anchor (engine-seconds ↔
  session-clock ms). Word times map through anchors, which stays correct
  across dropped audio (gap in session time, none in engine time) and across
  `flush` (new engine session, timeline kept monotonic via a base offset).
  Anchors are pruned to the unfinalized window — bounded over 2 hours.
- `partial`: committed-but-unfinalized words + engine `open` + `tail`, so
  the live line never blanks between commit and final. Deduped by text.
- `final`: emitted on end-of-turn (`eou p>0.5`), or forced at 20 s / 60
  committed words, or on `flush`/`stop`. Carries `words[]` with per-word
  session-clock `tStart`/`tEnd` for flagging/slide matching.
- `flush`: drains queue, finishes the engine session (only way to force the
  tail to commit), emits final, starts a fresh session, keeps listening.
- `stop`: drains queue (budgeted slices, never one long block), finishes,
  emits final + last `stats`, then frees session → models → scratch, drops
  the WASM instance, closes IndexedDB, resets all session-clock state, and
  posts **`{type:'stopped'}` as the very last message**. `stopped` is also
  acked when stop arrives while idle/already stopped, so the offscreen
  document never hangs. An `init` sent during stop (quick restart, incl.
  stop-during-download — the download is aborted and the old init settles
  first) is queued and starts right after the `stopped` ack. Otherwise
  terminate the worker or send `init` again for the next class (re-init
  reloads from cache, no download).
- `stats {lagMs, droppedMs}`: lag = received-audio end minus processed-audio
  end on the session clock; throttled to every 2 s of audio, immediate on
  drops/flush/stop.
- Audio before `init`/after `stop` is dropped with one `error` message
  (not one per chunk).

## What Builder A must provide in the manifest

- CSP: `content_security_policy.extension_pages` must include
  `'wasm-unsafe-eval'` in `script-src` or WASM compilation is blocked in MV3.
- `host_permissions` for the one-time download — **verified live
  2026-12-29** with header-only requests against the exact model URLs:
  `huggingface.co` answers `302` to **`us.aws.cdn.hf.co`** (Xet bridge path),
  with `X-Linked-Size` confirming fa = 35,815,690 B, VAD = 1,936,861 B,
  en-fa = 30,111,631 B. The redirect response's
  `Access-Control-Allow-Origin` is only `https://huggingface.co`, so CORS
  alone will **not** let a `chrome-extension://` worker fetch it —
  host permissions are required. Exact list for Builder A:
  ```json
  "host_permissions": [
    "https://huggingface.co/*",
    "https://*.hf.co/*"
  ]
  ```
  `*.hf.co` covers today's `us.aws.cdn.hf.co` and HF's other published
  download hosts (`cas-bridge.xethub.hf.co`, `cas-server.xethub.hf.co`,
  `transfer.xethub.hf.co`, `cdn-lfs*.hf.co`, `us.gcp.cdn.hf.co`), so a CDN
  reshuffle doesn't break first-run download. The legacy
  `cdn-lfs.huggingface.co` is no longer where downloads go. If Builder A
  sets a CSP `connect-src`, it must list the same two hosts. Never
  `<all_urls>` for this.
- The worker fetches its `.wasm` relative to its own URL
  (`src/asr/tinyasr-relaxed.wasm`); as an extension-origin worker this needs
  no `web_accessible_resources` entry. If the worker is ever spawned from a
  content script instead, that changes.

## Risk handling (docs-agent review, 2026-12-29)

1. **Download must never block tabCapture.** Stream IDs expire in seconds,
   so Builder A must consume the ID and reroute audio immediately, and send
   `init` to this worker **in parallel** — ideally even earlier, when the
   side panel opens, so the one-time ~37.8 MB download overlaps setup.
   Audio arriving before `ready` is held in the same bounded queue as live
   audio: the first **8 s are retained** and transcribed once ready with
   their original session-clock timestamps intact (anchors); beyond 8 s the
   **oldest audio is dropped**, `droppedMs` accumulates, and a throttled
   `stats` message (≤1/s) surfaces it so the UI can show e.g. "model
   downloading — first seconds may be missed" next to the `progress` bar.
   Nothing blocks, nothing grows unbounded, and the loss is reported, not
   silent. After the first run the model loads from cache and this window
   shrinks to ~seconds of WASM/model load.
2. **HF redirect hosts**: verified above — `huggingface.co` →
   `us.aws.cdn.hf.co`; permissions `https://huggingface.co/*` +
   `https://*.hf.co/*`.
3. **COOP/COEP: do not add them.** `cross_origin_embedder_policy:
   require-corp` + `cross_origin_opener_policy: same-origin` would make
   extension pages cross-origin-isolated (enabling `SharedArrayBuffer` for
   the `-mt` WASM), and our fetches would survive it (CORS-mode fetch with
   host permissions; WASM is same-origin extension resource). But there is a
   reported, plausible failure mode: COOP `same-origin` puts the offscreen
   document in a different renderer process from the service worker, and
   the tabCapture stream ID is bound to the caller's process, so
   `getUserMedia` fails with `AbortError: Error starting tab capture`
   (third-party extension report, not yet reproduced by us). Trading a
   working capture path for unneeded threads is a bad deal: extension
   contexts may already expose `SharedArrayBuffer` without isolation, and
   single-thread speed is expected to be several× realtime. **Single-thread
   relaxed-SIMD stands; no COOP/COEP keys in the manifest.** Revisit only
   if lag stats on Amir's PC demand it, and then test tabCapture first.
4. **Cache eviction / corruption**: IndexedDB can be evicted under storage
   pressure (Builder A should still request `unlimitedStorage` and/or
   `navigator.storage.persist()` — model + slides is exactly the evictable
   profile). The worker never assumes the cache survives:
   - cache miss (evicted/never stored) → normal download path;
   - hash/size mismatch on read → evict entry, re-download;
   - engine rejects a cached model (`tinyasr_load` NULL) → evict both
     entries, re-download, retry **exactly once**; a fresh download that
     still fails surfaces one `error` and returns to idle — no retry loop,
     no crash-loop on every Start;
   - IndexedDB open/write failure (quota, private mode) → proceed uncached
     with a console warning; recognition is never held hostage by cache.

## Memory budget (estimates, untested on Amir's PC)

- WASM linear memory: model ≈40 MB raw copied in, engine RAM claim ~46 MB
  (HF card) to ~120 MiB (GitHub README) — treat ~120 MiB as the planning
  number, plus session state (bounded sliding window, few MB).
- JS side transient during first download: gz parts (~36 MB) + decompressed
  model (~40 MB) + IndexedDB structured-clone copy (~40 MB). Released after
  load; steady state JS heap is small (queue ≤8 s ≈ 512 KiB of PCM).
- IndexedDB on disk: ~42 MB (fa + VAD decompressed).

## Known limits / honest status

- **WASM vendored and smoke-tested 2026-12-29** (Amir approved) — see
  `extension/src/asr/NOTICE.md` for provenance/hashes. `tests/smoke.mjs`
  passes both modes (`SMOKE OK`): exports/version, garbage-model rejection,
  NULL-safety; and with the real `fa.tzf` + `silero_vad.onnx`: model loads,
  reports language `fa`, silence commits 0 words, session + model freed
  cleanly. `tests/session-reset.test.mjs` covers the worker lifecycle
  (stopped ack, session-state reset, stop-during-download + queued
  restart, burst drain). Still untested: real Persian speech in Chrome on
  Amir's PC — `tests/manual-test.md` is that check.
- **Licence discrepancy**: GitHub README/LICENSE say Apache-2.0; HF card and
  third-party write-ups say GPL-3.0-or-later, models included. Resolve before
  public distribution (details in NOTICE.md).
- Accuracy figures are upstream's (FLEURS/CV), not measured on Amir's
  classes: teacher audio through a meeting app, possible echo/noise, and
  domain vocabulary will all move real WER. The keyword-flagging design
  tolerates some errors; exact quotes may not survive.
- Single-thread speed on Amir's PC is unmeasured. If `stats.lagMs` grows
  during a real class, options in order: check chunk size from the worklet,
  try `lowCpu=1` session flag (semantics undocumented — test, don't assume),
  then the MT build experiment.
- `en-fa` raw size unknown (progress/preallocation use grow-as-needed).
- No speaker diarization, no language auto-detect (tinylid not loaded —
  Persian is known up front, and one-language-per-session is enforced by
  the engine anyway).
