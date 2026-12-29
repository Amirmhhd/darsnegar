// Adversarial tests for src/lib/keywords.js (wave 2). Failing tests here are
// findings for the fix wave — do not weaken them to pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFa, matchKeywords, parseKeywordList, isFlagged } from '../src/lib/keywords.js';

const AR_YEH = 'ي'; // ي
const AR_KAF = 'ك'; // ك
const ZWNJ = '‌';

test('Arabic ي/ك variants in text match Persian keywords', () => {
  const text = `ا${AR_YEH}ن قسمت در امتحان م${AR_YEH}اد و ت${AR_KAF}ل${AR_YEH}ف دار${AR_YEH}د`;
  const hits = matchKeywords(text);
  assert.ok(hits.includes('امتحان'), hits.join(','));
  assert.ok(hits.includes('تکلیف'), hits.join(','));
});

test('Arabic ي/ك variants in a user keyword match Persian text', () => {
  assert.deepEqual(matchKeywords('تکلیف را تحویل بده', [`ت${AR_KAF}ل${AR_YEH}ف`]).length, 1);
  assert.equal(normalizeFa(`${AR_YEH}${AR_KAF}`), 'یک');
});

test('alef-maksura, teh-marbuta, hamza variants normalize', () => {
  assert.equal(normalizeFa('موسى'), 'موسی');
  assert.equal(normalizeFa('مدرسة'), 'مدرسه');
  assert.equal(normalizeFa('سؤال'), 'سوال');
  assert.equal(normalizeFa('مسئول'), 'مسیول'); // ئ -> ی, both sides consistent
  assert.ok(matchKeywords('مسئول کلاس گفت', ['مسئول']).length === 1);
});

test('ZWNJ vs space vs joined compounds all match, both directions', () => {
  for (const text of [`میان${ZWNJ}ترم`, 'میان ترم', 'میانترم']) {
    assert.ok(matchKeywords(`امتحان ${text} نزدیکه`).includes('میان‌ترم'), text);
  }
  // Keyword typed joined, text spaced/ZWNJ:
  assert.ok(matchKeywords('پایان ترم', ['پایانترم']).length === 1);
  assert.ok(matchKeywords(`پایان${ZWNJ}ترم`, ['پایان ترم']).length === 1);
  // NBSP and ZWJ as separators:
  assert.ok(matchKeywords('میان ترم').includes('میان‌ترم'));
  assert.ok(matchKeywords('میان\u200Dترم').includes('میان‌ترم'));
});

test('suffixes and clitics still flag (امتحان‌ها، امتحانی، نمره‌اش)', () => {
  assert.ok(matchKeywords(`امتحان${ZWNJ}ها شروع شد`).includes('امتحان'));
  assert.ok(matchKeywords('سوال امتحانی از این فصل').includes('امتحان'));
  assert.ok(matchKeywords(`نمره${ZWNJ}اش چند شد`).includes('نمره'));
  assert.ok(matchKeywords('حذفیات رو بگید').includes('حذف'));
  assert.ok(matchKeywords('پروژه‌تون رو تحویل بدید').includes('پروژه'));
});

test('punctuation, quotes and brackets around keyword do not block match', () => {
  for (const text of ['«امتحان»!', '(امتحان)', 'امتحان؟', '...امتحان...', 'امتحان،آزمون']) {
    assert.ok(matchKeywords(text).includes('امتحان'), text);
  }
  assert.ok(matchKeywords('امتحان،آزمون').includes('آزمون'));
});

test('keyword at exact start/end of segment, and whole segment', () => {
  assert.ok(isFlagged('امتحان'));
  assert.ok(isFlagged('امتحان هفته بعد است'));
  assert.ok(isFlagged('هفته بعد امتحان'));
});

test('empty, whitespace, null-ish and diacritic-only text flag nothing', () => {
  for (const text of ['', '   ', '\n\t ', null, undefined, 'ًّ', ZWNJ]) {
    assert.deepEqual(matchKeywords(text), [], JSON.stringify(text));
  }
  assert.deepEqual(matchKeywords('امتحان', []), []);
  assert.deepEqual(matchKeywords('امتحان', ['', '  ', 'ً']), []);
});

test('mixed English: Latin keywords case-insensitive, English in Persian text harmless', () => {
  assert.ok(matchKeywords('This is on the EXAM', ['exam']).length === 1);
  assert.ok(matchKeywords('the final exam is hard', ['Final Exam']).length === 1);
  assert.ok(matchKeywords('این chapter در امتحان میاد').includes('امتحان'));
  assert.deepEqual(matchKeywords('no keywords here at all'), []);
});

test('very long segment: keyword buried in 200k chars still found, no blowup', () => {
  const text = 'سلام '.repeat(40000) + 'امتحان' + ' خداحافظ'.repeat(40000);
  assert.ok(matchKeywords(text).includes('امتحان'));
  const noHit = 'سلام '.repeat(80000);
  assert.deepEqual(matchKeywords(noHit), []);
});

test('diacritics and tatweel inside keyword in text', () => {
  assert.ok(matchKeywords('اِمتِحان نزدیکه').includes('امتحان'));
  assert.ok(matchKeywords('امتحـــان').includes('امتحان'));
  assert.ok(matchKeywords('حتماً بخونید').includes('حتماً'));
  assert.ok(matchKeywords('حتما بخونید').includes('حتماً'));
});

test('parseKeywordList: separators, dedupe across Arabic/Persian spellings, junk', () => {
  assert.deepEqual(parseKeywordList('امتحان،مهم;پروژه؛تکلیف\nنمره'), ['امتحان', 'مهم', 'پروژه', 'تکلیف', 'نمره']);
  // Same keyword in Arabic and Persian spelling dedupes to one:
  assert.deepEqual(parseKeywordList(`ت${AR_KAF}لیف, تکلیف`), [`ت${AR_KAF}لیف`]);
  assert.deepEqual(parseKeywordList(' , ، ; \n '), []);
  assert.deepEqual(parseKeywordList(null), []);
  assert.deepEqual(parseKeywordList(undefined), []);
  // Cap is on unique keywords; 500 copies of one keyword stay 1:
  assert.equal(parseKeywordList(Array(500).fill('مهم').join(',')).length, 1);
});

// --- Findings (expected to FAIL until fixed) ---

test('BUG: مهم inside مهمات (munitions) is a false positive', () => {
  // Substring matching flags unrelated words that merely contain a keyword.
  // مهمات = munitions; a history/physics class can say it without meaning
  // "important". Fix needs word-boundary-ish matching that still allows
  // Persian suffixes (امتحانی، نمره‌ها).
  assert.deepEqual(matchKeywords('مهمات نظامی در جنگ استفاده شد'), []);
});

test('BUG: parseKeywordList keeps diacritic-only junk keywords that can never match', () => {
  assert.deepEqual(parseKeywordList('ً, ّ, مهم'), ['مهم']);
});

test('BUG: duplicate keywords produce duplicate hits', () => {
  assert.deepEqual(matchKeywords('این مهم است', ['مهم', 'مهم']), ['مهم']);
});
