# DarsNegar test plan

Two parts: **Part A** is Amir's tiny test on his own PC (about 10 minutes,
first run includes the model download). **Part B** is developer checks.
Nothing is called "working" until Part A passes on Amir's machine — a green
build or a test on someone else's Chrome doesn't count.

**Status:** Part A passed for v0.1.0 — Amir confirmed on 2026-12-29 that
every feature works great on his PC. v0.2.0 (Muse bridge + optimizer) is
unreleased and unproven until **Part A2** below passes on his machine.

## Part A — Amir's device test (Windows Chrome)

### Before you start

- Chrome updated (116+): `chrome://settings/help`.
- DarsNegar loaded unpacked and pinned (README → Install).
- Sound on, volume at a level where you clearly hear speech.
- Pick a test video: any **Persian lecture/talk video with clear speech and
  slides or a whiteboard** — e.g. a university lecture recording on Aparat
  or YouTube, one speaker, not much background music. Bonus if the speaker
  says امتحان or مهم at some point; if not, we still learn from the
  transcript. Use a video, not a real class, for the first test.

### Steps (exact clicks)

1. Open the test video in a tab. Play it. Confirm you hear the speaker.
2. Pause the video. Click the **DarsNegar icon** in the toolbar (while the
   video tab is active). The side panel should open on the side.
3. **First run only:** the panel downloads the Persian model (~34 MiB).
   Watch the progress reach 100% / "ready". Note roughly how long it took.
   If it errors, screenshot the panel and stop here — send that back.
4. Click **Start** (شروع) in the panel.
5. Press play on the video. **First check: you still hear the speaker at
   normal volume.** If the tab goes silent, click **Stop** immediately
   (sound should come back) and report "audio muted on start" — that's the
   #1 bug we must know about.
6. Let it play **3–5 minutes**. Watch the panel: a live line of Persian text
   updating as the speaker talks, then finished lines with timestamps
   stacking up. Slide thumbnails should appear when the picture changes.
7. Switch to another tab for ~30 seconds, then come back. Transcription
   should have continued; slides pause while you're away and resume when
   you're back. (The video keeps playing in the background tab — if the
   site pauses background playback, note that too.)
8. Click **Stop** (پایان). Confirm: video sound still normal, panel shows
   the finished session.
9. Click **Export study pack**. Files should download (Markdown + JSON +
   slide images). Open the `.md` file — it should contain the timestamped
   transcript and ⭐ flags if any keyword was spoken.
10. Click **Copy for Muse**, paste it somewhere (Notepad is fine) and check
    it reads like a sensible prompt with the transcript/flags in it.
11. Quick second run: Start again on the same tab for 30 seconds, then Stop.
    It should start immediately (no model re-download) and stop cleanly.
    This catches "second start is broken" teardown bugs.

### What success looks like

- [ ] Model downloaded once, progress shown, second run starts instantly.
- [ ] Class/video audio **never goes silent** during recording or after Stop.
- [ ] Live Persian text appears within a few seconds of speech and roughly
      matches what was said (some word errors are OK — note how bad).
- [ ] Finished segments have timestamps; ⭐ appears if امتحان/مهم/etc. was said.
- [ ] Slide thumbnails appear on picture changes, not hundreds of duplicates.
- [ ] Tab switch: transcript continues, slides pause/resume, no error spam.
- [ ] Export downloads; `.md` opens and contains transcript + flags.
- [ ] Second Start/Stop works; after Stop, no "recording" indicator remains.

### If something fails, send back

- Which step number, and what you saw vs. expected.
- A screenshot of the panel (and of `chrome://extensions` if there's a red
  **Errors** button on the DarsNegar card — click it and screenshot that too).
- Your Chrome version (`chrome://settings/help`).
- Whether audio was audible during/after, and the model-download % if it
  stalled.
- For bad transcription: 2–3 example lines — what was said vs. what it wrote.
- Don't send a real class transcript/screenshots unless you want to; the
  test-video results are enough.

## Part A2 — Amir's bridge test (v0.2, about 10 minutes)

Only after loading the v0.2 build unpacked (README → Install; reload the
extension card after replacing files). Use a Persian lecture video tab
(Aparat/YouTube) first, not a real class. Keep Muse in the browser handy
for steps 3–4. The bridge is **off by default** — step 1 proves that.

1. **Default off.** Start recording with bridge settings untouched. Ask
   Muse in the browser (or check DevTools → Elements) whether
   `#darsnegar-bridge` exists in the page. It must **not**. Stop.
2. **Hidden DOM read.** Panel → «پل موزه» → mode **پنهان**. Read the Persian
   warning under the setting — it should plainly say the class site can see
   the text too. Start recording, play speech for ~1 minute, trigger a flag
   (⭐ button or `Alt+M` is fine). Nothing should be visible on the page.
   Click **Copy for Muse**, paste to Muse in the browser, and ask: "What
   is the recording status, elapsed time, and last ⭐ moment?" Muse should
   answer from `#darsnegar-bridge-data` with a fresh timestamp, matching
   the panel. Screenshot the page: no bridge visible anywhere.
