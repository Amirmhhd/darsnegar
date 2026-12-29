import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BRIDGE_DEFAULTS,
  sanitizeBridgeText,
  serializeBridgeState,
  shouldUpdate,
  utf8ByteLength,
} from '../src/lib/bridge-state.js';

const seg = (tStart, text, extra = {}) => ({ tStart, tEnd: tStart + 4000, text, ...extra });

function baseInput(overrides = {}) {
  return {
    status: 'recording',
    clockMs: 754_000,
    nowMs: 1_000_000,
    partial: { tStart: 750_000, text: 'این قسمت رو دقت کنین' },
    recentFinals: [
      seg(700_000, 'امروز درباره انتگرال صحبت می‌کنیم'),
      seg(720_000, 'بچه ها این تو امتحان میاد', { flagged: true, keywords: ['امتحان'] }),
    ],
    flagged: [
      seg(720_000, 'بچه ها این تو امتحان میاد', { id: 'f1', keywords: ['امتحان'], slideStatus: 'linked' }),
    ],
    slides: { count: 12, last: { tMs: 718_000, reason: 'important' } },
    stats: { lagMs: 320, droppedMs: 0 },
    settings: { mode: 'hidden', size: 'm', position: 'bottom-start', opacity: 0.9 },
    ...overrides,
  };
}

test('basic shape: attrs, text sections, json, Persian preserved', () => {
  const out = serializeBridgeState(baseInput());
  assert.equal(out.attrs['data-darsnegar-status'], 'recording');
  assert.equal(out.attrs['data-darsnegar-flagged'], '1');
  assert.equal(out.attrs['data-darsnegar-slides'], '12');
  assert.equal(out.attrs['data-darsnegar-clock'], '12:34');
  assert.match(out.text, /⭐ Important moments \(1\):/);
  assert.match(out.text, /⭐ \[12:00\] بچه ها این تو امتحان میاد \(امتحان\)/);
  assert.match(out.text, /\[11:40\] امروز درباره انتگرال صحبت می‌کنیم/);
  assert.match(out.text, /🎙 \[12:30\] این قسمت رو دقت کنین/);
  assert.equal(out.json.format, 'darsnegar-bridge');
  assert.equal(out.json.flagged[0].at, '12:00');
  assert.equal(out.json.slides.last.reason, 'important');
  assert.ok(out.meta.hash);
});

test('empty/idle state renders cleanly', () => {
  const out = serializeBridgeState({ status: 'idle' });
  assert.match(out.text, /status=idle/);
  assert.match(out.text, /\(none yet\)/);
  assert.match(out.text, /\(no speech yet\)/);
  assert.equal(out.json.partial, null);
  assert.deepEqual(out.json.flagged, []);
  const empty = serializeBridgeState();
  assert.equal(empty.json.status, 'idle');
  const garbage = serializeBridgeState({ status: 'hacked', clockMs: NaN, flagged: 'x', recentFinals: [null, 42, {}] });
  assert.equal(garbage.json.status, 'idle');
  assert.equal(garbage.json.clockMs, 0);
});

test('caps: transcript tail, flagged max, char budgets, omitted counts', () => {
  const finals = Array.from({ length: 200 }, (_, i) => seg(i * 5000, `جمله شماره ${i} ` + 'متن '.repeat(30)));
  const flagged = Array.from({ length: 60 }, (_, i) =>
    seg(i * 9000, `نکته مهم ${i}`, { id: `f${i}`, keywords: ['مهم'] }));
  const out = serializeBridgeState(baseInput({ recentFinals: finals, flagged }));
  assert.ok(out.json.transcript.length <= BRIDGE_DEFAULTS.maxTranscriptSegments);
  assert.ok(out.json.flagged.length <= BRIDGE_DEFAULTS.maxFlagged);
  assert.equal(out.json.flaggedTotal, 60);
  assert.ok(out.json.flaggedOmitted >= 40);
  // Most recent flagged kept, chronological order.
  assert.equal(out.json.flagged.at(-1).id, 'f59');
  const times = out.json.flagged.map((s) => s.tStart);
  assert.deepEqual(times, [...times].sort((a, b) => a - b));
  assert.match(out.text, /earlier flagged moment\(s\) omitted/);
  assert.match(out.text, /earlier segment\(s\) omitted/);
});

