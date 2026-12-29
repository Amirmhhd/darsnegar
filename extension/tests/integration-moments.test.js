// Integrator A: source-url sanitizing, likelyBlack, slide-meta defaults,
// and the keyword-partial -> final linking flow at the gate level (the SW
// wiring itself needs Chrome; the policy sequence it drives is tested here).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeSourceUrl, isLikelyBlack, slideMetaFromRecord } from '../src/lib/db.js';
import { createMomentGate, mergeMomentIntoSlide } from '../src/lib/moments.js';
import { matchKeywords, DEFAULT_KEYWORDS } from '../src/lib/keywords.js';

test('sanitizeSourceUrl strips query/fragment join tokens', () => {
  assert.equal(
    sanitizeSourceUrl('https://class.example.edu/room/physics?token=SECRET&x=1#join'),
    'https://class.example.edu/room/physics',
  );
  assert.equal(sanitizeSourceUrl('http://lms.local/course/42'), 'http://lms.local/course/42');
});

test('sanitizeSourceUrl rejects non-http and garbage', () => {
  assert.equal(sanitizeSourceUrl('chrome://extensions'), null);
  assert.equal(sanitizeSourceUrl('file:///home/amir/lecture.html'), null);
  assert.equal(sanitizeSourceUrl('not a url'), null);
  assert.equal(sanitizeSourceUrl(''), null);
  assert.equal(sanitizeSourceUrl(null), null);
  assert.equal(sanitizeSourceUrl(undefined), null);
});

test('isLikelyBlack: uniform black yes, dark slide no, white no', () => {
  assert.equal(isLikelyBlack(0, 0), true);
  assert.equal(isLikelyBlack(4, 3), true);
  assert.equal(isLikelyBlack(10, 8), true);
  assert.equal(isLikelyBlack(12, 40), false); // dark slide with content
  assert.equal(isLikelyBlack(240, 5), false); // blank white
  assert.equal(isLikelyBlack(NaN, 0), false);
  assert.equal(isLikelyBlack(0, NaN), false);
});

test('slideMetaFromRecord defaults old records to periodic', () => {
  const meta = slideMetaFromRecord({
    id: 's:slide:0', sessionId: 's', tMs: 1000, hash: 'ab', width: 1280, height: 720,
    blob: 'BLOB',
  });
  assert.equal(meta.reason, 'periodic');
  assert.equal(meta.segmentId, null);
  assert.deepEqual(meta.segmentIds, []);
  assert.deepEqual(meta.keywords, []);
  assert.deepEqual(meta.sources, []);
  assert.equal(meta.likelyBlack, false);
  assert.equal('blob' in meta, false);
});

test('slideMetaFromRecord carries important-moment fields', () => {
  const meta = slideMetaFromRecord({
    id: 's:slide:1', sessionId: 's', tMs: 5000, hash: 'cd', meanLuminance: 2,
    width: 1280, height: 720, reason: 'important', segmentId: 's:3',
    segmentIds: ['s:3'], keywords: ['امتحان'], sources: ['keyword-partial'],
    likelyBlack: true, partialText: 'این تو امتحان میاد', detectedAtMs: 4800, partialTStart: 2000,
  });
  assert.equal(meta.reason, 'important');
  assert.deepEqual(meta.sources, ['keyword-partial']);
  assert.equal(meta.likelyBlack, true);
  assert.equal(meta.detectedAtMs, 4800);
});

test('keyword-partial flow: partial shoots, final attaches, one slide', () => {
  const gate = createMomentGate();
  // Partial contains keyword, no segment exists yet.
  const d1 = gate.request({ nowMs: 5000, segmentId: null, keywords: ['امتحان'], source: 'keyword', tabVisible: true });
  assert.equal(d1.action, 'shoot');
  // Final arrives while shot scheduled: attaches to the open moment.
  const d2 = gate.request({ nowMs: 7000, segmentId: 's:1', keywords: ['امتحان'], source: 'keyword', tabVisible: true });
  assert.equal(d2.action, 'coalesce');
  const record = gate.recordShot({ nowMs: 7100, slideId: 's:slide:0', momentId: d1.momentId });
  assert.deepEqual(record.segmentIds, ['s:1']);
  // Slide merge keeps the partial provenance + segment link.
  const slide = mergeMomentIntoSlide(
    { id: 's:slide:0', reason: 'important', segmentIds: [], keywords: ['امتحان'], sources: ['keyword-partial'] },
    { segmentIds: record.segmentIds, keywords: record.keywords, sources: ['keyword-partial'], atMs: 7100 },
  );
  assert.equal(slide.segmentId, 's:1');
  assert.deepEqual(slide.sources, ['keyword-partial']);
});

test('partial trigger uses same matcher as finals (keyword hit)', () => {
  const hits = matchKeywords('بچه‌ها این قسمت توی امتحان میاد', DEFAULT_KEYWORDS);
  assert.ok(hits.length > 0);
});
