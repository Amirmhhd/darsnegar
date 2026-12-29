// Muse bridge state serializer. Pure logic, no chrome.*, no DOM.
//
// Iteration 2: the extension injects a bridge element into the class page
// so Muse in the browser (which cannot see the extension itself) can read
// the live transcript/flags from the page DOM or a screenshot. This module
// turns a session snapshot into the three things that element carries:
//   attrs — small data-* map for quick machine reads
//   text  — human/AI-readable block (status, ⭐ flagged, transcript tail,
//           live partial), Persian preserved
//   json  — capped machine-readable object (same content, structured)
//
// Safety contract for the consumer: `text` is PLAIN TEXT. Render it with
// textContent only, never innerHTML; embed `json` via stringifyBridgeJson()
// (escapes `<` as \u003c). Everything here fails CLOSED: unknown mode,
// garbage toggles, token-shaped ids/keywords, link-like speech (scheme,
// protocol-relative, bare-domain, token= assignments), line-forgery
// newlines and invisible/bidi format chars are withheld or scrubbed, and
// sourceUrl / tab title are never read from the input, so class join
// tokens cannot leak into the page even if the caller passes them.
// Throwing getters / Proxies in the input never crash the serializer —
// bridge failure must never affect recording.
//
// Settings mode vocabulary (docs/MUSE-BRIDGE.md): 'off' | 'hidden' |
// 'pill' | 'overlay', plus legacy aliases visible/visual->overlay,
// visual-mini->pill, hidden-dom->hidden. An absent mode defaults to
// 'hidden' (serializer-only default; the panel/SW default is off), but a
// present-but-unknown mode value fails closed to 'off'. Show toggles:
// absent = show, only literal `true` shows.

import { fmtTimestamp } from './time.js';

export const BRIDGE_DEFAULTS = Object.freeze({
  maxTranscriptSegments: 12, // spec cap: recent tail only
  maxTranscriptChars: 3000,
  maxFlagged: 10, // spec cap: most recent ⭐ moments
  maxFlaggedChars: 2500,
  maxSegmentChars: 240, // per transcript line (spec: each text ≤ 500)
  maxFlaggedSegmentChars: 280, // per ⭐ quote (slightly more room)
  maxPartialChars: 500,
  maxKeywordChars: 64,
  maxKeywords: 8,
  maxTextBytes: 6144, // hard UTF-8 cap on `text` (~4-6k payload)
  maxJsonBytes: 16384, // hard UTF-8 cap on JSON.stringify(json)
  minUpdateIntervalMs: 500, // shouldUpdate throttle: at most ~2/s
  minFlagIntervalMs: 250, // floor even for new-flag immediate pushes
});

// A class session longer than this is corrupt data, not a class. Clamping
// keeps timestamps plain H:MM:SS (never exponential notation).
const MAX_SESSION_MS = 48 * 60 * 60 * 1000;
const MAX_SLIDES = 100_000;
const MAX_WALL_MS = 4_102_444_800_000; // 2100-01-01

const STATUSES = new Set([
  'idle', 'preparing', 'ready', 'starting', 'recording',
  'stopping', 'stopped', 'error',
]);
const MODE_ALIASES = new Map([
  ['off', 'off'],
  ['hidden', 'hidden'],
  ['hidden-dom', 'hidden'],
  ['pill', 'pill'],
  ['visual-mini', 'pill'],
  ['overlay', 'overlay'],
  ['visible', 'overlay'],
  ['visual', 'overlay'],
]);
const SIZES = new Set(['s', 'm', 'l']);
const POSITIONS = new Set([
  'bottom-start', 'bottom-end', 'top-start', 'top-end',
]);
const FONT_SIZES = new Set([13, 15, 17]);

const TRUNCATED = '… [truncated]';

// ---------------------------------------------------------------- helpers

