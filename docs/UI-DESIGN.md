# DarsNegar UI Design System — side panel redesign

Status: spec for builders, implement verbatim. Amir's verdict on v0.2 panel:
"looks AI slop", wants Vazirmatn. Quality bar: Linear/Raycast-density tool,
Persian-first. This document replaces the visual layer only — element IDs,
message shapes, and behavior stay as they are unless a section below says
otherwise.

## 0. Diagnosis — why the current panel reads as slop

1. **One amber does every job.** Primary button, active tab, level meter,
   partial background, flagged rows, warnings, selection, focus — all
   `#f59e0b` family. Nothing is emphasized because everything is.
2. **Emoji as chrome.** ▶ ⏹ ⭐ 🎙 📦 📋 🗑 ⚠ in buttons, tabs, labels, empty
   states. Emoji render differently per OS and instantly read "generated".
3. **Card/pill soup.** Every block is a gray rounded rectangle: flag cards,
   session cards, bridge box, banners, state pill, level pill. No hierarchy,
   just containers.
4. **System font fallback** (Segoe UI → Tahoma) — Persian glyphs look dated
   next to any modern tool.
5. **Hint walls.** Long muted paragraphs under every control explaining the
   UI instead of the UI explaining itself.
6. **Uniform 8px radius, uniform padding** — no scale, so no rhythm.

The redesign fixes these with: Vazirmatn, an ink-and-neutral palette with one
restrained teal accent used sparingly, hairline separators instead of cards,
SVG stroke icons, and density with a clear hierarchy — transcript is the hero,
everything else is quiet chrome around it.

## 1. Typography

### Font

- **Vazirmatn**, bundled locally as woff2 (no CDN — extension pages must not
  fetch remote fonts; also keeps the privacy story "no network except model").
- Ship weights **400, 500, 600, 700** (variable font single file preferred if
  available; otherwise 4 static woff2, Arabic + Latin subsets).
- `@font-face` with `font-display: swap`, files under
  `extension/src/sidepanel/fonts/` (builder task; keep total ≤ 200 KB —
  subset to Arabic + basic Latin + digits + punctuation).
- Stack: `"Vazirmatn", system-ui, "Segoe UI", Tahoma, sans-serif`.
  Latin text (Muse, Alt+M, JSON, zip) renders in Vazirmatn's Latin, which is
  designed to sit with the Persian — do not switch fonts mid-sentence.

### Scale (px / weight / line-height)

| Token        | Size | Weight | LH   | Use |
|--------------|------|--------|------|-----|
| `--fs-micro` | 11   | 500    | 1.6  | timestamps, badges, slide captions, counts |
| `--fs-small` | 12   | 400    | 1.7  | hints, secondary meta, banner body |
| `--fs-ui`    | 13   | 400/500| 1.65 | buttons, tabs, labels, settings rows |
| `--fs-body`  | 14   | 400    | 1.8  | settings prose, session titles (500) |
| `--fs-read`  | 15   | 400    | 1.9  | transcript segments, flagged text |
| `--fs-live`  | 16   | 600    | 1.9  | live partial text |
| `--fs-title` | 15   | 600    | 1.5  | app title in header, section titles |

Rules:

- Persian body text never below 12px; transcript never below 15px — this is a
  reading surface first.
- **Never `letter-spacing` on Persian/Arabic script** (breaks letter joining).
  Latin micro-labels may use `0.01em` max; default is none everywhere.
- Headings are weight, not size: section titles are 13–15px/600, not big.
  No display sizes in a 360px tool panel.
- Clock, timestamps, percentages, counts: `font-variant-numeric: tabular-nums`
  so digits don't jitter while ticking. Clock and percent render Latin digits
  in a `dir="ltr"` island (existing behavior, keep). Timestamps in transcript
  rows: Latin digits, tabular, micro size, muted.
- `unicode-bidi: plaintext` on transcript/partial/flagged text (keep existing).
- Truncation: single-line rows ellipsis; transcript never truncates.

