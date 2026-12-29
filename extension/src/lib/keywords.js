// Keyword flagging for Persian transcript segments. Pure logic, no chrome.*
// APIs, so it is unit-testable under node:test.

export const DEFAULT_KEYWORDS = [
  'امتحان',
  'آزمون',
  'مهم',
  'حتماً',
  'سؤال',
  'نمره',
  'حذف',
  'تکلیف',
  'پروژه',
  'میان‌ترم',
  'پایان‌ترم',
];

// Arabic-script variants teachers/ASR may produce -> canonical Persian forms.
const CHAR_MAP = new Map([
  ['ي', 'ی'], // Arabic yeh -> Persian yeh
  ['ى', 'ی'], // alef maksura -> yeh
  ['ك', 'ک'], // Arabic kaf -> Persian kaf
  ['ة', 'ه'], // teh marbuta -> heh
  ['ؤ', 'و'], // waw with hamza -> waw
  ['إ', 'ا'],
  ['أ', 'ا'],
  ['آ', 'ا'], // alef madda -> alef (so آزمون == ازمون)
  ['ۀ', 'ه'],
  ['ئ', 'ی'],
]);

// Diacritics (harakat), superscript alef, tatweel/kashida.
const STRIP_RE = /[\u064B-\u065F\u0670\u0640]/g;
// ZWNJ, ZWJ, NBSP and other unicode spaces -> plain space.
const SPACE_RE = /[\u200C\u200D\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * Normalize Persian/Arabic text for keyword matching:
 * unifies Arabic/Persian letter variants, strips diacritics and tatweel,
 * turns ZWNJ into a space, lowercases Latin, collapses whitespace.
 */
export function normalizeFa(text) {
  if (!text) return '';
  let out = '';
  for (const ch of String(text)) out += CHAR_MAP.get(ch) ?? ch;
  return out
    .replace(STRIP_RE, '')
    .replace(SPACE_RE, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

// Squashed form removes spaces entirely so میانترم matches میان‌ترم and
// vice versa.
function squash(normalized) {
  return normalized.replace(/[^\p{L}\p{N}]/gu, '');
}

// Persian suffixes/clitics that may follow a keyword inside one token (or as
// the next ZWNJ-separated token, which normalization turns into a space):
// امتحانی، امتحان‌ها، نمره‌اش، حذفیات، پروژه‌تون، مهم‌ترین، مهمه…
// Anything else after the keyword means a different word: مهمات (munitions)
// must not flag مهم. ات is allowed only for longer keywords (امتحانات yes,
// مهمات no) — short stems + ات too often shift meaning.
const SUFFIXES = new Set([
  'هایی', 'های', 'ها', 'یات', 'تون', 'تان', 'شان', 'مون', 'شون', 'مان',
  'اش', 'ای', 'یی', 'ترین', 'تر', 'ام', 'یم', 'ید', 'ند', 'ی', 'ش', 'م', 'ت', 'ه',
]);
const LATIN_SUFFIXES = new Set(['s', 'es', 'ed', 'ing']);

function suffixAllowed(remainder, squashedKeyword) {
  if (remainder === '') return true;
  if (SUFFIXES.has(remainder)) return true;
  if (remainder === 'ات') return squashedKeyword.length >= 5;
  if (/^[a-z]+$/.test(squashedKeyword) && LATIN_SUFFIXES.has(remainder)) return true;
  return false;
}

const TOKEN_RE = /[^\p{L}\p{N}]+/u;

function tokenize(normalized) {
  return normalized.split(TOKEN_RE).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Tiered teacher-phrase detection.
//
// Single keywords miss sneaky hints with no strong keyword, e.g. Amir's
// «این رو نمیگم دیگه واضح ولی داشته باشید برای سوالات دیگه» and
// «این ترم قبل هم اومده بود پرسیده بودم». Phrase patterns are groups of
// colloquial variant sets that must co-occur within a small token window
// (any order — Persian word order + ASR partials vary). Tiers:
//   1 = exam-direct        (تو امتحان میاد، سوال میاد، ترم قبل اومده)
//   2 = strong hint/action (حتماً بخونین، شاید بیاد، داشته باشید برای سوال،
//                           یادداشت کنین، تکلیف+تحویل)
//   3 = attention/weak     (دقت کنین، حواستون باشه، ترم قبل alone)
// Tier 1-2 flag (matchKeywords + analyzeSegment.flagged). Tier 3 is
// reported by analyzeSegment only (attention:true) — attention markers
// alone are too frequent to screenshot, but combined with anything else
// the tier-2 patterns already catch the moment. See docs/PHRASES.md.
// ---------------------------------------------------------------------------

const KEYWORD_TIERS = new Map(
  [
    ['امتحان', 1], ['آزمون', 1], ['میان‌ترم', 1], ['پایان‌ترم', 1],
    ['نمره', 1], ['حذف', 1],
    ['مهم', 2], ['حتماً', 2], ['سؤال', 2], ['تکلیف', 2], ['پروژه', 2],
  ].map(([kw, tier]) => [squash(normalizeFa(kw)), tier]),
);

const COME = ['میاد', 'می‌آد', 'میاید', 'می‌آید', 'بیاد', 'بیاید', 'خواهد آمد', 'خواهد اومد'];
const NOT_COME = ['نمیاد', 'نمی‌آد', 'نمیاید', 'نمی‌آید', 'نخواهد آمد', 'نخواهد اومد'];
const EXAM = ['امتحان', 'آزمون', 'میان‌ترم', 'پایان‌ترم', 'کوییز'];
const QUESTION = ['سوال', 'سوالات', 'سؤال', 'سؤالات', 'پرسش'];
const PAST_TIME = ['ترم قبل', 'سال قبل', 'دفعه قبل', 'پارسال', 'ترم گذشته', 'سال گذشته'];
const KEEP = ['داشته باشید', 'داشته باشین', 'داشته باشی', 'نگه دارید', 'نگه دارین'];
const READ_LEARN = [
  'بخونین', 'بخونید', 'بخوانید', 'بخوانین', 'بخون', 'بخوان',
  'یاد بگیرین', 'یاد بگیرید', 'یاد بگیر', 'بلد باشین', 'بلد باشید', 'بلد باشی',
  'مرور کنین', 'مرور کنید', 'ببینین', 'ببینید', 'بدونین', 'بدانید',
];

/** Phrase patterns: {id, label (shown as why-flagged), tier, groups, window}.
 *  Each group is a set of variants; one variant from every group must occur
 *  within `window` tokens of each other. Variants are normalized+squashed,
 *  so ZWNJ/space/joined and Arabic/Persian spellings all match. */
export const PHRASE_PATTERNS = [
  // Tier 1 — exam-direct.
  { id: 'exam-comes', label: 'تو امتحان میاد', tier: 1, window: 6, groups: [EXAM, COME] },
  { id: 'question-comes', label: 'سوال میاد', tier: 1, window: 5, groups: [QUESTION, COME] },
  { id: 'exam-not-comes', label: 'تو امتحان نمیاد', tier: 1, window: 6, groups: [[...EXAM, ...QUESTION], NOT_COME] },
  { id: 'past-exam', label: 'ترم قبل اومده', tier: 1, window: 7, groups: [PAST_TIME, ['اومده', 'آمده', 'اومد', 'آمد', 'پرسیده', 'پرسیدم', ...QUESTION, ...EXAM]] },
  { id: 'question-design', label: 'سوال طرح می‌کنم', tier: 1, window: 4, groups: [['طرح می‌کنم', 'طرح میکنم', 'طرح خواهم کرد'], [...QUESTION, 'از این', 'ازش']] },
  { id: 'score-share', label: 'بارم', tier: 1, window: 0, groups: [['بارم', 'بارم‌بندی']] },
  { id: 'quiz', label: 'کوییز', tier: 1, window: 0, groups: [['کوییز']] },
  // Tier 2 — strong hints and explicit actions.
  { id: 'asked-before', label: 'پرسیده بودم', tier: 2, window: 0, groups: [['پرسیده بودم', 'پرسیده بود', 'قبلاً پرسیدم', 'قبلا پرسیدم']] },
  { id: 'must-read', label: 'حتماً بخونین', tier: 2, window: 6, groups: [['حتماً', 'حتما', 'باید'], READ_LEARN] },
  { id: 'must-know', label: 'بلد باشین', tier: 2, window: 3, groups: [['بلد'], ['باشین', 'باشید', 'باشی', 'باشه']] },
  { id: 'important', label: 'مهمه', tier: 2, window: 2, groups: [['خیلی', 'بسیار', 'واقعاً'], ['مهم']] },
  { id: 'maybe-comes', label: 'شاید بیاد', tier: 2, window: 5, groups: [['شاید', 'احتمالاً', 'احتمالا', 'ممکنه', 'ممکن است'], [...COME, ...QUESTION, ...EXAM]] },
  { id: 'keep-for-later', label: 'داشته باشید برای سوال', tier: 2, window: 8, groups: [KEEP, [...QUESTION, 'بعد', 'بعداً', 'لازم', 'به درد', ...EXAM]] },
  { id: 'wont-say-clear', label: 'نمی‌گم ولی واضح', tier: 2, window: 8, groups: [['نمیگم', 'نمی‌گم', 'نمی گویم', 'نمی‌گویم'], ['واضح', 'روشن', 'مشخص', ...KEEP, ...QUESTION]] },
  { id: 'write-down', label: 'یادداشت کنین', tier: 2, window: 0, groups: [['یادداشت کنین', 'یادداشت کنید', 'یادداشت کن', 'بنویسین', 'بنویسید', 'بنویس', 'عکس بگیرین', 'عکس بگیرید', 'اسکرین بگیرین', 'اسکرین‌شات بگیرین', 'نت بردارین', 'نت بردارید']] },
  { id: 'assignment-deadline', label: 'تکلیف/پروژه + تحویل', tier: 2, window: 6, groups: [['تکلیف', 'پروژه'], ['تحویل', 'مهلت', 'ددلاین', 'بفرستین', 'بفرستید', 'آپلود', 'اپلود']] },
  { id: 'emphasis', label: 'تأکید می‌کنم', tier: 2, window: 0, groups: [['تأکید می‌کنم', 'تاکید میکنم', 'تأکید دارم']] },
  { id: 'dont-forget', label: 'فراموش نکنین', tier: 2, window: 0, groups: [['فراموش نکنین', 'فراموش نکنید', 'فراموش نکن']] },
  { id: 'memorize', label: 'حفظ کنین', tier: 2, window: 3, groups: [['حفظ', 'حفظی'], ['کنین', 'کنید', 'کن', 'باشین', 'باشید', 'هست', 'است', 'ه']] },
  { id: 'exam-night', label: 'شب امتحان', tier: 2, window: 2, groups: [['شب'], EXAM] },
  { id: 'key-point', label: 'نکته مهم/امتحانی', tier: 2, window: 3, groups: [['نکته'], ['مهم', 'امتحانی', ...QUESTION, ...EXAM]] },
  { id: 'trap', label: 'دام سوال', tier: 2, window: 4, groups: [['دام', 'تله', 'گول'], [...QUESTION, ...EXAM, 'نخورین', 'نخورید']] },
  // Tier 3 — attention / weak hints (analyzeSegment only, no flag alone).
  { id: 'attention', label: 'دقت کنین', tier: 3, window: 0, groups: [['دقت کنین', 'دقت کنید', 'دقت کن', 'توجه کنین', 'توجه کنید', 'حواستون باشه', 'حواستان باشد', 'حواست باشه', 'گوش بدین', 'گوش بدهید', 'گوش کنین', 'گوش کنید']] },
  { id: 'past-time-alone', label: 'ترم قبل', tier: 3, window: 0, groups: [PAST_TIME] },
  { id: 'keep-alone', label: 'داشته باشید', tier: 3, window: 0, groups: [KEEP] },
  { id: 'wont-say-alone', label: 'نمی‌گم', tier: 3, window: 0, groups: [['نمیگم', 'نمی‌گم', 'نمی گویم']] },
  { id: 'point-alone', label: 'نکته', tier: 3, window: 0, groups: [['نکته']] },
];

function compileVariants(variants) {
  const list = [...new Set(variants.map((v) => squash(normalizeFa(v))).filter(Boolean))];
  const byFirst = new Map();
  for (const v of list) {
    const bucket = byFirst.get(v[0]);
    if (bucket) bucket.push(v);
    else byFirst.set(v[0], [v]);
  }
  return { list, byFirst };
}

const COMPILED_PATTERNS = PHRASE_PATTERNS.map((p) => ({
  ...p,
  compiledGroups: p.groups.map(compileVariants),
}));

// Teacher inviting questions («سوالی دارید؟») is not an exam hint. The سوال
// keyword hit is suppressed in that context (phrase hits still count).
const QUESTION_INVITE_RE = /(?<![\p{L}\p{N}])سوال(?:ی)?\s+(?:دارید|داری|هست|بپرسید|بپرسین|بپرس)(?![\p{L}\p{N}])/u;

function tokenIndex(tokens) {
  const index = new Map();
  tokens.forEach((tok, i) => {
    const list = index.get(tok);
    if (list) list.push(i);
    else index.set(tok, [i]);
  });
  return index;
}

/** All spans where any squashed variant matches starting at a token.
 *  Boundary-aware like keywords: joined tokens allowed (میان ترم), only a
 *  known Persian suffix may follow (مهمه yes, مهمات no). Candidate starts
 *  come from the distinct-token index, so long segments stay cheap. */
function findVariantSpans(tokens, index, compiled) {
  const { byFirst } = compiled.list ? compiled : compileVariants(compiled);
  const spans = [];
  const seenSpan = new Set();
  for (const [token, positions] of index) {
    // A variant can only start at a token sharing its first character
    // (prefix relation either way) — keeps per-partial calls cheap.
    const variants = byFirst.get(token[0]);
    if (!variants) continue;
    const canStart = variants.some(
      (v) => v.startsWith(token) || (token.startsWith(v) && suffixAllowed(token.slice(v.length), v)),
    );
    if (!canStart) continue;
    for (const i of positions) {
      let joined = '';
      for (let j = i; j < Math.min(tokens.length, i + 4); j++) {
        joined += tokens[j];
        for (const v of variants) {
          if (joined.length < v.length || !joined.startsWith(v)) continue;
          if (!suffixAllowed(joined.slice(v.length), v)) continue;
          const key = `${i}:${j}`;
          if (!seenSpan.has(key)) {
            seenSpan.add(key);
            spans.push({ start: i, end: j });
          }
        }
        if (joined.length > 40) break; // variants are short; bound the join
      }
      if (spans.length >= 64) return spans; // plenty for window matching
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

function matchPattern(tokens, index, pattern) {
  const groupSpans = pattern.compiledGroups.map((g) => findVariantSpans(tokens, index, g));
  if (groupSpans.some((s) => s.length === 0)) return null;
  if (groupSpans.length === 1) {
    const s = groupSpans[0][0];
    return { start: s.start, end: s.end };
  }
  // All multi-group patterns have exactly 2 groups; pick the closest pair.
  let best = null;
  for (const a of groupSpans[0]) {
    for (const b of groupSpans[1]) {
      const dist = Math.abs(a.start - b.start);
      if (dist > pattern.window) continue;
      if (!best || dist < best.dist) {
        best = { dist, start: Math.min(a.start, b.start), end: Math.max(a.end, b.end) };
      }
    }
  }
  return best && { start: best.start, end: best.end };
}

function analyzeCore(text, keywords, phrasesEnabled) {
  const normalized = normalizeFa(text);
  const tokens = tokenize(normalized);
  if (tokens.length === 0) return { hits: [], labels: [] };
  const index = tokenIndex(tokens);
  const hits = [];

  const seenKw = new Set();
  for (const kw of keywords ?? []) {
    const squashedKw = squash(normalizeFa(kw));
    if (!squashedKw || seenKw.has(squashedKw)) continue;
    seenKw.add(squashedKw);
    const spans = findVariantSpans(tokens, index, compileVariants([kw]));
    if (spans.length === 0) continue;
    hits.push({
      label: kw,
      tier: KEYWORD_TIERS.get(squashedKw) ?? 2, // user-chosen word = strong
      kind: 'keyword',
      start: spans[0].start,
      end: spans[0].end,
      matched: tokens.slice(spans[0].start, spans[0].end + 1).join(' '),
    });
  }

  if (phrasesEnabled) {
    for (const pattern of COMPILED_PATTERNS) {
      const span = matchPattern(tokens, index, pattern);
      if (!span) continue;
      hits.push({
        label: pattern.label,
        tier: pattern.tier,
        kind: 'phrase',
        id: pattern.id,
        start: span.start,
        end: span.end,
        matched: tokens.slice(span.start, span.end + 1).join(' '),
      });
    }
  }

  // «سوالی دارید؟» — suppress the bare سوال keyword hit (not phrase hits).
  if (QUESTION_INVITE_RE.test(` ${normalized} `)) {
    for (let i = hits.length - 1; i >= 0; i--) {
      if (hits[i].kind === 'keyword' && squash(normalizeFa(hits[i].label)) === 'سوال') {
        hits.splice(i, 1);
      }
    }
  }

  hits.sort((a, b) => a.tier - b.tier || a.start - b.start);

  // Compat label list for matchKeywords/panel/export: tier 1-2 only, and a
  // phrase label is omitted when a keyword hit already covers its span
  // («در امتحان میاد» stays ['امتحان'], not ['امتحان', 'تو امتحان میاد']).
  const keywordHits = hits.filter((h) => h.kind === 'keyword');
  const labels = [];
  for (const hit of hits) {
    if (hit.tier > 2) continue;
    if (
      hit.kind === 'phrase' &&
      keywordHits.some((k) => k.start <= hit.end && hit.start <= k.end)
    ) {
      continue;
    }
    if (!labels.includes(hit.label)) labels.push(hit.label);
  }
  return { hits, labels };
}

/**
 * Full tiered analysis of a segment (final or streaming partial).
 * Returns { flagged, tier, attention, hits, keywords }:
 * - flagged: a tier 1-2 hit exists (screenshot + ⭐ moment).
 * - tier: strongest tier found (1/2/3) or null.
 * - attention: only tier-3 hits (دقت کنین…) — surface softly, no screenshot.
 * - hits: [{label, tier, kind:'keyword'|'phrase', id?, matched}] sorted
 *   strongest first; `matched` is the normalized text that matched, so
 *   panel/export can show why it flagged.
 * - keywords: compat string[] label list, same as matchKeywords().
 * Phrase patterns are ON here unless options.phrases === false; custom
 * keywords merge with the built-in patterns.
 */
export function analyzeSegment(text, keywords = DEFAULT_KEYWORDS, options = {}) {
  const { hits, labels } = analyzeCore(text, keywords, options.phrases !== false);
  const tier = hits.length ? hits[0].tier : null;
  return {
    flagged: tier !== null && tier <= 2,
    tier,
    attention: tier === 3,
    hits: hits.map(({ label, tier: t, kind, id, matched }) => ({
      label, tier: t, kind, ...(id ? { id } : {}), matched,
    })),
    keywords: labels,
  };
}

/**
 * Return the list of keywords (as given, un-normalized) that match `text`,
 * each at most once, plus tier 1-2 phrase-pattern labels for sneaky hints
 * no keyword covers («داشته باشید برای سوال», «ترم قبل اومده»).
 * Matching is boundary-aware: a keyword must start a token (or a run of
 * tokens joined without spaces, so میان‌ترم / میان ترم / میانترم all match)
 * and may only be followed by a known Persian suffix — امتحانی and نمره‌ها
 * flag, مهمات does not flag مهم.
 *
 * Phrase patterns are part of the default detection: they run when the
 * active list still contains a built-in default keyword (the normal panel
 * state — defaults plus Amir's edits), or when options.phrases === true.
 * A list with no defaults (or []) means the user replaced detection
 * wholesale, so only their words match. options.phrases === false forces
 * keyword-only matching.
 */
export function matchKeywords(text, keywords = DEFAULT_KEYWORDS, options = {}) {
  const phrases =
    options.phrases ??
    (keywords ?? []).some((kw) => KEYWORD_TIERS.has(squash(normalizeFa(kw))));
  return analyzeCore(text, keywords, phrases).labels;
}

export function isFlagged(text, keywords = DEFAULT_KEYWORDS, options = {}) {
  return matchKeywords(text, keywords, options).length > 0;
}

/** Parse the user-editable keyword list (comma / newline / ، separated). */
export function parseKeywordList(raw) {
  if (!raw) return [];
  const seen = new Set();
  const out = [];
  for (const part of String(raw).split(/[\n,،;؛]+/)) {
    const kw = part.trim();
    if (!kw) continue;
    const key = normalizeFa(kw);
    // Diacritic/punctuation-only junk normalizes to nothing matchable.
    if (!key || !/[\p{L}\p{N}]/u.test(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(kw);
    if (out.length >= 200) break; // hard cap: settings stay bounded
  }
  return out;
}
