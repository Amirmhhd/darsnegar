// DarsNegar service worker.
// Owns: side-panel opening, tabCapture stream id, offscreen lifecycle,
// slide screenshots, keyword flagging, IndexedDB writes while recording.
// Session state lives in chrome.storage.session (survives SW suspension);
// in-memory values below are caches only, never the source of truth.

import { DEFAULT_KEYWORDS, matchKeywords } from '../lib/keywords.js';
import { aHash, meanLuminance, isDuplicateSlide, HASH_W, HASH_H } from '../lib/hash.js';
import {
  createMomentGate,
  planSlideLink,
  mergeMomentIntoSlide,
} from '../lib/moments.js';
import * as db from '../lib/db.js';

const SLIDE_INTERVAL_MS = 8000;
const SLIDE_MAX_WIDTH = 1280;
const FLUSH_AFTER_NO_FINAL_MS = 25000; // open segment this long -> flush
const FLUSH_MIN_INTERVAL_MS = 20000; // never flush more often than this
const FLUSH_PARTIAL_FRESH_MS = 35000; // partial must be this recent (open segment)
const START_TIMEOUT_MS = 20000; // model may still be downloading
const STOP_TIMEOUT_MS = 6000;

const DEFAULT_STATE = {
  phase: 'idle', // idle|preparing|ready|starting|recording|stopping|error
  model: 'fa',
  modelReady: false,
  progress: null, // {loaded,total} while model downloads
  sessionId: null,
  lastSessionId: null,
  tabId: null,
  windowId: null,
  startedAt: null,
  clockMs: 0,
  seq: 0,
  segmentCount: 0,
  flaggedCount: 0,
  slideCount: 0,
  lastSlideHash: null,
  lastSlideMean: null, // mean luminance of last kept slide (black vs white)
  lastSlideId: null,
  lastSlideAttemptClockMs: null,
  momentGate: null, // moments.js gate snapshot (survives SW suspension)
  partialMoments: [], // keyword-partial shots awaiting their final segment
  lastPartialTrigger: null, // {tStart, keywords} dedupe for partial triggers
  lastSegmentId: null,
  lastSegmentTEnd: null,
  lastSegmentKeywords: [],
  lastFinalAtMs: null, // session clock when last final landed (flush timer)
  lastPartialAtMs: null, // session clock of latest partial (open segment)
  lastFlushAtMs: null, // session clock of last periodic flush sent
  sourceUrl: null, // origin+path only, never query/fragment (join tokens)
  sourceOrigin: null,
  tabMuted: false,
  autoDiscardDisabled: false,
  slideCapWarned: false,
  segmentCapWarned: false,
  slidesPaused: false, // activeTab revoked / capture failing; audio continues
  captureFailures: 0,
  droppedMs: 0,
  lagMs: 0,
  error: null,
};

// ---- state (storage.session) with a mutation lock ----

let stateChain = Promise.resolve();
function withStateLock(fn) {
  const run = stateChain.then(fn, fn);
  stateChain = run.catch(() => {});
  return run;
}

async function getState() {
  const { state } = await chrome.storage.session.get('state');
  return { ...DEFAULT_STATE, ...(state ?? {}) };
}

function updateState(patch) {
  return withStateLock(async () => {
    const next = { ...(await getState()), ...patch };
    await chrome.storage.session.set({ state: next });
    broadcastState(next);
    return next;
  });
}

// ---- settings (storage.local): keywords + model ----

let keywordsCache = [...DEFAULT_KEYWORDS];

async function loadSettings() {
  const { keywords } = await chrome.storage.local.get('keywords');
  if (Array.isArray(keywords) && keywords.length > 0) keywordsCache = keywords;
}
// Awaited before flagging the first final after SW wake, so a custom
// keyword list is never silently replaced by defaults for early segments.
const settingsReady = loadSettings().catch(() => {});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.keywords) {
    const v = changes.keywords.newValue;
    keywordsCache = Array.isArray(v) && v.length > 0 ? v : [...DEFAULT_KEYWORDS];
  }
});

// ---- ports ----

let panelPort = null;
let panelChain = Promise.resolve();
let offscreenChain = Promise.resolve();
let offscreenPort = null;
let offscreenWaiters = [];

function send(port, msg) {
  if (!port) return false;
  try {
    port.postMessage(msg);
    return true;
  } catch {
    return false; // port already gone; disconnect handler cleans up
  }
}
const sendPanel = (msg) => send(panelPort, msg);
const sendOffscreen = (msg) => send(offscreenPort, msg);

function broadcastState(state) {
  sendPanel({ type: 'state', state });
}

async function broadcastError(message) {
  const state = await updateState({ error: message });
  sendPanel({ type: 'error', message, state });
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'panel') {
    panelPort = port;
    port.onDisconnect.addListener(() => {
      if (panelPort === port) panelPort = null;
    });
    port.onMessage.addListener((msg) => {
      // Serialize: start/stop must not interleave with each other.
      panelChain = panelChain.then(() => handlePanelMessage(msg)).catch((err) => broadcastError(plainError(err)));
    });
    getState().then(broadcastState).catch(() => {});
  } else if (port.name === 'offscreen') {
    offscreenPort = port;
    const waiters = offscreenWaiters;
    offscreenWaiters = [];
    waiters.forEach((resolve) => resolve(port));
    port.onDisconnect.addListener(() => {
      if (offscreenPort === port) offscreenPort = null;
      handleOffscreenGone().catch(() => {});
    });
    port.onMessage.addListener((msg) => {
      // Serialize: segment seq/counts are read-modify-write on state.
      offscreenChain = offscreenChain
        .then(() => handleOffscreenMessage(msg))
        .catch((err) => broadcastError(plainError(err)));
    });
  }
});

function waitForOffscreenPort(timeoutMs) {
  if (offscreenPort) return Promise.resolve(offscreenPort);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('offscreen document did not connect')), timeoutMs);
    offscreenWaiters.push((port) => {
      clearTimeout(timer);
      resolve(port);
    });
  });
}

function plainError(err) {
  return err?.message ? String(err.message) : String(err);
}

// ---- important-moment gate (lib/moments.js policy, SW owns capture) ----

let gateCache = null;
let gateCacheSessionId = undefined;
let momentTimer = null;
let momentChain = Promise.resolve();

function withMomentLock(fn) {
  const run = momentChain.then(fn, fn);
  momentChain = run.catch(() => {});
  return run;
}

function getGate(state) {
  if (!gateCache || gateCacheSessionId !== state.sessionId) {
    gateCache = createMomentGate({}, state.momentGate ?? null);
    gateCacheSessionId = state.sessionId;
  }
  return gateCache;
}

async function persistGate(state) {
  const gate = getGate(state);
  await updateState({ momentGate: gate.snapshot() });
}

function notice(message) {
  sendPanel({ type: 'notice', message });
}

/** Moment lifecycle for the panel's dedicated line (Integrator B shape). */
function momentNotice(state, message) {
  sendPanel({ type: 'moment', state, message });
}

// ---- action click: remember the class tab, open the panel ----

chrome.action.onClicked.addListener((tab) => {
  // Store before opening: this tab is the one activeTab was granted for.
  chrome.storage.session
    .set({ invokedTab: { tabId: tab.id, windowId: tab.windowId, at: Date.now() } })
    .catch(() => {});
  chrome.sidePanel.open({ windowId: tab.windowId }).catch((err) => {
    console.error('sidePanel.open failed', err);
  });
});

// If the class tab closes mid-recording, stop cleanly instead of hanging.
chrome.tabs.onRemoved.addListener((tabId) => {
  getState()
    .then((state) => {
      if (state.tabId === tabId && (state.phase === 'recording' || state.phase === 'starting')) {
        return stopRecording('تب کلاس بسته شد؛ ضبط متوقف شد.');
      }
    })
    .catch(() => {});
});

