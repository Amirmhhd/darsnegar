// Important-moment screenshot gate. Pure logic, no chrome.* APIs: the
// service worker owns captureVisibleTab/IndexedDB and asks this module
// "shoot, coalesce, pend, or skip?" whenever a flagged final segment (or
// Amir's manual ⭐ button) lands. All times are session-clock ms, injected
// by the caller, so the whole policy is unit-testable and snapshot-able
// into chrome.storage.session across service-worker suspension.
//
// Policy (see docs/IMPORTANT-MOMENTS.md):
// - Burst coalescing: flags within `cooldownMs` of the last important shot
//   link to that shot instead of taking another screenshot.
// - Quota pacing: captureVisibleTab allows 2 calls/s; every capture (this
//   gate's and the periodic slide loop's, via noteCapture) is spaced at
//   least `quotaMs` apart. A 'shoot' decision carries notBeforeMs/delayMs.
// - Hidden tab: the moment pends; onTabVisible() flushes it if it is still
//   fresh (pendingTtlMs), otherwise reports it missed — never silently.
// - Cap: at most `cap` important shots per session (they also count toward
//   the total slide cap, enforced by the caller).
// - Manual marks bypass the cooldown (Amir asked, shoot) but not the
//   quota, the cap, or the hidden-tab rule.

export const MOMENT_DEFAULTS = Object.freeze({
  cooldownMs: 10_000, // flags this close together = one screenshot
  quotaMs: 600, // > 500ms => safely under captureVisibleTab's 2/s quota
  cap: 100, // important shots per session (~1/min over a 2h class)
  pendingTtlMs: 120_000, // hidden-tab moment older than this = missed
});

function checkTime(nowMs, name = 'nowMs') {
  if (!Number.isFinite(nowMs) || nowMs < 0) {
    throw new TypeError(`${name} must be a finite number >= 0, got ${nowMs}`);
  }
  return nowMs;
}

function cleanKeywords(keywords) {
  if (!Array.isArray(keywords)) return [];
  return [...new Set(keywords.filter((k) => typeof k === 'string' && k.trim()))];
}

function union(a, b) {
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}

/**
 * @param {Partial<typeof MOMENT_DEFAULTS>} [options]
 * @param {object} [saved] previous gate.snapshot() (SW restart restore)
 */
