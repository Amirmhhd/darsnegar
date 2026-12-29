// Study-pack export builders. Pure logic (no chrome.*, no DOM): the side
// panel feeds in session/segments/slides loaded from IndexedDB and gets
// back Markdown / JSON / a copy-for-Muse prompt.
//
// Format: docs/STUDY-PACK-FORMAT.md v1 — AI-readable with zero extra
// explanation, deterministic (same data -> byte-identical study.md).

import { fmtTimestamp } from './time.js';

export const FORMAT_VERSION = 1;

export function slideFileName(index) {
  return `slides/${String(index + 1).padStart(4, '0')}.jpg`;
}

function finiteOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

/** Segments in deterministic timeline order: (tStart, seq, input order). */
export function sortSegments(segments) {
  return (segments ?? [])
    .map((segment, i) => ({ segment, i }))
    .sort(
      (a, b) =>
        finiteOr(a.segment.tStart, 0) - finiteOr(b.segment.tStart, 0) ||
        finiteOr(a.segment.seq, a.i) - finiteOr(b.segment.seq, b.i) ||
        a.i - b.i,
    )
    .map(({ segment }) => segment);
}

/** Slides in capture-time order (stable); numbering follows this order. */
export function sortSlides(slides) {
  return (slides ?? [])
    .map((slide, i) => ({ slide, i }))
    .sort((a, b) => finiteOr(a.slide.tMs, 0) - finiteOr(b.slide.tMs, 0) || a.i - b.i)
    .map(({ slide }) => slide);
}