3. **Pill.** Switch mode to **نشان کوچک** mid-recording (no restart). A
   small corner badge appears (●, elapsed, ⭐ count) and updates. Muse
   screenshot: badge legible. Class clicks still work everywhere,
   including under/near the badge.
4. **Overlay screenshot.** Switch to **پنل روی صفحه**; try sizes S/M/L, two
   corners, opacity low/high. Overlay shows status, ⭐ list, recent tail,
   live partial, updating without flicker; Persian text renders correctly
   (joined letters, RTL). Click through it (chat box / video controls
   under it must still work). Muse screenshot: overlay readable. Then
   export the study pack after Stop and check the slide images: note
   whether the overlay photobombed them (expected in visible modes unless
   hide-before-capture shipped — either way, report what you see).
5. **Stop removal.** With any bridge mode on and recording, click **Stop**.
   Element must be gone: Muse reports `#darsnegar-bridge` absent, pill/
   overlay disappears immediately, and a fresh screenshot shows a clean
   page. Repeat with bridge toggled **off mid-recording**: element removed
   at toggle, recording/transcript continue unaffected.
6. **Cross-origin navigation.** Recording with bridge on, navigate the class
   tab to a different origin (e.g. video site → a news site, or simulate
   LMS → Skyroom). Expected: transcription continues, bridge + slides pause
   with a plain Persian "click the DarsNegar icon" hint, no error spam.
   Click the icon on the new page: bridge element returns with current
   state, slides resume. Same-origin reload instead: bridge returns on its
   own after the page loads.
7. **Mute / redirect regressions.** (a) Mute the tab, then Start: panel
   warns, transcript still works, tab stays muted (DarsNegar must not
   unmute into your speakers); unmute mid-recording → sound returns.
   (b) Start on a tab with no audible speech: "no audio yet" hint, not a
   silent fake-recording. (c) If your class flow redirects (LMS → Skyroom/
   BBB), run one real join with bridge hidden: confirm step 6 behavior on
   the real platform.
8. **Adaptive cadence sanity.** Static slide/video frame for ~3 minutes:
   slide thumbnails stay few (no duplicate flood), panel clock/lag still
   update smoothly. Then change the slide/picture: new thumbnail within
   ~8–30 s. Trigger ⭐/`Alt+M`: important-moment screenshot still lands
   immediately (cadence backoff must not delay it). Note roughly how warm/
   loud the laptop fan is vs v0.1, if noticeably different.
9. **Fullscreen note.** Fullscreen the video with pill/overlay on: badge/
   panel expected to disappear (known limit), hidden/DOM read still works.
   Exit fullscreen: visual returns.

### A2 success looks like

- [ ] Bridge absent by default; present only after enabling + Start.
- [ ] Hidden: invisible in screenshot, Muse reads status/flags/tail from
      DOM correctly and freshness is live.
- [ ] Pill/overlay: legible in screenshot, settings apply live, clicks
      pass through, Persian renders joined/RTL.
- [ ] Stop (and toggle-off) removes the element immediately, every time.
- [ ] Cross-origin nav pauses bridge+slides with a clear hint; icon click
      restores; transcript never stops.
- [ ] Muted tab stays muted; no-audio start warns plainly.
- [ ] Static slide → few thumbnails; slide change + ⭐ shot still prompt.
- [ ] Exported slides checked for overlay photobomb; result reported.

Send back failures like Part A: step number, expected vs seen, panel
screenshot, and — for bridge reads — exactly what Muse answered vs what
the panel showed. Don't send a real class transcript unless you want to.

## Part B — developer checks

### Load and reload

- `chrome://extensions` → Developer mode on → **Load unpacked** → select the
  `extension/` folder (contains `manifest.json`). After code changes, click
  the card's reload (↻). Manifest/CSP/permission changes need the reload;
  a fresh profile or removing/re-adding the extension is the cleanest check
  for first-run model download.

### Where the consoles are

Each context has its own DevTools; errors don't appear in each other's
consoles. Check all of them before saying "no errors".

| Context | How to open its console |
|---|---|
| Service worker | `chrome://extensions` → DarsNegar card → **Inspect views: service worker**. Note: opening DevTools keeps the SW alive — close it when testing suspension behaviour. |
| Side panel | Right-click inside the panel → **Inspect**. |
| Offscreen document | `chrome://extensions` → DarsNegar card → **Inspect views** lists the offscreen page while it exists; or `chrome://inspect/#other` → find the offscreen document → inspect. It only exists while recording. |
| ASR worker | From the offscreen document's DevTools: **Sources** panel shows the dedicated worker; its console output appears in the offscreen console with the worker as source. `chrome://inspect/#workers` also lists it. |
| AudioWorklet | Errors surface in the offscreen document's console. For capture/stream state, `chrome://media-internals` shows the tab capture session. |
| IndexedDB / storage | Any extension page DevTools → **Application** → IndexedDB (`darsnegar`) / Storage. Check segments/slides/model actually persisted, and quota via `navigator.storage.estimate()` in console. |