// Any-site hardening: watch the class tab itself (never the page/DOM).
// Listeners are top-level so they re-register on every SW wake; all state
// they touch is persisted, nothing lives only in globals.
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  getState()
    .then(async (state) => {
      if (state.tabId !== tabId || !['recording', 'starting'].includes(state.phase)) return;
      if (changeInfo.discarded) {
        await stopRecording('تب کلاس خوابید (discard)؛ ضبط متوقف و ذخیره شد. تب را باز کن و دوباره شروع کن.');
        return;
      }
      if (changeInfo.mutedInfo && changeInfo.mutedInfo.muted !== state.tabMuted) {
        await updateState({ tabMuted: changeInfo.mutedInfo.muted });
        // Follow the user's mute on the offscreen reroute path; the
        // transcript feed is unaffected either way.
        sendOffscreen({ type: 'set-muted', muted: changeInfo.mutedInfo.muted });
        notice(
          changeInfo.mutedInfo.muted
            ? 'تب کلاس بی‌صدا شد؛ صدا پخش نمی‌شود ولی متن ادامه دارد.'
            : 'صدای تب کلاس برگشت.',
        );
      }
      if (changeInfo.url) {
        let origin = null;
        try {
          origin = new URL(changeInfo.url).origin;
        } catch {
          origin = null;
        }
        if (origin && state.sourceOrigin && origin !== state.sourceOrigin) {
          // Cross-origin navigation revokes activeTab: audio capture is
          // maintained across navigations, screenshots are not. Degrade
          // slides only, never transcription.
          await updateState({ slidesPaused: true, sourceOrigin: origin });
          notice('صفحه عوض شد؛ اسلایدها متوقف شد. برای ادامه روی آیکن درس‌نگار در تب کلاس بزن. ضبط متن ادامه دارد.');
        } else if (origin && !state.sourceOrigin) {
          await updateState({ sourceOrigin: origin });
        }
      }
      if (changeInfo.status === 'complete') {
        withMomentLock(() => flushPendingMoment()).catch(() => {});
      }
    })
    .catch(() => {});
});

chrome.tabs.onAttached.addListener((tabId, { newWindowId }) => {
  getState()
    .then(async (state) => {
      if (state.tabId !== tabId || !['recording', 'starting'].includes(state.phase)) return;
      await updateState({ windowId: newWindowId });
      withMomentLock(() => flushPendingMoment()).catch(() => {});
    })
    .catch(() => {});
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  getState()
    .then(async (state) => {
      if (state.tabId !== tabId || state.phase !== 'recording') return;
      if (state.windowId !== windowId) await updateState({ windowId });
      withMomentLock(() => flushPendingMoment()).catch(() => {});
    })
    .catch(() => {});
});

chrome.windows.onFocusChanged.addListener(() => {
  withMomentLock(() => flushPendingMoment()).catch(() => {});
});

// ---- offscreen lifecycle ----

let creatingOffscreen = null; // single in-flight createDocument (double-Start safe)

async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) {
    await waitForOffscreenPort(5000);
    return;
  }
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: 'src/offscreen/offscreen.html',
        // USER_MEDIA: tab audio stream. WORKERS: ASR worker. Never
        // AUDIO_PLAYBACK (closes the doc after 30s of quiet class).
        reasons: ['USER_MEDIA', 'WORKERS'],
        justification: 'Capture class tab audio and run on-device Persian speech recognition.',
      })
      .finally(() => {
        creatingOffscreen = null;
      });
  }
  await creatingOffscreen;
  await waitForOffscreenPort(5000);
}

async function closeOffscreen() {
  sendOffscreen({ type: 'close' });
  // Give the document a moment to terminate its worker, then close it.
  await new Promise((r) => setTimeout(r, 300));
  if (await chrome.offscreen.hasDocument()) {
    await chrome.offscreen.closeDocument();
  }
  offscreenPort = null;
}

// ---- panel commands ----

async function handlePanelMessage(msg) {
  switch (msg?.type) {
    case 'get-state':
      broadcastState(await getState());
      break;
    case 'prepare':
      await prepareModel(msg.model);
      break;
    case 'start':
      await startRecording(msg);
      break;
    case 'stop':
      await stopRecording();
      break;
    case 'mark-moment':
      await markMoment();
      break;
    case 'cancel-prepare': {
      const state = await getState();
      if (['recording', 'starting', 'stopping'].includes(state.phase)) {
        notice('اول ضبط را متوقف کن.');
        break;
      }
      // Closing the offscreen doc terminates the worker, which aborts an
      // in-flight model download. (Offscreen 'stop' during preparing does
      // not reach the worker, so close is the honest cancel.)
      await closeOffscreen();
      await updateState({ phase: 'idle', modelReady: false, progress: null, error: null });
      notice('آماده‌سازی مدل لغو شد.');
      break;
    }
    case 'close-model': {
      const state = await getState();
      if (state.phase === 'recording' || state.phase === 'starting' || state.phase === 'stopping') {
        sendPanel({ type: 'notice', message: 'اول ضبط را متوقف کن.' });
        break;
      }
      await closeOffscreen();
      await updateState({ phase: 'idle', modelReady: false, progress: null, error: null });
      break;
    }
    case 'set-model': {
      const state = await getState();
      if (msg.model === state.model) break;
      if (['recording', 'starting', 'stopping'].includes(state.phase)) {
        sendPanel({ type: 'notice', message: 'وسط ضبط نمی‌شود مدل را عوض کرد.' });
        break;
      }
      await closeOffscreen();
      await updateState({ phase: 'idle', model: msg.model, modelReady: false, progress: null });
      break;
    }
    default:
      break;
  }
}

/** Manual ⭐ (panel button or Alt+M): link the latest segment if it ended
 *  <=20s ago, else a timestamp-only mark. Fire-and-forget so Stop is
 *  never queued behind a screenshot; requestImportantShot re-checks phase. */
async function markMoment() {
  const state = await getState();
  if (state.phase !== 'recording') {
    notice('اول ضبط را شروع کن.');
    return;
  }
  const fresh =
    state.lastSegmentId &&
    state.lastSegmentTEnd !== null &&
    state.clockMs - state.lastSegmentTEnd <= 20_000;
  withMomentLock(() =>
    requestImportantShot({
      segmentId: fresh ? state.lastSegmentId : null,
      keywords: fresh ? state.lastSegmentKeywords : [],
      source: 'manual',
    }),
  ).catch((err) => broadcastError(plainError(err)));
}

chrome.commands.onCommand.addListener((command) => {
  if (command === 'mark-moment') markMoment().catch(() => {});
});

async function prepareModel(model) {
  const state = await getState();
  if (['recording', 'starting', 'preparing', 'stopping'].includes(state.phase)) return;
  if (state.modelReady && state.model === (model ?? state.model)) {
    broadcastState(state);
    return;
  }
  await ensureOffscreen();
  await updateState({ phase: 'preparing', model: model ?? state.model, error: null, progress: null });
  sendOffscreen({ type: 'prepare', model: model ?? state.model });
}

async function restoreAutoDiscardable(tabId) {
  if (!tabId) return;
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: true });
  } catch {
    // Tab already closed; nothing to restore.
  }
}

/** One plain Persian sentence per real cause, with the fix. */
async function startFailureMessage(tabId, tab, err) {
  try {
    const captured = await chrome.tabCapture.getCapturedTabs();
    if (captured?.some((c) => c.tabId === tabId && c.status === 'active')) {
      return 'یک افزونه‌ی دیگر همین حالا دارد صدای این تب را ضبط می‌کند؛ اول آن را متوقف کن، بعد دوباره «شروع» را بزن.';
    }
  } catch {
    // getCapturedTabs unavailable; fall through to other branches.
  }
  const fresh = await chrome.tabs.get(tabId).catch(() => tab);
  if (fresh?.discarded) {
    return 'این تب خوابیده است؛ رویش کلیک کن تا بیدار شود، بعد دوباره «شروع» را بزن.';
  }
  if (fresh?.incognito) {
    return 'این تب ناشناس (Incognito) است؛ در chrome://extensions برای درس‌نگار «اجازه در حالت ناشناس» را فعال کن یا کلاس را در تب معمولی باز کن.';
  }
  if (/^(chrome|chrome-extension|about|edge|devtools):/i.test(fresh?.url ?? '')) {
    return 'این صفحه قابل ضبط نیست. کلاس را در یک تب معمولی کروم باز کن.';
  }
  return `دسترسی به صدای تب ممکن نشد (${plainError(err)}). اول روی تب کلاس آیکن درس‌نگار را بزن، بعد «شروع» را بزن.`;
}

