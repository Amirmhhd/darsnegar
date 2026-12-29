# Iteration 2 — checker/optimizer audit (continuous)

Date: 2026-12-29. Amir confirmed v0.1 works great on his PC. This is a
read-only audit; no code was edited (v0.1 GitHub snapshot in flight).
Scope: (1) optimization opportunities in the working code, (2) risks of the
new **Muse bridge** (inject an HTML element into the class page carrying
live transcript/flags/status so Muse in the browser — which has no access
to the extension — can read it from DOM/screenshot; settings: on/off,
size, style/visibility), (3) pre-merge checklist.

---

## 1. Optimization opportunities (ranked, measured/estimated impact)

The JS logic is already noise (prior audit: keyword match ~34 µs/segment,
phrase engine ~0.2 ms/call, worklet ~0.01% of a core). Real costs are
screenshots, WASM inference, and message/storage churn. Ranked by
battery/CPU saved over a 2-hour class on a modest Windows laptop:

### O1. Adaptive slide cadence — biggest win available
`SLIDE_INTERVAL_MS = 8000` (service-worker.js:16) → up to **900
captureVisibleTab calls per 2 h**, and every one pays the full pipeline
before dedupe discards it: full-res JPEG (quality 75) → base64 data URL
(+33% bytes) → `atob` byte-by-byte loop (`dataUrlToBlob`, SW:1648) →
`createImageBitmap` decode → downscale to 1280 → re-encode JPEG 0.72 →
hash canvas (`processSlide`, SW:1659). On a static slide that's ~900
decode+encode cycles to store maybe 30 slides.
Fix: backoff on duplicate streak — 8 s → 16 s → 30 s cap while duplicates
continue; reset to 8 s immediately on a changed slide, a flagged moment,
or manual mark. Important-moment shots are unaffected (they bypass the
periodic loop). Expected saving: 60–80% of screenshot CPU in a typical
lecture. Risk: a slide shown <30 s during a long static stretch could be
missed by the *periodic* loop — acceptable, because flagged/manual shots
still fire instantly, and 30 s cap bounds the miss window. Make the cap a
constant next to `SLIDE_INTERVAL_MS` and note it in ARCHITECTURE.md.

### O2. Stats heartbeat writes storage + broadcasts every 2 s
Offscreen `sendStats` every 2 s (offscreen.js:13,373) → SW `stats` case
calls `updateState` → `storage.session` read-modify-write of the whole
state object + full-state broadcast to panel (SW:82-83, ~838). That's
**1,800 storage writes + 1,800 panel renders per 2 h**, mostly to advance
a clock. Fix: keep clock/lag/dropped in SW memory, persist at most every
10 s and on phase transitions; panel ticks its own clock locally between
stats. Keep the 2 s heartbeat itself (it keeps the SW alive and drives
slides/flush) — just stop persisting/broadcasting unchanged-shaped state.
Also `getState()` does a `storage.session.get` on *every* offscreen
message (partial/level/final/stats); cache state in memory behind the
existing lock and rebuild from storage only on SW wake. Level messages
(4/s, offscreen.js:384) should be dropped in SW when no panel is
connected — currently forwarded to a null port after a state read.

### O3. Screenshot pipeline micro-costs (cheap, do with O1)
- `dataUrlToBlob` per-byte `charCodeAt` loop over ~200–500 KB, 900×/class.
  `fetch(dataUrl).blob()` is native and faster; or keep the loop (it's
  ~1 ms) — only worth it bundled with O1.
- `processSlide` draws the 16×16 hash from the full-res bitmap; draw it
  from the already-downscaled canvas instead (same hash quality, less
  sampling work). Reuse the two `OffscreenCanvas` instances instead of
  allocating per capture.
- Capture quality 75 → re-encode 0.72 is double JPEG loss; since we
  downscale anyway, capture quality could drop to ~60 with no visible
  slide-text loss after downscale. Verify on a text-dense slide first.

### O4. Panel rendering (already good; two leftovers)
DOM caps (400 segments / 80 slides / 200 flagged), partial throttle
10/s, resized thumbnails, autoscroll-only-if-near-bottom are all in.
Remaining: `scrollIntoView` per final (sidepanel.js:444) forces layout
of the segment list; with `content-visibility` it's minor. The level
meter writes `style.width` 4×/s (sidepanel.js:242) — use
`transform: scaleX` to avoid layout. Neither matters unless the panel
janks on Amir's PC; measure before touching.

