# Changelog

Plain record of what shipped and what is still unproven. A version is only
"working" after Amir runs it on his PC; unreleased entries say so.

## v0.2.2 — unreleased

Hidden bridge mode geometry fix. **Not yet tested on Amir's PC** — the
coworker Muse re-check (does it now see hidden mode?) is the gate.

### Fixed

- **Hidden mode filtered by Muse's reader (v0.2.1 field proof):** on the
  exact recording tab, the coworker Muse still could not see the
  screen-reader-only clipped bridge, while pill and overlay were visible
  to it. Its reader filters clip geometry as invisible. Hidden mode now
  renders as a **3 px dot at `opacity:.05` in a page corner, no clip
  anywhere** — practically invisible to Amir, genuinely rendered like the
  modes the reader already sees. DOM contract unchanged (ids, readable
  text, plain-text JSON, caps); panel label/warning updated (the tiny dot
  may barely appear in screenshots / screen-share).

## v0.2.1 — unreleased

Bridge accessibility fix. **Not yet tested on Amir's PC** — the coworker
Muse re-check (does it now see the status region?) is the gate.

### Fixed

- **Bridge invisible to Muse in the browser (v0.2.0 field report):** the
  coworker Muse reads the page as accessibility/text, not raw DOM, so the
  v1 contract's `<script type="application/json">` block, `data-*`
  attributes, and `aria-hidden`/`display:none`-style hiding were stripped
  from its view — the bridge effectively did not exist for it. DOM
  contract **v1.1** (`docs/MUSE-BRIDGE.md`): host appended to
  `document.body`, screen-reader-only CSS (1×1 px, clipped, still in the
  accessibility tree), `role="status"` + `aria-live="polite"`, readable
  text first, and the JSON as plain text in a `<pre>` — no script element.
  Panel Copy-for-Muse text updated to point Muse at the accessibility
  status region / plain-text JSON block.
- Plan B documented (not shipped): if screen-reader-only still doesn't
  surface, a 1 px dot at `opacity:.01` in a page corner — practically
  invisible to Amir, readable as page text.

## v0.2.0 — unreleased

Muse bridge + optimizer iteration. **Not yet tested on Amir's PC** — the
bridge manual matrix in `docs/TEST-PLAN.md` (Part A2) is the gate.

### Added

- **Muse bridge** (`docs/MUSE-BRIDGE.md`): optional, **off by default**.
  When enabled, DarsNegar mirrors a capped live view of the session —
  status/elapsed, ⭐ flagged moments, recent transcript tail, live partial —
  into one element in the class page, `#darsnegar-bridge` (readable text +
  JSON), so Muse in the browser can read it from the DOM or a screenshot
  during class. Modes: off / hidden (DOM only) / pill / overlay, with
  size, corner, opacity, font-size, and section toggles in the panel;
  settings apply live and persist. Copy-for-Muse instruction block in the
  panel bridge section.
- Injection via `chrome.scripting` + the existing `activeTab` grant, only
  into the invoked class tab, only while recording. Manifest gains exactly
  one permission, `scripting`; no `<all_urls>`, no declared content
  scripts, any-website property preserved. Element removed on Stop,
  session end, tab close, or bridge toggled off.
- Privacy documentation for the new data flow (`docs/PRIVACY.md`): page
  scripts can read the bridge element, so exposure is tail-only and
  hard-capped, with no audio, slides, source URL/title, or tokens; visible
  modes can appear on screen-share and in slide screenshots.

### Changed (optimizer)

- Adaptive slide cadence: periodic capture backs off 8 s → 16 s → 30 s
  during duplicate-slide streaks and resets on slide change, flagged
  moment, or manual mark. Important-moment screenshots are unaffected.
  Expected saving: most screenshot CPU in a typical lecture.
- Reduced heartbeat churn: stats/clock state persists and broadcasts less
  often (panel ticks locally); the 2 s heartbeat itself stays, since it
  keeps the service worker alive and drives slides/flush.

### Known limits (unchanged unless noted)

- Cross-origin navigation pauses bridge + slide capture until the icon is
  clicked again; transcription continues.
- Fullscreen class video hides pill/overlay; hidden/DOM mode still works.
- Visible overlay can photobomb slide screenshots/study pack; hidden mode
  avoids it.

## v0.1.0 — 2026-12-29

First working version. **Amir confirmed on his PC the same day: every
feature works great.** Repository: `Amirmhhd/darsnegar`.

### Added

- Live Persian speech-to-text from any tab's audio, on-device, using
  Telegram's TinyASR Persian model in WebAssembly (downloaded once from
  Hugging Face, ~34 MiB, then cached; audio never leaves the machine and
  is never saved).
- Tiered phrase flagging for important moments, including sneaky teacher
  hints with no obvious keyword — e.g. «این رو نمیگم دیگه واضح ولی داشته
  باشید برای سوالات دیگه» and «این ترم قبل هم اومده بود پرسیده بودم» —
  on live partials and finished segments, with an editable keyword list.
  Manual ⭐ mark button and `Alt+M` shortcut.
- Slide screenshots while the class tab is visible: periodic capture with
  perceptual-hash deduplication, plus an immediate screenshot when an
  important moment is caught, linked to that segment with honest
  missed-moment marking when the tab was hidden.
- RTL Persian side panel: live partial line, timestamped segments, ⭐
  flagged moments with context, slide thumbnails, session list with
  in-panel deletion, plain Persian errors.
- AI-readable study-pack export: Markdown timeline interleaving transcript
  and slide images, ⭐ important moments first, slide index, suggested
  prompts, plus JSON and slide files in a zip; copy-for-Muse prompt.
  Source URLs are stripped to origin+path so class join tokens never leak
  into the pack.
- Any-website by construction: no content scripts, no site list, no
  `<all_urls>`; tab audio + visible-tab screenshots only, after Amir's
  icon click on the class tab. Muted tab stays muted; cross-origin
  navigation pauses slides with a plain hint while transcription continues.
- Docs: architecture, privacy/permissions, any-site matrix, phrase table,
  study-pack format, Persian live-speech proof, test plan.

### Verified before release

- 105/105 unit/adversarial tests; ASR smoke tests against the real Persian
  model; real Persian speech through the real worker at 29/30 words.
- Two checker audit waves; six red defects found and fixed before Amir's
  test (including capture-after-stop and zombie-capture privacy fixes).