export function createMomentGate(options = {}, saved = null) {
  const opts = { ...MOMENT_DEFAULTS, ...options };
  for (const key of ['cooldownMs', 'quotaMs', 'pendingTtlMs']) {
    if (!Number.isFinite(opts[key]) || opts[key] < 0) {
      throw new TypeError(`${key} must be a finite number >= 0, got ${opts[key]}`);
    }
  }
  if (!Number.isInteger(opts.cap) || opts.cap <= 0) {
    throw new TypeError(`cap must be a positive integer, got ${opts.cap}`);
  }

  // State. `open` is the one moment currently scheduled or pending; there
  // is never more than one, which is what makes bursts coalesce.
  let seq = 0;
  let shotsTaken = 0;
  let lastCaptureMs = null; // any captureVisibleTab call, incl. periodic
  let lastImportant = null; // {momentId, atMs, slideId, segmentIds, keywords, sources}
  let open = null; // {momentId, state:'scheduled'|'pending', firstAtMs, segmentIds, keywords, sources, notBeforeMs}
  let capWarned = false;

  // NB: param is `saved`, not `snapshot` — the inner snapshot() function
  // declaration would hoist over a same-named parameter and eat the restore.
  if (saved && typeof saved === 'object') {
    seq = Number.isInteger(saved.seq) ? saved.seq : 0;
    shotsTaken = Number.isInteger(saved.shotsTaken) ? saved.shotsTaken : 0;
    lastCaptureMs = Number.isFinite(saved.lastCaptureMs) ? saved.lastCaptureMs : null;
    lastImportant = saved.lastImportant ?? null;
    open = saved.open ?? null;
    capWarned = !!saved.capWarned;
  }

  function quotaNotBefore(nowMs) {
    return lastCaptureMs === null ? nowMs : Math.max(nowMs, lastCaptureMs + opts.quotaMs);
  }

  function decision(action, reason, extra = {}) {
    return {
      action, // 'shoot' | 'coalesce' | 'pending' | 'skip'
      reason,
      momentId: extra.momentId ?? null,
      segmentIds: extra.segmentIds ?? [],
      keywords: extra.keywords ?? [],
      sources: extra.sources ?? [],
      linkSlideId: extra.linkSlideId ?? null,
      notBeforeMs: extra.notBeforeMs ?? null,
      delayMs: extra.delayMs ?? 0,
      firstCapHit: !!extra.firstCapHit,
    };
  }

  /**
   * A flagged segment (source 'keyword') or manual ⭐ (source 'manual')
   * wants a screenshot now.
   * @param {{nowMs:number, segmentId?:string|null, keywords?:string[],
   *          source?:'keyword'|'manual', tabVisible?:boolean}} input
   */
  function request({ nowMs, segmentId = null, keywords = [], source = 'keyword', tabVisible = true } = {}) {
    checkTime(nowMs);
    if (source !== 'keyword' && source !== 'manual') {
      throw new TypeError(`source must be 'keyword' or 'manual', got ${source}`);
    }
    const segmentIds = segmentId ? [segmentId] : [];
    const kws = cleanKeywords(keywords);

    // 1. A shot is already scheduled/pending: this flag rides along.
    if (open) {
      open.segmentIds = union(open.segmentIds, segmentIds);
      open.keywords = union(open.keywords, kws);
      open.sources = union(open.sources, [source]);
      return decision('coalesce', open.state === 'pending' ? 'pending-burst' : 'scheduled-burst', {
        momentId: open.momentId,
        segmentIds: [...open.segmentIds],
        keywords: [...open.keywords],
        sources: [...open.sources],
        notBeforeMs: open.notBeforeMs,
        delayMs: Math.max(0, (open.notBeforeMs ?? nowMs) - nowMs),
      });
    }

    // 2. Burst cooldown: link to the shot just taken (keyword flags only;
    //    a manual mark is Amir explicitly asking for a fresh shot).
    if (
      source === 'keyword' &&
      lastImportant &&
      nowMs - lastImportant.atMs < opts.cooldownMs
    ) {
      lastImportant.segmentIds = union(lastImportant.segmentIds, segmentIds);
      lastImportant.keywords = union(lastImportant.keywords, kws);
      lastImportant.sources = union(lastImportant.sources, [source]);
      return decision('coalesce', 'cooldown', {
        momentId: lastImportant.momentId,
        segmentIds: [...lastImportant.segmentIds],
        keywords: [...lastImportant.keywords],
        sources: [...lastImportant.sources],
        linkSlideId: lastImportant.slideId,
      });
    }

    // 3. Session cap on important shots.
    if (shotsTaken >= opts.cap) {
      const firstCapHit = !capWarned;
      capWarned = true;
      return decision('skip', 'cap', { segmentIds, keywords: kws, sources: [source], firstCapHit });
    }

    // 4. Class tab not the active/visible one: pend, don't screenshot
    //    whatever tab Amir is actually looking at.
    seq += 1;
    const momentId = `moment-${seq}`;
    if (!tabVisible) {
      open = {
        momentId, state: 'pending', firstAtMs: nowMs,
        segmentIds, keywords: kws, sources: [source], notBeforeMs: null,
      };
      return decision('pending', 'tab-hidden', {
        momentId, segmentIds, keywords: kws, sources: [source],
      });
    }

    // 5. Shoot, quota-paced.
    const notBeforeMs = quotaNotBefore(nowMs);
    open = {
      momentId, state: 'scheduled', firstAtMs: nowMs,
      segmentIds, keywords: kws, sources: [source], notBeforeMs,
    };
    return decision('shoot', source === 'manual' ? 'manual' : 'flagged', {
      momentId, segmentIds, keywords: kws, sources: [source],
      notBeforeMs, delayMs: notBeforeMs - nowMs,
    });
  }

  /** Class tab became active/visible again: flush or expire the pending moment. */
  function onTabVisible(nowMs) {
    checkTime(nowMs);
    if (!open || open.state !== 'pending') {
      return decision('skip', 'no-pending');
    }
    const moment = open;
    if (nowMs - moment.firstAtMs > opts.pendingTtlMs) {
      open = null;
      return decision('skip', 'pending-expired', {
        momentId: moment.momentId,
        segmentIds: [...moment.segmentIds],
        keywords: [...moment.keywords],
        sources: [...moment.sources],
      });
    }
    if (shotsTaken >= opts.cap) {
      open = null;
      const firstCapHit = !capWarned;
      capWarned = true;
      return decision('skip', 'cap', {
        momentId: moment.momentId,
        segmentIds: [...moment.segmentIds],
        keywords: [...moment.keywords],
        sources: [...moment.sources],
        firstCapHit,
      });
    }
    const notBeforeMs = quotaNotBefore(nowMs);
    open = { ...moment, state: 'scheduled', notBeforeMs };
    return decision('shoot', 'pending-flush', {
      momentId: moment.momentId,
      segmentIds: [...moment.segmentIds],
      keywords: [...moment.keywords],
      sources: [...moment.sources],
      notBeforeMs,
      delayMs: notBeforeMs - nowMs,
    });
  }

  /**
   * The caller took the screenshot (or linked a deduped existing slide —
   * pass that slide's id). Counts against the cap, starts the cooldown,
   * and returns everything needed to stamp the slide + segments.
   */
  function recordShot({ nowMs, slideId, momentId = null } = {}) {
    checkTime(nowMs);
    if (!slideId || typeof slideId !== 'string') {
      throw new TypeError(`slideId must be a non-empty string, got ${slideId}`);
    }
    if (open && momentId && momentId !== open.momentId) {
      throw new Error(`stale momentId ${momentId}, open moment is ${open.momentId}`);
    }
    const moment = open;
    open = null;
    shotsTaken += 1;
    lastCaptureMs = nowMs;
    lastImportant = {
      momentId: moment?.momentId ?? momentId ?? `moment-${++seq}`,
      atMs: nowMs,
      slideId,
      segmentIds: moment ? [...moment.segmentIds] : [],
      keywords: moment ? [...moment.keywords] : [],
      sources: moment ? [...moment.sources] : [],
      firstAtMs: moment?.firstAtMs ?? nowMs,
    };
    return {
      ...lastImportant,
      segmentIds: [...lastImportant.segmentIds],
      keywords: [...lastImportant.keywords],
      sources: [...lastImportant.sources],
      delayedMs: Math.max(0, nowMs - lastImportant.firstAtMs),
      shotsTaken,
      capRemaining: Math.max(0, opts.cap - shotsTaken),
    };
  }

  /**
   * The scheduled shot could not be taken (permission revoked, quota
   * error, session stopped...). Clears the open moment without counting
   * it against the cap; returns it so the caller can mark segments
   * honestly (slideStatus 'missed-…') instead of losing them silently.
   */
  function failOpen(reason = 'capture-failed') {
    if (!open) return null;
    const moment = open;
    open = null;
    return { ...moment, segmentIds: [...moment.segmentIds], keywords: [...moment.keywords], missedReason: reason };
  }

  /** Periodic slide loop took (or attempted) a capture: share the quota clock. */
  function noteCapture(nowMs) {
    checkTime(nowMs);
    lastCaptureMs = lastCaptureMs === null ? nowMs : Math.max(lastCaptureMs, nowMs);
  }

  function snapshot() {
    return JSON.parse(JSON.stringify({
      v: 1, seq, shotsTaken, lastCaptureMs, lastImportant, open, capWarned,
    }));
  }

  function stats() {
    return {
      shotsTaken,
      cap: opts.cap,
      capRemaining: Math.max(0, opts.cap - shotsTaken),
      hasOpen: !!open,
      openState: open?.state ?? null,
      lastImportantAtMs: lastImportant?.atMs ?? null,
      lastImportantSlideId: lastImportant?.slideId ?? null,
    };
  }

  return { request, onTabVisible, recordShot, failOpen, noteCapture, snapshot, stats };
}