let startWatchdog = null;
let lastProgressAt = 0;
let stopWatchdog = null;

async function startRecording({ tabId, windowId, title } = {}) {
  const state = await getState();
  if (['recording', 'starting', 'stopping'].includes(state.phase)) return;

  // Resolve the class tab. Prefer the tab the toolbar icon was recently
  // clicked on (that click granted activeTab/tabCapture for THAT tab) over
  // the panel window's currently active tab, which may have changed since.
  const INVOKED_FRESH_MS = 10 * 60 * 1000;
  let targetTabId = tabId;
  let targetWindowId = windowId;
  let tab = null;
  const { invokedTab } = await chrome.storage.session.get('invokedTab');
  if (invokedTab?.tabId && Date.now() - (invokedTab.at ?? 0) < INVOKED_FRESH_MS) {
    try {
      tab = await chrome.tabs.get(invokedTab.tabId);
      targetTabId = tab.id;
      targetWindowId = tab.windowId;
    } catch {
      tab = null; // invoked tab closed since; fall back to panel's tab
    }
  }
  if (!targetTabId) {
    await broadcastError('تب کلاس پیدا نشد. روی تب کلاس، آیکن درس‌نگار را بزن و دوباره تلاش کن.');
    return;
  }
  if (!tab) {
    try {
      tab = await chrome.tabs.get(targetTabId);
    } catch {
      await broadcastError('تب کلاس بسته شده است. تب کلاس را باز کن و دوباره تلاش کن.');
      return;
    }
    targetWindowId = tab.windowId;
  }

  // Any-site start checks: plain Persian, before any session exists.
  if (tab.discarded) {
    await broadcastError('این تب خوابیده است؛ رویش کلیک کن تا بیدار شود، بعد دوباره «شروع» را بزن.');
    return;
  }
  const tabUrl = tab.url ?? '';
  if (/^(chrome|chrome-extension|about|edge|devtools|view-source):/i.test(tabUrl)) {
    await broadcastError('این صفحه قابل ضبط نیست. کلاس را در یک تب معمولی کروم باز کن و روی همان تب آیکن درس‌نگار را بزن.');
    return;
  }
  if (tab.mutedInfo?.muted) {
    notice('تب کلاس بی‌صداست؛ درس‌نگار هم صدا را پخش نمی‌کند ولی متن را می‌گیرد. برای شنیدن، صدای تب را باز کن.');
  } else if (tab.audible === false) {
    notice('هنوز صدایی از تب نمی‌آید؛ ضبط شروع می‌شود و هر وقت استاد حرف بزند متن می‌آید.');
  }
  if (/^file:/i.test(tabUrl)) {
    notice('فایل محلی است؛ اگر اسلایدها نیامد، در تنظیمات افزونه «دسترسی به فایل» را فعال کن.');
  }
  // Origin+path only: class links carry join tokens in the query string.
  const sourceUrl = db.sanitizeSourceUrl(tabUrl);
  let sourceOrigin = null;
  try {
    sourceOrigin = new URL(tabUrl).origin;
  } catch {
    sourceOrigin = null;
  }

  // Order matters: stream IDs are single-use and expire in seconds, so the
  // offscreen document and session exist BEFORE getMediaStreamId, and the ID
  // is handed over immediately. Model download happens in parallel inside
  // the offscreen doc; it never sits between stream ID and getUserMedia.
  await ensureOffscreen();

  const sessionId = crypto.randomUUID();
  const startedAt = Date.now();
  await db.putSession({
    id: sessionId,
    title: tab.title || title || '',
    sourceTitle: tab.title || title || '',
    sourceUrl,
    startedAt,
    endedAt: null,
    status: 'recording',
    model: state.model,
    segmentCount: 0,
    flaggedCount: 0,
    slideCount: 0,
  });
  await updateState({
    phase: 'starting',
    sessionId,
    lastSessionId: sessionId,
    tabId: targetTabId,
    windowId: targetWindowId,
    startedAt,
    clockMs: 0,
    seq: 0,
    segmentCount: 0,
    flaggedCount: 0,
    slideCount: 0,
    lastSlideHash: null,
    lastSlideMean: null,
    lastSlideId: null,
    lastSlideAttemptClockMs: null,
    momentGate: null,
    partialMoments: [],
    lastPartialTrigger: null,
    lastSegmentId: null,
    lastSegmentTEnd: null,
    lastSegmentKeywords: [],
    lastFinalAtMs: null,
    lastPartialAtMs: null,
    lastFlushAtMs: null,
    sourceUrl,
    sourceOrigin,
    tabMuted: !!tab.mutedInfo?.muted,
    autoDiscardDisabled: false,
    slideCapWarned: false,
    segmentCapWarned: false,
    slidesPaused: false,
    captureFailures: 0,
    droppedMs: 0,
    lagMs: 0,
    error: null,
  });

  gateCache = null;
  gateCacheSessionId = undefined;
  // A silent background class tab (teacher on break) must not be discarded
  // by Memory Saver mid-session. Restored in finalizeSession.
  try {
    await chrome.tabs.update(targetTabId, { autoDiscardable: false });
    await updateState({ autoDiscardDisabled: true });
  } catch {
    // Best-effort insurance only; capture does not depend on it.
  }

  let streamId;
  try {
    streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId });
  } catch (err) {
    await db.deleteSession(sessionId).catch(() => {});
    await restoreAutoDiscardable(targetTabId);
    await updateState({
      phase: state.modelReady ? 'ready' : 'idle',
      sessionId: null,
      tabId: null,
      windowId: null,
      autoDiscardDisabled: false,
    });
    await broadcastError(await startFailureMessage(targetTabId, tab, err));
    return;
  }
  const sent = sendOffscreen({
    type: 'start',
    streamId,
    sessionId,
    model: state.model,
    muted: !!tab.mutedInfo?.muted, // respect a user-muted tab on reroute
  });
  if (!sent) {
    // Port dead: the stream ID was never consumed and expires unused, no
    // capture started. Fail now with a plain message instead of leaving
    // the user staring at 'starting' until the 20 s watchdog.
    await db.deleteSession(sessionId).catch(() => {});
    await restoreAutoDiscardable(targetTabId);
    await updateState({
      phase: state.modelReady ? 'ready' : 'idle',
      sessionId: null,
      tabId: null,
      windowId: null,
      autoDiscardDisabled: false,
    });
    await broadcastError('ارتباط با بخش صدا قطع شده است؛ یک بار روی آیکن درس‌نگار بزن و دوباره «شروع» را امتحان کن.');
    return;
  }

  clearTimeout(startWatchdog);
  startWatchdog = setTimeout(() => {
    getState()
      .then(async (s) => {
        if (s.phase === 'starting' && s.sessionId === sessionId) {
          // Go through stopRecording: finals are accepted until the
          // offscreen 'stopped' ack finalizes the session.
          await stopRecording('شروع ضبط طول کشید و متوقف شد. دوباره تلاش کن.');
        }
      })
      .catch(() => {});
  }, START_TIMEOUT_MS);
}

