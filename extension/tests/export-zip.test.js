process.env.TZ = 'Asia/Tehran'; // frontmatter date is local; pin for golden
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMarkdown, buildJson, buildCopyForClaude, nearestSlideIndex,
  flaggedWithContext, sanitizeSourceUrl, slideFileName,
} from '../src/lib/export.js';
import { buildZip, crc32 } from '../src/lib/zip.js';
import { fmtClock, fmtTimestamp } from '../src/lib/time.js';

const session = { id: 's1', title: 'ریاضی', startedAt: Date.UTC(2026, 11, 29, 10, 0), endedAt: Date.UTC(2026, 11, 29, 11, 30), model: 'fa' };
const segments = [
  { tStart: 0, tEnd: 4000, text: 'سلام شروع می‌کنیم', flagged: false, keywords: [] },
  { tStart: 60000, tEnd: 65000, text: 'این در امتحان میاد', flagged: true, keywords: ['امتحان'] },
  { tStart: 70000, tEnd: 74000, text: 'پس خوب بخونید', flagged: false, keywords: [] },
];
const slides = [{ tMs: 5000, hash: 'aa' }, { tMs: 62000, hash: 'bb' }];

test('buildMarkdown: study-pack v1 structure, flagged context, slide embed', () => {
  const md = buildMarkdown(session, segments, slides);
  assert.match(md, /^---\nformat: darsnegar-study-pack\nformat_version: 1\n/);
  assert.match(md, /duration: "1:30:00"/);
  assert.match(md, /## How to read this file/);
  assert.match(md, /### ⭐ 1\. \[01:00–01:05\] — امتحان/);
  assert.match(md, /> \[00:00\] سلام شروع می‌کنیم/);
  assert.match(md, /> \*\*\[01:00\] این در امتحان میاد\*\*/);
  assert.match(md, /!\[Slide 2 — 01:02\]\(slides\/0002\.jpg\)/);
  assert.match(md, /## Timeline/);
  assert.match(md, /\[01:00\] ⭐ این در امتحان میاد/);
  assert.match(md, /\[01:10\] پس خوب بخونید/);
  assert.match(md, /## Slide index/);
  assert.match(md, /\| 2 \| 01:02 \| slides\/0002\.jpg \| periodic \| \[01:00\] ⭐ \|/);
  assert.match(md, /## Suggested prompts/);
  assert.doesNotMatch(md, /slide-0002/);
});

test('buildMarkdown: deterministic byte-identical, input order irrelevant', () => {
  const a = buildMarkdown(session, segments, slides);
  const b = buildMarkdown(session, [...segments].reverse(), [...slides].reverse());
  assert.equal(a, b);
  assert.equal(a, buildMarkdown(session, segments, slides));
});

test('timeline tie: slide before segment at exact same timestamp', () => {
  const md = buildMarkdown(session,
    [{ tStart: 30000, tEnd: 31000, text: 'همزمان', flagged: false, keywords: [] }],
    [{ tMs: 30000, reason: 'important' }]);
  const slideAt = md.indexOf('![Slide 1 — 00:30 (important moment)](slides/0001.jpg)');
  const segAt = md.indexOf('[00:30] همزمان');
  assert.ok(slideAt >= 0 && segAt > slideAt);
});

test('important moments: linked slide beats nearer periodic; missed is honest', () => {
  const segs = [
    { id: 'a', seq: 1, tStart: 60000, tEnd: 65000, text: 'مهم', flagged: true, keywords: ['مهم'], slideId: 'far', slideStatus: 'linked' },
    { id: 'b', seq: 2, tStart: 120000, tEnd: 125000, text: 'حذف', flagged: true, keywords: ['حذف'], slideStatus: 'missed', missedReason: 'tab-hidden' },
  ];
  const slds = [
    { id: 'near', tMs: 61000, reason: 'periodic' },
    { id: 'far', tMs: 90000, reason: 'important', segmentIds: ['a'] },
  ];
  const out = flaggedWithContext(segs, slds);
  assert.equal(out[0].slideIndex, 1);
  assert.equal(out[0].slideLinked, true);
  assert.equal(out[1].slideIndex, -1);
  assert.equal(out[1].missed, true);
  const md = buildMarkdown(session, segs, slds);
  assert.match(md, /!\[Slide 2 — 01:30\]\(slides\/0002\.jpg\)/);
  assert.match(md, /اسلاید این لحظه گرفته نشد \(tab-hidden\)/);
});

test('source_url: query/fragment token stripped; junk omitted', () => {
  assert.equal(sanitizeSourceUrl('https://class.example.edu/room?token=SECRET#x'),
    'https://class.example.edu/room');
  assert.equal(sanitizeSourceUrl('not a url'), null);
  assert.equal(sanitizeSourceUrl('chrome://extensions'), null);
  assert.equal(sanitizeSourceUrl(undefined), null);
  const md = buildMarkdown({ ...session, sourceUrl: 'https://x.edu/a?token=SECRET' }, segments, slides);
  assert.match(md, /source_url: "https:\/\/x\.edu\/a"/);
  assert.doesNotMatch(md, /SECRET/);
  const parsed = JSON.parse(buildJson({ ...session, sourceUrl: 'https://x.edu/a?token=SECRET' }, segments, slides));
  assert.equal(parsed.session.sourceUrl, 'https://x.edu/a');
});

test('old sessions: missing reason/sourceUrl/ids default safely', () => {
  const md = buildMarkdown({ startedAt: Date.UTC(2026, 0, 1), title: 'قدیمی' }, segments, slides);
  assert.match(md, /\| periodic \|/);
  assert.doesNotMatch(md, /source_url/);
  const parsed = JSON.parse(buildJson({ startedAt: Date.UTC(2026, 0, 1) }, segments, slides));
  assert.equal(parsed.slides[0].reason, 'periodic');
  assert.deepEqual(parsed.slides[0].segmentIds, []);
  assert.equal(parsed.session.sourceUrl, null);
});

test('buildJson / copy-for-Muse shapes', () => {
  const parsed = JSON.parse(buildJson(session, segments, slides));
  assert.equal(parsed.format, 'darsnegar-study-pack');
  assert.equal(parsed.format_version, 1);
  assert.equal(parsed.segments.length, 3);
  assert.equal(parsed.slides[1].file, 'slides/0002.jpg');
  assert.equal(parsed.session.model, 'fa');
  const copy = buildCopyForClaude(session, segments, slides);
  assert.match(copy, /^نکات مهم و احتمالاً امتحانی/);
  assert.match(copy, /این در امتحان میاد/);
  assert.ok(copy.length > buildMarkdown(session, segments, slides).length);
});

test('nearestSlideIndex', () => {
  assert.equal(nearestSlideIndex(slides, 60000), 1);
  assert.equal(nearestSlideIndex(slides, 0), 0);
  assert.equal(nearestSlideIndex([], 0), -1);
});

test('slideFileName: spec numbering', () => {
  assert.equal(slideFileName(0), 'slides/0001.jpg');
  assert.equal(slideFileName(599), 'slides/0600.jpg');
  assert.equal(slideFileName(9999), 'slides/10000.jpg');
});

test('buildZip produces a parseable stored archive', () => {
  const enc = new TextEncoder();
  const zip = buildZip([
    { name: 'study.md', data: enc.encode('# سلام') },
    { name: 'slides/0001.jpg', data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) },
  ]);
  const view = new DataView(zip.buffer);
  assert.equal(view.getUint32(0, true), 0x04034b50);
  assert.equal(view.getUint32(zip.length - 22, true), 0x06054b50);
  assert.equal(view.getUint16(zip.length - 22 + 10, true), 2);
  assert.equal(crc32(enc.encode('123456789')), 0xcbf43926);
});

test('time formatting: h:mm:ss past one hour, never 75:20', () => {
  assert.equal(fmtClock(0), '0:00');
  assert.equal(fmtClock(65000), '1:05');
  assert.equal(fmtClock(3723000), '1:02:03');
  assert.equal(fmtTimestamp(0), '00:00');
  assert.equal(fmtTimestamp(65000), '01:05');
  assert.equal(fmtTimestamp(3599000), '59:59');
  assert.equal(fmtTimestamp(3600000), '1:00:00');
  assert.equal(fmtTimestamp(4520000), '1:15:20');
  assert.equal(fmtTimestamp(3723000), '1:02:03');
  assert.equal(fmtTimestamp(2 * 3600000), '2:00:00');
  assert.equal(fmtTimestamp(NaN), '00:00');
  assert.equal(fmtClock(-5), '0:00');
});

test('golden: fixed session renders byte-for-byte (STUDY-PACK-FORMAT v1)', () => {
  const goldenSession = {
    id: '3f8a1c2e-0000-4000-8000-000000000000',
    title: 'جلسه‌ی فیزیک — حرکت‌شناسی',
    sourceTitle: 'کلاس آنلاین فیزیک',
    sourceUrl: 'https://class.example.edu/room/physics?token=SECRET#frag',
    startedAt: Date.UTC(2026, 11, 29, 7, 30),
    endedAt: Date.UTC(2026, 11, 29, 7, 54, 10),
    model: 'fa',
  };
  const goldenSegments = [
    { id: 's:1', seq: 1, tStart: 8000, tEnd: 15000, text: 'سلام بچه‌ها، صدا میاد؟' },
    { id: 's:2', seq: 2, tStart: 418000, tEnd: 425000, text: 'خب، حالا می‌رسیم به معادله‌ی سرعت ـ زمان.' },
    { id: 's:3', seq: 3, tStart: 435000, tEnd: 442000, text: 'این قسمت حتماً توی امتحان میاد.', flagged: true, keywords: ['امتحان', 'حتماً'], slideId: 'sl2', slideStatus: 'linked' },
    { id: 's:4', seq: 4, tStart: 449000, tEnd: 455000, text: 'پس مثال سه رو حل کنید.' },
    { id: 's:5', seq: 5, tStart: 1148000, tEnd: 1156000, text: 'بخش سقوط آزاد از میان‌ترم حذف شده.', flagged: true, keywords: ['حذف', 'میان‌ترم'], slideStatus: 'missed', missedReason: 'tab-hidden' },
  ];
  const goldenSlides = [
    { id: 'sl1', tMs: 35000, reason: 'periodic' },
    { id: 'sl2', tMs: 432000, reason: 'important', segmentIds: ['s:3'] },
  ];
  const expected = `---
format: darsnegar-study-pack
format_version: 1
title: "جلسه‌ی فیزیک — حرکت‌شناسی"
date: 2026-12-29
started_at: "2026-12-29T07:30:00.000Z"
ended_at: "2026-12-29T07:54:10.000Z"
duration: "24:10"
duration_seconds: 1450
language: fa
transcription: on-device (Telegram TinyASR, Persian pack)
model: "fa"
source_title: "کلاس آنلاین فیزیک"
source_url: "https://class.example.edu/room/physics"
segments: 5
important_moments: 2
slides: 2
session_id: "3f8a1c2e-0000-4000-8000-000000000000"
---

# جلسه‌ی فیزیک — حرکت‌شناسی

24:10 of Persian class transcript · 5 segments · ⭐ 2 important moments · 2 slides

## How to read this file

This is a live transcript of a Persian online class, recorded on the
student's device by DarsNegar (speech-to-text: Telegram TinyASR, Persian).
The transcript is Persian and may contain recognition errors, especially
names, numbers and formulas — infer from context and the slides.

- Timestamps \`[mm:ss]\` (or \`[h:mm:ss]\`) are minutes:seconds from class start.
- ⭐ marks a moment the teacher signalled as important (exam, homework,
  deletion, …). Those moments are collected first, with context.
- \`![Slide N — mm:ss](slides/NNNN.jpg)\` is a screenshot of the class tab
  at that moment. Read the image for formulas, diagrams and slide text
  the transcript cannot carry.
- The Timeline is the complete class in order: speech and slides together.

## ⭐ Important moments

### ⭐ 1. [07:15–07:22] — امتحان، حتماً

> [06:58] خب، حالا می‌رسیم به معادله‌ی سرعت ـ زمان.
> **[07:15] این قسمت حتماً توی امتحان میاد.**
> [07:29] پس مثال سه رو حل کنید.

![Slide 2 — 07:12](slides/0002.jpg)

### ⭐ 2. [19:08–19:16] — حذف، میان‌ترم

> [07:29] پس مثال سه رو حل کنید.
> **[19:08] بخش سقوط آزاد از میان‌ترم حذف شده.**

اسلاید این لحظه گرفته نشد (tab-hidden)

## Timeline

[00:08] سلام بچه‌ها، صدا میاد؟

![Slide 1 — 00:35](slides/0001.jpg)

[06:58] خب، حالا می‌رسیم به معادله‌ی سرعت ـ زمان.

![Slide 2 — 07:12 (important moment)](slides/0002.jpg)

[07:15] ⭐ این قسمت حتماً توی امتحان میاد.
[07:29] پس مثال سه رو حل کنید.
[19:08] ⭐ بخش سقوط آزاد از میان‌ترم حذف شده.

## Slide index

| # | Time | File | Reason | Nearest speech |
|---|------|------|--------|----------------|
| 1 | 00:35 | slides/0001.jpg | periodic | [00:08] |
| 2 | 07:12 | slides/0002.jpg | important | [07:15] ⭐ |

## Suggested prompts

- نکات مهم و احتمالاً امتحانی این کلاس را جدا کن؛ بخش‌های ⭐ را جدی‌تر بگیر و هر نکته را به اسلایدش وصل کن.
- از این کلاس فلش‌کارت بساز (سؤال و جواب کوتاه، فارسی).
- از من از این کلاس کوئیز بگیر؛ سؤال‌ها را یکی‌یکی بپرس و جوابم را تصحیح کن.
- تکلیف، پروژه، تاریخ‌ها و هر چیزی که استاد گفت حذف یا مهم است را فهرست کن.
- یک خلاصه‌ی یک‌صفحه‌ای برای مرور شب امتحان بنویس.
`;
  assert.equal(buildMarkdown(goldenSession, goldenSegments, goldenSlides), expected);
});
