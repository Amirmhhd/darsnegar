import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFa, matchKeywords, parseKeywordList, DEFAULT_KEYWORDS } from '../src/lib/keywords.js';

test('normalizeFa unifies Arabic/Persian variants and strips diacritics', () => {
  assert.equal(normalizeFa('حتماً'), 'حتما');
  assert.equal(normalizeFa('سؤال'), 'سوال');
  assert.equal(normalizeFa('آزمون'), 'ازمون');
  assert.equal(normalizeFa('ميان‌ترم'), 'میان ترم'); // Arabic yeh + ZWNJ
  assert.equal(normalizeFa('امتحـــان'), 'امتحان'); // tatweel
  assert.equal(normalizeFa('  مهم   است '), 'مهم است');
});

test('matchKeywords flags exam talk', () => {
  assert.deepEqual(matchKeywords('این قسمت در امتحان میاد'), ['امتحان']);
  assert.ok(matchKeywords('حتما اینو بخونید').includes('حتماً'));
  assert.ok(matchKeywords('سوال امتحانی از این فصل میاد').includes('سؤال'));
  assert.ok(matchKeywords('این بخش حذف شده').includes('حذف'));
  assert.deepEqual(matchKeywords('خب ادامه بدیم'), []);
});

test('matchKeywords handles ZWNJ / space / joined compound spellings', () => {
  for (const text of ['میان‌ترم هفته بعده', 'میان ترم هفته بعده', 'میانترم هفته بعده']) {
    assert.ok(matchKeywords(text).includes('میان‌ترم'), text);
  }
  assert.ok(matchKeywords('پایانترم نزدیکه').includes('پایان‌ترم'));
});

test('matchKeywords is substring-based (suffixes still flag)', () => {
  assert.ok(matchKeywords('نمره‌ها اعلام شد').includes('نمره'));
  assert.ok(matchKeywords('تکلیف‌ها رو تحویل بدید').includes('تکلیف'));
});

test('parseKeywordList dedupes, splits, caps', () => {
  assert.deepEqual(parseKeywordList('امتحان، مهم\nامتحان; پروژه'), ['امتحان', 'مهم', 'پروژه']);
  assert.deepEqual(parseKeywordList(''), []);
  assert.equal(parseKeywordList(Array.from({ length: 500 }, (_, i) => `k${i}`).join(',')).length, 200);
});

test('defaults cover the brief list', () => {
  for (const kw of ['امتحان', 'آزمون', 'مهم', 'نمره', 'حذف', 'تکلیف', 'پروژه']) {
    assert.ok(DEFAULT_KEYWORDS.includes(kw), kw);
  }
});