async function stopRecording(reason) {
  const state = await getState();
  if (!['recording', 'starting'].includes(state.phase)) return;
  clearTimeout(startWatchdog);
  await updateState({ phase: 'stopping', error: reason ?? state.error });
  // No capture after Stop, ever: cancel any scheduled important shot and
  // mark an open/pending moment honestly missed. Queued behind an
  // in-flight shot if one is already capturing (that shot began pre-Stop).
  clearTimeout(momentTimer);
  momentTimer = null;
  withMomentLock(() => failOpenMoment('session-ended')).catch(() => {});
  // The offscreen port may be disconnected (SW restarted mid-class) while
  // the document is still capturing. Reconnect before sending stop —
  // capture must never continue after the user pressed Stop.
  let sent = sendOffscreen({ type: 'stop' });
  if (!sent) {
    try {
      await ensureOffscreen(); // waits for the port if the doc exists
      sent = sendOffscreen({ type: 'stop' });
    } catch {
      sent = false;
    }
  }
  if (!sent) {
    // Unreachable document: close it outright so tab capture definitely
    // ends, then finalize with whatever segments already landed.
    try {
      if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
    } catch {
      // Already gone; finalize below either way.
    }
    offscreenPort = null;
    await updateState({ modelReady: false });
    await finalizeSession(reason);
    return;
  }
  clearTimeout(stopWatchdog);
  stopWatchdog = setTimeout(() => {
    finalizeSession(reason).catch(() => {});
  }, STOP_TIMEOUT_MS);
}

async function finalizeSession(errorMessage) {
  clearTimeout(startWatchdog);
  clearTimeout(stopWatchdog);
  clearTimeout(momentTimer);
  momentTimer = null;
  // Safety net for paths that finalize without stopRecording (offscreen
  // died, reconcile): an open moment is missed, never shot late.
  await withMomentLock(() => failOpenMoment('session-ended')).catch(() => {});
  const state = await getState();
  if (state.autoDiscardDisabled) await restoreAutoDiscardable(state.tabId);
  if (state.sessionId) {
    await db
      .updateSession(state.sessionId, {
        endedAt: Date.now(),
        status: errorMessage ? 'interrupted' : 'done',
        segmentCount: state.segmentCount,
        flaggedCount: state.flaggedCount,
        slideCount: state.slideCount,
      })
      .catch(() => {});
  }
  await updateState({
    phase: state.modelReady ? 'ready' : 'idle',
    sessionId: null,
    tabId: null,
    windowId: null,
    progress: null,
    partialMoments: [],
    lastPartialTrigger: null,
    lastFinalAtMs: null,
    lastPartialAtMs: null,
    lastFlushAtMs: null,
    autoDiscardDisabled: false,
    error: errorMessage ?? state.error,
  });
  sendPanel({ type: 'session-ended', sessionId: state.lastSessionId });
}

async function handleOffscreenGone() {
  const state = await getState();
  if (['recording', 'starting', 'stopping'].includes(state.phase)) {
    // Document died (crash/closed) mid-class: keep what we have, say so.
    await updateState({ modelReady: false });
    await finalizeSession('ضبط قطع شد (سند صدا بسته شد). متن تا اینجا ذخیره شده است.');
  } else if (state.phase === 'preparing' || state.phase === 'ready') {
    await updateState({ phase: 'idle', modelReady: false, progress: null });
  }
}

// ---- offscreen events ----

async function handleOffscreenMessage(msg) {
  const state = await getState();
  switch (msg?.type) {
    case 'hello': {
      // Offscreen (re)connected, e.g. after SW suspension. Reconcile.
      const offscreenCapturing = ['recording', 'starting', 'stopping'].includes(msg.mode);
      const sameSession = state.sessionId && msg.sessionId === state.sessionId;
      if (offscreenCapturing && sameSession && state.phase === 'stopping') {
        // User already pressed Stop; re-send it over the fresh port.
        sendOffscreen({ type: 'stop' });
      } else if (offscreenCapturing && sameSession) {
        await updateState({ phase: 'recording', clockMs: msg.clockMs ?? state.clockMs, modelReady: !!msg.modelReady });
        // Re-sync reroute mute in case the toggle was missed while the
        // SW was suspended (idempotent in the offscreen doc).
        sendOffscreen({ type: 'set-muted', muted: !!state.tabMuted });
      } else if (offscreenCapturing && !sameSession) {
        // Offscreen is capturing a session the SW doesn't know (SW was
        // idle/reset). Capture must never run unattended: stop it.
        sendOffscreen({ type: 'stop' });
        sendPanel({
          type: 'notice',
          message: 'یک ضبط ناشناخته پیدا و متوقف شد تا صدای تب بدون کنترل گرفته نشود.',
        });
      } else if (['recording', 'starting', 'stopping'].includes(state.phase) && ['idle', 'ready', 'preparing'].includes(msg.mode)) {
        await updateState({ modelReady: !!msg.modelReady });
        await finalizeSession('ضبط قبلی ناتمام ماند؛ متن ذخیره‌شده سر جایش است.');
      } else if (msg.modelReady && !['recording', 'starting', 'stopping'].includes(state.phase)) {
        await updateState({ phase: 'ready', modelReady: true, progress: null });
      }
      break;
    }
    case 'progress': {
      // Throttle: download progress can arrive per chunk; 2/s is plenty UI.
      const now = Date.now();
      if (now - lastProgressAt < 500 && msg.loaded < msg.total) break;
      lastProgressAt = now;
      await updateState({ progress: { loaded: msg.loaded, total: msg.total } });
      break;
    }
    case 'ready': {
      const patch = { modelReady: true, progress: null };
      if (state.phase === 'preparing') patch.phase = 'ready';
      await updateState(patch);
      break;
    }
    case 'recording-started': {
      if (msg.sessionId !== state.sessionId) break;
      clearTimeout(startWatchdog);
      await updateState({
        phase: 'recording',
        clockMs: 0,
        lastFinalAtMs: 0, // flush timer counts from recording start
        lastPartialAtMs: null,
        lastFlushAtMs: null,
      });
      break;
    }
    case 'partial':
      if (msg.sessionId === state.sessionId) {
        sendPanel(msg);
        // Open-segment evidence for the periodic flush. Throttled: a
        // 5 s granularity is plenty and partials can arrive rapidly.
        if (
          state.phase === 'recording' &&
          (state.lastPartialAtMs === null || state.clockMs - state.lastPartialAtMs >= 5000)
        ) {
          updateState({ lastPartialAtMs: state.clockMs }).catch(() => {});
        }
        // Partials are cumulative and arrive seconds before any final
        // (proof: one final for a whole 20s stream). A keyword in a
        // partial is the earliest honest moment to screenshot the slide
        // that is up right now; gate coalescing prevents spam.
        maybePartialMoment(state, msg);
      }
      break;
    case 'level':
      if (msg.sessionId === state.sessionId) sendPanel(msg);
      break;
    case 'final':
      await handleFinalSegment(state, msg);
      break;
    case 'stats': {
      if (msg.sessionId !== state.sessionId) break;
      const next = await updateState({
        clockMs: msg.clockMs ?? state.clockMs,
        lagMs: msg.lagMs ?? state.lagMs,
        droppedMs: msg.droppedMs ?? state.droppedMs,
      });
      // Pending important moment flushes on return to the class tab;
      // scheduled shot orphaned by SW suspension also resumes here.
      withMomentLock(() => flushPendingMoment()).catch(() => {});
      maybeCaptureSlide(next).catch(() => {});
      maybePeriodicFlush(next).catch(() => {});
      break;
    }
    case 'stopped':
      if (state.phase === 'stopping' || state.phase === 'recording' || state.phase === 'starting') {
        await finalizeSession(msg.reason);
      }
      break;
    case 'stream-ended':
      if (['recording', 'starting'].includes(state.phase)) {
        // Drain through stop so lagging finals land before finalize.
        await stopRecording('صدای تب قطع شد؛ ضبط متوقف و ذخیره شد.');
      }
      break;
    case 'notice':
      if (msg.message) sendPanel({ type: 'notice', message: msg.message });
      break;
    case 'error': {
      const message = msg.message || 'خطای نامشخص در ضبط صدا.';
      if (state.phase === 'preparing' || state.phase === 'ready') {
        // Model prepare failed: unwedge to idle so prepareModel can retry
        // (it early-returns while phase is 'preparing').
        const next = await updateState({
          phase: 'idle',
          modelReady: false,
          progress: null,
          error: message,
        });
        sendPanel({ type: 'error', message, state: next });
      } else if (msg.source === 'worker' && ['starting', 'recording'].includes(state.phase)) {
        // ANY worker error while starting/recording — init/download failure
        // or engine error after ready — stops cleanly (restores tab audio)
        // instead of zombie-recording silence with a dead transcript.
        // Finals already emitted still land before the ack.
        await stopRecording('موتور متن‌نگاری خطا داد و ضبط متوقف شد؛ متن تا اینجا ذخیره شده است.');
      } else if (state.phase === 'starting' && msg.source !== 'worker') {
        // Offscreen start failure (getUserMedia/graph): it already tore
        // down audio; finalize now, no finals are coming.
        await broadcastError(message);
        await finalizeSession(message);
      } else {
        await broadcastError(message);
      }
      break;
    }
    default:
      break;
  }
}

