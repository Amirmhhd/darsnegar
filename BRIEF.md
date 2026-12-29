# DarsNegar (درس‌نگار) — swarm brief, v0.1

Owner: Amir. Goal: Chrome MV3 extension that sits in his online class tab,
transcribes the teacher's Persian speech live and on-device with Telegram's
TinyASR (github.com/dkaraush/tinyasr, Apache-2.0, Persian pack ~34.2 MiB,
FLEURS WER 5.5 / Common Voice 11.7, streaming + second pass, WASM build,
live demo dkaraush.github.io/tinyasr/web/), flags important moments
("this will be in the exam"), captures deduplicated slide screenshots tied
to transcript timestamps, and exports a study pack Amir hands to Muse
after class for the important-points summary.

## Architecture (agreed, do not redesign silently)
- MV3. Service worker: chrome.tabCapture.getMediaStreamId after user click
  -> offscreen document (USER_MEDIA) owns the stream.
- Offscreen: getUserMedia(tab stream) -> AudioContext -> route back to
  destination so Amir still hears the class -> AudioWorklet downmix +
  resample to 16 kHz mono Float32 chunks (~100-250 ms) -> postMessage
  (transferable) to ASR worker.
- ASR worker (dedicated worker): TinyASR WASM streaming. Model pack
  (fa, or en-fa if that is the real pack id — verify upstream) downloaded
  ONCE from Hugging Face TelegramMessenger/TinyASR, cached in IndexedDB,
  SHA-256 verified if upstream publishes a hash; progress shown in UI.
  Nothing is uploaded, ever. No audio leaves the machine.
- Side panel (RTL, Persian-first, plain labels, minimal text): Start/Stop,
  live partial line, final segments with timestamps, ⭐ flags, slide
  thumbnails, Export study pack (Markdown + JSON; screenshots as files),
  Copy-for-Muse prompt.
- Keyword flagging on final segments (normalize Arabic/Persian chars +
  ZWNJ): امتحان، آزمون، مهم، حتماً/حتما، سؤال/سوال، نمره، حذف، تکلیف،
  پروژه، میان‌ترم، پایان‌ترم + user-editable list. Flagged segment keeps
  ±1 segment context and the nearest slide screenshot.
- Slides: chrome.tabs.captureVisibleTab on the class tab every ~8 s while
  recording (respect 2/s quota), downscale, perceptual-hash dedupe, store
  JPEG blobs in IndexedDB with timestamp. Only while tab is the active
  visible tab; pause cleanly otherwise, never spam errors.
- Storage: IndexedDB sessions/segments/slides; chrome.storage.local only
  for settings. Bounded: cap slides per session, warn on quota.
- Teardown is a feature: stop tracks, close AudioContext, terminate
  worker, close offscreen doc, remove listeners/intervals. No leaks over
  a 2-hour class. Bounded queues everywhere; if ASR falls behind, drop
  oldest audio and surface it, never grow unbounded.

## Interface contract between builders
- ASR worker messages IN: {type:'init', model:'fa'|'en-fa'},
  {type:'audio', pcm:Float32Array(16k mono), t0:number(ms session clock)},
  {type:'flush'}, {type:'stop'}
- ASR worker messages OUT: {type:'ready'}, {type:'progress', loaded, total},
  {type:'partial', text, tStart}, {type:'final', text, tStart, tEnd, words?},
  {type:'error', message}, {type:'stats', lagMs, droppedMs}
- Session clock: ms since recording start, owned by offscreen doc.

## Ownership (no two agents edit the same files)
- Builder A (extension shell): extension/manifest.json, background,
  offscreen, worklet, side panel, storage, flags, slides, export.
  Must NOT edit extension/src/asr/.
- Builder B (ASR): extension/src/asr/ only (worker + wasm glue + model
  loader/cache) + docs/asr-integration.md. Verify the real upstream WASM
  API from dkaraush/tinyasr web/ (sparse clone or raw files; full clone
  pulls models/ and is huge — do not). If vendoring WASM needs a Rust
  build, check for prebuilt artifacts in web/ or anchochak web/ first
  (MMTE/anchochak vendors engine files; respect its GPL for its own code —
  prefer upstream Apache-2.0 sources).
- Checker (wave 2, after A+B): read-only audit — bugs, leaks, unbounded
  queues, MV3 lifecycle, CSP/WASM (wasm-unsafe-eval), permissions minimal,
  optimization. Ranked findings with exact fixes. Gate: nothing is
  "done"/pushed as final until high findings are fixed or explicitly held.
- Main agent: GitHub repo creation + push, integration, Amir's test pack.

## Honest limits (say them, don't hide them)
- tabCapture needs Amir's click on the class tab; chrome:// and some
  protected pages can't be captured.
- Screenshots only while the class tab is visible/active.
- Extension alone can't talk to Muse: v0.1 exports the study pack for
  Muse; live "answer the teacher" is phase 2 (draft suggestion in panel,
  Amir sends it himself — never auto-post/auto-speak).
- Untested on Amir's PC until he loads it unpacked; label it that way.

## Amir direction update 2026-12-29 22:45 (supersedes where it conflicts)
- ANY website: the extension must not be tied to a specific class platform.
  Tab audio + visible-tab screenshot are site-agnostic by design; keep it
  that way (no site-specific DOM scraping in v0.1 — Muse itself handles
  slides/chat extraction when Amir asks; the extension's unique job is
  LIVE PERSIAN AUDIO -> TEXT, which Muse cannot do).
- Important-moment screenshot: when a flagged moment is caught (exam /
  important keyword), take a screenshot right then (quota-paced), mark it
  reason='important', link it to that segment — in addition to periodic
  deduped slide capture.
- End-of-class Markdown study pack must be AI-readable: clear timeline,
  timestamps, flagged moments with slide references, full transcript,
  structured so any AI can make sense of it without extra explanation.
- Swarm at least 5 agents; really nice, good, optimized is the bar.
- Persian -> text, live. Remember that. (Not translation.)

## Teacher phrases Amir must never miss (2026-12-29 22:51, verbatim)
- بچه ها این تو امتحان میاد
- این مهمه شاید بیاد
- این رو هم حتما بخونین
- این رو نمیگم دیگه واضح ولی داشته باشید برای سوالات دیگه 😏
- این شاید سوال بیاد
- این ترم قبل هم اومده بود پرسیده بودم
Flagging must catch phrases like these (incl. sneaky hints with no obvious
keyword), colloquial variants, on partials and finals. "Make sure I wont
miss anything" — recall over precision for hints, but keep false positives
sane (مهمات must still not flag).
