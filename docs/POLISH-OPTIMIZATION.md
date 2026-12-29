# DarsNegar — polish & optimization audit

Polish agent, 2026-12-29. Read-only audit of panel/offscreen/worklet/lib
(Fixer 1 owns shell edits; snippets below are for the integration wave).
Benchmarks: Node 24 on this VM (4 vCPU) — relative magnitudes, not Amir's
laptop numbers. Anything not measured is labelled as such.

## Icons ✅ done

Replaced placeholders in `extension/icons/`: teal rounded square
(#14b8a6→#0d5450 gradient), white sound-wave bars, gold star (the
important-moment mark). Generated programmatically (PIL, 1024px
supersample → Lanczos downscale); 16px variant uses 3 bolder bars + larger
star so it stays legible in the toolbar.

| File | Size |
|---|---:|
| icon16.png | 780 B |
| icon48.png | 3,290 B |
| icon128.png | 8,986 B |
| **Total** | **13,056 B** |

Transparent corners, verified dimensions/mode (RGBA) and visually at
128/48/16 (16px nearest-neighbour enlarged).

## Measured: pure-logic costs are noise

Synthetic 2-hour class: 900 segments (~12 words, 5% flagged), 300 slides.

| Operation | Measured | Verdict |
|---|---:|---|
| `matchKeywords` per segment | **34.5 µs** | 900 segments = 28 ms total. Never optimize. |
| `aHash` 16×16 | 1.9 µs | noise |
| `hammingDistance` | 6.4 µs | noise |
| `flaggedWithContext` (900 seg/300 slides) | 52 µs | noise (DOM rebuild around it is the cost, see below) |
| `buildMarkdown` full 2h (129 KB out) | 3.1 ms | noise |
| `buildJson` full 2h | 2.2 ms | noise |
| `buildZipParts` 300 slides × 150 KB (45 MB) | 221 ms | CRC32-dominated; fine once at export, keep Blob-parts so no extra 45 MB copy |
| `crc32` 150 KB | 0.71 ms | — |
| Worklet chunk sim (48 kHz stereo → 16 kHz mono, 150 ms) | ~15 µs/chunk | ≈0.01% of one core. Resample quality, not speed, is the only question. |

**Conclusion: JS logic will never be the bottleneck.** The real costs, in
order: (1) TinyASR WASM inference, (2) screenshot capture + JPEG encode,
(3) panel DOM/layout over 2 h, (4) slide thumbnail decode. Optimize those
or don't bother.

## Size budget

| Piece | Size | Notes |
|---|---:|---|
| Extension total | **1.98 MB** | load-unpacked / zip |
| `tinyasr.wasm` + `tinyasr-relaxed.wasm` | 886 KB + 881 KB | 89% of the bundle. Shipping one variant saves 0.88 MB but loses the SIMD fallback — not worth it. |
| All shell JS/CSS/HTML (panel+lib+SW+offscreen) | ~101 KB | no framework, no build step — keep it that way |
| ASR worker glue | 37 KB | |
| Icons | 13 KB | |
| Model (fa + VAD, one-time download, IDB cache) | ~37.8 MB | not in bundle; ~42 MB on disk decompressed |

## Optimization — ranked, only what matters on a modest Windows laptop

1. **Protect the ASR budget.** Inference is the product. Single-thread
   relaxed-SIMD WASM is the right call (MT needs COOP/COEP which can break
   tabCapture). Do not add a live second pass; if a post-class
   re-transcribe is ever added, make it opt-in and cancellable. Surface
   `lagMs` in the panel (already in stats) so Amir can see headroom.
2. **Screenshots: capture is the expensive op, hashing is free.**
   `captureVisibleTab` + downscale + JPEG encode every 8 s is fine;
   the new important-moment screenshot must share the same quota pacer
   (≤2/s, and never queue a burst — latest-wins, drop stale requests).
   Encode at ≤1280px wide, quality ~0.8: a slide JPEG should land
   100–200 KB; 300 slides ≈ 30–60 MB IDB per class — show this in the
   storage line and keep the 600 cap.
3. **Panel DOM over 2 h.** Caps (400 segments / 80 slides) are good.
   Remaining jank sources, in order:
   - `scrollIntoView({behavior:'smooth'})` on **every** final forces
     layout + animation even when Amir scrolled up to read. Only
     autoscroll if already near bottom; drop `smooth` during recording.
   - Flagged list full rebuild per flagged final (Fixer 1: incremental).
   - Partial-line updates: throttle DOM writes to ~10/s (rAF or 100 ms
     timer, latest text wins) — partials can arrive faster than paint.
   - Add `content-visibility:auto; contain-intrinsic-size:auto 3em` to
     `.segment` so off-screen rows skip layout/paint.
4. **Slide thumbnails:** decode resized, not full 1280px into 110px boxes.
   `createImageBitmap(blob,{resizeWidth:220})` or store a second small
   thumb at capture time (encode cost paid once, decode saved 80×).
   Add `loading="lazy" decoding="async"` + `aspect-ratio:16/9` on thumbs
   to kill layout shift.
5. **Export path is fine** (221 ms zip at worst case). Keep Blob-parts;
   don't hold blobs+arrays+archive copies simultaneously (Fixer 1).
