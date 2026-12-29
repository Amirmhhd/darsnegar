# DarsNegar study-pack format — `study.md` specification

Version 1, 2026-12-29. This is the exact format of the Markdown file inside
the export zip, written so **any AI (or human) can read it with zero extra
explanation** (Amir's direction, 2026-12-29 22:45). The integration wave
implements `extension/src/lib/export.js` against this spec; the gap list at
the bottom itemizes what changes. A filled example is in
[`example-study-pack.md`](example-study-pack.md).

## Zip layout

```
darsnegar-<yyyy-mm-dd>-<hhmm>.zip
├── study.md          ← this spec; the file you hand to an AI
├── session.json      ← machine-readable twin (exact ms, hashes)
└── slides/
    ├── 0001.jpg
    ├── 0002.jpg
    └── …
```

- Slide files are numbered from `0001`, zero-padded to 4, in capture-time
  order. The number is the slide's identity everywhere in `study.md`.
- `study.md` must make sense **alone** (pasted into a chat without the zip):
  slide references degrade to readable paths, nothing else breaks.

## Document structure (exact order)

1. YAML frontmatter
2. `# <title>` heading + one-line summary
3. `## How to read this file` — addressed to the AI reader
4. `## ⭐ Important moments` — flagged segments first, with context + slide
5. `## Timeline` — full transcript interleaved with slide images
6. `## Slide index`
7. `## Suggested prompts`

Headings are English (stable anchors for parsers/AIs); transcript content
stays Persian, untouched. Section headings never change wording between
exports — an AI that has seen one pack knows every pack.

## 1. Frontmatter

```yaml
---
format: darsnegar-study-pack
format_version: 1
title: "جلسه‌ی فیزیک — حرکت‌شناسی"
date: 2026-12-29
started_at: "2026-12-29T07:30:00.000Z"
ended_at: "2026-12-29T08:21:40.000Z"
duration: "51:40"
duration_seconds: 3100
language: fa
transcription: on-device (Telegram TinyASR, Persian pack)
model: fa
source_title: "کلاس آنلاین فیزیک"
source_url: "https://class.example.edu/room/physics"
segments: 214
important_moments: 3
slides: 4
session_id: "…uuid…"
---
```

Rules:

- All string values are emitted JSON-quoted (`JSON.stringify`), so Persian
  text, quotes, colons and newlines in a tab title can never break the YAML.
- `title`: session title, or `کلاس <date>` when the tab had no title.
- `date`: local calendar date of `started_at` (`yyyy-mm-dd`); omit the line
  if `started_at` is invalid. `started_at`/`ended_at`: ISO 8601 UTC, or
  `null` when unknown/invalid — never throw on a corrupt record.
- `duration`: clock form (`mm:ss`, or `h:mm:ss` past one hour);
  `duration_seconds`: integer. Both derived from ended−started, falling
  back to the last segment's end.
- `language: fa` always in v1 (Persian → Persian text; never translation).
- `source_title` / `source_url`: the class tab's title and URL **if
  available**, else omit both lines. `source_url` is origin + path only —
  query string and fragment are stripped before storing, because class
  links often carry join tokens that must not leak into a shared file.
- Counts are exact integers matching the body. `session_id` ties the pack
  to `session.json`.

## 2. Title + summary line

```markdown
# جلسه‌ی فیزیک — حرکت‌شناسی

51:40 of Persian class transcript · 214 segments · ⭐ 3 important moments · 4 slides
```

One line, counts repeated for a reader who skips frontmatter. No other
boilerplate.

## 3. How to read this file

Fixed text (only the counts/duration are interpolated), addressed to the
AI reader:

```markdown
## How to read this file

This is a live transcript of a Persian online class, recorded on the
student's device by DarsNegar (speech-to-text: Telegram TinyASR, Persian).
The transcript is Persian and may contain recognition errors, especially
names, numbers and formulas — infer from context and the slides.

- Timestamps `[mm:ss]` (or `[h:mm:ss]`) are minutes:seconds from class start.
- ⭐ marks a moment the teacher signalled as important (exam, homework,
  deletion, …). Those moments are collected first, with context.
- `![Slide N — mm:ss](slides/NNNN.jpg)` is a screenshot of the class tab
  at that moment. Read the image for formulas, diagrams and slide text
  the transcript cannot carry.
- The Timeline is the complete class in order: speech and slides together.
```

## 4. ⭐ Important moments

One subsection per flagged segment, in time order, numbered from 1:

```markdown
## ⭐ Important moments

### ⭐ 1. [12:34–12:41] — امتحان، حتماً

> [12:21] خب، این فرمول رو یادداشت کنید.
> **[12:34] این قسمت حتماً توی امتحان میاد، ازش سؤال می‌دم.**
> [12:45] پس مثال سه رو حتماً حل کنید.

![Slide 2 — 12:30](slides/0002.jpg)
```

Rules:

- Heading: `### ⭐ <n>. [<tStart>–<tEnd>] — <keywords joined by ،>`.
  Keyword list omitted (with the dash) when empty.
- Blockquote holds ±1 segment of context: previous line plain, flagged
  line **bold**, next line plain; each prefixed with its own `[mm:ss]`.
  Missing neighbours (first/last segment) are simply absent.
- Slide: the slide captured for this moment (`reason: important`) if one
  exists, else the nearest slide in time. Embedded as an image with alt
  text `Slide <n> — <mm:ss>`; when the pack is pasted without images the
  path still tells the AI which file to ask for. No slide at all → line
  omitted, never a broken placeholder.
- Zero flagged moments: section body is the single line
  `_No important moments were flagged._`

## 5. Timeline

The complete class, one event per line/block, strictly time-ordered.
Segments and slides interleave by timestamp:

```markdown
## Timeline

[00:08] سلام بچه‌ها، صدا میاد؟ امروز ادامه‌ی حرکت‌شناسی رو می‌گیم.
[00:21] اول یه مرور سریع از جلسه‌ی قبل داشته باشیم.

![Slide 1 — 00:35](slides/0001.jpg)

[00:47] این نمودار مکان ـ زمانه؛ شیبش سرعت رو می‌ده.
[12:34] ⭐ این قسمت حتماً توی امتحان میاد، ازش سؤال می‌دم.
```

Rules:

- Segment line: `[<mm:ss>] <text>`, flagged segments get `⭐ ` right after
  the timestamp. Nothing else per segment — no labels, no blank line
  between segments (token efficiency: a 2-hour class is ~500–1500
  segments; every repeated token is paid 1500 times).
- Slide block: blank line, image embed, blank line. Alt text
  `Slide <n> — <mm:ss>`; a slide captured for an important moment gets
  alt text `Slide <n> — <mm:ss> (important moment)`.
- Ordering is deterministic: segments sorted by `(tStart, seq)`, slides by
  `tMs`; merged by time, and on an exact tie the slide comes **before**
  the segment (the slide was on screen while the words were spoken).
  Slide numbers are assigned after sorting, so numbering always matches
  timeline order.
- Timestamps: `[mm:ss]` with two-digit minutes under one hour;
  `[h:mm:ss]` at/after one hour (never `[75:20]`). Floor to whole seconds.
- Persian text is preserved exactly as recognized — no normalization, no
  translation, ZWNJ kept. Only Markdown/HTML escaping (below) is applied.

## 6. Slide index

```markdown
## Slide index

| # | Time | File | Reason | Nearest speech |
|---|------|------|--------|----------------|
| 1 | 00:35 | slides/0001.jpg | periodic | [00:21] |
| 2 | 12:30 | slides/0002.jpg | important | [12:34] ⭐ |
```

- `Reason`: `periodic` (scheduled deduped capture) or `important`
  (captured the moment a flagged keyword was heard).
- `Nearest speech`: timestamp of the segment nearest the slide, with `⭐`
  when that segment is flagged; `—` when there are no segments.
- Zero slides: body is `_No slides were captured._`

## 7. Suggested prompts

Fixed closing section, Persian prompts Amir can copy as-is:

```markdown
## Suggested prompts

- نکات مهم و احتمالاً امتحانی این کلاس را جدا کن؛ بخش‌های ⭐ را جدی‌تر بگیر و هر نکته را به اسلایدش وصل کن.
- از این کلاس فلش‌کارت بساز (سؤال و جواب کوتاه، فارسی).
- از من از این کلاس کوئیز بگیر؛ سؤال‌ها را یکی‌یکی بپرس و جوابم را تصحیح کن.
- تکلیف، پروژه، تاریخ‌ها و هر چیزی که استاد گفت حذف یا مهم است را فهرست کن.
- یک خلاصه‌ی یک‌صفحه‌ای برای مرور شب امتحان بنویس.
```

## Escaping & safety

- Transcript text and titles are untrusted (ASR output, tab titles):
  collapse all whitespace runs (incl. newlines) to single spaces, then
  escape `& < >` as HTML entities and `\ ` * _ [ ] { } ( ) # | ~` with
  backslashes. A teacher saying `#` or a tab titled `<script>` must never
  break document structure or inject markup. `session.json` keeps raw text.
- The escaping is deliberately visible-light: Persian prose rarely contains
  these characters, so readability is unaffected.

## Parity with session.json

`study.md` carries everything an AI/human needs; `session.json` is the
exact machine twin. Human-meaningful fields are identical in both
(title, times, text, flags, keywords, slide files/times/reasons).
Machine-only fields stay JSON-only for token efficiency: exact
millisecond `tEnd` per segment (Markdown shows the range for flagged
moments, start time elsewhere), slide perceptual `hash` and
`meanLuminance`. Nothing else may exist in JSON that Markdown omits.

`session.json` additions required by this spec: `session.sourceUrl`
(origin+path or null), `slides[].reason` (`"periodic"|"important"`),
`format_version` mirroring the frontmatter.

## Determinism

Same session data → byte-identical `study.md`. No export timestamp, no
random ordering, no locale-dependent formatting. (This makes packs
diffable and tests exact.)

---

## Gap list — spec vs current `export.js` (integration wave)

Current state read 2026-12-29 (`buildMarkdown`/`buildJson`/
`buildCopyForClaude`, `db.js`, service worker). Fixer 1's escaping and
invalid-date guards already landed and match this spec — keep them.

1. **No frontmatter.** Add the YAML block exactly as §1 (JSON-quoted
   strings, counts, duration_seconds, model, session_id).
2. **Headings are Persian and differently structured** (`## ⭐ نکات مهم…`,
   `## متن کامل کلاس`, `## اسلایدها`). Rename to the fixed English anchors
   §4–§7 and add the title summary line (§2) + How-to-read block (§3).
3. **Timeline doesn't interleave.** Transcript and slides are separate
   sections; slides are listed as code-spans, not embedded. Merge into
   one Timeline (§5) with `![Slide N — mm:ss](slides/NNNN.jpg)` embeds
   and the tie-break rule.
4. **Slide filenames** are `slides/slide-0001.jpg`; spec is
   `slides/0001.jpg`. Rename in `slideFileName()` (single source — zip
   builder and JSON already go through it; update tests).
5. **Important-moments format**: heading lacks numbering and time range;
   slide is a code-span line (`اسلاید نزدیک: …`) instead of an image
   embed. Apply §4 exactly, incl. preferring the `reason:'important'`
   slide over merely-nearest.
6. **No slide index table / suggested prompts.** Add §6 (with Reason and
   Nearest-speech columns) and §7 verbatim.
7. **`fmtTimestamp` never emits `h:mm:ss`** (`time.js`): minutes grow past
   59 (`[75:20]`). Spec: `[h:mm:ss]` at/after 1 h. Fix `fmtTimestamp`
   (check panel UI impact — same format is desirable there) + tests.
8. **Session has no source URL**: service worker stores `title` only.
   Store `sourceUrl` = origin+pathname of the class tab at start
   (strip query/fragment — token leak), thread through `buildMarkdown`
   frontmatter + `buildJson`. Omit lines when unavailable.
9. **Slides have no `reason`**: capture path stores
   `{tMs, hash, blob, width, height}`. Add `reason: 'periodic'|'important'`
   (important-moment capture is Amir's 22:45 direction), expose in
   `getSlideMetas`, JSON, slide index, and alt text. Old sessions without
   the field default to `periodic`.
10. **JSON parity**: add `format_version`, `session.sourceUrl`,
    `slides[].reason`; keep raw unescaped text (already correct).
11. **Copy-for-Muse** can shrink: the How-to-read block now travels
    inside `study.md`, so the paste prompt only needs Amir's ask (the §7
    first prompt) + the document. Keep behaviour, trim duplication.
12. **Tests**: update export tests to the new structure; add a golden-file
    test rendering a fixed session and comparing byte-for-byte, plus
    >1 h timestamp, tie-ordering, important-slide preference, and
    URL-stripping cases.