test('hard byte caps on text and json, truncation markers', () => {
  const big = 'این یک جمله خیلی طولانی است که بارها تکرار می‌شود '.repeat(20);
  const finals = Array.from({ length: 100 }, (_, i) => seg(i * 5000, big));
  const flagged = Array.from({ length: 50 }, (_, i) => seg(i * 9000, big, { id: `f${i}` }));
  const out = serializeBridgeState(baseInput({ recentFinals: finals, flagged, partial: big }));
  assert.ok(utf8ByteLength(out.text) <= BRIDGE_DEFAULTS.maxTextBytes,
    `text ${utf8ByteLength(out.text)} > cap`);
  assert.ok(utf8ByteLength(JSON.stringify(out.json)) <= BRIDGE_DEFAULTS.maxJsonBytes);
  // Per-segment caps applied.
  for (const s of out.json.transcript) assert.ok([...s.text].length <= BRIDGE_DEFAULTS.maxSegmentChars);
  for (const s of out.json.flagged) assert.ok([...s.text].length <= BRIDGE_DEFAULTS.maxFlaggedSegmentChars);
  assert.ok([...out.json.partial.text].length <= BRIDGE_DEFAULTS.maxPartialChars);
});

test('flagged priority: transcript sheds before flagged under byte pressure', () => {
  const big = 'متن طولانی '.repeat(60);
  const finals = Array.from({ length: 30 }, (_, i) => seg(i * 5000, big));
  const flagged = [seg(1000, 'این تو امتحان میاد حتما', { id: 'keep-me', keywords: ['امتحان'] })];
  const out = serializeBridgeState(baseInput({ recentFinals: finals, flagged }),
    { maxTextBytes: 1500 });
  assert.ok(utf8ByteLength(out.text) <= 1500);
  assert.match(out.text, /این تو امتحان میاد حتما/);
});

test('partial handling: only while recording, string form, settings toggle', () => {
  assert.equal(serializeBridgeState(baseInput({ status: 'stopped' })).json.partial, null);
  const strForm = serializeBridgeState(baseInput({ partial: 'نیمه جمله' }));
  assert.equal(strForm.json.partial.text, 'نیمه جمله');
  const hidden = serializeBridgeState(baseInput({
    settings: { mode: 'hidden', showPartial: false },
  }));
  assert.equal(hidden.json.partial, null);
  assert.doesNotMatch(hidden.text, /🎙/);
});

test('settings normalized; mode off withholds content', () => {
  const out = serializeBridgeState(baseInput({
    settings: { mode: 'off', size: 'huge', position: 'middle', opacity: 7 },
  }));
  assert.equal(out.json.settings.size, 'm');
  assert.equal(out.json.settings.position, 'bottom-start');
  assert.equal(out.json.settings.opacity, 1);
  assert.match(out.text, /bridge off/);
  assert.doesNotMatch(out.text, /امتحان میاد/);
  assert.deepEqual(out.json.flagged, []);
  assert.deepEqual(out.json.transcript, []);
  assert.equal(out.json.partial, null);
  assert.equal(out.attrs['data-darsnegar-mode'], 'off');
});

test('token stripping: sourceUrl/title never read, URLs in speech scrubbed', () => {
  const out = serializeBridgeState(baseInput({
    sourceUrl: 'https://class.example/join?token=SECRET123',
    sourceTitle: 'کلاس با توکن SECRET123',
    recentFinals: [seg(1000, 'لینک اینه https://x.example/j?token=SECRET123 ببینین')],
    flagged: [seg(2000, 'امتحان https://x.example/?t=SECRET123', { id: 'f' })],
    partial: 'برو https://x.example/?token=SECRET123',
  }));
  const everything = out.text + JSON.stringify(out.json) + JSON.stringify(out.attrs);
  assert.doesNotMatch(everything, /SECRET123/);
  assert.doesNotMatch(everything, /class\.example/);
  assert.match(out.text, /\[link\]/);
});

test('control/bidi chars stripped, ZWNJ preserved, plain text only', () => {
  const dirty = 'می\u200Cخواهم \u202Eevil\u202C \u0007\u001B[31m <script>alert(1)</script>';
  const clean = sanitizeBridgeText(dirty);
  assert.match(clean, /می\u200Cخواهم/);
  assert.doesNotMatch(clean, /[\u202A-\u202E\u0007\u001B]/);
  const out = serializeBridgeState(baseInput({ recentFinals: [seg(0, dirty)] }));
  assert.doesNotMatch(out.text, /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u202A-\u202E]/);
  // Markup stays literal text; consumer renders via textContent.
  assert.match(out.text, /<script>/);
});