async function handleFinalSegment(state, msg) {
  // Finals are accepted until the session is finalized by the offscreen
  // 'stopped' ack (sessionId is cleared only then), including while
  // phase === 'stopping' and the worker is draining its tail.
  if (msg.sessionId !== state.sessionId || !msg.text?.trim()) return;
  if (state.segmentCount >= db.MAX_SEGMENTS_PER_SESSION) {
    if (!state.segmentCapWarned) {
      await updateState({ segmentCapWarned: true });
      sendPanel({ type: 'notice', message: 'سقف متن این جلسه پر شد؛ ضبط را متوقف و خروجی بگیر.' });
    }
    return;
  }
  await settingsReady; // custom keywords loaded before first flag after wake
  const keywords = matchKeywords(msg.text, keywordsCache);
  const seq = state.seq + 1;
  const segment = {
    id: `${state.sessionId}:${seq}`,
    sessionId: state.sessionId,
    seq,
    tStart: Math.max(0, Math.round(msg.tStart ?? state.clockMs)),
    tEnd: Math.max(0, Math.round(msg.tEnd ?? msg.tStart ?? state.clockMs)),
    text: msg.text.trim(),
    flagged: keywords.length > 0,
    keywords,
    slideId: null,
    slideStatus: null,
    missedReason: null,
  };
  try {
    await db.putSegment(segment);
  } catch (err) {
    await broadcastError(plainError(err));
    if (err?.name === 'QuotaError') await stopRecording(plainError(err));
    return;
  }
  await updateState({
    seq,
    segmentCount: state.segmentCount + 1,
    flaggedCount: state.flaggedCount + (segment.flagged ? 1 : 0),
    lastSegmentId: segment.id,
    lastSegmentTEnd: segment.tEnd,
    lastSegmentKeywords: keywords,
    lastFinalAtMs: state.clockMs, // reset the periodic-flush timer
  });
  sendPanel({ type: 'final', segment });
  // Important-moment screenshot, non-blocking: segment handling (and the
  // next final) never waits on a capture. Also links a keyword-partial
  // shot taken earlier for this same open segment, if one exists.
  if (segment.flagged || (state.partialMoments ?? []).length > 0) {
    withMomentLock(() => linkOrRequestForFinal(segment)).catch((err) =>
      broadcastError(plainError(err)),
    );
  }
}

/**
 * Periodic flush: end-of-turn may not fire on short pauses (proof doc:
 * one final for a whole 20 s stream), so if partials show an open
 * segment but no final has landed for ~25 s, ask the worker to finalize
 * it. Driven by the 2 s stats heartbeat; all timers are session-clock
 * values persisted in state, so SW suspension loses nothing. Never
 * during stopping/idle, never more often than 20 s, and not during a
 * long silence (partial must be fresh) so breaks don't flush-spam.
 */
async function maybePeriodicFlush(state) {
  if (state.phase !== 'recording' || !state.sessionId) return;
  const clock = state.clockMs;
  const lastFinal = state.lastFinalAtMs ?? 0;
  if (clock - lastFinal < FLUSH_AFTER_NO_FINAL_MS) return;
  if (state.lastFlushAtMs !== null && clock - state.lastFlushAtMs < FLUSH_MIN_INTERVAL_MS) return;
  const lastPartial = state.lastPartialAtMs;
  if (lastPartial === null || lastPartial <= lastFinal) return; // no open segment
  if (clock - lastPartial > FLUSH_PARTIAL_FRESH_MS) return; // teacher on a break
  if (!sendOffscreen({ type: 'flush' })) return; // port dead; retry next tick
  await updateState({ lastFlushAtMs: clock });
}

// ---- slide screenshots (periodic + important-moment, shared path) ----

let captureChain = Promise.resolve();

function slideMeta(slide) {
  const { blob, ...meta } = slide;
  return {
    ...meta,
    reason: slide.reason ?? 'periodic',
    segmentId: slide.segmentId ?? null,
    segmentIds: slide.segmentIds ?? [],
    keywords: slide.keywords ?? [],
    sources: slide.sources ?? [],
    likelyBlack: !!slide.likelyBlack,
  };
}

async function isClassTabVisible(state) {
  const [activeTab] = await chrome.tabs
    .query({ active: true, windowId: state.windowId })
    .catch(() => []);
  if (!activeTab || activeTab.id !== state.tabId) return false;
  const win = await chrome.windows.get(state.windowId).catch(() => null);
  if (win && win.state === 'minimized') return false;
  return true;
}

/**
 * One capture attempt, shared by the periodic loop and important moments.
 * Serialized so the two never overlap; every attempt feeds the gate's
 * quota clock. Returns {status:'stored'|'linked-existing'|'duplicate'|
 * 'hidden'|'cap'|'aborted', slide?}. Throws on capture/process/db errors
 * (caller decides backoff vs missed). Never screenshots another tab.
 */
function captureSlideOnce(state, { reason = 'periodic', moment = null } = {}) {
  const run = captureChain.then(
    () => captureSlideOnceLocked(state, { reason, moment }),
    () => captureSlideOnceLocked(state, { reason, moment }),
  );
  captureChain = run.catch(() => {});
  return run;
}

