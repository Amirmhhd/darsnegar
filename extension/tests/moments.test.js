import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMomentGate,
  planSlideLink,
  mergeMomentIntoSlide,
  momentSlidePatch,
  missedMoment,
  MOMENT_DEFAULTS,
} from '../src/lib/moments.js';

const flag = (gate, nowMs, seg, extra = {}) =>
  gate.request({ nowMs, segmentId: seg, keywords: ['امتحان'], ...extra });

test('first flag shoots immediately, recordShot stamps slide + segments', () => {
  const gate = createMomentGate();
  const d = flag(gate, 60_000, 's:1');
  assert.equal(d.action, 'shoot');
  assert.equal(d.reason, 'flagged');
  assert.equal(d.delayMs, 0);
  assert.deepEqual(d.segmentIds, ['s:1']);

  const shot = gate.recordShot({ nowMs: 60_100, slideId: 'slide-1', momentId: d.momentId });
  assert.equal(shot.slideId, 'slide-1');
  assert.deepEqual(shot.segmentIds, ['s:1']);
  assert.deepEqual(shot.keywords, ['امتحان']);
  assert.equal(shot.shotsTaken, 1);
  assert.equal(shot.capRemaining, MOMENT_DEFAULTS.cap - 1);
  assert.equal(gate.stats().hasOpen, false);
});

test('burst: flags while a shot is scheduled coalesce into it', () => {
  const gate = createMomentGate();
  const first = flag(gate, 0, 's:1');
  const second = gate.request({ nowMs: 200, segmentId: 's:2', keywords: ['مهم'] });
  assert.equal(second.action, 'coalesce');
  assert.equal(second.reason, 'scheduled-burst');
  assert.equal(second.momentId, first.momentId);
  assert.deepEqual(second.segmentIds, ['s:1', 's:2']);
  assert.deepEqual(second.keywords, ['امتحان', 'مهم']);

  const shot = gate.recordShot({ nowMs: 300, slideId: 'slide-1', momentId: first.momentId });
  assert.deepEqual(shot.segmentIds, ['s:1', 's:2']);
  assert.equal(shot.shotsTaken, 1); // one screenshot for the whole burst
});

test('cooldown: flags within 10s of the shot link to it, after that shoot again', () => {
  const gate = createMomentGate();
  const d = flag(gate, 0, 's:1');
  gate.recordShot({ nowMs: 100, slideId: 'slide-1', momentId: d.momentId });

  const during = flag(gate, 5_000, 's:2');
  assert.equal(during.action, 'coalesce');
  assert.equal(during.reason, 'cooldown');
  assert.equal(during.linkSlideId, 'slide-1');
  assert.deepEqual(during.segmentIds, ['s:1', 's:2']);

  const after = flag(gate, 100 + MOMENT_DEFAULTS.cooldownMs, 's:3');
  assert.equal(after.action, 'shoot');
  assert.deepEqual(after.segmentIds, ['s:3']);
});

test('manual ⭐ bypasses cooldown but not quota pacing', () => {
  const gate = createMomentGate();
  const d = flag(gate, 0, 's:1');
  gate.recordShot({ nowMs: 100, slideId: 'slide-1', momentId: d.momentId });

  const manual = gate.request({ nowMs: 300, segmentId: 's:2', source: 'manual' });
  assert.equal(manual.action, 'shoot');
  assert.equal(manual.reason, 'manual');
  // Last capture at 100, quota 600 => not before 700.
  assert.equal(manual.notBeforeMs, 700);
  assert.equal(manual.delayMs, 400);
});

test('quota pacing: periodic captures push the important shot out', () => {
  const gate = createMomentGate();
  gate.noteCapture(10_000); // periodic slide loop just shot
  const d = flag(gate, 10_200, 's:1');
  assert.equal(d.action, 'shoot');
  assert.equal(d.notBeforeMs, 10_600);
  assert.equal(d.delayMs, 400);

  // A flag during the quota wait coalesces instead of queueing a 2nd shot.
  const burst = flag(gate, 10_300, 's:2');
  assert.equal(burst.action, 'coalesce');
  assert.equal(burst.delayMs, 300);
});