## 2. Color

Philosophy: **ink + neutrals carry the UI; teal is a scalpel, not paint.**
The primary button is near-black (light) / near-white (dark) — the Linear
move. Teal appears only on: focus ring, active tab indicator, selected
segmented/radio state, links, level meter fill, bridge-connected status.
Amber survives only as the ⭐ flag marker color and warning text — semantic,
small, never a fill for large surfaces. Red is recording/danger only.

### Tokens — light

```css
:root {
  color-scheme: light;
  --bg:            #ffffff;
  --bg-subtle:     #fafafa;   /* sticky header / tab bar backdrop */
  --surface:       #f4f4f5;   /* segmented track, input fill, hover */
  --surface-hover: #ececee;
  --border:        #e4e4e7;   /* hairlines */
  --border-strong: #d4d4d8;   /* input borders, dividers that must read */
  --text:          #18181b;
  --text-2:        #52525b;   /* secondary */
  --text-3:        #71717a;   /* muted: hints, timestamps */
  --ink:           #18181b;   /* primary button bg */
  --ink-hover:     #27272a;
  --on-ink:        #fafafa;
  --accent:        #0f766e;   /* teal-700 */
  --accent-hover:  #115e59;
  --accent-tint:   #f0fdfa;   /* selected row / radio wash, barely there */
  --accent-border: #99f6e4;
  --rec:           #dc2626;
  --rec-tint:      #fef2f2;
  --flag:          #d97706;   /* star marker only */
  --flag-tint:     #fffbeb;   /* flagged row wash */
  --warn-text:     #92400e;
  --warn-tint:     #fffbeb;
  --error-text:    #991b1b;
  --error-tint:    #fef2f2;
  --ok:            #15803d;
  --focus:         #0f766e;
  --selection-bg:  #ccfbf1;
}
```

### Tokens — dark (`prefers-color-scheme: dark`)

```css
:root {
  color-scheme: dark;
  --bg:            #111113;
  --bg-subtle:     #161618;
  --surface:       #1c1c1f;
  --surface-hover: #232327;
  --border:        #26262a;
  --border-strong: #3f3f46;
  --text:          #f4f4f5;
  --text-2:        #a1a1aa;
  --text-3:        #8b8b93;
  --ink:           #f4f4f5;
  --ink-hover:     #e4e4e7;
  --on-ink:        #18181b;
  --accent:        #2dd4bf;   /* teal-400, text/icon use */
  --accent-hover:  #5eead4;
  --accent-tint:   #0d2b28;
  --accent-border: #134e4a;
  --rec:           #f87171;
  --rec-tint:      #2b1517;
  --flag:          #fbbf24;
  --flag-tint:     #292008;
  --warn-text:     #fcd34d;
  --warn-tint:     #292008;
  --error-text:    #fca5a5;
  --error-tint:    #2b1517;
  --ok:            #4ade80;
  --focus:         #2dd4bf;
  --selection-bg:  #134e4a;
}
```

Rules:

- No gradients. No glass/backdrop-blur. No glow shadows. Flat fills only.
- Tints (`*-tint`) are washes for rows/banners, never button fills.
- Text on tint always the matching `*-text` token; body text on `--bg` is
  `--text` (contrast ≥ 12:1 both themes). `--text-3` on `--bg` ≥ 4.5:1 —
  hints are still readable, just quiet.
- Recording state: red dot + red stop button. That is the only saturated
  large surface in the whole panel, and it means something.

## 3. Spacing, radius, borders, elevation

