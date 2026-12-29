// Adversarial tests for src/lib/hash.js, queue.js, time.js (wave 2).
// Failing tests here are findings for the fix wave — do not weaken to pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aHash, hammingDistance, isDuplicateSlide, DUPLICATE_MAX_DISTANCE } from '../src/lib/hash.js';
import { BoundedQueue } from '../src/lib/queue.js';
import { fmtClock, fmtTimestamp } from '../src/lib/time.js';

// Deterministic pseudo-random grid (LCG), values 0..255.
function randomGrid(seed) {
  let s = seed >>> 0;
  return Array.from({ length: 256 }, () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return (s >>> 24) & 0xff;
  });
}

test('aHash: identical and near-identical random grids', () => {
  const g = randomGrid(42);
  assert.equal(hammingDistance(aHash(g), aHash([...g])), 0);
  // Uniform brightness shift (+10 everywhere, clamped away from edges by
  // construction of seed values < 246 mostly) must stay near-duplicate:
  const shifted = g.map((v) => Math.min(255, v + 10));
  assert.ok(isDuplicateSlide(aHash(shifted), aHash(g)));
});

test('aHash: inverted random grid is far, unrelated random grids are far', () => {
  const g = randomGrid(7);
  const inv = g.map((v) => 255 - v);
  assert.ok(hammingDistance(aHash(g), aHash(inv)) > 200);
  assert.ok(!isDuplicateSlide(aHash(randomGrid(1)), aHash(randomGrid(2))));
});

test('duplicate threshold boundary: exactly 12 bits dup, 13 bits not', () => {
  // Half bright / half dark: flipping k bright pixels to dark flips
  // exactly k hash bits (mean stays between 0 and 255).
  const base = Array.from({ length: 256 }, (_, i) => (i < 128 ? 255 : 0));
  const flip = (k) => base.map((v, i) => (i < k ? 0 : v));
  assert.equal(hammingDistance(aHash(base), aHash(flip(12))), 12);
  assert.ok(isDuplicateSlide(aHash(flip(12)), aHash(base)));
  assert.equal(hammingDistance(aHash(base), aHash(flip(13))), 13);
  assert.ok(!isDuplicateSlide(aHash(flip(13)), aHash(base)));
  assert.equal(DUPLICATE_MAX_DISTANCE, 12);
  // Custom threshold respected:
  assert.ok(isDuplicateSlide(aHash(flip(13)), aHash(base), 13));
  assert.ok(!isDuplicateSlide(aHash(base), aHash(base), -1));
  assert.ok(!isDuplicateSlide(aHash(base), aHash(base), NaN));
});

test('hammingDistance: garbage inputs are Infinity, never a small number', () => {
  assert.equal(hammingDistance(null, 'ff'), Infinity);
  assert.equal(hammingDistance('ff', undefined), Infinity);
  assert.equal(hammingDistance('', ''), Infinity);
  assert.equal(hammingDistance('ff', 'f'), Infinity); // length mismatch
  assert.equal(hammingDistance('zz', '00'), Infinity);
  assert.equal(hammingDistance('f ', '00'), Infinity);
  assert.equal(hammingDistance('FF', 'ff'), 0); // uppercase hex ok
  assert.equal(hammingDistance('0f', 'f0'), 8);
  assert.ok(!isDuplicateSlide('zz', '00'));
  assert.ok(!isDuplicateSlide(null, null));
});

test('aHash: rejects short input, ignores extra pixels, typed arrays ok', () => {
  assert.throws(() => aHash(Array(255).fill(0)));
  assert.throws(() => aHash(null));
  assert.throws(() => aHash(undefined));
  const g = randomGrid(3);
  assert.equal(aHash([...g, 1, 2, 3]), aHash(g));
  assert.equal(aHash(new Uint8ClampedArray(g)), aHash(g));
  assert.equal(aHash(new Float32Array(g)), aHash(g));
});

test('aHash: non-default dimensions', () => {
  const g = Array.from({ length: 64 }, (_, i) => (i < 32 ? 255 : 0));
  assert.equal(aHash(g, 8, 8).length, 16);
  assert.throws(() => aHash(g, 16, 16));
});

// --- Hash findings (expected to FAIL until fixed) ---

test('BUG: aHash silently hashes NaN pixels to all-zero instead of rejecting', () => {
  // A NaN mean makes every comparison false -> '000...0', which then
  // compares as a real slide hash. Corrupt input must throw, not dedupe.
  assert.throws(() => aHash(Array(256).fill(NaN)));
  const g = randomGrid(9);
  g[100] = NaN;
  assert.throws(() => aHash(g));
});

test('BUG: aHash accepts degenerate dimensions and returns empty hash', () => {
  assert.throws(() => aHash([], 0, 0));
  assert.throws(() => aHash(Array(256).fill(0), -16, 16));
  assert.throws(() => aHash(Array(256).fill(0), 16.5, 16));
});