test('flagged dedupe: partial+final double-flag shows once', () => {
  const out = serializeBridgeState(baseInput({
    flagged: [
      seg(720_000, 'این تو امتحان میاد', { id: 'same' }),
      seg(720_000, 'این تو امتحان میاد', { id: 'same' }),
      seg(730_000, 'این مهمه شاید بیاد'),
      seg(730_000, 'این مهمه شاید بیاد'),
    ],
  }));
  assert.equal(out.json.flaggedTotal, 2);
  assert.equal(out.json.flagged.length, 2);
});

test('deterministic ordering regardless of input order', () => {
  const a = serializeBridgeState(baseInput({
    recentFinals: [seg(3000, 'سوم'), seg(1000, 'اول'), seg(2000, 'دوم')],
  }));
  assert.deepEqual(a.json.transcript.map((s) => s.text), ['اول', 'دوم', 'سوم']);
  const b = serializeBridgeState(baseInput({
    recentFinals: [seg(1000, 'اول'), seg(2000, 'دوم'), seg(3000, 'سوم')],
  }));
  assert.equal(a.meta.hash, b.meta.hash);
});

test('shouldUpdate: dedupe, throttle ~2/s, flag/status bypass', () => {
  const first = serializeBridgeState(baseInput({ nowMs: 10_000 }));
  assert.equal(shouldUpdate(null, first, 10_000), true);

  // Identical content, clock ticked: no update.
  const ticked = serializeBridgeState(baseInput({ nowMs: 11_000, clockMs: 755_000 }));
  assert.equal(ticked.meta.hash, first.meta.hash);
  assert.equal(shouldUpdate(first, ticked, 11_000), false);

  // Partial changed within throttle window: wait.
  const changed = serializeBridgeState(baseInput({
    nowMs: 10_200, partial: { tStart: 750_000, text: 'جمله عوض شد' },
  }));
  assert.equal(shouldUpdate(first, changed, 10_200), false);
  // After 500ms: update.
  assert.equal(shouldUpdate(first, changed, 10_500), true);

  // New flag bypasses the 500ms throttle subject to the spec's 250ms
  // floor (flag-per-partial storms must not spam DOM writes).
  const newFlag = serializeBridgeState(baseInput({
    nowMs: 10_100,
    flagged: [
      seg(720_000, 'بچه ها این تو امتحان میاد', { id: 'f1' }),
      seg(752_000, 'این رو حتما بخونین', { id: 'f2' }),
    ],
  }));
  assert.equal(shouldUpdate(first, newFlag, 10_100), false);
  assert.equal(shouldUpdate(first, newFlag, 10_250), true);

  // Status change bypasses throttle.
  const stopped = serializeBridgeState(baseInput({ nowMs: 10_100, status: 'stopped', partial: null }));
  assert.equal(shouldUpdate(first, stopped, 10_100), true);

  // Meta-only prev/next also accepted.
  assert.equal(shouldUpdate(first.meta, changed.meta, 10_200), false);
  assert.equal(shouldUpdate(first.meta, changed.meta, 10_600), true);
});

test('huge 2h session stays capped and fast', () => {
  const finals = Array.from({ length: 1500 }, (_, i) =>
    seg(i * 4800, `جمله ${i} از کلاس امروز درباره موضوع درس و مثال‌های آن`));
  const flagged = Array.from({ length: 120 }, (_, i) =>
    seg(i * 60_000, `نکته امتحانی ${i} این رو حتما بخونین`, { id: `f${i}` }));
  const start = performance.now();
  const out = serializeBridgeState(baseInput({
    clockMs: 7_200_000, recentFinals: finals, flagged,
    slides: { count: 600, last: { tMs: 7_190_000, reason: 'periodic', likelyBlack: true } },
  }));
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 50, `serialize took ${elapsed}ms`);
  assert.ok(utf8ByteLength(out.text) <= BRIDGE_DEFAULTS.maxTextBytes);
  assert.ok(utf8ByteLength(JSON.stringify(out.json)) <= BRIDGE_DEFAULTS.maxJsonBytes);
  assert.equal(out.json.flaggedTotal, 120);
  assert.equal(out.json.slides.last.likelyBlack, true);
  assert.match(out.text, /clock=\[2:00:00\]/);
});

test('slides input forms: array, count, object', () => {
  const arr = serializeBridgeState(baseInput({
    slides: [{ tMs: 1000, reason: 'periodic' }, { tMs: 9000, reason: 'important' }],
  }));
  assert.equal(arr.json.slides.count, 2);
  assert.equal(arr.json.slides.last.tMs, 9000);
  const num = serializeBridgeState(baseInput({ slides: 7 }));
  assert.equal(num.json.slides.count, 7);
  assert.equal(num.json.slides.last, undefined);
});