test('cap: important shots stop at the cap, first hit is flagged for a notice', () => {
  const gate = createMomentGate({ cap: 2, cooldownMs: 0 });
  for (const [t, seg] of [[0, 's:1'], [10_000, 's:2']]) {
    const d = flag(gate, t, seg);
    assert.equal(d.action, 'shoot');
    gate.recordShot({ nowMs: t + 100, slideId: `slide-${seg}`, momentId: d.momentId });
  }
  const capped = flag(gate, 20_000, 's:3');
  assert.equal(capped.action, 'skip');
  assert.equal(capped.reason, 'cap');
  assert.equal(capped.firstCapHit, true);
  const cappedAgain = flag(gate, 30_000, 's:4');
  assert.equal(cappedAgain.action, 'skip');
  assert.equal(cappedAgain.firstCapHit, false); // notice once, never spam
  assert.equal(gate.stats().capRemaining, 0);
});

test('cap does not block cooldown linking (no new shot needed)', () => {
  const gate = createMomentGate({ cap: 1 });
  const d = flag(gate, 0, 's:1');
  gate.recordShot({ nowMs: 100, slideId: 'slide-1', momentId: d.momentId });
  const linked = flag(gate, 2_000, 's:2');
  assert.equal(linked.action, 'coalesce');
  assert.equal(linked.linkSlideId, 'slide-1');
});

test('hidden tab: moment pends, burst coalesces, flush on return', () => {
  const gate = createMomentGate();
  const d = flag(gate, 0, 's:1', { tabVisible: false });
  assert.equal(d.action, 'pending');
  assert.equal(d.reason, 'tab-hidden');

  const burst = gate.request({ nowMs: 3_000, segmentId: 's:2', keywords: ['مهم'], tabVisible: false });
  assert.equal(burst.action, 'coalesce');
  assert.equal(burst.reason, 'pending-burst');
  assert.deepEqual(burst.segmentIds, ['s:1', 's:2']);

  const flush = gate.onTabVisible(20_000);
  assert.equal(flush.action, 'shoot');
  assert.equal(flush.reason, 'pending-flush');
  assert.deepEqual(flush.segmentIds, ['s:1', 's:2']);

  const shot = gate.recordShot({ nowMs: 20_100, slideId: 'slide-1', momentId: flush.momentId });
  assert.equal(shot.delayedMs, 20_100); // honest about the delay
});

test('hidden tab: stale pending expires as missed, never shoots late silently', () => {
  const gate = createMomentGate({ pendingTtlMs: 60_000 });
  flag(gate, 0, 's:1', { tabVisible: false });
  const expired = gate.onTabVisible(60_001);
  assert.equal(expired.action, 'skip');
  assert.equal(expired.reason, 'pending-expired');
  assert.deepEqual(expired.segmentIds, ['s:1']); // caller marks these missed
  assert.equal(gate.stats().hasOpen, false);

  // Gate is usable again after expiry.
  assert.equal(flag(gate, 61_000, 's:2').action, 'shoot');
});

test('onTabVisible with nothing pending is a no-op skip', () => {
  const gate = createMomentGate();
  assert.deepEqual(gate.onTabVisible(1_000).action, 'skip');
  assert.equal(gate.onTabVisible(1_000).reason, 'no-pending');
});

test('failOpen clears the moment without counting the cap', () => {
  const gate = createMomentGate({ cap: 1, cooldownMs: 0 });
  const d = flag(gate, 0, 's:1');
  const failed = gate.failOpen('permission-revoked');
  assert.equal(failed.momentId, d.momentId);
  assert.equal(failed.missedReason, 'permission-revoked');
  assert.deepEqual(failed.segmentIds, ['s:1']);
  assert.equal(gate.stats().shotsTaken, 0);
  assert.equal(gate.failOpen(), null);
  // Next flag can still shoot (cap untouched).
  assert.equal(flag(gate, 1_000, 's:2').action, 'shoot');
});

test('snapshot/restore survives a service-worker restart mid-burst', () => {
  const gate = createMomentGate();
  const d = flag(gate, 0, 's:1', { tabVisible: false });
  gate.noteCapture(500);

  const restored = createMomentGate({}, JSON.parse(JSON.stringify(gate.snapshot())));
  assert.equal(restored.stats().hasOpen, true);
  assert.equal(restored.stats().openState, 'pending');
  const flush = restored.onTabVisible(5_000);
  assert.equal(flush.action, 'shoot');
  assert.equal(flush.momentId, d.momentId);
  assert.deepEqual(flush.segmentIds, ['s:1']);
});