6. **Level meter / timer:** 500 ms timer is fine; level fill transition
   120 ms is fine. Don't raise stats heartbeat above what's needed for
   SW keepalive (~20 s would do; 2 s also drives slides — keep, it's
   cheap, but don't add more pollers).
7. **Worklet:** preallocated, transferable chunks — already right. Only
   upgrade worth considering is anti-alias filtering before decimation
   (WER insurance, still ≪1% CPU); measure WER on a real class recording
   before bothering.

Explicitly **not** worth it: micro-optimizing keywords/hash/export
(µs–ms), bundling/minifying (~100 KB shell), shipping one WASM variant,
WebGPU anything.

## UX polish — ranked, with snippets for integration

### P1. Contrast: white text on amber fails
`--accent-bg:#f59e0b` with `color:#fff` (primary button, active tab) is
~2.2:1 — unreadable in sunlight, fails WCAG AA. Use dark text on amber
(matches the gold-star-on-teal icon), or darken bg to `#b45309` (~4.6:1
with white). Recommended:
```css
button.primary, #tabs .tab.active { color:#1a1205; } /* on #f59e0b ≈ 8:1 */
```

### P2. Persian typography details
- **Never `letter-spacing`** on Persian/Arabic script (breaks joining) —
  currently clean; keep it that way, add a comment in CSS.
- Font stack: add `"Vazirmatn"` first *if* ever bundled (subset woff2
  ~40–60 KB; do NOT load from CDN — MV3 remote-code/privacy). Until then
  `system-ui,"Segoe UI",Tahoma` on Windows renders Persian acceptably.
- Transcript lines: `unicode-bidi:plaintext` so mixed FA/EN/code lines
  order correctly; timestamps already `dir=ltr` + tabular-nums ✅.
- `line-height:1.9` for segment text (Persian diacritics/ZWNJ crowding),
  `font-size:15px` for transcript vs 14px chrome.
```css
.segment{line-height:1.9;font-size:15px;unicode-bidi:plaintext;
  content-visibility:auto;contain-intrinsic-size:auto 3em}
```

### P3. First-run model download experience
38 MB auto-download on panel open needs consent-shaped UX: before first
download show one line — «مدل فارسی یک‌بار دانلود می‌شود (۳۸ مگابایت)؛
بعدش آفلاین کار می‌کند» — with progress in **MB + %** (not just a bar),
a cancel button, and «می‌توانی کلاس را شروع کنی؛ متن از وقتی مدل آماده
شود می‌آید» (audio-before-ready is retained 8 s then dropped — say so
honestly if download outlasts that). On failure: retry button in place,
never a dead end (checker 🔴3 covers the wedge; this is the wording).

### P4. Mark-moment shortcut + button
Amir will hear important things keywords miss. Add «⭐ علامت بزن» button
(flags current/last segment + important screenshot) and a `commands`
shortcut (suggest `Alt+M`, user-remappable at chrome://extensions/shortcuts):
```json
"commands":{"mark-moment":{"suggested_key":{"default":"Alt+M"},
 "description":"Mark important moment"}}
```
Note in panel hint; shortcut works while class tab focused.

### P5. Empty states that teach
Current «هنوز متنی نیست» is honest but dead. Each empty state = icon +
one-line next action, e.g. transcript: «🎙 روی تب کلاس آیکن را بزن و
شروع کن؛ متن زنده اینجا می‌آید.» Flagged: «⭐ وقتی استاد بگوید «امتحان»
یا «مهم»، اینجا علامت می‌خورد.» Slides already explains itself ✅.

### P6. Recording state unmissable
Red pill ✅. Add: pulsing dot (respect `prefers-reduced-motion`), elapsed
timer already there, and document title/badge? Extension action badge
`●` while recording helps when panel closed:
`chrome.action.setBadgeText({text:'●'})` / clear on stop. Also warn on
panel close during recording? No — recording continues by design; instead
notice «ضبط ادامه دارد» on reopen.

### P7. Accessibility / keyboard
- `:focus-visible{outline:2px solid var(--accent);outline-offset:2px}`
  on buttons/tabs (currently browser default only).
- Partial line: `aria-live="off"` (live region would spam SR); flagged
  count `aria-live="polite"`.
- Tabs: `role=tablist/tab`, arrow-key nav — nice-to-have, cheap.
- `@media (prefers-reduced-motion:reduce){*{transition:none!important}}`
  (level meter + smooth scroll).

### P8. Dark mode
Already `prefers-color-scheme` ✅. Two fixes: `--accent-bg` dark
`#d97706` + white text still ~3.2:1 (see P1); slide thumbs need a
border in dark (have `--border` ✅); partial banner amber-on-dark is
readable ✅. Consider matching icon teal as accent in dark for brand
coherence: `--accent:#2dd4bf` dark / `#0f766e` light, keep amber only
for ⭐/flagged semantics — currently amber does both jobs.

### P9. Error wording (plain, actionable, Persian-first)
Pattern: what happened + what to do + is recording safe. Examples:
- Wrong tab: «این تب قابل ضبط نیست. روی تب کلاس آیکن درس‌نگار را بزن.»
- Model fail: «دانلود مدل نشد. اینترنت را چک کن و دوباره بزن. ضبطی در کار نیست.»
- Slides paused: already good ✅ (says text continues).
- Dropped audio: «چند ثانیه صدا جا افتاد (دستگاه کند بود). بقیه‌ی متن سالم است.»
Never show raw `err.message` alone to Amir; log it, translate it.

### P10. Small stuff
- `progress` element styling for RTL (fill direction) + `accent-color:var(--accent-bg)`.
- Session list: show duration + ⭐ count + slide count in meta (scanability).
- Export buttons disabled state with reason when no session selected.
- Settings keywords textarea: `dir=rtl`, placeholder with defaults, count line.
- `::selection` tint; scrollbar thin styling optional — skip if time.