async function captureSlideOnceLocked(state, { reason, moment }) {
  // This attempt may have queued behind a hung capture on captureChain
  // while the user pressed Stop (or a new session started). Re-read state
  // BEFORE any visibility check or screenshot: no capture after Stop, ever.
  const freshState = await getState();
  if (freshState.sessionId !== state.sessionId || freshState.phase !== 'recording') {
    return { status: 'aborted' };
  }
  state = freshState;
  const clockMs = state.clockMs;
  if (!(await isClassTabVisible(state))) return { status: 'hidden' };

  const gate = getGate(state);
  gate.noteCapture(clockMs);
  await persistGate(state);

  const dataUrl = await chrome.tabs.captureVisibleTab(state.windowId, {
    format: 'jpeg',
    quality: 75,
  });
  const blob = dataUrlToBlob(dataUrl);
  const { hash, mean, std, jpeg, width, height } = await processSlide(blob);
  const likelyBlack = db.isLikelyBlack(mean, std);

  const fresh = await getState();
  if (fresh.sessionId !== state.sessionId || fresh.phase !== 'recording') {
    return { status: 'aborted' }; // stopped mid-capture: store nothing
  }

  // Mean luminance compared alongside the hash: blank black vs blank
  // white (or lights-off) is a new slide, never a duplicate.
  const duplicate = isDuplicateSlide(hash, fresh.lastSlideHash, undefined, mean, fresh.lastSlideMean);
  if (duplicate && reason === 'periodic') {
    await updateState({ lastSlideAttemptClockMs: clockMs, captureFailures: 0, slidesPaused: false });
    return { status: 'duplicate' };
  }
  if (duplicate && reason === 'important') {
    // Don't store a duplicate blob: upgrade the existing slide to
    // reason 'important' and link this moment's segments to it.
    const plan = planSlideLink({
      isDuplicate: true,
      lastSlideId: fresh.lastSlideId,
      segmentIds: moment?.segmentIds ?? [],
      keywords: moment?.keywords ?? [],
      sources: moment?.sources ?? [],
      atMs: clockMs,
    });
    if (plan.action === 'link-existing') {
      const existing = await db.getSlide(plan.slideId);
      if (existing && existing.sessionId === state.sessionId) {
        const merged = {
          ...mergeMomentIntoSlide(existing, {
            segmentIds: moment?.segmentIds ?? [],
            keywords: moment?.keywords ?? [],
            sources: moment?.sources ?? [],
            atMs: clockMs,
          }),
          likelyBlack: !!existing.likelyBlack,
          ...(moment?.partialText
            ? { partialText: moment.partialText, detectedAtMs: moment.detectedClockMs ?? clockMs, partialTStart: moment.partialTStart ?? null }
            : {}),
        };
        await db.putSlide(merged);
        await updateState({
          lastSlideAttemptClockMs: clockMs,
          captureFailures: 0,
          slidesPaused: false,
        });
        sendPanel({ type: 'slide', slide: slideMeta(merged) });
        return { status: 'linked-existing', slide: merged };
      }
    }
    // No linkable last slide (hash without id): fall through, store new.
  }

  if (fresh.slideCount >= db.MAX_SLIDES_PER_SESSION) {
    await updateState({ lastSlideAttemptClockMs: clockMs });
    return { status: 'cap' };
  }

  const slide = {
    id: `${state.sessionId}:slide:${fresh.slideCount}`,
    sessionId: state.sessionId,
    tMs: clockMs,
    hash,
    meanLuminance: Math.round(mean),
    likelyBlack,
    blob: jpeg,
    width,
    height,
    reason,
    segmentId: null,
    segmentIds: [],
    keywords: [],
    sources: [],
    ...(reason === 'important'
      ? {
          ...mergeMomentIntoSlide(
            {},
            {
              segmentIds: moment?.segmentIds ?? [],
              keywords: moment?.keywords ?? [],
              sources: moment?.sources ?? [],
              atMs: clockMs,
            },
          ),
          ...(moment?.partialText
            ? { partialText: moment.partialText, detectedAtMs: moment.detectedClockMs ?? clockMs, partialTStart: moment.partialTStart ?? null }
            : {}),
        }
      : {}),
  };
  await db.putSlide(slide);
  await updateState({
    slideCount: fresh.slideCount + 1,
    lastSlideHash: hash,
    lastSlideMean: mean,
    lastSlideId: slide.id,
    lastSlideAttemptClockMs: clockMs,
    captureFailures: 0,
    slidesPaused: false,
  });
  sendPanel({ type: 'slide', slide: slideMeta(slide) });
  return { status: 'stored', slide };
}

let periodicCaptureInFlight = false;

async function maybeCaptureSlide(state) {
  // Single-flight: stats ticks fire every 2 s; without this, a hung
  // capture would queue unbounded periodic closures on captureChain,
  // each executing (and screenshotting) long after it was due.
  if (periodicCaptureInFlight) return;
  periodicCaptureInFlight = true;
  try {
    await maybeCaptureSlideInner(state);
  } finally {
    periodicCaptureInFlight = false;
  }
}

async function maybeCaptureSlideInner(state) {
  if (state.phase !== 'recording') return;
  const last = state.lastSlideAttemptClockMs;
  if (last !== null && state.clockMs - last < SLIDE_INTERVAL_MS) return;
  // Yield to a scheduled important shot: it is about to capture anyway.
  const gateStats = getGate(state).stats();
  if (gateStats.hasOpen && gateStats.openState === 'scheduled') return;
  if (state.slideCount >= db.MAX_SLIDES_PER_SESSION) {
    if (!state.slideCapWarned) {
      await updateState({ slideCapWarned: true, lastSlideAttemptClockMs: state.clockMs });
      notice(`سقف اسلاید این جلسه (${db.MAX_SLIDES_PER_SESSION}) پر شد؛ اسلاید جدید گرفته نمی‌شود ولی متن ادامه دارد.`);
    }
    return;
  }
  try {
    const result = await captureSlideOnce(state, { reason: 'periodic' });
    if (result.status === 'hidden') {
      await updateState({ lastSlideAttemptClockMs: state.clockMs });
    }
  } catch (err) {
    // Quota/permission hiccups: back off, tell the user once, never spam.
    const failures = state.captureFailures + 1;
    const backoff = Math.min(failures, 4) * SLIDE_INTERVAL_MS;
    await updateState({
      captureFailures: failures,
      slidesPaused: true,
      lastSlideAttemptClockMs: state.clockMs - SLIDE_INTERVAL_MS + backoff,
    }).catch(() => {});
    if (failures === 1) {
      // Common cause: activeTab revoked after cross-origin navigation.
      // Slides pause; transcription is unaffected and never fatal.
      notice('اسلایدها متوقف شد؛ برای ادامه روی آیکن درس‌نگار در تب کلاس بزن. ضبط متن ادامه دارد.');
    }
    if (err?.name === 'QuotaError') await broadcastError(plainError(err));
  }
}

// ---- important moments ----

async function stampSegments(segmentIds, patch) {
  for (const id of segmentIds ?? []) {
    const seg = await db.getSegment(id).catch(() => null);
    if (!seg) continue;
    const updated = { ...seg, ...patch };
    await db.putSegment(updated).catch(() => {});
    sendPanel({ type: 'segment-updated', segment: updated });
  }
}

async function mergeIntoSlide(slideId, moment, clockMs) {
  const existing = await db.getSlide(slideId).catch(() => null);
  if (!existing) return null;
  const merged = {
    ...mergeMomentIntoSlide(existing, {
      segmentIds: moment.segmentIds ?? [],
      keywords: moment.keywords ?? [],
      sources: moment.sources ?? [],
      atMs: clockMs,
    }),
    likelyBlack: !!existing.likelyBlack,
    ...(moment.partialText && !existing.partialText
      ? { partialText: moment.partialText, detectedAtMs: moment.detectedClockMs ?? clockMs, partialTStart: moment.partialTStart ?? null }
      : {}),
  };
  await db.putSlide(merged);
  sendPanel({ type: 'slide', slide: slideMeta(merged) });
  return merged;
}

/** Mark an open moment missed (cap / expired / failed / session ended). */
async function markMomentMissed(moment, missedReason, { firstCapHit = false } = {}) {
  await stampSegments(moment?.segmentIds ?? [], {
    slideId: null,
    slideStatus: 'missed',
    missedReason,
  });
  const state = await getState();
  const partials = (state.partialMoments ?? []).map((p) =>
    p.momentId === moment?.momentId ? { ...p, status: 'missed', missedReason } : p,
  );
  if (partials.some((p, i) => p !== (state.partialMoments ?? [])[i])) {
    await updateState({ partialMoments: partials });
  }
  if (missedReason === 'cap' && firstCapHit) {
    momentNotice('cap', 'سقف اسلاید لحظه‌های مهم این جلسه پر شد؛ متن و اسلاید عادی ادامه دارد.');
  } else if (missedReason === 'tab-hidden') {
    momentNotice('missed', '⭐ لحظه مهم ثبت شد ولی اسلایدش گرفته نشد (تب کلاس دیده نمی‌شد).');
  }
}

async function failOpenMoment(reason) {
  const state = await getState();
  if (!state.sessionId && !state.momentGate) return;
  const gate = getGate(state);
  const moment = gate.failOpen(reason);
  if (!moment) return;
  await persistGate(state);
  await markMomentMissed(moment, reason);
}