/** Index of the slide nearest in time to tMs, or -1 when there are none. */
export function nearestSlideIndex(slides, tMs) {
  if (!Number.isFinite(tMs)) return -1;
  let best = -1;
  let bestDist = Infinity;
  for (let i = 0; i < slides.length; i++) {
    if (!Number.isFinite(slides[i].tMs)) continue;
    const d = Math.abs(slides[i].tMs - tMs);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

function slideLinkedToSegment(slide, segment) {
  if (segment.slideId && slide.id && segment.slideId === slide.id) return true;
  if (!segment.id) return false;
  if (slide.segmentId === segment.id) return true;
  return Array.isArray(slide.segmentIds) && slide.segmentIds.includes(segment.id);
}

/**
 * Flagged segments with ±1 segment of context, in timeline order.
 * Slide choice: the slide captured/linked for this moment first; a moment
 * honestly marked missed gets no slide (never a misleading nearest one);
 * otherwise the nearest slide in time. `slideIndex` refers to the
 * time-sorted slide order (the numbering used everywhere in the pack).
 * @returns {Array<{segment, before, after, slideIndex, slideLinked, missed}>}
 */
export function flaggedWithContext(segments, slides) {
  const segs = sortSegments(segments);
  const sortedSlides = sortSlides(slides);
  const out = [];
  for (let i = 0; i < segs.length; i++) {
    const segment = segs[i];
    if (!segment.flagged) continue;
    const linkedIndex = sortedSlides.findIndex((s) => slideLinkedToSegment(s, segment));
    const missed = linkedIndex < 0 && segment.slideStatus === 'missed';
    out.push({
      segment,
      before: segs[i - 1] ?? null,
      after: segs[i + 1] ?? null,
      slideIndex: linkedIndex >= 0 ? linkedIndex : missed ? -1 : nearestSlideIndex(sortedSlides, segment.tStart),
      slideLinked: linkedIndex >= 0,
      missed,
    });
  }
  return out;
}

/** ISO string for a valid epoch-ms value, else null (never throws). */
function isoOrNull(value) {
  if (!Number.isFinite(value)) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Local calendar date (yyyy-mm-dd) for a valid epoch-ms value, else null. */
function localDateOrNull(value) {
  if (!Number.isFinite(value)) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function sessionTitle(session) {
  const title = typeof session.title === 'string' ? session.title.trim() : '';
  if (title) return title;
  const date = localDateOrNull(session.startedAt);
  return date ? `کلاس ${date}` : 'کلاس';
}

function sourceTitle(session) {
  const raw = session.sourceTitle ?? session.title;
  const title = typeof raw === 'string' ? raw.trim() : '';
  return title || null;
}

/**
 * Origin + path only. Class links often carry join tokens in the query
 * string; those must never leak into a shared study pack. Defensive:
 * applied even if the stored value was already stripped.
 */
export function sanitizeSourceUrl(url) {
  if (typeof url !== 'string' || !url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin + parsed.pathname;
  } catch {
    return null;
  }
}

function durationMs(session, segments) {
  if (Number.isFinite(session.endedAt) && Number.isFinite(session.startedAt)) {
    return Math.max(0, session.endedAt - session.startedAt);
  }
  const last = segments.at(-1);
  return Math.max(0, finiteOr(last?.tEnd, finiteOr(last?.tStart, 0)));
}

function slideReason(slide) {
  return slide.reason === 'important' ? 'important' : 'periodic';
}

/**
 * Escape untrusted text (tab title, raw ASR output) for inline Markdown:
 * collapse whitespace so it cannot break out into headings/structure, and
 * escape HTML + Markdown metacharacters. JSON export keeps text raw.
 */
export function escapeMarkdownInline(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\`*_[\]{}()#|~])/g, '\\$1');
}

function slideEmbed(slide, index, { importantSuffix = false } = {}) {
  const suffix =
    (importantSuffix && slideReason(slide) === 'important' ? ' (important moment)' : '') +
    // DRM/protected players screenshot as black rectangles: say so, so an
    // AI reader never treats the black frame as a real slide.
    (slide.likelyBlack === true ? ' (likely black/protected)' : '');
  return `![Slide ${index + 1} — ${fmtTimestamp(slide.tMs)}${suffix}](${slideFileName(index)})`;
}

const HOW_TO_READ = [
  '## How to read this file',
  '',
  "This is a live transcript of a Persian online class, recorded on the",
  "student's device by DarsNegar (speech-to-text: Telegram TinyASR, Persian).",
  'The transcript is Persian and may contain recognition errors, especially',
  'names, numbers and formulas — infer from context and the slides.',
  '',
  '- Timestamps `[mm:ss]` (or `[h:mm:ss]`) are minutes:seconds from class start.',
  '- ⭐ marks a moment the teacher signalled as important (exam, homework,',
  '  deletion, …). Those moments are collected first, with context.',
  '- `![Slide N — mm:ss](slides/NNNN.jpg)` is a screenshot of the class tab',
  '  at that moment. Read the image for formulas, diagrams and slide text',
  '  the transcript cannot carry.',
  '- The Timeline is the complete class in order: speech and slides together.',
];

const SUGGESTED_PROMPTS = [
  '- نکات مهم و احتمالاً امتحانی این کلاس را جدا کن؛ بخش‌های ⭐ را جدی‌تر بگیر و هر نکته را به اسلایدش وصل کن.',
  '- از این کلاس فلش‌کارت بساز (سؤال و جواب کوتاه، فارسی).',
  '- از من از این کلاس کوئیز بگیر؛ سؤال‌ها را یکی‌یکی بپرس و جوابم را تصحیح کن.',
  '- تکلیف، پروژه، تاریخ‌ها و هر چیزی که استاد گفت حذف یا مهم است را فهرست کن.',
  '- یک خلاصه‌ی یک‌صفحه‌ای برای مرور شب امتحان بنویس.',
];

/**
 * @param {{id?:string, startedAt:number, endedAt?:number, title?:string,
 *          sourceTitle?:string, sourceUrl?:string, model?:string}} session
 * @param {Array<{id?:string, seq?:number, tStart:number, tEnd:number,
 *          text:string, flagged?:boolean, keywords?:string[],
 *          slideId?:string, slideStatus?:string, missedReason?:string}>} segments
 * @param {Array<{id?:string, tMs:number, reason?:string, segmentId?:string,
 *          segmentIds?:string[]}>} slides
 */
export function buildMarkdown(session, segments, slides) {
  const segs = sortSegments(segments);
  const sortedSlides = sortSlides(slides);
  const flagged = flaggedWithContext(segs, sortedSlides);
  const durMs = durationMs(session, segs);
  const duration = fmtTimestamp(durMs);
  const title = sessionTitle(session);
  const date = localDateOrNull(session.startedAt);
  const srcTitle = sourceTitle(session);
  const srcUrl = sanitizeSourceUrl(session.sourceUrl);

  const lines = ['---', 'format: darsnegar-study-pack', `format_version: ${FORMAT_VERSION}`];
  lines.push(`title: ${JSON.stringify(title)}`);
  if (date) lines.push(`date: ${date}`);
  lines.push(`started_at: ${JSON.stringify(isoOrNull(session.startedAt))}`);
  lines.push(`ended_at: ${JSON.stringify(isoOrNull(session.endedAt))}`);
  lines.push(`duration: ${JSON.stringify(duration)}`);
  lines.push(`duration_seconds: ${Math.floor(durMs / 1000)}`);
  lines.push('language: fa');
  lines.push('transcription: on-device (Telegram TinyASR, Persian pack)');
  lines.push(`model: ${JSON.stringify(session.model || 'fa')}`);
  if (srcTitle) lines.push(`source_title: ${JSON.stringify(srcTitle)}`);
  if (srcUrl) lines.push(`source_url: ${JSON.stringify(srcUrl)}`);
  lines.push(`segments: ${segs.length}`);
  lines.push(`important_moments: ${flagged.length}`);
  lines.push(`slides: ${sortedSlides.length}`);
  lines.push(`session_id: ${JSON.stringify(session.id ?? null)}`);
  lines.push('---', '');

  lines.push(`# ${escapeMarkdownInline(title)}`, '');
  lines.push(
    `${duration} of Persian class transcript · ${segs.length} segments · ` +
      `⭐ ${flagged.length} important moments · ${sortedSlides.length} slides`,
    '',
  );
  lines.push(...HOW_TO_READ, '');

  lines.push('## ⭐ Important moments', '');
  if (flagged.length === 0) lines.push('_No important moments were flagged._', '');
  flagged.forEach((f, n) => {
    const seg = f.segment;
    const kw = seg.keywords?.length
      ? ` — ${seg.keywords.map(escapeMarkdownInline).join('، ')}`
      : '';
    lines.push(`### ⭐ ${n + 1}. [${fmtTimestamp(seg.tStart)}–${fmtTimestamp(seg.tEnd)}]${kw}`, '');
    if (f.before) {
      lines.push(`> [${fmtTimestamp(f.before.tStart)}] ${escapeMarkdownInline(f.before.text)}`);
    }
    lines.push(`> **[${fmtTimestamp(seg.tStart)}] ${escapeMarkdownInline(seg.text)}**`);
    if (f.after) {
      lines.push(`> [${fmtTimestamp(f.after.tStart)}] ${escapeMarkdownInline(f.after.text)}`);
    }
    lines.push('');
    if (f.slideIndex >= 0) {
      lines.push(slideEmbed(sortedSlides[f.slideIndex], f.slideIndex), '');
    } else if (f.missed) {
      const reason = String(seg.missedReason ?? 'missed').replace(/[^a-z0-9-]/gi, '');
      lines.push(`اسلاید این لحظه گرفته نشد (${reason || 'missed'})`, '');
    }
  });

  lines.push('## Timeline', '');
  if (segs.length === 0 && sortedSlides.length === 0) {
    lines.push('_No speech was transcribed._', '');
  } else {
    // Merge by time; on an exact tie the slide comes before the segment
    // (the slide was on screen while the words were spoken).
    const timeline = [];
    let si = 0;
    const pushSlide = (index) =>
      timeline.push('', slideEmbed(sortedSlides[index], index, { importantSuffix: true }), '');
    for (const seg of segs) {
      while (si < sortedSlides.length && finiteOr(sortedSlides[si].tMs, 0) <= finiteOr(seg.tStart, 0)) {
        pushSlide(si);
        si++;
      }
      timeline.push(`[${fmtTimestamp(seg.tStart)}] ${seg.flagged ? '⭐ ' : ''}${escapeMarkdownInline(seg.text)}`);
    }
    while (si < sortedSlides.length) {
      pushSlide(si);
      si++;
    }
    // Collapse blank runs at the edges / between adjacent slides.
    for (const line of timeline) {
      if (line === '' && (lines.at(-1) === '' || lines.at(-1) === '## Timeline')) continue;
      lines.push(line);
    }
    if (lines.at(-1) !== '') lines.push('');
  }

  lines.push('## Slide index', '');
  if (sortedSlides.length === 0) {
    lines.push('_No slides were captured._', '');
  } else {
    lines.push('| # | Time | File | Reason | Nearest speech |');
    lines.push('|---|------|------|--------|----------------|');
    sortedSlides.forEach((slide, i) => {
      let nearest = null;
      let bestDist = Infinity;
      for (const seg of segs) {
        const d = Math.abs(finiteOr(seg.tStart, 0) - finiteOr(slide.tMs, 0));
        if (d < bestDist) {
          bestDist = d;
          nearest = seg;
        }
      }
      const nearestText = nearest
        ? `[${fmtTimestamp(nearest.tStart)}]${nearest.flagged ? ' ⭐' : ''}`
        : '—';
      const reason = slideReason(slide) + (slide.likelyBlack === true ? ' (likely black/protected)' : '');
      lines.push(
        `| ${i + 1} | ${fmtTimestamp(slide.tMs)} | ${slideFileName(i)} | ${reason} | ${nearestText} |`,
      );
    });
    lines.push('');
  }

  lines.push('## Suggested prompts', '', ...SUGGESTED_PROMPTS, '');
  return lines.join('\n');
}

export function buildJson(session, segments, slides) {
  const segs = sortSegments(segments);
  const sortedSlides = sortSlides(slides);
  const durMs = durationMs(session, segs);
  return JSON.stringify(
    {
      format: 'darsnegar-study-pack',
      format_version: FORMAT_VERSION,
      session: {
        id: session.id ?? null,
        title: sessionTitle(session),
        startedAt: isoOrNull(session.startedAt),
        endedAt: isoOrNull(session.endedAt),
        durationSeconds: Math.floor(durMs / 1000),
        language: 'fa',
        model: session.model ?? 'fa',
        sourceTitle: sourceTitle(session),
        sourceUrl: sanitizeSourceUrl(session.sourceUrl),
      },
      segments: segs.map((s) => ({
        id: s.id ?? null,
        seq: Number.isFinite(s.seq) ? s.seq : null,
        tStart: s.tStart,
        tEnd: s.tEnd,
        text: s.text,
        flagged: !!s.flagged,
        keywords: s.keywords ?? [],
        slideId: s.slideId ?? null,
        slideStatus: s.slideStatus ?? null,
        missedReason: s.missedReason ?? null,
      })),
      slides: sortedSlides.map((s, i) => ({
        id: s.id ?? null,
        tMs: s.tMs,
        file: slideFileName(i),
        reason: slideReason(s),
        segmentId: s.segmentId ?? null,
        segmentIds: Array.isArray(s.segmentIds) ? s.segmentIds : [],
        keywords: Array.isArray(s.keywords) ? s.keywords : [],
        sources: Array.isArray(s.sources) ? s.sources : [],
        likelyBlack: s.likelyBlack === true,
        hash: s.hash ?? null,
        meanLuminance: Number.isFinite(s.meanLuminance) ? Math.round(s.meanLuminance) : null,
      })),
    },
    null,
    2,
  );
}

/**
 * Amir's ask + the pack. The How-to-read block travels inside study.md,
 * so the paste prompt itself stays one line.
 */
export function buildCopyForClaude(session, segments, slides) {
  return `${SUGGESTED_PROMPTS[0].slice(2)}\n\n${buildMarkdown(session, segments, slides)}`;
}