/**
 * Metadata patch that turns a slide record into an important-moment slide,
 * merging with whatever moment metadata it already carries (a slide can be
 * linked by several flags over a class). Keeps both `segmentId` (primary,
 * first linked) and `segmentIds` (all linked).
 */
export function momentSlidePatch({ segmentIds = [], keywords = [], sources = [], atMs = null, existing = null } = {}) {
  const mergedSegmentIds = union(
    union(existing?.segmentIds, existing?.segmentId ? [existing.segmentId] : []),
    segmentIds,
  );
  return {
    reason: 'important',
    segmentId: existing?.segmentId ?? mergedSegmentIds[0] ?? null,
    segmentIds: mergedSegmentIds,
    keywords: union(existing?.keywords, cleanKeywords(keywords)),
    sources: union(existing?.sources, sources),
    importantAtMs: existing?.importantAtMs ?? atMs,
    lastImportantAtMs: atMs ?? existing?.lastImportantAtMs ?? null,
  };
}

/** New slide record (blob preserved) with moment metadata merged in. */
export function mergeMomentIntoSlide(slide, moment) {
  if (!slide || typeof slide !== 'object') throw new TypeError('slide must be an object');
  return { ...slide, ...momentSlidePatch({ ...moment, existing: slide }) };
}

/**
 * Dedupe interaction: the important shot came out identical to the last
 * kept slide. Don't store a duplicate blob — link the existing slide to
 * the segment(s) and upgrade its metadata to reason 'important'. If the
 * slide changed (or there is no last slide), store the new capture.
 *
 * @param {{isDuplicate:boolean, lastSlideId?:string|null,
 *          segmentIds?:string[], keywords?:string[], sources?:string[],
 *          atMs?:number|null, existing?:object|null}} input
 * @returns {{action:'link-existing'|'store-new', slideId:string|null, patch:object}}
 */
export function planSlideLink({ isDuplicate, lastSlideId = null, segmentIds = [], keywords = [], sources = [], atMs = null, existing = null } = {}) {
  const patch = momentSlidePatch({ segmentIds, keywords, sources, atMs, existing });
  if (isDuplicate && lastSlideId) {
    return { action: 'link-existing', slideId: lastSlideId, patch };
  }
  return { action: 'store-new', slideId: null, patch };
}

/**
 * Honest missed-moment marker for segment records / export, e.g.
 * {slideStatus:'missed', missedReason:'tab-hidden'}. The study pack says
 * the screenshot was missed and why instead of implying one exists.
 */
export function missedMoment({ segmentIds = [], keywords = [], sources = [], atMs = null, reason = 'tab-hidden' } = {}) {
  return {
    slideStatus: 'missed',
    missedReason: reason,
    segmentIds: [...segmentIds],
    keywords: cleanKeywords(keywords),
    sources: [...sources],
    atMs,
  };
}