test('BUG: uniform black slide and uniform white slide hash identically (both fff...)', () => {
  // Mean-relative aHash cannot distinguish blank-black from blank-white:
  // teacher switching to a black screen / blank slide is deduped away.
  // Fix needs mean/brightness folded into the stored hash or compared
  // alongside it.
  const black = aHash(Array(256).fill(0));
  const white = aHash(Array(256).fill(255));
  assert.ok(!isDuplicateSlide(black, white), `black=${black} white=${white}`);
});

// --- Queue ---

test('queue: 1M pushes stay bounded, stats exact, order preserved', () => {
  const q = new BoundedQueue(100);
  for (let i = 0; i < 1_000_000; i++) q.push(i);
  assert.equal(q.size, 100);
  assert.equal(q.droppedTotal, 1_000_000 - 100);
  assert.equal(q.peek(), 1_000_000 - 100);
  // Backing store must not grow with total pushes (leak check):
  assert.ok(q._items.length < 10000, `backing array length ${q._items.length}`);
  for (let i = 1_000_000 - 100; i < 1_000_000; i++) assert.equal(q.shift(), i);
  assert.ok(q.isEmpty);
  assert.equal(q.shift(), undefined);
});

test('queue: interleaved push/shift across compaction boundary keeps FIFO order', () => {
  const q = new BoundedQueue(50);
  let nextIn = 0;
  let expectedOut = 0; // every item leaves exactly once: dropped or shifted, in order
  for (let round = 0; round < 20000; round++) {
    for (let k = 0; k < 2; k++) {
      const dropped = q.push(nextIn++);
      if (dropped !== null) assert.equal(dropped, expectedOut++);
    }
    assert.equal(q.shift(), expectedOut++);
    assert.ok(q.size <= 50);
  }
  // Overflow happened (2 in, 1 out): counts must reconcile exactly.
  assert.equal(nextIn, q.size + expectedOut);
  assert.ok(q.droppedTotal > 0);
});

test('queue: cap of 1, dropped item returned, clear keeps drop stats', () => {
  const q = new BoundedQueue(1);
  assert.equal(q.push('a'), null);
  assert.equal(q.push('b'), 'a');
  assert.equal(q.push('c'), 'b');
  assert.equal(q.peek(), 'c');
  assert.equal(q.droppedTotal, 2);
  q.clear();
  assert.ok(q.isEmpty);
  assert.equal(q.peek(), undefined);
  assert.equal(q.droppedTotal, 2); // stats survive clear (caller accounting)
  assert.equal(q.push('d'), null);
  assert.equal(q.shift(), 'd');
});

test('queue: constructor rejects nonsense caps', () => {
  for (const bad of [0, -1, 1.5, NaN, Infinity, '10', null, undefined]) {
    assert.throws(() => new BoundedQueue(bad), String(bad));
  }
});

test('queue: falsy items are stored faithfully', () => {
  const q = new BoundedQueue(4);
  q.push(0); q.push(''); q.push(false); q.push(null);
  assert.equal(q.size, 4);
  assert.equal(q.shift(), 0);
  assert.equal(q.shift(), '');
  assert.equal(q.shift(), false);
  assert.equal(q.shift(), null);
  assert.ok(q.isEmpty);
});

// --- Time ---

test('fmtClock/fmtTimestamp boundaries', () => {
  assert.equal(fmtClock(0), '0:00');
  assert.equal(fmtClock(999), '0:00');
  assert.equal(fmtClock(59_999), '0:59');
  assert.equal(fmtClock(60_000), '1:00');
  assert.equal(fmtClock(59 * 60_000 + 59_000), '59:59');
  assert.equal(fmtClock(3_600_000), '1:00:00');
  assert.equal(fmtClock(2 * 3_600_000 + 5 * 60_000 + 7_000), '2:05:07');
  assert.equal(fmtClock(25 * 3_600_000), '25:00:00');
  assert.equal(fmtTimestamp(0), '00:00');
  assert.equal(fmtTimestamp(59_000), '00:59');
  assert.equal(fmtTimestamp(60_000), '01:00');
  assert.equal(fmtTimestamp(2 * 3_600_000), '2:00:00'); // h:mm:ss past 1h (study-pack spec)
});

test('time: negative and null-ish clamp to zero', () => {
  assert.equal(fmtClock(-1), '0:00');
  assert.equal(fmtClock(-3_600_000), '0:00');
  assert.equal(fmtTimestamp(-60_000), '00:00');
  assert.equal(fmtClock(null), '0:00');
  assert.equal(fmtClock(undefined), '0:00');
  assert.equal(fmtTimestamp(undefined), '00:00');
});

// --- Time findings (expected to FAIL until fixed) ---

test('BUG: fmtClock/fmtTimestamp render NaN and Infinity literally', () => {
  assert.equal(fmtClock(NaN), '0:00');
  assert.equal(fmtTimestamp(NaN), '00:00');
  assert.equal(fmtClock(Infinity), '0:00');
  assert.equal(fmtClock(-Infinity), '0:00');
  assert.equal(fmtTimestamp(Infinity), '00:00');
});