test('recordShot rejects stale moment ids and bad input', () => {
  const gate = createMomentGate();
  flag(gate, 0, 's:1');
  assert.throws(() => gate.recordShot({ nowMs: 100, slideId: 'x', momentId: 'moment-99' }), /stale/);
  assert.throws(() => gate.recordShot({ nowMs: 100, slideId: '' }), TypeError);
  assert.throws(() => gate.request({ nowMs: NaN }), TypeError);
  assert.throws(() => gate.request({ nowMs: 0, source: 'auto' }), TypeError);
  assert.throws(() => createMomentGate({ cap: 0 }), TypeError);
});

test('dedupe-link: identical slide links existing, changed slide stores new', () => {
  const dup = planSlideLink({
    isDuplicate: true, lastSlideId: 'slide-7',
    segmentIds: ['s:9'], keywords: ['امتحان'], sources: ['keyword'], atMs: 90_000,
  });
  assert.equal(dup.action, 'link-existing');
  assert.equal(dup.slideId, 'slide-7');
  assert.equal(dup.patch.reason, 'important');
  assert.equal(dup.patch.segmentId, 's:9');
  assert.deepEqual(dup.patch.segmentIds, ['s:9']);
  assert.deepEqual(dup.patch.keywords, ['امتحان']);

  const fresh = planSlideLink({ isDuplicate: false, lastSlideId: 'slide-7', segmentIds: ['s:9'] });
  assert.equal(fresh.action, 'store-new');
  assert.equal(fresh.slideId, null);

  // Duplicate hash but no last slide on record: must store, never link air.
  const orphan = planSlideLink({ isDuplicate: true, lastSlideId: null, segmentIds: ['s:9'] });
  assert.equal(orphan.action, 'store-new');
});

test('mergeMomentIntoSlide unions metadata and preserves the blob', () => {
  const blob = { fake: 'jpeg' };
  const slide = {
    id: 'slide-7', tMs: 80_000, hash: 'abc', blob,
    reason: 'important', segmentId: 's:1', segmentIds: ['s:1'],
    keywords: ['مهم'], sources: ['keyword'], importantAtMs: 80_000,
  };
  const merged = mergeMomentIntoSlide(slide, {
    segmentIds: ['s:2', 's:1'], keywords: ['امتحان', 'مهم'], sources: ['manual'], atMs: 95_000,
  });
  assert.equal(merged.blob, blob);
  assert.equal(merged.segmentId, 's:1'); // primary stays the first link
  assert.deepEqual(merged.segmentIds, ['s:1', 's:2']);
  assert.deepEqual(merged.keywords, ['مهم', 'امتحان']);
  assert.deepEqual(merged.sources, ['keyword', 'manual']);
  assert.equal(merged.importantAtMs, 80_000); // earliest kept
  assert.equal(merged.lastImportantAtMs, 95_000);
  assert.equal(slide.segmentIds.length, 1); // original untouched
});

test('momentSlidePatch upgrades a periodic slide; missedMoment is honest', () => {
  const patch = momentSlidePatch({
    segmentIds: ['s:3'], keywords: ['حتماً'], sources: ['keyword'], atMs: 10_000,
    existing: { id: 'slide-2', tMs: 8_000 },
  });
  assert.equal(patch.reason, 'important');
  assert.equal(patch.segmentId, 's:3');

  const missed = missedMoment({ segmentIds: ['s:3'], keywords: ['حتماً'], atMs: 10_000, reason: 'tab-hidden' });
  assert.equal(missed.slideStatus, 'missed');
  assert.equal(missed.missedReason, 'tab-hidden');
});

test('long class: 2h of flags every 30s stays capped and bounded', () => {
  const gate = createMomentGate();
  let shoots = 0;
  for (let t = 0; t <= 2 * 3600_000; t += 30_000) {
    const d = flag(gate, t, `s:${t}`);
    if (d.action === 'shoot') {
      shoots += 1;
      gate.recordShot({ nowMs: t + 100, slideId: `slide-${shoots}`, momentId: d.momentId });
    }
  }
  assert.equal(shoots, MOMENT_DEFAULTS.cap);
  assert.equal(gate.stats().shotsTaken, MOMENT_DEFAULTS.cap);
});
