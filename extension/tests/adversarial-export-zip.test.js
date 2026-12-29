// Adversarial tests for src/lib/export.js + zip.js (wave 2).
// Failing tests here are findings for the fix wave — do not weaken to pass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMarkdown, buildJson, buildCopyForClaude,
  nearestSlideIndex, flaggedWithContext, slideFileName,
} from '../src/lib/export.js';
import { buildZip, crc32 } from '../src/lib/zip.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const session = { id: 's1', title: 'ریاضی', startedAt: Date.UTC(2026, 11, 29, 10, 0), endedAt: Date.UTC(2026, 11, 29, 12, 0), model: 'fa' };

// Independent bitwise CRC-32 (no table) to cross-check the module's table.
function crc32Slow(bytes) {
  let crc = 0xffffffff;
  for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

// Minimal ZIP reader: walks EOCD -> central directory -> local headers.
function parseZip(zip) {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const eocd = zip.length - 22;
  assert.equal(view.getUint32(eocd, true), 0x06054b50, 'EOCD signature');
  const count = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  assert.equal(centralOffset + centralSize, eocd, 'central directory ends at EOCD');
  const entries = [];
  let p = centralOffset;
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(p, true), 0x02014b50, 'central signature');
    const flags = view.getUint16(p + 8, true);
    const crc = view.getUint32(p + 16, true);
    const size = view.getUint32(p + 24, true);
    const nameLen = view.getUint16(p + 28, true);
    const extraLen = view.getUint16(p + 30, true);
    const commentLen = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = dec.decode(zip.subarray(p + 46, p + 46 + nameLen));
    // Cross-check the local header the central entry points at:
    assert.equal(view.getUint32(localOffset, true), 0x04034b50, 'local signature');
    assert.equal(view.getUint32(localOffset + 14, true), crc, 'local CRC matches central');
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const data = zip.subarray(dataStart, dataStart + size);
    entries.push({ name, flags, crc, size, data });
    p += 46 + nameLen + extraLen + commentLen;
  }
  assert.equal(p, eocd, 'walked exactly the central directory');
  return entries;
}

test('crc32: known vectors + cross-check vs independent implementation', () => {
  assert.equal(crc32(new Uint8Array(0)), 0);
  assert.equal(crc32(enc.encode('123456789')), 0xcbf43926);
  assert.equal(crc32(enc.encode('hello')), 0x3610a686);
  const allBytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  assert.equal(crc32(allBytes), crc32Slow(allBytes));
  const big = new Uint8Array(1_000_000).map((_, i) => (i * 31) & 0xff);
  assert.equal(crc32(big), crc32Slow(big));
});

test('zip: round-trip many slides + unicode names + empty file, data intact', () => {
  const files = [{ name: 'study-pack.md', data: enc.encode('# درس‌نگار') }];
  for (let i = 0; i < 300; i++) {
    files.push({
      name: slideFileName(i),
      data: Uint8Array.from({ length: 100 + i }, (_, j) => (i + j) & 0xff),
    });
  }
  files.push({ name: 'اسلاید-فارسی/یادداشت.txt', data: enc.encode('متن فارسی با English mix') });
  files.push({ name: 'empty.bin', data: new Uint8Array(0) });
  const entries = parseZip(buildZip(files));
  assert.equal(entries.length, files.length);
  for (let i = 0; i < files.length; i++) {
    assert.equal(entries[i].name, files[i].name);
    assert.deepEqual([...entries[i].data], [...files[i].data]);
    assert.equal(entries[i].crc, crc32Slow(files[i].data));
    assert.ok(entries[i].flags & 0x0800, 'UTF-8 filename flag set');
  }
});

test('zip: empty archive is a valid 22-byte EOCD; output is deterministic', () => {
  const empty = buildZip([]);
  assert.equal(empty.length, 22);
  assert.deepEqual(parseZip(empty), []);
  const files = [{ name: 'a.txt', data: enc.encode('سلام') }];
  assert.deepEqual([...buildZip(files)], [...buildZip(files)]);
});

test('zip: duplicate names preserved as separate entries (caller owns uniqueness)', () => {
  const entries = parseZip(buildZip([
    { name: 'x.txt', data: enc.encode('1') },
    { name: 'x.txt', data: enc.encode('2') },
  ]));
  assert.equal(entries.length, 2);
  assert.equal(dec.decode(entries[1].data), '2');
});

test('export: empty session produces sane markdown/json/prompt', () => {
  const md = buildMarkdown(session, [], []);
  assert.match(md, /_No important moments were flagged\._/);
  assert.match(md, /_No slides were captured\._/);
  assert.match(md, /_No speech was transcribed\._/);
  const parsed = JSON.parse(buildJson(session, [], []));
  assert.deepEqual(parsed.segments, []);
  assert.deepEqual(parsed.slides, []);
  assert.ok(buildCopyForClaude(session, [], []).length > md.length);
});