### Functional checks

- [ ] **Invocation order:** Start from panel opened on a *different* tab,
      then switched to class tab → clear "click the icon on the class tab"
      message, no hang, no muted tab.
- [ ] **Double Start / double Stop / Stop with nothing recording:** all
      idempotent, no thrown `createDocument` or teardown errors.
- [ ] **Audio reroute:** `AudioContext.state === 'running'` asserted after
      start; simulated suspended context → tracks stopped, tab audio
      restored, error shown.
- [ ] **Model first run:** fresh profile → progress, cache in IndexedDB,
      offline second run works (DevTools Network → Offline, reload
      extension, Start). Interrupted download (offline mid-fetch) → retry
      succeeds, no corrupt cache.
- [ ] **Network audit:** DevTools Network across panel/offscreen/worker for
      a full session: the *only* requests are the one-time model fetch to
      Hugging Face hosts. Nothing during recording. Bridge updates are
      extension→page messages, never network requests.
- [ ] **Slides:** static slide for 2 min → 1 kept image, not 15. Slide
      change → new image within ~8 s (v0.2 adaptive cadence: up to ~30 s
      after a long duplicate streak; flagged/manual shots still immediate).
      Tab switch → no screenshot of the other tab, no quota errors in SW
      console. Cross-origin navigation in class tab → slides pause with
      message, transcript unaffected.
- [ ] **Adaptive cadence (v0.2):** duplicate streak backs periodic capture
      off 8→16→30 s and resets on change/flag/manual mark; important-moment
      timing unchanged; heartbeat persists/broadcasts at most every ~10 s
      plus transitions, panel clock still smooth, SW stays alive.
- [ ] **Flags:** play/speak sentences with امتحان، حتما (without ً),
      سوال vs سؤال, ZWNJ variants (میان‌ترم / میان ترم) → flagged with
      context; a sentence with no keyword → not flagged.
- [ ] **Panel close mid-recording:** transcript keeps accumulating in
      IndexedDB; reopening panel shows the session so far.
- [ ] **SW suspension:** record, close SW DevTools, wait >30 s with class
      tab inactive (slides skipping) → heartbeat/alarm keeps or revives
      slide loop; return to class tab → slides resume. Verify state came
      from persisted storage, not globals.
- [ ] **Tab close mid-recording:** session finalized as interrupted,
      offscreen closed, no zombie recording state, next Start works.
- [ ] **ASR lag:** throttle CPU (DevTools Performance → CPU 4–6× slowdown)
      → queue stays bounded, `droppedMs` surfaces in UI/stats, memory flat.
- [ ] **Soak:** 10 min continuous speech video → Chrome Task Manager
      (Shift+Esc) memory for the extension roughly flat after warm-up;
      segment/slide counts sane. Only then extrapolate to 2 h.
- [ ] **Export:** `.md`/`.json` parse, timestamps monotonic, flagged
      segments carry context + nearest slide reference, slide files open,
      multiple-download permission prompt (if Chrome shows one) is handled
      or documented.
- [ ] **Teardown:** after Stop — capture indicator gone, offscreen document
      gone from Inspect views, worker terminated, tab audio normal, second
      Start immediate. Repeat 5× Start/Stop; no growth in memory or
      listeners.
- [ ] **CSP:** shipped manifest CSP exactly; WASM loads, worker + worklet
      load, model fetch allowed, no CSP violations in any console.
- [ ] **Permissions:** manifest permissions match `docs/PRIVACY.md` table
      exactly. v0.2 adds exactly `scripting` and nothing else — no `tabs`,
      no `<all_urls>`, no declared `content_scripts`, host permissions
      still Hugging Face only.
- [ ] **Bridge lifecycle (v0.2):** default off = zero injection; enable
      mid-recording injects, disable removes immediately; Stop/finalize/
      tab-close/toggle-off remove element + disconnect (incl.
      stop-while-port-dead and SW restart); double Start / SW restart never
      stacks two elements or ports; same-origin reload reinjects,
      cross-origin pauses with one hint and no error spam; SPA node-wipe
      re-attach is throttled/capped, no mutation loop; injection failure
      (chrome://, PDF viewer, file:// without toggle) is non-fatal with a
      plain notice and recording continues.
- [ ] **Bridge payload (v0.2):** caps enforced (flags/recent/partial/total
      size), no source URL/title/tokens/settings in payload, `textContent`
      only (grep bridge code: no `innerHTML`), `<`/`</script>` in
      transcript cannot break the JSON block, updates ≤2/s with flags
      prompt, settings validated against allowlists before reaching
      DOM/CSS, hidden mode absent from screenshot but present in DOM,
      visible modes legible in screenshot and absent from exported slides
      in the chosen default mode (photobomb check).