```css
:root {
  --sp-1: 2px;  --sp-2: 4px;  --sp-3: 6px;  --sp-4: 8px;
  --sp-5: 12px; --sp-6: 16px; --sp-7: 20px; --sp-8: 24px;
  --pad-panel: 16px;          /* inline padding of the whole panel */
  --r-sm: 6px;                /* buttons, segmented thumb, badges */
  --r-md: 8px;                /* inputs, banners, radio rows */
  --r-lg: 10px;               /* slide thumbs, partial block */
  --r-full: 999px;            /* status dot, level track — nothing else */
  --hairline: 1px solid var(--border);
  --motion-fast: 120ms; --motion: 160ms;
  --ease: cubic-bezier(0.2, 0, 0, 1);
}
```

- **Borders, not shadows.** Separation = hairline or whitespace. The only
  shadow allowed in the panel: none. (Sticky bars get a hairline bottom
  border, not a shadow.)
- **Cards are banned as a default container.** Sections are separated by
  hairlines and 20–24px gaps. A bordered box is allowed only where the
  boundary itself carries meaning: text inputs, the bridge warning, slide
  thumbnails (image edge), selected session row outline.
- Radius scale is small and consistent; nothing gets 12px+ except images.
  Pill shape only for the recording dot and level track.
- Panel width 320–400px: single column always. Inline padding 16px; content
  max-width none (panel is the constraint).

## 4. Layout hierarchy

Top to bottom. Sticky zone = header + record row + tab bar, so controls and
navigation never scroll away during class; transcript scrolls beneath.

```
┌─────────────────────────────────┐
│ درس‌نگار              ● آماده   │  header, 44px, hairline below
│ [ ● شروع ضبط        ] [⭐ لحظه] │  record row (primary flex-1, mark fixed)
│ 0:00  ▁▂▃ level      مدل: آماده │  status line, micro, muted (recording only)
│ متن  مهم ۳  اسلایدها  جلسه‌ها ⚙ │  tab bar, underline indicator
├─────────────────────────────────┤
│ در حال شنیدن                    │  live partial (sticky within tab)
│ متن زنده‌ی در حال تایپ…          │
│                                 │
│ 12:04  متن بخش نهایی…           │  transcript rows, hairline separated
│ 12:31  ⭐ متن علامت‌خورده…       │  flagged: tint wash + star marker
└─────────────────────────────────┘
```

### Header (44px)

- Title `درس‌نگار` 15px/600 at inline-start. No logo mark, no emoji.
- Status at inline-end: 8px dot + 12px/500 label (`آماده` / `در حال ضبط` /
  `در حال آماده‌سازی`). Dot colors: `--text-3` idle, `--rec` recording
  (gentle opacity pulse, §8), `--accent` preparing. **The pill container is
  deleted** — dot + text only.
- Sticky, `--bg-subtle` fill, hairline bottom.

### Record row

- Primary button flex-1, height 40px, `--r-md`, ink fill (§5.1). Label
  `شروع ضبط` / `توقف ضبط` with record-circle / square SVG icon.
  Recording state: `--rec` fill, white text.
- Mark-moment button beside it, fixed width (~104px), secondary style,
  star SVG + `لحظه مهم`. Disabled state truly quiet (§5.1). Keyboard hint
  `Alt+M` as micro muted text inside button end or tooltip — not a paragraph.
- The long hint paragraph under controls is **deleted**. First-run guidance
  lives in the transcript empty state (§5.9) where it is seen in context.
  Model status/consent/download progress: one micro status line under the
  record row, only while relevant (downloading / not ready). Consent text
  shortens to one line + progress bar 4px, `--accent` fill on `--surface`
  track, `--r-full`.

### Status line (recording)

- One row, micro size, `--text-3`: clock (tabular, `--text-2`, 13px/600) ·
  level meter (flex-1, 4px track `--surface`, fill `--accent`, scaleX
  transform, origin inline-start) · counts (`۱۲ بخش · ۳ اسلاید` — Persian
  digits in prose counts). Dropped-audio / slides-paused warnings appear as
  inline warn text under this row, 12px `--warn-text`, alert-triangle icon —
  not banner boxes.

### Tab bar

