import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aHash, hammingDistance, isDuplicateSlide } from '../src/lib/hash.js';
import { BoundedQueue } from '../src/lib/queue.js';

function grid(fill) {
  return Array.from({ length: 256 }, (_, i) => fill(i % 16, Math.floor(i / 16)));
}

test('aHash: identical grids hash identically, inverted grids differ a lot', () => {
  const leftBright = grid((x) => (x < 8 ? 255 : 0));
  const rightBright = grid((x) => (x < 8 ? 0 : 255));
  assert.equal(aHash(leftBright), aHash([...leftBright]));
  assert.equal(hammingDistance(aHash(leftBright), aHash(rightBright)), 256);
  assert.equal(aHash(leftBright).length, 64);
});

test('isDuplicateSlide: small noise duplicates, real change does not', () => {
  const base = grid((x, y) => (x + y < 16 ? 200 : 40));
  const noisy = base.map((v, i) => (i % 37 === 0 ? 255 - v : v)); // cursor-ish noise
  const changed = grid((x, y) => (x > y ? 220 : 30));
  assert.ok(isDuplicateSlide(aHash(noisy), aHash(base)));
  assert.ok(!isDuplicateSlide(aHash(changed), aHash(base)));
  assert.ok(!isDuplicateSlide(aHash(base), null));
  assert.equal(hammingDistance('zz', '00'), Infinity);
});

test('BoundedQueue drops oldest past cap and accounts drops', () => {
  const q = new BoundedQueue(3);
  assert.equal(q.push('a'), null);
  q.push('b');
  q.push('c');
  assert.equal(q.push('d'), 'a');
  assert.equal(q.size, 3);
  assert.equal(q.droppedTotal, 1);
  assert.equal(q.shift(), 'b');
  assert.equal(q.peek(), 'c');
  q.clear();
  assert.ok(q.isEmpty);
  assert.equal(q.shift(), undefined);
});

test('BoundedQueue stays bounded over a long stream', () => {
  const q = new BoundedQueue(200);
  for (let i = 0; i < 100000; i++) q.push(i);
  assert.equal(q.size, 200);
  assert.equal(q.droppedTotal, 100000 - 200);
  assert.equal(q.peek(), 100000 - 200);
  assert.throws(() => new BoundedQueue(0));
});