/** Property access that never throws (throwing getters, revoked Proxies). */
function get(obj, key) {
  try {
    return obj === null || obj === undefined ? undefined : obj[key];
  } catch {
    return undefined;
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object';
}

function safeArray(value) {
  try {
    return Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Array -> plain array of items, skipping slots whose getter throws. */
function safeItems(value) {
  const arr = safeArray(value);
  if (!arr) return null;
  const out = [];
  let length = 0;
  try {
    length = Math.min(arr.length >>> 0, 100_000);
  } catch {
    return out;
  }
  for (let i = 0; i < length; i++) {
    try {
      out.push(arr[i]);
    } catch {
      // skip hostile slot
    }
  }
  return out;
}

function finiteOr(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function clampMs(value) {
  return Math.min(MAX_SESSION_MS, Math.max(0, finiteOr(value, 0)));
}

function clamp01(value, fallback) {
  return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : fallback;
}

/** Cap overrides: garbage -> default, numbers clamped to spec ceilings. */
function normalizeCaps(options) {
  const caps = { ...BRIDGE_DEFAULTS };
  if (!isObject(options)) return caps;
  const ranges = {
    maxTranscriptSegments: [0, BRIDGE_DEFAULTS.maxTranscriptSegments],
    maxTranscriptChars: [0, 6000],
    maxFlagged: [0, BRIDGE_DEFAULTS.maxFlagged],
    maxFlaggedChars: [0, 5000],
    maxSegmentChars: [0, 500],
    maxFlaggedSegmentChars: [0, 500],
    maxPartialChars: [0, 500],
    maxKeywordChars: [0, 256],
    maxKeywords: [0, 16],
    maxTextBytes: [0, BRIDGE_DEFAULTS.maxTextBytes],
    // Below ~1KB the fixed JSON structure itself cannot fit; treat
    // smaller/garbage values as the minimum viable payload.
    maxJsonBytes: [1024, BRIDGE_DEFAULTS.maxJsonBytes],
    minUpdateIntervalMs: [250, 60_000],
    minFlagIntervalMs: [250, 60_000],
  };
  for (const [key, [lo, hi]] of Object.entries(ranges)) {
    const value = get(options, key);
    if (Number.isFinite(value)) {
      caps[key] = Math.min(hi, Math.max(lo, Math.floor(value)));
    }
  }
  return caps;
}

// Link scrubbing. Teachers paste join links without a scheme and ASR may
// drop it, so bare domains with a path/query, protocol-relative URLs,
// www. hosts, IPs/localhost with paths, JWTs and token=/pwd= assignments
// are all link-shaped. A bare domain with no path/query carries no token
// and is left alone so normal speech/numbers are not mangled.
const SCHEME_LINK = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const DANGEROUS_SCHEME = /\b(?:javascript|vbscript|data|file|mailto):\S+/gi;
const PROTOCOL_RELATIVE = /(^|[\s([{"'])(\/\/\S+)/g;
const WWW_LINK = /\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/?#]\S*)?/gi;
const BARE_DOMAIN_LINK =
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}(?::\d+)?(?:[/?#]\S*)/gi;
const IP_LINK = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:[/?#]\S*)/g;
const LOCALHOST_LINK = /\blocalhost(?::\d+)?(?:[/?#]\S*)/gi;
const JWT_LINK = /\beyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]+/gi;
const TOKEN_ASSIGNMENT =
  /\b(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|passwd|password|pwd|secret|credential|api[_-]?key|auth|join[_-]?code|session[_-]?id)\s*=\s*\S+/gi;

// Invisible / bidi format chars usable to spoof or reorder text an AI
// reads from the DOM. ZWNJ (U+200C) and ZWJ (U+200D) are KEPT — Persian
// orthography and emoji sequences need them.
const INVISIBLE_FORMAT =
  /[\u00AD\u034F\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB\uFFFE\uFFFF\u{E0000}-\u{E007F}]/gu;

/**
 * Make speech safe to mirror into the page DOM: newlines collapse (no
 * forged ⭐/header lines), controls and invisible/bidi format chars are
 * stripped, link-shaped tokens are scrubbed to [link], and `</script`
 * is neutralized so JSON.stringify output cannot break out of the
 * #darsnegar-bridge-data script block.
 */
export function sanitizeBridgeText(value) {
  if (typeof value !== 'string') return '';
  let out = value
    .replace(/[\r\n\u000B\u000C\u0085\u2028\u2029]+/g, ' ')
    .replace(/[\u0000-\u0008\u000E-\u001F\u007F-\u009F]/g, '')
    .replace(INVISIBLE_FORMAT, '');
  // Cheap presence checks first: most Persian segments contain none of
  // these, and the serializer runs on every partial.
  if (out.includes('://')) out = out.replace(SCHEME_LINK, '[link]');
  if (out.includes(':')) out = out.replace(DANGEROUS_SCHEME, '[link]');
  if (out.includes('//')) out = out.replace(PROTOCOL_RELATIVE, '$1[link]');
  if (out.includes('.')) {
    out = out
      .replace(WWW_LINK, '[link]')
      .replace(BARE_DOMAIN_LINK, '[link]')
      .replace(IP_LINK, '[link]')
      .replace(JWT_LINK, '[link]');
  }
  if (/localhost/i.test(out)) out = out.replace(LOCALHOST_LINK, '[link]');
  if (out.includes('=')) out = out.replace(TOKEN_ASSIGNMENT, '[link]');
  if (out.includes('</')) {
    out = out.replace(/<(\/script)/gi, '<\\$1').replace(/<!--/g, '<\\!--');
  }
  return out.replace(/[ \t]+/g, ' ').trim();
}

/** JSON for embedding in #darsnegar-bridge-data: `<` escaped as \u003c. */
export function stringifyBridgeJson(json) {
  return JSON.stringify(json).replace(/</g, '\\u003c');
}

/** UTF-8 byte length without TextEncoder (pure, everywhere). */
export function utf8ByteLength(str) {
  if (typeof str !== 'string') return 0;
  let bytes = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function stripDanglingJoiners(str) {
  return str.replace(/[\u200C\u200D]+$/u, '');
}

/** Truncate to a UTF-8 byte budget on a code-point boundary. */
function truncateToBytes(str, maxBytes) {
  if (maxBytes <= 0) return '';
  if (utf8ByteLength(str) <= maxBytes) return str;
  const markerBytes = utf8ByteLength(TRUNCATED);
  const budget = maxBytes > markerBytes ? maxBytes - markerBytes : maxBytes;
  let out = '';
  let bytes = 0;
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    const n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + n > budget) break;
    out += ch;
    bytes += n;
  }
  out = stripDanglingJoiners(out);
  return maxBytes > markerBytes ? out + TRUNCATED : out;
}

function truncateChars(str, maxChars) {
  if (maxChars <= 0) return '';
  const chars = [...str];
  if (chars.length <= maxChars) return str;
  if (maxChars === 1) return '…';
  return stripDanglingJoiners(chars.slice(0, maxChars - 1).join('')) + '…';
}

/** FNV-1a 32-bit, hex. Content identity for dedupe, not security. */
function fnv1a(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function normalizeSettings(raw) {
  const s = isObject(raw) ? raw : {};
  const rawMode = get(s, 'mode');
  const toggle = (key) => {
    const value = get(s, key);
    return value === undefined ? true : value === true;
  };
  return {
    // Absent mode = serializer default; present-but-unknown fails closed.
    mode: rawMode === undefined ? 'hidden' : (MODE_ALIASES.get(rawMode) ?? 'off'),
    size: SIZES.has(get(s, 'size')) ? get(s, 'size') : 'm',
    position: POSITIONS.has(get(s, 'position')) ? get(s, 'position') : 'bottom-start',
    opacity: clamp01(get(s, 'opacity'), 0.92),
    fontSize: FONT_SIZES.has(get(s, 'fontSize')) ? get(s, 'fontSize') : 15,
    showPartial: toggle('showPartial'),
    showFlags: toggle('showFlags'),
    showTranscript: toggle('showTranscript'),
  };
}

/**
 * Segment ids are internal (`<session-uuid>:<seq>`). Anything token-shaped
 * (credential words, long ALL_CAPS_UNDERSCORE, `=`/`?`/spaces) is dropped
 * rather than mirrored into the page.
 */
function cleanId(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 64) return undefined;
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(raw)) return undefined;
  if (/token|secret|passwd|password|credential|api[-_]?key|private|auth/i.test(raw)) {
    return undefined;
  }
  if (raw.length >= 16 && /^[A-Z0-9_]+$/.test(raw)) return undefined;
  return raw;
}

/** Segment-like -> clean {id?, tStart, tEnd, text, keywords} or null. */
function cleanSegment(raw, maxChars, caps) {
  if (!isObject(raw)) return null;
  const rawText = get(raw, 'text');
  if (typeof rawText !== 'string') return null;
  // Bound regex work on hostile megabyte strings; segment cap is ≤500.
  const text = truncateChars(sanitizeBridgeText(rawText.slice(0, 4096)), maxChars);
  if (!text) return null;
  const tStart = clampMs(get(raw, 'tStart'));
  const seg = {
    tStart,
    tEnd: Math.max(tStart, clampMs(get(raw, 'tEnd'))),
    text,
  };
  const id = cleanId(get(raw, 'id'));
  if (id) seg.id = id;
  const seq = get(raw, 'seq');
  if (Number.isFinite(seq)) seg.seq = Math.min(1e9, Math.max(-1e9, seq));
  const rawKeywords = safeItems(get(raw, 'keywords'));
  if (rawKeywords) {
    // Slice BEFORE sanitizing: a 200k keyword array must not stall, and
    // one huge keyword truncates instead of shedding its whole segment.
    const kw = [...new Set(
      rawKeywords
        .slice(0, 32)
        .map((k) => (typeof k === 'string'
          ? truncateChars(sanitizeBridgeText(k.slice(0, 512)), caps.maxKeywordChars)
          : ''))
        .filter(Boolean),
    )].slice(0, caps.maxKeywords);
    if (kw.length) seg.keywords = kw;
  }
  const slideStatus = get(raw, 'slideStatus');
  if (slideStatus === 'linked' || slideStatus === 'missed') {
    seg.slideStatus = slideStatus;
  }
  return seg;
}

function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic timeline order independent of input order:
 * (tStart, seq, text, id, tEnd) — total order, so shuffled inputs and
 * equal tStart+seq segments serialize identically.
 */
function sortSegments(list) {
  return [...list].sort((a, b) =>
    a.tStart - b.tStart ||
    finiteOr(a.seq, 0) - finiteOr(b.seq, 0) ||
    compareText(a.text, b.text) ||
    compareText(a.id ?? '', b.id ?? '') ||
    a.tEnd - b.tEnd ||
    compareText((a.keywords ?? []).join(','), (b.keywords ?? []).join(',')));
}

/** Keep the most recent `maxCount` within a char budget, chronological out. */
function tailWithinBudget(sorted, maxCount, maxChars) {
  const kept = [];
  let chars = 0;
  for (let i = sorted.length - 1; i >= 0 && kept.length < maxCount; i--) {
    const len = [...sorted[i].text].length;
    if (maxChars <= 0) break;
    if (kept.length > 0 && chars + len > maxChars) break;
    kept.push(sorted[i]);
    chars += len;
  }
  return { kept: kept.reverse(), omitted: sorted.length - kept.length };
}

/**
 * Flagged dedupe with upgrade: partial-triggered and final flags for the
 * same moment (same id, or same tStart with one text a prefix of the
 * other) merge into ONE ⭐ carrying the fuller text, unioned keywords
 * and the best slide status — never the stale partial, never twice.
 */
function dedupeFlagged(sorted, caps) {
  const out = [];
  const byId = new Map();
  const byTime = new Map();
  for (const seg of sorted) {
    let match = seg.id ? byId.get(seg.id) : undefined;
    if (!match) {
      match = (byTime.get(seg.tStart) ?? []).find((existing) => {
        const [shorter, longer] = existing.text.length <= seg.text.length
          ? [existing.text, seg.text]
          : [seg.text, existing.text];
        return shorter.length >= 4 && longer.startsWith(shorter);
      });
    }
    if (!match) {
      const copy = { ...seg };
      out.push(copy);
      if (copy.id) byId.set(copy.id, copy);
      const sameTime = byTime.get(copy.tStart) ?? [];
      sameTime.push(copy);
      byTime.set(copy.tStart, sameTime);
      continue;
    }
    const fuller = seg.text.length > match.text.length ? seg : match;
    const keywords = [...new Set([...(match.keywords ?? []), ...(seg.keywords ?? [])])]
      .slice(0, caps.maxKeywords);
    match.text = fuller.text;
    match.id = fuller.id ?? match.id;
    match.tEnd = Math.max(match.tEnd, seg.tEnd);
    if (keywords.length) match.keywords = keywords;
    if (match.slideStatus !== 'linked' && seg.slideStatus) {
      match.slideStatus = seg.slideStatus;
    }
    if (match.seq === undefined) match.seq = seg.seq;
    // Both the partial and final ids now resolve to the merged moment.
    if (match.id) byId.set(match.id, match);
    if (seg.id) byId.set(seg.id, match);
  }
  return sortSegments(out);
}

function cleanSlides(raw) {
  let count = 0;
  let last = null;
  const items = safeItems(raw);
  if (items) {
    count = items.length;
    const metas = items.slice(-1000).filter(isObject);
    if (metas.length) {
      last = metas.reduce((a, b) => (clampMs(get(b, 'tMs')) >= clampMs(get(a, 'tMs')) ? b : a));
    }
  } else if (isObject(raw)) {
    count = Math.floor(finiteOr(get(raw, 'count'), 0));
    const rawLast = get(raw, 'last');
    if (isObject(rawLast)) last = rawLast;
  } else if (Number.isFinite(raw)) {
    count = Math.floor(raw);
  }
  const out = { count: Math.min(MAX_SLIDES, Math.max(0, count)) };
  if (last) {
    out.last = {
      tMs: clampMs(get(last, 'tMs')),
      reason: get(last, 'reason') === 'important' ? 'important' : 'periodic',
    };
    if (get(last, 'likelyBlack')) out.last.likelyBlack = true;
  }
  return out;
}

// ------------------------------------------------------------- serializer

/**
 * @param {object} input session snapshot:
 *   {status, clockMs, startedAtMs?, nowMs?, partial (string|{text,tStart}),
 *    recentFinals[], flagged[], slides (count|array|{count,last}),
 *    stats {lagMs, droppedMs}, settings {...}}
 *   sourceUrl/title in the input are deliberately never read.
 * @param {Partial<typeof BRIDGE_DEFAULTS>} [options] cap overrides
 *   (clamped to spec ceilings; garbage falls back to defaults)
 * @returns {{attrs:object, text:string, json:object, meta:object}}
 */
export function serializeBridgeState(input = {}, options = {}) {
  try {
    return serializeInner(input, options);
  } catch {
    // Last-resort fail-closed payload: bridge trouble never breaks class.
    return serializeInner(
      { status: 'idle', settings: { mode: 'off' } },
      {},
    );
  }
}

function serializeInner(input, options) {
  const caps = normalizeCaps(options);
  const src = isObject(input) ? input : {};
  const settings = normalizeSettings(get(src, 'settings'));
  const rawStatus = get(src, 'status');
  const status = STATUSES.has(rawStatus) ? rawStatus : 'idle';
  const clockMs = clampMs(get(src, 'clockMs'));
  const rawStats = get(src, 'stats');
  const stats = {
    lagMs: Math.round(clampMs(get(rawStats, 'lagMs'))),
    droppedMs: Math.round(clampMs(get(rawStats, 'droppedMs'))),
  };
  const slides = cleanSlides(get(src, 'slides'));
  const off = settings.mode === 'off';

  // Flagged first: they are the reason the bridge exists, so they get
  // budget priority over the transcript tail when caps bite.
  let flagged = [];
  let flaggedTotal = 0;
  let flaggedOmitted = 0;
  if (!off && settings.showFlags) {
    const items = safeItems(get(src, 'flagged'));
    if (items) {
      const cleaned = sortSegments(
        items.map((s) => cleanSegment(s, caps.maxFlaggedSegmentChars, caps)).filter(Boolean),
      );
      const deduped = dedupeFlagged(cleaned, caps);
      flaggedTotal = deduped.length;
      ({ kept: flagged, omitted: flaggedOmitted } =
        tailWithinBudget(deduped, caps.maxFlagged, caps.maxFlaggedChars));
    }
  }

  let transcript = [];
  let transcriptOmitted = 0;
  if (!off && settings.showTranscript) {
    const items = safeItems(get(src, 'recentFinals'));
    if (items) {
      const cleaned = sortSegments(
        items.map((s) => cleanSegment(s, caps.maxSegmentChars, caps)).filter(Boolean),
      );
      ({ kept: transcript, omitted: transcriptOmitted } =
        tailWithinBudget(cleaned, caps.maxTranscriptSegments, caps.maxTranscriptChars));
    }
  }

  let partial = null;
  if (!off && settings.showPartial && status === 'recording') {
    const rawPartial = get(src, 'partial');
    const raw = typeof rawPartial === 'string' ? { text: rawPartial } : rawPartial;
    if (isObject(raw)) {
      const rawText = get(raw, 'text');
      const text = typeof rawText === 'string'
        ? truncateChars(sanitizeBridgeText(rawText.slice(0, 4096)), caps.maxPartialChars)
        : '';
      if (text) {
        const rawTStart = get(raw, 'tStart');
        partial = {
          tStart: Number.isFinite(rawTStart) ? clampMs(rawTStart) : clockMs,
          text,
        };
      }
    }
  }

  const json = {
    format: 'darsnegar-bridge',
    version: 1,
    status,
    clockMs,
    clock: fmtTimestamp(clockMs),
    settings,
    stats,
    slides,
    flaggedTotal,
    flaggedOmitted,
    flagged: flagged.map(publicSegment),
    transcriptOmitted,
    transcript: transcript.map(publicSegment),
    partial,
  };
  enforceJsonCap(json, caps.maxJsonBytes);

  const text = buildText({
    status, clockMs, settings, stats, slides,
    flagged: json.flagged, flaggedTotal, flaggedOmitted: json.flaggedOmitted,
    transcript: json.transcript, transcriptOmitted: json.transcriptOmitted,
    partial: json.partial, off,
  }, caps.maxTextBytes);

  const attrs = {
    'data-darsnegar': 'bridge',
    'data-darsnegar-status': status,
    'data-darsnegar-mode': settings.mode,
    'data-darsnegar-size': settings.size,
    'data-darsnegar-position': settings.position,
    'data-darsnegar-clock': fmtTimestamp(clockMs),
    'data-darsnegar-flagged': String(flaggedTotal),
    'data-darsnegar-slides': String(slides.count),
    'data-darsnegar-lag-ms': String(stats.lagMs),
    'data-darsnegar-dropped-ms': String(stats.droppedMs),
  };

  // Hash over content only — clock ticking and lag jitter must not defeat
  // dedupe (lag bucketed to 500ms; exact values still in attrs/json).
  const hash = fnv1a(JSON.stringify({
    status, settings, slides,
    lagBucket: Math.round(stats.lagMs / 500),
    droppedMs: stats.droppedMs,
    flagged: json.flagged, transcript: json.transcript, partial: json.partial,
  }));

  const rawNow = get(src, 'nowMs');
  return {
    attrs,
    text,
    json,
    meta: {
      hash,
      status,
      flaggedCount: flaggedTotal,
      flagIds: json.flagged.map((s) => s.id ?? `${s.tStart}|${s.text}`),
      updatedAtMs: Number.isFinite(rawNow)
        ? Math.min(MAX_WALL_MS, Math.max(0, rawNow))
        : clockMs,
    },
  };
}

function publicSegment(seg) {
  const out = { tStart: seg.tStart, tEnd: seg.tEnd, at: fmtTimestamp(seg.tStart), text: seg.text };
  if (seg.id) out.id = seg.id;
  if (seg.keywords) out.keywords = seg.keywords;
  if (seg.slideStatus) out.slideStatus = seg.slideStatus;
  return out;
}

/** Drop oldest transcript, then oldest flagged, until JSON fits. */
function enforceJsonCap(json, maxBytes) {
  const size = () => utf8ByteLength(JSON.stringify(json));
  while (size() > maxBytes && json.transcript.length > 0) {
    json.transcript.shift();
    json.transcriptOmitted += 1;
  }
  while (size() > maxBytes && json.flagged.length > 0) {
    json.flagged.shift();
    json.flaggedOmitted += 1;
  }
  if (size() > maxBytes && json.partial) {
    json.partial = { ...json.partial, text: truncateToBytes(json.partial.text, 256) };
  }
  if (size() > maxBytes) json.partial = null;
}

function buildText(state, maxBytes) {
  const {
    status, clockMs, settings, stats, slides, off,
  } = state;
  const header =
    `DarsNegar bridge · status=${status} · clock=[${fmtTimestamp(clockMs)}]` +
    ` · ⭐=${state.flaggedTotal} · slides=${slides.count}` +
    ` · lag=${stats.lagMs}ms · dropped=${stats.droppedMs}ms`;
  if (off) return truncateToBytes(`${header}\n(bridge off — transcript withheld)`, maxBytes);

  const flaggedLines = state.flagged.map((seg) => {
    const kw = seg.keywords?.length ? ` (${seg.keywords.join('، ')})` : '';
    const slide = seg.slideStatus === 'missed' ? ' [slide missed]' : '';
    return `⭐ [${seg.at}] ${seg.text}${kw}${slide}`;
  });
  const transcriptLines = state.transcript.map(
    (seg) => `[${seg.at}] ${seg.text}`,
  );
  const partialLine = state.partial
    ? `🎙 [${fmtTimestamp(state.partial.tStart)}] ${state.partial.text}`
    : null;

  // Assemble with priority: header > flagged > partial > transcript.
  // Shed oldest transcript lines first, then oldest flagged lines.
  const assemble = () => {
    const parts = [header];
    if (settings.showFlags) {
      parts.push('', `⭐ Important moments (${state.flaggedTotal}):`);
      if (state.flaggedOmitted > 0) {
        parts.push(`… ${state.flaggedOmitted} earlier flagged moment(s) omitted`);
      }
      parts.push(...(flaggedLines.length ? flaggedLines : ['(none yet)']));
    }
    if (settings.showTranscript) {
      parts.push('', 'Transcript (recent):');
      if (state.transcriptOmitted > 0) {
        parts.push(`… ${state.transcriptOmitted} earlier segment(s) omitted`);
      }
      parts.push(...(transcriptLines.length ? transcriptLines : ['(no speech yet)']));
    }
    if (partialLine) parts.push('', 'Live:', partialLine);
    return parts.join('\n');
  };

  let text = assemble();
  while (utf8ByteLength(text) > maxBytes && transcriptLines.length > 0) {
    transcriptLines.shift();
    state.transcriptOmitted += 1;
    text = assemble();
  }
  while (utf8ByteLength(text) > maxBytes && flaggedLines.length > 0) {
    flaggedLines.shift();
    state.flaggedOmitted += 1;
    text = assemble();
  }
  return truncateToBytes(text, maxBytes);
}

// -------------------------------------------------------- throttle/dedupe

function metaOf(result) {
  if (!isObject(result)) return null;
  const meta = get(result, 'meta');
  return isObject(meta) ? meta : result;
}

function flagIdSet(meta) {
  const ids = safeItems(get(meta, 'flagIds'));
  return new Set(ids ?? []);
}

/**
 * Should the bridge element be re-rendered?
 * - No previous render: always. Identical content hash: never (clock
 *   ticking alone is not a change).
 * - Status change: immediately (Stop removal is a privacy gate).
 * - A NEW flag: immediately subject to a 250ms floor — a flag-per-partial
 *   storm must not become unbounded DOM writes.
 * - Otherwise at most once per minIntervalMs (~2/s default).
 * Garbage time/interval values fail safe (wait), never spam.
 * prev/next are serializeBridgeState() results (or their .meta).
 */
export function shouldUpdate(prev, next, nowMs, options = {}) {
  try {
    if (!next) return false;
    if (!prev) return true;
    const p = metaOf(prev);
    const n = metaOf(next);
    if (!p || !n) return false;
    const pHash = get(p, 'hash');
    const nHash = get(n, 'hash');
    if (!pHash || !nHash) return false;
    if (pHash === nHash) return false;
    if (get(p, 'status') !== get(n, 'status')) return true;

    const last = get(p, 'updatedAtMs');
    if (!Number.isFinite(last) || !Number.isFinite(nowMs)) return false;
    const elapsed = nowMs - last;
    if (elapsed < 0) return false;

    const prevFlags = flagIdSet(p);
    const nextFlags = flagIdSet(n);
    const hasNewFlag =
      [...nextFlags].some((id) => !prevFlags.has(id)) ||
      finiteOr(get(n, 'flaggedCount'), 0) > finiteOr(get(p, 'flaggedCount'), 0);

    const caps = normalizeCaps(options);
    const rawInterval = isObject(options) ? get(options, 'minIntervalMs') : undefined;
    const minInterval = Number.isFinite(rawInterval)
      ? Math.min(60_000, Math.max(BRIDGE_DEFAULTS.minFlagIntervalMs, rawInterval))
      : caps.minUpdateIntervalMs;
    if (hasNewFlag) return elapsed >= caps.minFlagIntervalMs;
    return elapsed >= minInterval;
  } catch {
    return false;
  }
}