- Text tabs, 13px/500, `--text-3` inactive, `--text` active, 2px `--accent`
  underline indicator on active, hairline under whole bar. No filled tab
  pills. Height 36px. Flagged count: micro tabular number after label in
  `--flag` color, no parentheses, no badge bubble. Settings tab may be
  icon-only (sliders SVG) at narrow widths; keep text label ≥ 360px.
- Sticky under header+controls.

### Transcript (hero)

- Live partial block: sticky at top of tab scroll area, `--bg` fill with
  hairline bottom (not a tinted card). Micro label row: mic SVG 12px +
  `در حال شنیدن` 11px/600 `--text-3`. Text 16px/600, LH 1.9. When no
  partial, block collapses fully — no empty box.
- Segment rows: padding 8px 0, hairline between rows, timestamp micro muted
  tabular at inline-start of first line (fixed 44px column, text flows after;
  on narrow widths timestamp sits above text — builder chooses one, column
  preferred). Text 15px/1.9.
- Flagged segment: `--flag-tint` wash full-bleed to panel edges (negative
  inline margin), star SVG 12px `--flag` before timestamp, text weight 500.
  No border box, no radius.
- Auto-scroll: stick to bottom while user is at bottom; if user scrolled up,
  show a small floating "پایین" jump button (secondary, shadowless, border
  `--border-strong`) — builder optional, spec'd here so it isn't improvised.

### Flagged tab

- List rows, not cards: star icon + timestamp micro + keyword chips
  (micro, `--surface` fill, `--r-sm`, `--text-2`) on head line; flagged text
  15px/500; context before/after 13px `--text-3` LH 1.8; slide status line
  micro with image icon. Hairline between items, 12px vertical padding.
  Click row → jump to segment/slide (existing behavior if any).

### Slides tab

- Grid 2 columns (3 at ≥ 400px), gap 8px. Thumb `--r-lg`, hairline border,
  16:9 cover. Caption row under thumb: timestamp micro muted start-aligned
  (not centered), important = star SVG `--flag` + `مهم` micro; likely-black =
  alert icon `--warn-text` + `احتمالاً سیاه`. **Badges overlaid on the image
  are deleted** — caption carries it, image stays clean.

### Sessions tab

- Export actions: one row of secondary buttons with icons (download, file-text,
  braces/JSON, copy) — labels short: `بسته‌ی مطالعه`, `متن`, `JSON`,
  `کپی برای Muse`. Primary action (zip) gets ink fill; rest secondary.
- Session rows: hairline list, title 14px/500, meta micro `--text-3`
  (date · duration · counts), actions icon-buttons (eye, trash) at inline-end,
  28px hit area, trash hover `--rec`. Viewing session: 2px `--accent`
  inline-start bar + `--accent-tint` wash — no outline box.

### Settings tab

- Grouped by hairline-separated groups with 13px/600 group titles:
  `کلمه‌های مهم` · `مدل` · `پل Muse` · `حریم خصوصی`.
- Keywords textarea: `--surface` fill, `--border-strong` border, `--r-md`,
  13px/1.8, focus ring §5.4. Save = secondary button; re-flag = ghost button.
- Model select: native select styled as input (§5.5). Free-memory = ghost
  danger-text button.