/**
 * Entry point for flagged finals, manual ⭐, and keyword partials.
 * `source`: 'keyword' | 'manual' | 'keyword-partial'. The gate only
 * knows keyword/manual (manual bypasses cooldown); the original source
 * is preserved on the slide record. Screenshot timing honesty: the shot
 * is taken at detection time (state.clockMs), recorded as slide tMs /
 * detectedAtMs, never claimed frame-exact to the words.
 */
async function requestImportantShot({ segmentId = null, keywords = [], source = 'keyword', partial = null }) {
  const state = await getState();
  if (state.phase !== 'recording' || !state.sessionId) {
    if (segmentId) {
      await stampSegments([segmentId], {
        slideId: null,
        slideStatus: 'missed',
        missedReason: 'session-ended',
      });
    }
    return;
  }
  const gate = getGate(state);
  const tabVisible = await isClassTabVisible(state);
  const decision = gate.request({
    nowMs: state.clockMs,
    segmentId,
    keywords,
    source: source === 'manual' ? 'manual' : 'keyword',
    tabVisible,
  });
  await persistGate(state);
  const meta = {
    segmentIds: decision.segmentIds,
    keywords: decision.keywords,
    sources: [source],
    partialText: partial?.text ?? null,
    partialTStart: partial?.tStart ?? null,
    detectedClockMs: state.clockMs,
  };

  if (source === 'keyword-partial') {
    const partials = [
      ...(state.partialMoments ?? []).slice(-19),
      {
        momentId: decision.momentId,
        slideId: decision.linkSlideId ?? null,
        keywords: decision.keywords,
        partialText: partial?.text ?? '',
        partialTStart: partial?.tStart ?? null,
        detectedClockMs: state.clockMs,
        status: decision.action === 'skip' ? 'missed' : 'open',
        missedReason: decision.action === 'skip' ? decision.reason : null,
      },
    ];
    await updateState({ partialMoments: partials });
  }

  switch (decision.action) {
    case 'shoot':
      scheduleImportantShot(decision, meta);
      break;
    case 'coalesce':
      if (decision.linkSlideId) {
        await mergeIntoSlide(decision.linkSlideId, meta, state.clockMs);
        await stampSegments(decision.segmentIds, {
          slideId: decision.linkSlideId,
          slideStatus: 'linked',
          missedReason: null,
        });
        momentNotice('linked', '📸 همان اسلاید قبلی به این لحظه وصل شد.');
      }
      // Else the shot is still open; segments stamp when it lands.
      break;
    case 'pending':
      momentNotice('pending', '⭐ لحظه مهم ثبت شد؛ وقتی به تب کلاس برگردی اسلایدش گرفته می‌شود.');
      break;
    case 'skip':
      await markMomentMissed(
        { momentId: decision.momentId, segmentIds: decision.segmentIds },
        decision.reason,
        { firstCapHit: decision.firstCapHit },
      );
      break;
    default:
      break;
  }
}

function scheduleImportantShot(decision, meta) {
  clearTimeout(momentTimer);
  const delay = Math.max(0, decision.delayMs ?? 0);
  momentTimer = setTimeout(() => {
    momentTimer = null;
    withMomentLock(() => executeImportantShot(decision, meta)).catch((err) =>
      broadcastError(plainError(err)),
    );
  }, delay);
}

async function executeImportantShot(decision, meta, retry = 0) {
  const state = await getState();
  const gate = getGate(state);
  if (state.phase !== 'recording' || !state.sessionId) {
    const moment = gate.failOpen('session-ended');
    await persistGate(state);
    if (moment) await markMomentMissed(moment, 'session-ended');
    return;
  }
  let result;
  try {
    result = await captureSlideOnce(state, { reason: 'important', moment: meta });
  } catch (err) {
    if (/quota|MAX_CAPTURE/i.test(plainError(err)) && retry < 2) {
      // Quota collision: delay and retry, never drop the moment.
      momentTimer = setTimeout(() => {
        momentTimer = null;
        withMomentLock(() => executeImportantShot(decision, meta, retry + 1)).catch(() => {});
      }, 700);
      return;
    }
    const moment = gate.failOpen('capture-failed');
    await persistGate(state);
    await updateState({ slidesPaused: true }).catch(() => {});
    momentNotice('missed', 'اسلاید لحظه مهم گرفته نشد؛ برای ادامه روی آیکن درس‌نگار در تب کلاس بزن. ضبط متن ادامه دارد.');
    if (moment) await markMomentMissed(moment, 'capture-failed');
    if (err?.name === 'QuotaError') await broadcastError(plainError(err));
    return;
  }

  if (result.status === 'hidden') {
    // Tab went away between request and shot: pend instead of dying.
    const moment = gate.failOpen('tab-hidden');
    await persistGate(state);
    if (moment) {
      const reDecision = gate.request({
        nowMs: state.clockMs,
        segmentId: moment.segmentIds[0] ?? null,
        keywords: moment.keywords,
        source: meta.sources.includes('manual') ? 'manual' : 'keyword',
        tabVisible: false,
      });
      // Re-attach any extra coalesced segments to the pending moment.
      for (const extraId of moment.segmentIds.slice(1)) {
        gate.request({
          nowMs: state.clockMs,
          segmentId: extraId,
          keywords: moment.keywords,
          source: 'keyword',
          tabVisible: false,
        });
      }
      await persistGate(state);
      // Keep partial-moment bookkeeping pointed at the new moment id.
      const partials = (state.partialMoments ?? []).map((p) =>
        p.momentId === moment.momentId ? { ...p, momentId: reDecision.momentId, status: 'open' } : p,
      );
      await updateState({ partialMoments: partials });
      momentNotice('pending', '⭐ لحظه مهم ثبت شد؛ وقتی به تب کلاس برگردی اسلایدش گرفته می‌شود.');
    }
    return;
  }
  if (result.status === 'aborted') {
    const moment = gate.failOpen('session-ended');
    await persistGate(state);
    if (moment) await markMomentMissed(moment, 'session-ended');
    return;
  }
  if (result.status === 'cap') {
    const moment = gate.failOpen('cap');
    await persistGate(state);
    if (moment) await markMomentMissed(moment, 'cap', { firstCapHit: !state.slideCapWarned });
    return;
  }

  // stored | linked-existing
  const slide = result.slide;
  const fresh = await getState();
  const record = gate.recordShot({
    nowMs: Math.max(fresh.clockMs, decision.notBeforeMs ?? 0),
    slideId: slide.id,
    momentId: decision.momentId,
  });
  await persistGate(fresh);
  // Segments that coalesced while the shot was scheduled are in the
  // gate record, not the original decision: union them onto the slide.
  const allMeta = {
    segmentIds: record.segmentIds,
    keywords: record.keywords,
    sources: meta.sources,
    partialText: meta.partialText,
    partialTStart: meta.partialTStart,
    detectedClockMs: meta.detectedClockMs,
  };
  if (record.segmentIds.length !== (meta.segmentIds ?? []).length || meta.partialText) {
    await mergeIntoSlide(slide.id, allMeta, fresh.clockMs);
  }
  await stampSegments(record.segmentIds, {
    slideId: slide.id,
    slideStatus: 'linked',
    missedReason: null,
  });
  const partials = (fresh.partialMoments ?? []).map((p) =>
    p.momentId === decision.momentId ? { ...p, slideId: slide.id, status: 'shot' } : p,
  );
  await updateState({ partialMoments: partials });
  momentNotice(
    result.status === 'linked-existing' ? 'linked' : 'shot',
    result.status === 'linked-existing'
      ? '📸 همان اسلاید قبلی به این لحظه وصل شد.'
      : '📸 اسلاید لحظه مهم گرفته شد.',
  );
  if (slide.likelyBlack) {
    notice('تصویر این پخش‌کننده شاید محافظت‌شده باشد (اسلاید سیاه)؛ متن ادامه دارد.');
  }
}

/** Flush a pending moment on tab return; resume a scheduled shot orphaned
 *  by SW suspension (its setTimeout died with the old worker). */
