// Teacher-phrase detection: Amir's verbatim hint phrases (2026-12-29) must
// never be missed, incl. sneaky hints with no strong keyword. Recall over
// precision for hints, sane false positives. See docs/PHRASES.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  matchKeywords, analyzeSegment, isFlagged, parseKeywordList, DEFAULT_KEYWORDS,
} from '../src/lib/keywords.js';

const AR_YEH = 'ي';
const AR_KAF = 'ك';
const ZWNJ = '‌';

const AMIR_PHRASES = [
  'بچه ها این تو امتحان میاد',
  'این مهمه شاید بیاد',
  'این رو هم حتما بخونین',
  'این رو نمیگم دیگه واضح ولی داشته باشید برای سوالات دیگه 😏',
  'این شاید سوال بیاد',
  'این ترم قبل هم اومده بود پرسیده بودم',
];

test('all 6 Amir phrases verbatim flag tier 1-2', () => {
  for (const p of AMIR_PHRASES) {
    assert.ok(matchKeywords(p).length > 0, p);
    const a = analyzeSegment(p);
    assert.ok(a.flagged, p);
    assert.ok(a.tier === 1 || a.tier === 2, `${p} tier=${a.tier}`);
    assert.ok(a.hits.length > 0 && a.hits[0].label && a.hits[0].matched, p);
  }
});

test('sneaky phrases flag via phrase patterns, with why-labels', () => {
  // #4: no strong keyword — نمی‌گم+واضح and داشته باشید+سوالات carry it.
  const a4 = analyzeSegment(AMIR_PHRASES[3]);
  assert.ok(a4.hits.some((h) => h.kind === 'phrase' && h.id === 'wont-say-clear'));
  assert.ok(a4.hits.some((h) => h.kind === 'phrase' && h.id === 'keep-for-later'));
  assert.ok(matchKeywords(AMIR_PHRASES[3]).includes('داشته باشید برای سوال'));
  // #6: ترم قبل+اومده is tier 1, پرسیده بودم tier 2.
  const a6 = analyzeSegment(AMIR_PHRASES[5]);
  assert.equal(a6.tier, 1);
  assert.ok(a6.hits.some((h) => h.id === 'past-exam' && h.tier === 1));
  assert.ok(a6.hits.some((h) => h.id === 'asked-before'));
});

test('colloquial / ZWNJ / Arabic-script variants of each phrase flag', () => {
  const variants = [
    `بچه${ZWNJ}ها این توی امتحان می${ZWNJ}آد`,
    'بچه ها از این سوال امتحانی میاید',
    'این مهم است شاید سوال بیاید',
    'این خیلی مهمه احتمالاً میاد',
    'این رو هم حتماً بخوانید',
    `این رو هم حتما یاد بگیر${AR_YEH}ن`,
    'باید بلد باشین این قسمت رو',
    `ا${AR_YEH}ن رو نم${AR_YEH}گم د${AR_YEH}گه واضح ول${AR_YEH} داشته باش${AR_YEH}د برا${AR_YEH} سوالات د${AR_YEH}گه`,
    `این رو نمی${ZWNJ}گم، واضح ولی داشته${ZWNJ}باشید برای سؤالات دیگه`,
    'شاید از این سؤال خواهد آمد',
    `این شاید سوال می${ZWNJ}آد`,
    'سال قبل هم آمده بود پرسیده بودم',
    'ترم قبل ازش سوال اومده بود',
    'پارسال پرسیده بودم این رو',
  ];
  for (const v of variants) assert.ok(isFlagged(v), v);
});

test('streaming partial prefixes flag as early as reasonable', () => {
  const partials = [
    'بچه ها این تو امتحان', // امتحان alone is tier 1
    'این مهمه شاید',
    'این رو هم حتما',
    'این رو نمیگم دیگه واضح', // نمی‌گم+واضح before داشته باشید arrives
    'این رو نمیگم دیگه واضح ولی داشته باشید',
    'این شاید سوال',
    'این ترم قبل هم اومده', // ترم قبل+اومده before پرسیده بودم
    'این ترم قبل هم اومده بود',
  ];
  for (const p of partials) assert.ok(isFlagged(p), p);
});

