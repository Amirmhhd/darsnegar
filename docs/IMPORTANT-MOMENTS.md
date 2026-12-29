# Important-moment screenshots — design for the integration wave

Amir, 2026-12-29 22:45: *"if it catches a important moment it would take a
screen shot"* — on **any website**. This doc is the integration contract;
the policy logic already exists and is tested in
`extension/src/lib/moments.js` (`extension/tests/moments.test.js`, 17/17).
The integration agent wires it into the service worker, panel, db and
export. Nothing here is site-specific: tab audio + `captureVisibleTab`
only, no DOM scraping (Muse handles slides/chat extraction itself; the
extension's unique job is live Persian audio → text).

## Behaviour

When a **flagged final segment** lands in the service worker (keyword hit:
امتحان، مهم، حتماً، …) — or Amir presses the manual **⭐ «لحظه مهم»** button
in the panel — DarsNegar immediately screenshots the class tab, marks the
slide `reason: 'important'`, and links it to that segment. This is **in
addition to** the existing periodic (~8 s, deduped) slide capture, which
keeps running unchanged.

Timing honesty: a final segment arrives after the teacher finishes the
sentence (plus ASR lag), so the shot is taken seconds after the words
started. The slide is almost always still up. Both times are recorded
(segment `tStart`, slide `tMs`) and the export shows both — never claim
the shot is frame-exact. Triggering on partials instead was rejected:
partials revise themselves and would fire on false keyword hits.

## Policy (implemented in `lib/moments.js`, do not re-implement in the SW)

`createMomentGate({ cooldownMs, quotaMs, cap, pendingTtlMs })` defaults:

| Knob | Default | Why |
|---|---:|---|
| `cooldownMs` | 10 000 | Flags within 10 s of an important shot link to that shot — one screenshot per burst, not five |
| `quotaMs` | 600 | `captureVisibleTab` quota is 2/s; every capture (important **and** periodic, via `gate.noteCapture()`) is spaced ≥600 ms |
| `cap` | 100 / session | ~1/min over a 2 h class; important shots also count toward the 600 total slide cap |
| `pendingTtlMs` | 120 000 | Hidden-tab moment older than this is reported missed, not shot late |

`gate.request({nowMs, segmentId, keywords, source, tabVisible})` returns
one decision: `shoot` (with `notBeforeMs`/`delayMs` for quota pacing),
`coalesce` (burst/cooldown — link segment to the open/last shot,
`linkSlideId` when known), `pending` (tab hidden), or `skip`
(`reason: 'cap'`, `firstCapHit` true once so the UI notices once).
Manual marks (`source: 'manual'`) bypass the cooldown — Amir asked, shoot
— but not quota, cap, or the hidden-tab rule.

Companion pure helpers: `planSlideLink()` (dedupe decision),
`mergeMomentIntoSlide()` / `momentSlidePatch()` (metadata union),
`missedMoment()` (honest missed marker), `gate.snapshot()` /
`createMomentGate(opts, snapshot)` (persist across SW suspension),
`gate.onTabVisible()`, `gate.recordShot()`, `gate.failOpen()`,
`gate.noteCapture()`, `gate.stats()`.

## Flow

1. Flagged final in SW → determine `tabVisible` with the **existing**
   checks from `maybeCaptureSlide` (active tab in `state.windowId` is
   `state.tabId`, window not minimized) → `gate.request(...)`.
2. `shoot`: wait `delayMs` (≤600 ms, `setTimeout`), re-verify active tab
   immediately before `captureVisibleTab` (never screenshot Amir's other
   tabs — existing guard), capture + `processSlide()` exactly like
   periodic (JPEG q75 → downscale ≤1280 px → re-encode q0.72 → aHash).
   - **Dedupe interaction:** if `isDuplicateSlide(hash, lastSlideHash,
     …, mean, lastMean)` → `planSlideLink({isDuplicate:true, …})` says
     `link-existing`: do **not** store a duplicate blob; load the last
     slide, `mergeMomentIntoSlide()` upgrades it to `reason:'important'`
     with segment/keyword union, `db.putSlide()` it back.
   - If changed → store new slide with the patch fields (below).
   - Either way: `gate.recordShot({nowMs: clockMs, slideId, momentId})`,
     stamp each linked segment (`slideId`, `slideStatus:'linked'` —
     re-`db.putSegment`), set `lastSlideAttemptClockMs = clockMs` so the
     periodic loop waits its normal 8 s instead of double-shooting, and
     broadcast `{type:'slide', …}` + a panel notice (below).
3. `coalesce`: no capture. If `linkSlideId` is set, merge the segment into
   that slide's metadata (same merge path as 2) and stamp the segment.
   If the shot is still open (scheduled/pending), the segment is already
   in the gate's list and gets stamped when the shot lands.
4. `pending` (tab hidden): keep recording audio; on return
   (`gate.onTabVisible(clockMs)` — call it from the existing stats-tick
   path next to `maybeCaptureSlide`, and/or `tabs.onActivated` /
   `windows.onFocusChanged` listeners) flush → shoot as in 2, or
   `pending-expired` → mark segments `slideStatus:'missed'`,
   `missedReason:'tab-hidden'` and tell the panel. Never shoot a stale
   moment and pretend it is the exam slide.
5. `skip` (cap): stamp segment `slideStatus:'missed'`,
   `missedReason:'cap'`; panel notice only when `firstCapHit`.
6. Capture failure at shoot time (permission revoked after cross-origin
   navigation, quota error): `gate.failOpen(reason)` returns the moment;
   if the cause is "tab no longer active", re-`request` with
   `tabVisible:false` so it pends instead of dying; otherwise mark
   missed with the reason. Slides failing must never stop transcription
   (existing rule).
7. Session stop with an open moment: `failOpen('session-ended')`, mark
   missed. No capture after Stop, ever (checker 🔴 #6 family).

Periodic loop changes are minimal: call `gate.noteCapture(clockMs)` on
every periodic capture attempt (shared quota clock), and skip a periodic
shot while `gate.stats().hasOpen` with `openState:'scheduled'` (the
important shot is about to happen anyway).

## Records

Slide record gains (all optional, old sessions unaffected):

```js
{
  reason: 'periodic' | 'important',   // periodic = existing behaviour
  segmentId: 'sess:42' | null,        // primary (first) linked segment
  segmentIds: ['sess:42', 'sess:43'], // every flag this slide answers
  keywords: ['امتحان'],                // union of hits
  sources: ['keyword' | 'manual'],
  importantAtMs, lastImportantAtMs,   // session-clock ms
}
```

Segment record gains: `slideId` (linked important slide, else null) and
`slideStatus: 'linked' | 'missed' | null` (+ `missedReason` when missed).
SW state gains: `momentGate` (gate snapshot, persisted in
`storage.session` like the rest of state — restore the gate from it on
SW wake, reset on session start), `lastSlideId`, `lastSlideMean`
(alongside existing `lastSlideHash`).

## Panel

- **⭐ «لحظه مهم» button**, enabled while recording. Sends
  `{type:'mark-moment'}`; SW links it to the latest segment if that
  segment ended ≤20 s ago, else `segmentId:null` (timestamp-only mark).
- Plain states, Persian-first, no spam (one line, replaces itself):
  - shot taken: «📸 اسلاید لحظه مهم گرفته شد»
  - linked to existing slide: «📸 همان اسلاید قبلی به این لحظه وصل شد»
  - pending: «⭐ لحظه مهم ثبت شد؛ وقتی به تب کلاس برگردی اسلایدش گرفته می‌شود»
  - missed: «⭐ لحظه مهم ثبت شد ولی اسلایدش گرفته نشد (تب کلاس دیده نمی‌شد)»
  - cap: «سقف اسلاید لحظه‌های مهم این جلسه پر شد؛ متن و اسلاید عادی ادامه دارد»
- Flagged cards show 📸 when `slideStatus:'linked'`, and the missed
  reason when missed. Slide thumbnails with `reason:'important'` get a
  ⭐ badge.

## Export (study pack)

- `flaggedWithContext()` prefers the **linked** slide (slide whose
  `segmentIds` contains the segment id) over the nearest-in-time slide;
  nearest remains the fallback for unlinked flags.
- Markdown flagged section embeds the important slide inline at that
  timeline point: `![اسلاید لحظه مهم](slides/slide-0007.jpg)` plus the
  existing path/timestamp line (AI-readable with or without the image).
  Missed moments say so in one line: «اسلاید این لحظه گرفته نشد
  (tab-hidden)» — any AI reading the pack must not hallucinate a slide.
- Slide list marks important slides with ⭐ + keywords. JSON slides gain
  `reason`, `segmentIds`, `keywords`, `sources`; JSON segments gain
  `slideId`, `slideStatus`.

## Failure modes

| Case | Behaviour |
|---|---|
| Burst of flags (teacher repeats «امتحان» 5×) | 1 shot, all 5 segments linked |
| Slide unchanged since last capture | No duplicate blob; existing slide upgraded + linked |
| Class tab hidden / Amir on another tab | Pending ≤120 s → shot on return; else honest missed |
| `activeTab` revoked (cross-origin nav) | `failOpen`, missed with reason, transcription unaffected; existing «click the icon» notice |
| Quota collision with periodic shot | Important shot delayed ≤600 ms, never dropped |
| Cap reached (100) | Flags still ⭐ in text/export; notice once |
| SW suspends mid-burst | Gate snapshot in `storage.session`; restored on wake |
| Stop pressed with pending moment | Marked missed `session-ended`; no post-Stop capture |
| Manual ⭐ spam | Cooldown bypassed, but quota + cap still bound it |

## Lightweight budget

Same JPEG/downscale path as periodic (~100–200 KB/slide). Worst case
100 important + periodic deduped slides stays inside the existing
600-slide session cap; gate state is a few hundred bytes; no timers
except the ≤600 ms quota delay. Linking an existing slide rewrites its
blob once in IndexedDB (`putSlide` upsert) — acceptable at flag rate;
a separate metadata store is a v0.2 optimisation, not needed now.

## Integration points (exact)

1. `extension/src/background/service-worker.js`
   - Import `createMomentGate, planSlideLink, mergeMomentIntoSlide,
     missedMoment` from `../lib/moments.js`.
   - Refactor `maybeCaptureSlide()` → shared
     `captureSlideOnce(state, {reason, moment})` used by periodic and
     important paths (active-tab guard, capture, `processSlide`, dedupe,
     store/link, broadcast). Periodic keeps its interval/cap/backoff.
   - `handleFinalSegment()`: after `db.putSegment` + panel broadcast, if
     `segment.flagged` → `requestImportantShot(segment, 'keyword')`
     (new function implementing Flow 1–6; do not block segment handling
     on the capture).
   - Panel message switch: add `case 'mark-moment'`.
   - Stats-tick call site (where `maybeCaptureSlide(next)` is invoked):
     also `flushPendingMoment(next)` → `gate.onTabVisible(clockMs)`.
   - `DEFAULT_STATE`: add `momentGate:null, lastSlideId:null,
     lastSlideMean:null`; reset in session start; persist
     `gate.snapshot()` after every gate mutation.
   - `stopRecording()`/`finalizeSession()`: `failOpen('session-ended')`.
2. `extension/src/lib/db.js` — `getSlideMetas()` also returns `reason,
   segmentId, segmentIds, keywords, sources` (panel badge + export
   linking without loading blobs). `putSlide`/`putSegment` already upsert.
3. `extension/src/lib/export.js` — `flaggedWithContext()` linked-slide
   preference; `buildMarkdown()` inline image + missed line + ⭐ slide
   list; `buildJson()` new fields. Add tests next to existing export tests.
4. `extension/src/sidepanel/` — ⭐ button + `mark-moment` send, notice
   line, flagged-card 📸/missed, thumbnail ⭐ badge. All `textContent`
   (existing XSS rule).
5. Tests: `node --test extension/tests/moments.test.js` (done, 17/17);
   integration adds export-preference tests; manual check via
   `docs/TEST-PLAN.md` flow: play a Persian lecture, say/await a keyword
   moment, expect 📸 + linked slide in export; switch tab, trigger flag,
   return within 2 min, expect pending-flush shot.

## Out of scope (v0.1)

Partial-transcript triggering, OCR of slides, per-site chat/slide
extraction, auto-answering the teacher. The extension captures; Muse
reads the pack and does the thinking.