### O5. Things NOT to optimize
- WASM inference stays single-thread, no live second pass (COOP/COEP
  breaks tabCapture process binding — settled in wave 1). Surface
  `lagMs`; only revisit if Amir's PC shows sustained lag.
- Worklet linear-interpolation resample: a small FIR is an *accuracy*
  question (aliasing >8 kHz), not performance. Meeting audio is mostly
  band-limited; leave unless transcript quality on real classes suggests
  otherwise.
- Export zip CRC (221 ms for 300 slides, export-only) and IndexedDB
  per-segment puts are fine.

---

## 2. Muse bridge — design risks + mitigations

### B1. Injection route: `chrome.scripting` + `activeTab`, NOT a static content script
Current manifest is clean: no content scripts, no `scripting`, host
permissions HF-only, `activeTab` present. Two routes:
- **Static `content_scripts` with `<all_urls>` matches** — destroys the
  any-website-without-broad-permissions property, adds a scary install
  warning, runs on every page forever, and is exactly what ANY-SITE.md
  recorded as a non-goal. **Reject.**
- **`chrome.scripting.executeScript` + existing `activeTab` grant** —
  needs only adding the `scripting` permission (no host permission, no
  `<all_urls>`): `scripting` enables the API, `activeTab` (already
  granted by Amir's icon click on the class tab) authorizes that tab.
  Injection happens on Start, only into the class tab, only while
  recording. This preserves any-site and minimal permissions.
  Caveat: the `activeTab` grant dies on cross-origin navigation (same
  limitation as slide capture) — bridge injection after an LMS→Skyroom
  redirect will fail until Amir clicks the icon again. Surface it with
  the same plain-Persian `slidesPaused`-style hint; never fail silently
  and never fall back to requesting `<all_urls>`.
- Inject a bundled **file** (`files: [...]`), not a serialized `func`
  string — MV3 bans remote/eval'd code, and a file is reviewable and
  testable. The injected script opens a long-lived `chrome.runtime`
  port to the SW; updates flow over the port. **Never** call
  `executeScript` per transcript update — it's a full injection each
  time (ms-scale, quota-free but churny) and would need the grant
  re-checked constantly.

### B2. World choice decides who can read the bridge
- **ISOLATED world (default):** script has private JS globals + `chrome.*`
  APIs, shares the DOM with the page. The element it creates is ordinary
  DOM — page JS, other extensions, and an AI browser agent reading the
  DOM/accessibility tree can all see its text. This is the mode that
  makes "Muse grabs it from the DOM" work.
- **MAIN world:** script is page JS; no `chrome.*` APIs (so no port to
  SW without a postMessage relay through isolated world), and the page
  can tamper with it freely. No benefit here. **Don't use MAIN.**
- **Shadow DOM tradeoff:** an *open* shadow root is readable by page JS
  (`host.shadowRoot`) and by DOM-reading agents that pierce shadow DOM
  (not all do). A *closed* shadow root is opaque to page JS **and** to
  DOM-reading agents — only a screenshot can read it. So:
  - Mode `dom` (hidden, for Muse reading DOM): light DOM, plain element,
    stable id + `data-darsnegar-bridge` attribute so Muse can find it
    deterministically. Accept that page JS can read it too (see B3).
  - Mode `visual` (small visible overlay, for Muse screenshot + Amir):
    closed shadow root, so page JS can't read the transcript text, while
    pixels remain screenshot-legible.
  Offer both under the style setting; default to `dom`+hidden only if
  Amir enables the bridge — **bridge default OFF** (see B3).

### B3. Privacy: the transcript leaves the extension's trust boundary
Today nothing leaves the machine except the one-time model download, and
transcript lives in extension storage. The bridge deliberately puts live
transcript into a web page's DOM. Consequences to state plainly in UI +
PRIVACY.md before shipping:
- **Page JS can read it** (light-DOM/open-shadow modes): the class
  platform's own scripts, analytics, and any third-party tag on the page
  could exfiltrate the teacher's words. Platforms already have the audio,
  but a clean text feed is new exposure — and on a *different* site
  (Amir starts on the wrong tab) it leaks class text to an unrelated page.
- **Other extensions** with host access to that tab can read it too.
- **Proctoring/anti-cheat and screen-share:** a visible overlay is
  visible if Amir shares his screen, and any injected element is
  detectable by platforms that scan the DOM. Hidden mode reduces but
  does not eliminate detectability.
- Mitigations (all required): default **off**, explicit per-Amir setting
  with a one-line Persian explanation of who can read it; **data
  minimization** — bridge carries only the last ~20 segments + flagged
  moments + status/clock, hard character cap, never the full session
  transcript; random session nonce in the element so stale copies are
  identifiable; element removed on Stop (B5). Never include source URL,
  tab title, or anything from settings in the bridge payload.

### B4. The bridge will photobomb slide screenshots
`captureVisibleTab` captures the compositor — a visible overlay appears
in every periodic and important-moment slide, polluting the study pack
(and feeding transcript text back into slide images an AI later reads).
Options: (a) default hidden mode — no photobomb, screenshot legibility
sacrificed; (b) hide-before-capture handshake: SW messages bridge
`hide`, waits ack/timeout (~150 ms), captures, messages `show` — adds
latency and a race to the important-moment path where timing matters;
(c) tiny corner overlay, accept it in slides. Recommendation: (a) as
default; if visual mode is on, do (b) only for important-moment shots
and accept overlay in periodic slides, **or** place overlay where slide
content rarely is and document it. Decide explicitly; don't discover it
in Amir's first study pack. Also note the feedback loop: Muse reading a
screenshot that contains the bridge reading the transcript is fine, but
the *exported* slide must stay clean.

### B5. Lifecycle: navigation, SPA re-renders, cleanup
- **Cleanup on Stop is a privacy gate**, same class as capture-after-stop:
  element must be removed and port disconnected on Stop, session
  finalize, tab close, and bridge-setting toggled off mid-class. If the
  port dies (page navigated), SW marks bridge `gone` and does not
  silently re-inject without a grant.
- **SPA frameworks** (Meet/Teams/BBB React apps) may wipe unknown DOM
  nodes on re-render. A `MutationObserver` re-append is the standard
  fix, but throttle it (check on update tick, not per mutation — class
  pages mutate constantly) and cap re-append attempts; never fight the
  page in a loop. Append to `document.documentElement`, not `body`
  (body is what frameworks own).
- **Reinjection after navigation:** same-origin navigation keeps the
  grant — re-inject on `tabs.onUpdated complete` if recording + bridge
  enabled. Cross-origin kills the grant — hint, don't error-spam (B1).
- **Idempotency:** double Start / SW restart must not stack two bridge
  elements or two ports; element id check + port hello reconcile, same
  pattern as offscreen.

### B6. DOM update performance + payload shape
- Throttle bridge updates to **2/s max** (finals + flagged immediately,
  partials coalesced latest-wins at 500 ms). Muse reading DOM/screenshot
  gains nothing from 10/s; page layout thrash is real if the element is
  visible and text reflows.
- Payload as structured text Muse can parse without guessing: a header
  line (`DARSNEGAR-BRIDGE v1`, status, session clock, seq number that
  increments per update so Muse can tell fresh from stale), then
  timestamped lines, flagged lines prefixed `⭐`, partial marked as
  partial. Cap total chars (~4–6k) by dropping oldest segments.
- `textContent` only, never `innerHTML` — transcript is untrusted text
  (teacher speech via ASR); the panel already enforces this, bridge must
  too. Styles via CSSOM (`el.style.*`) or a `<style>` element with
  static text — no inline event handlers, no `eval`, nothing the page
  CSP needs to allow: isolated-world content script code isn't subject
  to page CSP, but inline styles set via CSSOM are fine everywhere;
  avoid `<style>` text built from settings values (validate size/style
  settings against an allowlist before interpolating anywhere).

### B7. Settings surface
On/off, mode (`hidden-dom` / `visual-mini` / `visual`), size — stored in
`storage.local` like keywords/model. Changing settings mid-recording
applies live via the port (show/hide/resize) without reinjection.
Settings UI copy must carry the B3 warning in plain Persian. Bridge
state (on/off, mode, connected/gone) visible in panel so Amir always
knows whether his class page currently contains transcript text.

---

## 3. Pre-merge checklist for iteration 2

Gate: checker re-audit + full suite green before push, same as v0.1.

- [ ] Manifest diff is exactly `+ "scripting"`; no `<all_urls>`, no
      `content_scripts`, host permissions still HF-only. PRIVACY.md
      permission table updated with bridge justification.
- [ ] Bridge default OFF; enabling shows the who-can-read-it warning
      (Persian, plain). Panel shows bridge state while recording.
- [ ] Injection only on Start (or setting enabled mid-recording), only
      into the invoked class tab, bundled file, ISOLATED world, port
      messaging; zero per-update `executeScript` calls.
- [ ] Payload minimized: last ~20 segments + flags + status/clock/seq,
      char cap enforced, no URL/title/settings, `textContent` only
      (grep: no `innerHTML` in bridge code).
- [ ] Updates throttled ≤2/s; partials coalesced; finals/flags prompt.
- [ ] Stop/finalize/tab-close/toggle-off removes element + disconnects
      port — tested, including stop-while-port-dead and SW restart.
- [ ] Navigation: same-origin re-inject works; cross-origin shows the
      click-icon hint once, no error spam, recording/transcript unaffected.
- [ ] SPA wipe: re-append throttled + capped; no mutation loop; CPU
      checked on a Meet-like page.
- [ ] Screenshot interaction decided + implemented (B4): exported slides
      verified clean in the chosen default mode; important-moment timing
      not regressed by any hide handshake.
- [ ] Modes verified: hidden-dom readable via DOM query and invisible in
      screenshot; visual-mini legible in screenshot at default size,
      closed-shadow text not readable from page console.
- [ ] Idempotent start/restart: one element, one port, always.
- [ ] Settings validated against allowlists (size/style enums, clamped
      numbers) before reaching DOM/CSS.
- [ ] Tests: bridge payload builder + throttle + cap unit tests;
      lifecycle tests where feasible; full suite green; `node --check`
      clean. Manual test added to TEST-PLAN.md (bridge on a real class
      site + a plain video page; Muse reads it; stop removes it).
- [ ] Docs: README bridge section, ARCHITECTURE.md bridge flow +
      lifecycle, PRIVACY.md data-flow updated (transcript → page DOM is
      a new flow), ANY-SITE.md note (bridge inherits activeTab limits).
- [ ] Optimizations O1/O2 either landed or explicitly deferred with
      reason; no regression in slide/important-shot behavior if O1 lands.
- [ ] Version bumped (0.2.0), zip rebuilt, Amir test pack updated with
      bridge test steps. Untested-on-his-PC label until he confirms.

---

## Final re-audit verdict — 2026-12-29 (checker gate)

**SHIP** — push + Amir test pack. No 🔴, no 🟠. Bridge is default-off,
opt-in, capped, fail-closed at the serializer, removed on Stop before
worker drain; optimizer changes do not touch the important-shot,
capture-after-stop, single-flight, or quota paths. Untested-on-his-PC
label stands until Amir runs the Part A2 matrix.

Verified in code:
- Manifest diff vs frozen v0.1 snapshot is exactly `+ "scripting"` and
  `0.1.0 → 0.2.0`; no `<all_urls>`, no `content_scripts`, host
  permissions still HF-only. PRIVACY.md permission table + bridge
  data-flow section updated (who can read it, photobomb, proctoring).
- Default off in panel HTML (radio checked), panel JS, SW
  (`DEFAULT_BRIDGE_SETTINGS.mode='off'`, garbage mode → off), and with
  storage absent. Persian who-can-read warning always visible in panel,
  including screenshot/screen-share/fullscreen caveats. Panel shows
  bridge status; never claims live while off.
- Injection: bundled file, isolated world, top frame, only class tab,
  only recording/starting, single in-flight; updates over port only
  (one `executeScript` call site). Port sender validated (tab ==
  class tab, phase, mode ≠ off) before acceptance; page has no
  control channel (no window listener in bridge.js).
- Payload caps = spec: flagged 10 / transcript 12 / partial 500 /
  text ≤6144 B / JSON ≤16 KB, serializer-enforced, cap overrides
  clamped to ceilings. No URL/title/tokens (link-scrubbing incl.
  bare domains), `</script>` escaped, line-forgery collapsed,
  bidi/invisible chars stripped, ZWNJ kept. Zero `innerHTML` in src
  (one comment mention). No new network calls (only pre-existing HF
  model fetch in worker; test-file fetches excluded).
- Throttle: `shouldUpdate` ≤2/s, 250 ms floor for flags, 400 ms SW
  pre-throttle for partials, hash dedupe, forced freshness push ~10 s.
- Removal privacy gate: Stop pressed → `removeBridge()` before drain
  (SW:1075), finalize safety net, toggle-off, tab close (document
  dies + refs cleared), port disconnect teardown in bridge.js
  (covers SW death / stop-while-port-dead). In-flight push during
  Stop cannot resurrect: phase check + nulled port + connect
  validation rejects `stopping`.
- Navigation: same-origin reload reinjects (disconnect handler bounded
  ≤2 + `tabs.onUpdated complete`); cross-origin pauses with Persian
  hint, no broad-permission fallback, recording unaffected; icon
  click re-grants and reinjects. SPA wipe: observer on `<html>`
  childList only, 250 ms coalesce, ≤1 re-attach/s, cap 20, then
  `bridge-removed` + teardown. Idempotent install (isolated-world
  flag + host marker, id-squatter suffix).
- Modes: hidden = clip technique (not `display:none`), light-DOM
  text+JSON readable, visual `display:none` → screenshot-clean;
  pill/overlay in open shadow DOM, `pointer-events:none`, max
  z-index, allowlisted size/position/opacity/font, static CSS text,
  no payload interpolation into CSS. Settings allowlists in panel,
  SW, bridge, serializer.
- Optimizer O1: cadence 8→16→30 s on duplicate streak, reset on
  stored/linked slide and flagged final; important shots bypass
  periodic loop entirely; capture re-checks phase/session before and
  after `captureVisibleTab` (known TOCTOU residual unchanged: pixels
  taken during stopping are discarded, never stored). O2: stats
  volatile cache, persist ≤10 s + transitions, level dropped without
  panel, panel clock extrapolates locally from state anchor.
- Tests run by checker: adversarial+bridge-dom+bridge-state 59/59;
  full suite 164 tests (see flaky note below); `node --check` clean
  on SW/bridge/serializer/panel. Extension ~2.12 MB shipped
  (WASM pair dominates; bridge adds ~49 KB).

🟡 Non-blocking, fix in v0.2.1 polish:
1. Photobomb: no hide-before-capture handshake; visible pill/overlay
   appears in periodic + important slides and the study pack. 🟡 not
   🔴 because default is off, hidden mode is screenshot-clean, panel
   + PRIVACY warn explicitly, and overlay text duplicates study.md
   content rather than exposing anything new. Hide handshake for
   important shots is the right v0.2.1 fix if Amir uses visible mode.
2. Fail-open inconsistencies below the gate: bridge.js
   `validateSettings` maps garbage mode → `hidden` and toggles
   `!== false`; SW/panel normalizers also fail toggles open. Not
   reachable in practice (SW only sends normalized settings and the
   serializer withholds content fail-closed), but align all layers
   to fail-closed for defense in depth.
3. Flaky timing test: `bridge-state.test.js` huge-session serialize
   asserts <50 ms; measured 6–16 ms isolated (0.5 ms at the SW's
   bounded 40/25 input) but failed once at 85 ms under parallel
   suite load on this 1.5-CPU cell. Raise threshold or warm up;
   full suite otherwise green (163–164/164 across runs, only this).
4. Panel ignores SW's lightweight `{type:'stats'}` tick (no case);
   clock extrapolation covers the timer, lag/dropped refresh ≤10 s.
   Consume it or stop sending it.
5. Position labels assume RTL page (bottom-start = «پایین ـ راست»)
   but bridge.js resolves start by page `dir`; on LTR class pages
   the label is mirrored. Label logically or resolve physically.
6. Cross-origin nav shows the bridge hint twice (once in
   `tabs.onUpdated`, once when the `complete`-triggered reinject
   fails the grant) because `bridgeNoticeShown` isn't set by the
   first hint.
7. Flagged-final push uses `force`, bypassing the serializer's
   250 ms flag floor; ASR final rate makes this theoretical.
8. Volatile state patch can be overwritten by an in-flight
   `updateState` (clock/lag regress <10 s, self-corrects next tick);
   persisted clock can be ≤10 s stale after SW wake until next
   persist/hello reconcile.
9. Docs: ARCHITECTURE.md / ANY-SITE.md not yet updated for bridge
   (README, PRIVACY, TEST-PLAN Part A2, CHANGELOG are). MUSE-BRIDGE
   spec JSON example differs in field names from implemented v1
   (`clockMs`/`transcript`/`flaggedTotal`, no `data-session`/`seq`);
   copy-for-Muse block is generic enough, but record actual contract.
10. Extension-reload mid-class: bridge `connect()` throw leaves a
    transcript-free placeholder element that never reconnects.

---

## Bridge a11y fix audit — 2026-12-30 (coworker field test)

Field result: coworker Muse reads the page as text/accessibility, not raw
DOM; v1 bridge invisible (script JSON + data-* stripped, host 0x0 on
<html>). Builder fix audited in code: host appended to `document.body`
(documentElement fallback, moves into body when it appears), hidden mode
sr-only clip on host (1px, clip rect(0 0 0 0), clip-path inset(50%),
nowrap, margin -1px; never display:none/aria-hidden), transcript as
semantic h2/h3/ul/li/p in a `role=status aria-live=polite
aria-atomic=false` section, JSON as plain text in `<pre
#darsnegar-bridge-data>`. bridge-dom tests 12/12, node --check clean.

Verdict: approach is right and matches the reader's own prescription;
ship for coworker re-check, with these ranked risks:

1. **aria-live announcement spam (real SR users) — fix before calling
   done.** The whole transcript section is the live region and
   `renderText` clears + rebuilds every node on every push (≤2/s,
   partials included). `aria-atomic=false` does not save this: all-new
   nodes read as all-new content, so a real screen reader queues the
   full tail repeatedly, minutes behind, drowning the class page.
   POLISH-OPTIMIZATION.md already ruled partial `aria-live=off`.
   Extractor reads snapshots, not announcements, so liveness buys the
   coworker nothing beyond surfacing. Split: small live announcer
   (status + newly flagged only, append-only, capped) with
   role=status; transcript + JSON region `aria-live=off`, still in the
   a11y tree for snapshot readers. Minimum acceptable: mutate only
   changed lines, announce only on flag/status/final, never partial.
2. **Extractor pruning may still bite.** Sr-only is the standard pattern
   and the coworker asked for it, but 1px + clip + fixed top-left +
   nowrap + max z-index is also the hidden-SEO-spam heuristic profile.
   Double-clipping (host AND both children sr-only) raises that score;
   in hidden mode the host clip alone suffices — unclip children there
   (keep child clip in pill/overlay). Appended last in body: long-page
   truncation / main-content scoring can drop the tail; h2 + status
   role mitigate. Duplicate text+JSON (~16 KB JSON) can dominate the
   extractor's page-text budget and truncate mid-JSON; readable text
   must come first (spec order) — code currently appends the JSON
   `<pre>` before the text section and has no "DarsNegar JSON:" label.
3. **Spec/code drift to reconcile:** MUSE-BRIDGE.md:120-122,129-134,183
   put role=status on the host and version "1.1"; code puts it on the
   section (better — keeps JSON out of the live region) and
   VERSION=1. Panel copy block promises version 1.1, a "DarsNegar
   JSON:" line, and updated-at in the text; code delivers none of the
   three (serializer header has status+clock only). SW copy block
   (service-worker.js:331) still v1 script/data-* wording.
   bridge-state.js:190 comment still says "script block".
   TEST-PLAN.md:96 still points at `#darsnegar-bridge-data` only.
4. **Body append trade-off accepted:** SPA wipe risk higher than <html>
   (frameworks own body); observer re-pointed to body childList,
   re-attach throttled/capped, fallback-move tested. Fixed 1px host:
   no layout impact.
5. **Privacy/photobomb/cleanup unchanged:** same capped tail+flags,
   default off, plain-text pre via textContent (</script> inert),
   hidden mode screenshot-clean, pill/overlay photobomb 🟡 stands,
   teardown on stop/off/disconnect verified in code + tests. Slight
   discoverability increase only: a11y tree / find-in-page / copy-all
   now surface the text — same exposure class as before, already
   warned in panel + PRIVACY.md.

Plan B "dot" mode (only if coworker re-check still sees nothing):
hidden-mode variant, same body/status-region/text+pre structure, host
rendered not clipped: 1px (or 2px) fixed corner dot, opacity .01,
pointer-events none, text inside at normal size but host
overflow hidden + 1px box so glyphs don't paint beyond the dot —
verify no visible text bleed at zoom. Setting: bridge mode
`hidden` gains sub-option or 5th mode «نقطه» in panel next to پنهان,
default remains sr-only hidden; enable only on failed re-check, warn
it is marginally more screenshot-visible (1px at .01 opacity in
slides, negligible) and more proctoring-detectable than sr-only.

---

## Hidden-dot re-audit (2026-12-30, field round 2)

Field facts: coworker reader surfaces pill/overlay, filters sr-only
hidden (1px + clip/clip-path) even on the correct tab; host proven in
DOM by Amir's console query. Builder redesigned hidden as a dot:
3px×3px fixed bottom inline-start corner, opacity .05, font 1px/1,
color #888, overflow hidden, children unclipped inheriting 1px font.

**Verdict: SHIP for coworker re-check.** No 🔴/🟠 in code. This is a
probe, not proof: whether the reader surfaces it is exactly what the
re-check decides.

Verified in code (`extension/src/bridge/bridge.js`):
- Hidden: no clip/clipPath anywhere (host `clip:auto;clip-path:none`,
  children unclipped), no display:none/visibility/aria-hidden on host
  or light-DOM children (only shadow visual display:none, as before),
  no 0×0. Placeholder render before first push is already the dot.
- Mode switching resets every host property both ways (pill/overlay:
  0×0 anchor, opacity 1, font/line/color cleared, children clip;
  back to hidden: dot restored, children unclip). Off/remove/
  disconnect/page-wipe teardown unchanged, element fully removed.
- Layout: fixed + pointer-events none + overflow hidden = no page
  layout, no scrollbar, no click blocking. Privacy payload, caps,
  default-off, textContent-only all unchanged.
- Tests: bridge-dom 15/15 (dot geometry/opacity/no-clip asserted,
  switching both ways); full suite 168/168 on rerun (first run hit
  the known flaky serialize-timing assert under load).

Residual extractor-pruning risks, ranked:
1. 🟠 `overflow:hidden` on a 3px box: child text geometry is almost
   entirely outside the host's visible rect. A reader intersecting
   text rects with ancestors/viewport may still prune every line
   despite no clip-path. This is the most likely failure if the
   re-check still sees nothing.
2. 🟠 Opacity .05 + 1px font + #888: below common "invisible"
   thresholds (opacity <0.1, font <2px, near-zero contrast). Any one
   may independently trigger pruning.
3. 🟡 Fixed corner + max z-index + tiny box remains the hidden-SEO
   heuristic profile; semantic h2/li + role=status announcer and
   text-first order mitigate.
4. 🟡 Photobomb/screen-share/proctoring: 3px at .05 grey in the
   bottom corner of slide screenshots — negligible at normal zoom,
   a faint smudge under pixel-diff/zoom. Strictly more visible than
   sr-only, far less than pill. Acceptable for hidden's purpose;
   panel warning copy should eventually say "nearly invisible dot",
   not "invisible".

Escalation ladder if the dot is still filtered (one variable per
step, coworker re-check between steps):
1. 8×8px, opacity .1, font 2px (keep overflow hidden).
2. Drop `overflow:hidden` (overflow visible; 2px text paints a few
   tiny lines at the corner, rest flows past viewport bottom).
3. 16×16px, opacity .15, font 3px.
4. Give up on near-invisible: hidden becomes a mini status line
   (~120×16px, opacity .2, font 6px, one readable line) — or simply
   recommend pill, already field-proven visible.