async function flushPendingMoment() {
  const state = await getState();
  if (state.phase !== 'recording' || !state.sessionId) return;
  const gate = getGate(state);
  const snap = gate.snapshot();
  if (!snap.open) return;
  if (snap.open.state === 'scheduled') {
    if (momentTimer) return; // timer still alive in this SW instance
    if (state.clockMs >= (snap.open.notBeforeMs ?? 0)) {
      await executeImportantShot(
        { momentId: snap.open.momentId, notBeforeMs: snap.open.notBeforeMs, delayMs: 0 },
        {
          segmentIds: snap.open.segmentIds,
          keywords: snap.open.keywords,
          sources: snap.open.sources,
          partialText: null,
          partialTStart: null,
          detectedClockMs: snap.open.firstAtMs,
        },
      );
    }
    return;
  }
  // pending
  const expired = state.clockMs - snap.open.firstAtMs > 120_000;
  const visible = expired ? false : await isClassTabVisible(state);
  if (!visible && !expired) return;
  const decision = gate.onTabVisible(state.clockMs);
  await persistGate(state);
  if (decision.action === 'shoot') {
    scheduleImportantShot(decision, {
      segmentIds: decision.segmentIds,
      keywords: decision.keywords,
      sources: decision.sources,
      partialText: null,
      partialTStart: null,
      detectedClockMs: snap.open.firstAtMs,
    });
  } else if (decision.action === 'skip' && decision.reason !== 'no-pending') {
    await markMomentMissed(
      { momentId: decision.momentId, segmentIds: decision.segmentIds },
      decision.reason === 'pending-expired' ? 'tab-hidden' : decision.reason,
      { firstCapHit: decision.firstCapHit },
    );
  }
}

// ---- keyword-partial trigger + final linking ----

let partialTriggerCache = '';

function maybePartialMoment(state, msg) {
  if (state.phase !== 'recording' || !msg.text?.trim()) return;
  // Custom keyword/phrase list must be loaded before matching, same as
  // finals; settingsReady resolves once, order of partials is preserved.
  settingsReady.then(() => maybePartialMomentLoaded(state, msg)).catch(() => {});
}

function maybePartialMomentLoaded(state, msg) {
  const keywords = matchKeywords(msg.text, keywordsCache);
  if (keywords.length === 0) return;
  const tStart = Math.round(msg.tStart ?? state.clockMs);
  const key = `${state.sessionId}:${tStart}:${[...keywords].sort().join('|')}`;
  if (key === partialTriggerCache) return; // same open segment, same hits
  const last = state.lastPartialTrigger;
  if (
    last &&
    last.tStart === tStart &&
    keywords.every((k) => (last.keywords ?? []).includes(k))
  ) {
    partialTriggerCache = key;
    return;
  }
  partialTriggerCache = key;
  withMomentLock(async () => {
    const fresh = await getState();
    const prev = fresh.lastPartialTrigger;
    const newKeywords =
      prev && prev.tStart === tStart
        ? keywords.filter((k) => !(prev.keywords ?? []).includes(k))
        : keywords;
    await updateState({
      lastPartialTrigger: {
        tStart,
        keywords: [...new Set([...(prev?.tStart === tStart ? prev.keywords : []), ...keywords])],
      },
    });
    if (newKeywords.length === 0) return;
    await requestImportantShot({
      segmentId: null,
      keywords: newKeywords,
      source: 'keyword-partial',
      partial: { text: msg.text.trim(), tStart },
    });
  }).catch((err) => broadcastError(plainError(err)));
}

/** Final arrived: link an earlier keyword-partial shot for this segment,
 *  or request a fresh important shot for its keywords. */
async function linkOrRequestForFinal(segment) {
  const state = await getState();
  const partials = state.partialMoments ?? [];
  const idx = partials.findIndex(
    (p) =>
      (!p.segmentId || p.segmentId === segment.id) &&
      p.partialTStart !== null &&
      (Math.abs(segment.tStart - p.partialTStart) <= 3000 ||
        (p.partialTStart >= segment.tStart - 1000 && p.partialTStart <= segment.tEnd + 1000)),
  );
  if (idx === -1) {
    if (segment.flagged) {
      await requestImportantShot({
        segmentId: segment.id,
        keywords: segment.keywords,
        source: 'keyword',
      });
    }
    return;
  }
  const pending = partials[idx];
  const rest = partials.filter((_, i) => i !== idx);
  await updateState({ partialMoments: rest });

  if (pending.status === 'missed') {
    await stampSegments([segment.id], {
      slideId: null,
      slideStatus: 'missed',
      missedReason: pending.missedReason ?? 'tab-hidden',
    });
  } else if (pending.slideId) {
    await mergeIntoSlide(
      pending.slideId,
      {
        segmentIds: [segment.id],
        keywords: segment.keywords,
        sources: ['keyword-partial'],
        partialText: pending.partialText,
        partialTStart: pending.partialTStart,
        detectedClockMs: pending.detectedClockMs,
      },
      state.clockMs,
    );
    await stampSegments([segment.id], {
      slideId: pending.slideId,
      slideStatus: 'linked',
      missedReason: null,
    });
  } else {
    // Shot still open (scheduled/pending): attach this segment to it;
    // it stamps when the shot lands (or is marked missed).
    const gate = getGate(state);
    gate.request({
      nowMs: state.clockMs,
      segmentId: segment.id,
      keywords: segment.keywords,
      source: 'keyword',
      tabVisible: await isClassTabVisible(state),
    });
    await persistGate(state);
    // Re-track so a later duplicate final doesn't double-request.
    await updateState({
      partialMoments: [...rest, { ...pending, segmentId: segment.id }],
    });
    return;
  }
  // Keywords the partial hadn't seen yet still deserve their own shot.
  const unseen = segment.keywords.filter((k) => !(pending.keywords ?? []).includes(k));
  if (unseen.length > 0 && state.phase === 'recording') {
    await requestImportantShot({ segmentId: segment.id, keywords: unseen, source: 'keyword' });
  }
}

function dataUrlToBlob(dataUrl) {
  const comma = dataUrl.indexOf(',');
  const meta = dataUrl.slice(0, comma);
  const mime = /data:([^;]+)/.exec(meta)?.[1] ?? 'image/jpeg';
  const binary = atob(dataUrl.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/** Downscale + re-encode a screenshot and compute its perceptual hash. */
async function processSlide(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    const scale = Math.min(1, SLIDE_MAX_WIDTH / bitmap.width);
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = new OffscreenCanvas(width, height);
    canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
    const jpeg = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.72 });

    const hashCanvas = new OffscreenCanvas(HASH_W, HASH_H);
    const hctx = hashCanvas.getContext('2d', { willReadFrequently: true });
    hctx.drawImage(bitmap, 0, 0, HASH_W, HASH_H);
    const { data } = hctx.getImageData(0, 0, HASH_W, HASH_H);
    const gray = new Float32Array(HASH_W * HASH_H);
    for (let i = 0; i < gray.length; i++) {
      gray[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
    }
    const mean = meanLuminance(gray);
    let variance = 0;
    for (let i = 0; i < gray.length; i++) variance += (gray[i] - mean) ** 2;
    const std = Math.sqrt(variance / gray.length);
    return { hash: aHash(gray), mean, std, jpeg, width, height };
  } finally {
    bitmap.close();
  }
}

// ---- reconcile after SW (re)start ----

(async () => {
  try {
    const state = await getState();
    const hasDoc = await chrome.offscreen.hasDocument();
    if (!hasDoc && ['recording', 'starting', 'stopping'].includes(state.phase)) {
      await updateState({ modelReady: false });
      await finalizeSession('ضبط قبلی ناتمام ماند؛ متن ذخیره‌شده سر جایش است.');
    } else if (!hasDoc && ['preparing', 'ready'].includes(state.phase)) {
      await updateState({ phase: 'idle', modelReady: false, progress: null });
    }
  } catch {
    // Reconcile is best-effort; hello from the offscreen doc also fixes state.
  }
})();