test('more teacher hint patterns flag', () => {
  const hints = [
    'یادداشت کنین این فرمول رو',
    'عکس بگیرین از این اسلاید',
    'بنویسین این نکته رو',
    'تکلیف رو تا جمعه تحویل بدین',
    'پروژه مهلت تحویلش هفته بعده',
    'این قسمت بارم داره',
    'هفته بعد کوییز داریم از این فصل',
    'از این بخش سوال طرح می‌کنم',
    'تأکید می‌کنم این رو بلد باشین',
    'فراموش نکنین این رابطه رو',
    'این رو باید حفظ کنین',
    'شب امتحان این خلاصه رو بخونین',
    'این نکته امتحانیه حواستون باشه',
    'این دام سواله گول نخورین',
    'این حذف شده از امتحان نمیاد',
    'ممکنه از این سوال بیاد',
  ];
  for (const h of hints) assert.ok(isFlagged(h), h);
});

test('negatives: no flag for lookalikes and weak words alone', () => {
  const negatives = [
    'مهمات نظامی در جنگ استفاده شد', // مهمات != مهم
    'این ترم کلاس داریم',
    'شاید فردا بیام دانشگاه',
    'سوالی دارید؟', // teacher inviting questions
    'سوال دارید بچه ها',
    'خب ادامه بدیم به درس',
    'این شکل رو ببینین',
    'ترم بعد این درس ارائه میشه',
  ];
  for (const n of negatives) {
    assert.deepEqual(matchKeywords(n), [], n);
    assert.equal(analyzeSegment(n).flagged, false, n);
  }
});

test('tier 3 attention markers: analyze-only, no flag alone', () => {
  for (const t of ['دقت کنین به این شکل', 'حواستون باشه بچه ها', 'گوش بدین', 'ترم قبل این درس رو داشتیم', 'داشته باشید این جزوه رو']) {
    assert.deepEqual(matchKeywords(t), [], t);
    const a = analyzeSegment(t);
    assert.equal(a.tier, 3, t);
    assert.equal(a.attention, true, t);
    assert.equal(a.flagged, false, t);
  }
  // Attention + hint together flags via the hint.
  assert.ok(isFlagged('دقت کنین این تو امتحان میاد'));
});

test('سوالی دارید suppression does not hide real exam talk', () => {
  const hits = matchKeywords('سوالی دارید؟ این قسمت تو امتحان میاد');
  assert.ok(hits.includes('امتحان'));
  assert.ok(!hits.includes('سؤال'));
  // سوال امتحانی is not an invitation.
  assert.ok(matchKeywords('سوال امتحانی از این فصل میاد').includes('سؤال'));
});

test('حتماً alone flags (documented recall tradeoff)', () => {
  assert.ok(isFlagged('حتماً فردا کلاس تشکیل میشه'));
});

test('custom keywords merge with defaults + patterns; parse preserved', () => {
  const custom = parseKeywordList('امتحان، مهم، حتماً، سؤال، نکته طلایی، زنجیره');
  assert.ok(matchKeywords('این زنجیره رو ببینین', custom).includes('زنجیره'));
  assert.ok(matchKeywords('این نکته طلایی رو داشته باشید برای سوالات', custom).length > 0);
  // Custom multi-word phrase matches ZWNJ/joined spellings.
  assert.ok(matchKeywords(`نکته${ZWNJ}طلایی اینجاست`, custom).includes('نکته طلایی'));
  // Wholesale replacement (no defaults) = only user words, no patterns.
  assert.deepEqual(matchKeywords('این ترم قبل اومده بود', ['زنجیره']), []);
  assert.deepEqual(matchKeywords('این ترم قبل اومده بود', []), []);
  // Explicit opt-in/out.
  assert.ok(matchKeywords('این ترم قبل اومده بود', ['زنجیره'], { phrases: true }).length > 0);
  assert.deepEqual(matchKeywords('این ترم قبل اومده بود', DEFAULT_KEYWORDS, { phrases: false }), []);
});

test('analyzeSegment shape: tier, hits with why, compat keywords', () => {
  const a = analyzeSegment('بچه ها این تو امتحان میاد');
  assert.equal(a.flagged, true);
  assert.equal(a.tier, 1);
  assert.deepEqual(a.keywords, ['امتحان']); // phrase label covered by keyword
  assert.ok(a.hits.some((h) => h.kind === 'phrase' && h.id === 'exam-comes' && h.tier === 1));
  assert.ok(a.hits.every((h) => h.label && h.matched && [1, 2, 3].includes(h.tier)));
  const none = analyzeSegment('خب ادامه بدیم');
  assert.deepEqual(
    { flagged: none.flagged, tier: none.tier, attention: none.attention, hits: none.hits, keywords: none.keywords },
    { flagged: false, tier: null, attention: false, hits: [], keywords: [] },
  );
});

test('long segment with hint buried: still flags, no blowup', () => {
  const text = 'سلام '.repeat(20000) + 'این ترم قبل اومده بود ' + 'خداحافظ '.repeat(20000);
  assert.ok(isFlagged(text));
});