- Storage/privacy prose: 12px `--text-3`, max two short lines each. The
  privacy paragraph stays (it's a promise, not a hint) but tightens.

### Bridge section (inside settings)

- Group title row: `پل Muse` 13px/600 + status text micro at inline-end
  (dot + label, accent dot when connected, `--text-3` when off).
- Mode picker: **segmented control** (§5.2) for the four modes if labels fit
  (`خاموش / پنهان / نشان / روی صفحه`), with the selected mode's one-line
  explanation under it in 12px `--text-3`. If segmented proves cramped at
  320px, fall back to radio rows (§5.3) — builder picks one, not both.
  Current four radio rows with two-line descriptions are the densest slop in
  the panel; either replacement must halve that height.
- Visual settings (position/size/font): label-left, control-right rows,
  13px, 36px row height, hairline between. Opacity: slider row (§5.6) with
  tabular percent.
- Content toggles: switch rows (§5.7), label + switch, hairline between.
- Warning: the one bordered box that earns it — `--warn-tint` fill,
  `--r-md`, 12px/1.8 `--warn-text`, alert-triangle icon at start. Text
  tightens to ≤ 3 lines; full detail lives in PRIVACY.md.
- Copy-for-Muse: secondary button, copy icon. Hint line deleted; button
  label says it.

## 5. Components

### 5.1 Buttons

| Variant | Fill | Text | Border | Height | Use |
|---------|------|------|--------|--------|-----|
| Primary | `--ink` | `--on-ink` 13px/600 | none | 40 record / 32 elsewhere | one per view |
| Primary-rec | `--rec` | `#fff` 13px/600 | none | 40 | stop while recording |
| Secondary | `--bg` | `--text` 13px/500 | `--border-strong` | 32 (40 in record row) | mark, export, save, copy |
| Ghost | transparent | `--text-2` 13px/500 | none | 28–32 | cancel, retry, re-flag |
| Ghost-danger | transparent | `--error-text` | none | 28–32 | delete, free model |
| Icon | transparent | `--text-2` | none | 28×28 | row actions, dismiss |

- Radius `--r-sm` (record row `--r-md`). Padding inline 12px (primary 16px).
  Icon + label gap 6px, icon 16px (§6).
- Hover: fill shifts one step (`--ink-hover` / `--surface` / `--surface-hover`),
  120ms. Active: translateY(0) — no bounce, no scale. 
- Disabled: opacity 0.45, no pointer events, colors unchanged (don't gray-fill).
- Focus-visible: 2px solid `--focus`, offset 2px, radius matches.

### 5.2 Segmented control

Track `--surface`, `--r-md`, padding 2px, segments flex-1 height 28px,
13px/500 `--text-2`; selected segment `--bg` fill, `--text`, `--r-sm`,
hairline border `--border`. No shadow on thumb. Transition fill 120ms.
RTL: first segment at inline-start (right).

### 5.3 Radio rows (fallback for bridge modes)

Row padding 8px, `--r-md`, hover `--surface`; selected row `--accent-tint`
wash + 1px `--accent-border`. Radio circle custom: 16px, border
`--border-strong`, checked = `--accent` fill with 6px white dot. Title
13px/500, description 12px `--text-3` one line, ellipsis if needed.

### 5.4 Inputs (textarea, select)

Fill `--surface`, border `--border-strong`, `--r-md`, padding 8px 10px,
13px. Focus: border `--accent` + 2px ring `color-mix(in srgb, var(--accent)
25%, transparent)`. Placeholder `--text-3`.

### 5.5 Select

Native element, appearance none + chevron-down SVG 14px at inline-end,
padding-inline-end 28px. Same fill/border/focus as inputs. Height 32px.

### 5.6 Slider

Track 4px `--surface` (filled portion `--accent` via background gradient
stop — the one allowed gradient, it's a fill meter), thumb 16px circle
`--bg` fill, 1px `--border-strong`, hover border `--accent`. Value label
tabular micro `--text-2`, `dir="ltr"` island for percent.

### 5.7 Switch (toggles)

Track 36×20 `--r-full`, off `--border-strong`, on `--accent`; thumb 16px
white, 2px inset, translate 16px toward inline-end when on (RTL-aware via
`transform: translateX(-16px)` under `dir=rtl` — builder verify direction
visually). Transition 160ms. Label 13px, whole row clickable, min height 36px.
Native checkbox visually hidden but focusable; focus ring on track.

### 5.8 Banners (error / notice)

Full-bleed row, padding 8px 16px, tint fill (`--error-tint` / `--warn-tint`),
2px inline-start bar in `--rec` / `--flag`, text 12px/1.7 matching `*-text`,
icon 14px at start, dismiss icon-button at end. No radius (full-bleed), no
border box. Moment notice uses same shape with `--accent-tint` + check icon.

### 5.9 Empty states

Start-aligned, no illustration, no big emoji. One 13px/500 `--text-2` line +
one 12px `--text-3` line, padding 24px 0. Example transcript:
`هنوز متنی نیست` / `روی تب کلاس آیکن درس‌نگار را بزن و شروع ضبط را بزن؛
متن زنده‌ی فارسی اینجا می‌آید.` Flagged/slides/sessions same pattern,
one idea each. This is where first-run guidance lives now.

### 5.10 Progress (model download)

4px track `--surface`, fill `--accent`, `--r-full`, width % transition
160ms linear. Label micro `--text-3` with tabular percent + MB. Cancel/retry
ghost buttons inline.

## 6. Iconography

- Inline SVG, 24 viewBox, rendered 16px (14px in micro rows, 12px inline
  with micro text), stroke `currentColor`, stroke-width 1.75, round caps
  and joins, fill none. Lucide-style geometry, hand-inlined paths — no icon
  font, no external sprite fetch.
- `aria-hidden="true"`, `flex: none`, vertical-align middle via flex gap.
- Required set: `mic`, `circle` (record, filled), `square` (stop, filled
  10px), `star`, `image`, `layers` (slides alt), `sliders-horizontal`
  (settings), `copy`, `download`, `file-text`, `braces`, `trash-2`, `eye`,
  `x`, `alert-triangle`, `check`, `chevron-down`, `clock`, `bookmark`.
- **Emoji banned from chrome**: buttons, tabs, labels, headers, empty states,
  badges. Emoji remain only inside transcript/flagged *content* if the
  teacher's speech or keyword contains them, and in exported study pack
  (⭐ there is format, not UI). Flag marker in panel = star SVG `--flag`.
- Button structure change for JS: `button > svg + span.label`; state swaps
  (شروع/توقف) change the span text and toggle icon visibility — never
  `textContent` on the whole button (would wipe the SVG).

## 7. RTL specifics

- Logical properties everywhere: `margin-inline-start/end`,
  `padding-inline`, `inset-inline-start`, `border-inline-start`,
  `text-align: start`. No physical left/right except `dir="ltr"` islands
  (clock, percent, Alt+M, JSON/zip tokens).
- Level meter grows from inline-start (right in RTL) — keep current
  `transform-origin` approach, express via `[dir=rtl]` rule.
- Icons that imply direction (chevron, download arrow) mirror in RTL;
  mic/star/trash/copy do not.
- Numbers: Persian digits in prose counts and dates; Latin tabular digits
  for clock, timestamps, percent, MB. Never mix within one number.
- No letter-spacing, no uppercase transforms on Persian. Latin labels
  (JSON) keep natural case.

## 8. Motion

- Transitions: color/fill/border 120ms, switch thumb & segmented 160ms,
  `--ease`. Nothing else animates. No entrance animations, no skeleton
  shimmer, no hover lift.
- Recording dot: opacity 1 → 0.35, 1.6s ease-in-out infinite. Only looping
  animation in the panel.
- Partial text updates: no fade/typewriter — text swaps in place (it's live
  speech, animation would lag meaning).
- Tab switch: instant. Panel is a tool; speed reads as quality.
- `@media (prefers-reduced-motion: reduce)`: all transitions/animations off
  (keep existing rule).

## 9. Anti-slop checklist (builder gate)

Remove / never reintroduce:

- [ ] Amber fills on buttons, tabs, partial, selection, meter
- [ ] Emoji in any chrome (grep panel HTML/JS for emoji outside content strings)
- [ ] Gray card containers as section wrappers (flag/session/bridge boxes)
- [ ] Pill containers (state pill, tab pills, count bubbles)
- [ ] Hint paragraphs under controls; guidance only in empty states + warning
- [ ] Centered text (captions, empty states, headers) — start-aligned always
- [ ] Gradients, glass, blur, glow, drop shadows
- [ ] Radius > 10px, or one radius for everything
- [ ] System-font Persian (Vazirmatn must be the rendered face — verify in
      DevTools, not just declared)
- [ ] letter-spacing on Persian
- [ ] More than one primary (ink) button visible per view
- [ ] Saturated color on any surface larger than the stop button

Keep (already right in v0.2): `textContent`-only rendering, zero innerHTML
with transcript, tabular clock, level meter via transform, reduced-motion
rule, `unicode-bidi: plaintext`, content-visibility on segments.

## 10. Migration map (existing selectors → new treatment)

| Selector | Change |
|----------|--------|
| `header`, `h1` | 44px sticky bar, title 15/600, hairline below |
| `#state-pill` | becomes dot + label, no container (rename class ok, keep id) |
| `#start-stop` | primary ink 40px flex-1; `.recording` red; icon + span |
| `#mark-moment` | secondary 40px fixed width beside primary, star SVG |
| `#controls .hint` | deleted (guidance → empty state) |
| `#model-line`, `#model-progress` | micro status line, 4px accent progress |
| `#live-line`, `#timer`, `#level` | status line §4; meter 4px accent |
| `#tabs .tab` | text tab + accent underline; count micro flag-colored |
| `#partial` | hairline-bottom block, no tint card; label mic icon + micro |
| `.segment` | hairline rows, timestamp column; `.flagged` tint wash + star |
| `.flag-card` | list row, no card fill/radius |
| `.slide-thumb` | caption below, overlay badges deleted |
| `.session-item` | hairline row, icon actions, viewing = accent bar + tint |
| `#export-box .row button` | zip primary, rest secondary, icons, short labels |
| `#bridge-box` | settings group, no box; segmented modes; warning keeps box |
| `.banner` | full-bleed tint + start bar, icon, no radius |
| `textarea, select` | surface fill, strong border, accent focus ring |
| `.hint` / `.warn` | 12px `--text-3` / `--warn-text`; audit every instance, delete most |

IDs and JS hooks unchanged except button inner structure (§6) and any
class renames builders coordinate with the JS owner. If a builder must choose
between this spec and an existing behavior, behavior wins and the deviation
gets noted in the PR/commit — silently drifting back to cards/amber/emoji
does not.

---

## QA verdict (UI-5 checker, 2026-12-29)

**Verdict: HOLD (UI slice)** — functional/CSP/RTL layer is clean and tests
pass, but the landed panel only partially implements this spec's anti-slop
gate, the `@font-face` block references font files that do not exist, and
`--faint` text fails WCAG AA in both schemes. No 🔴 functional breakage.

Method: audited final landed files (sidepanel.html/css/js, fonts/),
scripted id-hook/class/emoji/external-resource checks, contrast computed
from CSS vars, full suite run. Screenshot: **not rendered** — the only
Chromium in this environment (`/opt/meta-chromium/chrome`) refuses startup
(WebGL domain policy), no Firefox/Playwright present. `docs/ui-preview.png`
does not exist; visual proof still needs Amir's PC / DevTools font check.

### Verified clean
- All 54 JS id hooks (`$('…')`/querySelector) exist in HTML; 68 ids, no
  duplicates. Zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`/`eval` in
  sidepanel. Zero external resources (no http(s), no `@import`, no CDN
  font). No inline `style=`/handlers; single module script + local CSS —
  CSP-safe under `style-src 'self'`.
- Vazirmatn bundled locally: `extension/fonts/Vazirmatn-Variable.woff2`
  111,152 B (valid woff2) + `OFL.txt`. No manifest change required:
  extension pages load own-package fonts without `web_accessible_resources`;
  CSP has no `font-src`/`default-src`, so local font is allowed (adding
  explicit `font-src 'self'` is optional hardening).
- RTL: `lang=fa dir=rtl`, logical properties throughout (9+ uses), zero
  physical margin/padding/left/right in CSS, `dir=ltr` islands on timer,
  opacity value/range, Alt+M kbd; `unicode-bidi: plaintext` on transcript/
  hints; tabular nums on timer/counts/timestamps; no letter-spacing.
  Toggle-switch knob uses `inset-inline-start` + `translateX(-17px)`,
  correct direction in RTL.
- Focus: global `:focus-visible` 2px accent outline. Reduced motion:
  transitions/animations off. No gradients/glass/blur/shadows (grep clean,
  comment only). Radius ≤10px.
- Contrast (computed): ink/bg 16.5 light, 14.8 dark; muted/bg 5.1 / 7.0;
  accent-ink/bg 7.7 / 12.3; gold/gold-soft 4.6 / 7.9; white on accent 5.5,
  white on rec 5.6; dark primary text on accent 8.9. All AA.
- Tests: `node --check` clean; full suite **168/168 pass**.
- Size: extension 2,408,894 B total; font slice +115,543 B, CSS/HTML
  growth ≈ +12 KB. Acceptable for bundled Vazirmatn.

### Ranked issues
1. 🟠 `@font-face` references missing files (sidepanel.css:9-28):
   `Vazirmatn[wght].woff2`, `Vazirmatn-Regular.woff2`,
   `Vazirmatn-Medium.woff2`, `Vazirmatn-Bold.woff2` do not exist — only
   `Vazirmatn-Variable.woff2` shipped. First candidate 404s before the
   variable file loads (console noise), and the separate 500/700 faces may
   win font matching over the variable face and fail, degrading
   medium/bold to fallback/synthesis. Fix: one `@font-face`, variable file
   only, `font-weight: 100 900`.
2. 🟠 Anti-slop gate (§9) only partially implemented: state pill container
   kept (sidepanel.css `.pill`), hint paragraph under controls kept and
   centered (`.controls-hint`), empty states centered (`.empty`), group/
   flag/session cards kept (`.group`, `.flag-card`, `.session-item`),
   slide overlay badges kept (`.slide-badge`), partial is still a bordered
   card, primary is teal fill full-width with mark-moment stacked below
   (spec: ink primary + secondary beside). Amber/emoji-in-HTML/gradients
   are gone; the container/card language the spec bans mostly remains.
3. 🟠 `--faint` text fails AA: 2.59:1 on light bg, 3.26:1 dark — used for
   13px empty states (`.empty`) and 11.5px segment timestamps
   (`.segment .ts`). Darken light `--faint` to ≥4.5:1 or use `--muted`
   for text, keep faint for decorative dot only.
4. 🟡 Emoji chrome remains in JS strings (sidepanel.js:133-139 notices,
   343 counts, 460 segment ⭐ prefix, 508 flag head, 639/641/678 slide
   badges, 728 session meta) — spec §6 bans emoji in chrome; HTML is
   clean. `●` in document.title/action badge (319/321) is arguably
   functional, keep or note.
5. 🟡 Unstyled JS/HTML class hooks: `.num`, `.danger`, `.flag-head`
   (covered only via `.flag-card > div:first-child`), `.mark` — harmless
   but dead hooks; `.num` was presumably meant for tabular/LTR numbers.
6. 🟡 `textarea/select:focus` outline is `--accent-soft` (≈1.1:1 vs bg);
   border-color change carries it, but make outline `--accent` for a
   visible focus ring consistent with `:focus-visible`.
7. 🟡 Tabs use `role=tab` without `tabpanel`/arrow-key pattern
   (pre-existing). `.pill-dot` span is dead markup (`display:none`,
   `::before` does the dot).

### Ship gate to clear HOLD
Fix 1 (font-face), 3 (faint contrast), and either implement §9 container
removals or explicitly amend §9 to accept the card/pill language as the
shipped design — then Amir-PC visual check (Vazirmatn actually rendered,
light+dark, narrow panel) since no screenshot could be produced here.