test('export: JSON round-trips nasty transcript text exactly', () => {
  const nasty = 'a | b # c <script>alert(1)</script> `code` "quote" \\ slash\nnewline\ttab ⭐ \u202Ertl-override English';
  const segments = [{ tStart: 0, tEnd: 1000, text: nasty, flagged: true, keywords: ['مهم'] }];
  const parsed = JSON.parse(buildJson(session, segments, [{ tMs: 0, hash: 'ab' }]));
  assert.equal(parsed.segments[0].text, nasty);
  assert.equal(parsed.slides[0].file, 'slides/0001.jpg');
});

test('export: flagged context at edges and consecutive flags', () => {
  const segs = [
    { tStart: 0, tEnd: 1, text: 'first-flag', flagged: true, keywords: [] },
    { tStart: 2, tEnd: 3, text: 'second-flag', flagged: true, keywords: [] },
    { tStart: 4, tEnd: 5, text: 'tail', flagged: false, keywords: [] },
  ];
  const out = flaggedWithContext(segs, []);
  assert.equal(out.length, 2);
  assert.equal(out[0].before, null);
  assert.equal(out[0].after.text, 'second-flag');
  assert.equal(out[1].before.text, 'first-flag');
  assert.equal(out[1].slideIndex, -1);
  const md = buildMarkdown(session, segs, []);
  assert.match(md, /first-flag/);
  assert.match(md, /tail/);
});

test('nearestSlideIndex: ties pick earlier, unsorted slides, NaN is safe', () => {
  const slides = [{ tMs: 10000 }, { tMs: 20000 }];
  assert.equal(nearestSlideIndex(slides, 15000), 0); // tie -> earlier
  assert.equal(nearestSlideIndex([{ tMs: 20000 }, { tMs: 10000 }], 19000), 0);
  assert.equal(nearestSlideIndex(slides, -5000), 0);
  assert.equal(nearestSlideIndex(slides, NaN), -1);
  assert.equal(nearestSlideIndex([], NaN), -1);
});

test('slideFileName: padding and large indexes', () => {
  assert.equal(slideFileName(0), 'slides/0001.jpg');
  assert.equal(slideFileName(599), 'slides/0600.jpg');
  assert.equal(slideFileName(9999), 'slides/10000.jpg');
});

test('export: session without endedAt uses last segment end; title fallback', () => {
  const md = buildMarkdown(
    { startedAt: Date.UTC(2026, 0, 1), title: '' },
    [{ tStart: 0, tEnd: 3_600_000, text: 'x', flagged: false, keywords: [] }],
    [],
  );
  assert.match(md, /duration: "1:00:00"/);
  assert.match(md, /کلاس 2026-01-01/);
});

// --- Findings (expected to FAIL until fixed) ---

test('BUG: markdown injection — tab title / transcript text breaks out of structure', () => {
  // Session title comes from tab.title (service-worker) and segment text is
  // raw ASR output; neither is escaped. A page title or spoken line with a
  // newline + heading, or raw HTML, corrupts the study pack (and the
  // copy-for-Muse prompt built on it).
  const evil = { ...session, title: 'کلاس\n# INJECTED HEADING' };
  const segments = [{
    tStart: 0, tEnd: 1000, flagged: true, keywords: ['مهم'],
    text: 'متن | جدول # تگ <script>alert(1)</script> `کد`\n## fake heading',
  }];
  const md = buildMarkdown(evil, segments, []);
  assert.doesNotMatch(md, /^# INJECTED HEADING$/m);
  assert.doesNotMatch(md, /^## fake heading/m);
  assert.ok(!md.includes('<script>'), 'raw HTML must be escaped');
});

test('BUG: export crashes with RangeError on invalid/missing startedAt', () => {
  // sessionTitle() guards NaN dates but buildMarkdown/buildJson call
  // toISOString() unguarded — one corrupt session record kills the export.
  assert.doesNotThrow(() => buildMarkdown({ startedAt: NaN }, [], []));
  assert.doesNotThrow(() => buildMarkdown({}, [], []));
  const parsed = JSON.parse(buildJson({ startedAt: undefined }, [], []));
  assert.equal(parsed.session.startedAt, null);
});

test('BUG: zip silently corrupts past 65535 entries (count field wraps)', () => {
  // EOCD entry count is uint16; 65536 files wrap to 0 while the central
  // directory still holds 65536 entries — an unreadable archive, no error.
  // Must throw (or emit ZIP64) instead of corrupting silently.
  const files = Array.from({ length: 65536 }, (_, i) => ({ name: `f${i}`, data: new Uint8Array(0) }));
  assert.throws(() => buildZip(files));
});

test('BUG: zip silently corrupts on filename longer than 65535 bytes', () => {
  assert.throws(() => buildZip([{ name: 'a'.repeat(70000), data: new Uint8Array([1]) }]));
});

test('BUG: zip accepts non-Uint8Array data and silently writes zeros', () => {
  assert.throws(() => buildZip([{ name: 'x.txt', data: 'abc' }]));
  assert.throws(() => buildZip([{ name: 'x.txt', data: null }]));
});
