// Offscreen document: owns the tab-audio stream, reroutes it to the
// speakers (tabCapture mutes the tab), runs the AudioWorklet, feeds the
// ASR worker (src/asr/worker.js, Builder B) per the BRIEF message contract,
// and owns the session clock. Only chrome.runtime is available here.

import { BoundedQueue } from '../lib/queue.js';

const CHUNK_MS = 150;
const QUEUE_MAX_CHUNKS = 200; // 30 s of audio while model loads / ASR lags
const MAX_IN_FLIGHT_MS = 4000; // audio sent to worker ahead of real time;
// must stay well under the worker's 8 s pre-ready queue, or retained audio
// sent in a burst on 'ready' would be drop-oldest discarded by the worker
const STATS_INTERVAL_MS = 2000; // heartbeat: keeps SW alive, drives slides
const STOP_DRAIN_TIMEOUT_MS = 4000; // worker drains on stop, then posts
// {type:'stopped'} as its very last message (after final segment + stats)

let mode = 'idle'; // idle|preparing|ready|starting|recording|stopping
let closing = false;
let port = null;
let reconnectTimer = null;

let worker = null;
let workerModel = null;
let workerReady = false;
let workerNeedsInit = true; // after {type:'stop'} the next start re-inits

let stream = null;
let audioCtx = null;
let sourceNode = null;
let workletNode = null;
let muteGain = null;
let rerouteGain = null; // speakers path; gain 0 while the tab itself is muted
let tabMuted = false; // user muted the class tab: respect it, don't reroute
let trackEndedHandler = null;
let trackMuteHandler = null;
let trackUnmuteHandler = null;
let ctxStateHandler = null;

let sessionId = null;
let clockStartPerf = 0;
let lastClockMs = 0;
let queue = new BoundedQueue(QUEUE_MAX_CHUNKS);
let queueDroppedMs = 0;
let workerDroppedMs = 0;
let lagMs = 0;
let inFlightMs = 0;
let lastPumpPerf = 0;
let lastLevelSentPerf = 0;
let statsTimer = null;
let pumpTimer = null;
let stopWaiter = null; // resolved ONLY by worker {type:'stopped'} (or timeout/crash)
let startGeneration = 0; // invalidates an in-flight start when stop/close lands

function clockMs() {
  if (mode === 'recording' || mode === 'stopping') {
    lastClockMs = Math.max(0, performance.now() - clockStartPerf);
  }
  return Math.round(lastClockMs);
}

function send(msg) {
  try {
    port?.postMessage(msg);
  } catch {
    // SW gone; reconnect logic will re-establish and hello reconciles.
  }
}

function sendError(message, extra = {}) {
  send({ type: 'error', message, sessionId, ...extra });
}

// ---- port to service worker (with reconnect after SW suspension) ----

function connect() {
  port = chrome.runtime.connect({ name: 'offscreen' });
  port.onMessage.addListener((msg) => {
    handleCommand(msg).catch((err) => sendError(plainError(err)));
  });
  port.onDisconnect.addListener(() => {
    port = null;
    if (!closing) {
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, 1000);
    }
  });
  send({
    type: 'hello',
    mode,
    sessionId,
    clockMs: clockMs(),
    modelReady: workerReady,
  });
}

function plainError(err) {
  return err?.message ? String(err.message) : String(err);
}

// ---- ASR worker ----

function ensureWorker(model) {
  if (worker && workerModel !== model) {
    worker.terminate();
    worker = null;
    workerReady = false;
    workerNeedsInit = true;
  }
  if (!worker) {
    worker = new Worker(chrome.runtime.getURL('src/asr/worker.js')) // classic worker (Builder B);
    workerModel = model;
    workerReady = false;
    workerNeedsInit = true;
    worker.onmessage = (event) => handleWorkerMessage(event.data);
    worker.onerror = (event) => {
      // Uncaught worker failure: the recognizer is gone. Never leave a
      // zombie recording (tab captured, nothing transcribing) behind.
      const message = `موتور تشخیص صدا خطا داد و ضبط متوقف شد: ${event.message || 'unknown worker error'}`;
      const wasRecording = mode === 'recording' || mode === 'starting';
      worker?.terminate();
      worker = null;
      workerReady = false;
      workerNeedsInit = true;
      if (stopWaiter) {
        const resolve = stopWaiter;
        stopWaiter = null;
        resolve(); // stop drain will never ack; unblock teardown
      }
      if (wasRecording) {
        // stopRecording tears down audio (restoring tab sound) and sends
        // 'stopped' with the reason so the SW finalizes the session.
        stopRecording(message).catch((err) => sendError(plainError(err)));
      } else {
        if (mode === 'preparing' || mode === 'ready') mode = 'idle';
        sendError(message, { source: 'worker-crash' });
      }
    };
  }
  if (workerNeedsInit) {
    workerNeedsInit = false;
    workerReady = false;
    worker.postMessage({ type: 'init', model });
  }
}

function handleWorkerMessage(msg) {
  switch (msg?.type) {
    case 'progress':
      send({ type: 'progress', loaded: msg.loaded, total: msg.total });
      break;
    case 'ready':
      // Also arrives after a 'stopped' ack when an init was queued during
      // stop (quick restart) — that is expected, not an error.
      workerReady = true;
      workerNeedsInit = false;
      if (mode === 'preparing') mode = 'ready';
      send({ type: 'ready' });
      pumpQueue();
      break;
    case 'partial':
      if (mode === 'recording') {
        send({ type: 'partial', sessionId, text: msg.text, tStart: msg.tStart });
      }
      break;
    case 'final':
      if (mode === 'recording' || mode === 'stopping') {
        send({
          type: 'final',
          sessionId,
          text: msg.text,
          tStart: msg.tStart,
          tEnd: msg.tEnd,
          words: msg.words,
        });
      }
      break;
    case 'stats':
      // NOTE: stats no longer resolves the stop waiter. The worker posts
      // final segment, then final stats, then {type:'stopped'} last;
      // resolving here would discard a lagging final segment.
      lagMs = msg.lagMs ?? lagMs;
      workerDroppedMs = msg.droppedMs ?? workerDroppedMs;
      inFlightMs = Math.max(inFlightMs, Math.min(lagMs, MAX_IN_FLIGHT_MS * 2));
      pumpQueue();
      break;
    case 'stopped':
      if (stopWaiter) {
        const resolve = stopWaiter;
        stopWaiter = null;
        resolve();
      }
      break;
    case 'error':
      // Init/download failure leaves the worker idle; mark needs-init so
      // the next prepare/start actually retries instead of wedging on a
      // worker that will never become ready. (A later 'ready' clears it.)
      workerNeedsInit = true;
      if (mode !== 'recording' && mode !== 'stopping') workerReady = false;
      if (mode === 'preparing') mode = 'idle';
      sendError(msg.message || 'خطای تشخیص صدا.', { source: 'worker' });
      break;
    default:
      break;
  }
}

// ---- audio pipeline ----

async function handleCommand(msg) {
  switch (msg?.type) {
    case 'prepare':
      if (mode === 'idle' || mode === 'ready') {
        mode = workerReady && workerModel === msg.model ? 'ready' : 'preparing';
        ensureWorker(msg.model);
        if (workerReady) send({ type: 'ready' });
      }
      break;
    case 'start':
      await startRecording(msg);
      break;
    case 'flush':
      // Periodic flush from SW: end-of-turn may not fire on short pauses,
      // so a long open segment is finalized explicitly instead of finals
      // lagging minutes behind the partials. Recording + ready only;
      // never during stopping (stop already drains and finishes the tail).
      if (mode === 'recording' && worker && workerReady) {
        worker.postMessage({ type: 'flush' });
      }
      break;
    case 'set-muted':
      // Tab mute toggled mid-class: follow it on the reroute path only.
      // The worklet/ASR feed is untouched either way.
      tabMuted = !!msg.muted;
      if (rerouteGain && audioCtx) {
        rerouteGain.gain.setTargetAtTime(tabMuted ? 0 : 1, audioCtx.currentTime, 0.03);
      }
      break;
    case 'stop':
      await stopRecording();
      break;
    case 'close':
      await closeAll();
      break;
    default:
      break;
  }
}

async function startRecording({ streamId, sessionId: newSessionId, model, muted }) {
  if (mode === 'recording' || mode === 'starting' || mode === 'stopping') return; // idempotent
  mode = 'starting';
  tabMuted = !!muted; // a later 'set-muted' during start overrides this
  const generation = ++startGeneration;
  sessionId = newSessionId;
  queue.clear();
  queueDroppedMs = 0;
  workerDroppedMs = 0;
  lagMs = 0;
  inFlightMs = 0;
  lastClockMs = 0;

  // Kick model init off in parallel (async inside the worker), then consume
  // the single-use stream ID immediately. Download never blocks getUserMedia.
  ensureWorker(model);
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId },
      },
      video: false,
    });
  } catch (err) {
    if (generation !== startGeneration) return; // stop landed meanwhile
    mode = workerReady ? 'ready' : 'idle';
    sessionId = null;
    sendError(`گرفتن صدای تب ممکن نشد: ${plainError(err)}`);
    return;
  }
  if (generation !== startGeneration) {
    await teardownAudio(); // stop landed while getUserMedia was pending
    return;
  }

  try {
    audioCtx = new AudioContext();
    await audioCtx.resume();
    if (audioCtx.state !== 'running') {
      // Worst failure mode: captured tab is muted and reroute is dead.
      // Stop tracks immediately to restore normal tab audio.
      throw new Error('AudioContext is suspended; class audio would be muted');
    }
    sourceNode = audioCtx.createMediaStreamSource(stream);
    // Amir keeps hearing class — unless he muted the tab himself, in
    // which case the reroute stays silent (gain 0) and only ASR hears it.
    rerouteGain = audioCtx.createGain();
    rerouteGain.gain.value = tabMuted ? 0 : 1;
    sourceNode.connect(rerouteGain);
    rerouteGain.connect(audioCtx.destination);

    await audioCtx.audioWorklet.addModule(
      chrome.runtime.getURL('src/offscreen/pcm-worklet.js'),
    );
    workletNode = new AudioWorkletNode(audioCtx, 'darsnegar-pcm');
    workletNode.port.onmessage = (event) => onPcmChunk(event.data);
    muteGain = audioCtx.createGain();
    muteGain.gain.value = 0; // pull the worklet without doubling audio
    sourceNode.connect(workletNode);
    workletNode.connect(muteGain);
    muteGain.connect(audioCtx.destination);
  } catch (err) {
    await teardownAudio();
    if (generation !== startGeneration) return;
    mode = workerReady ? 'ready' : 'idle';
    sessionId = null;
    sendError(`راه‌اندازی صدا نشد و ضبط متوقف شد تا صدای کلاس قطع نشود: ${plainError(err)}`);
    return;
  }

  if (generation !== startGeneration) {
    await teardownAudio(); // stop landed while the graph was building
    return;
  }

  trackEndedHandler = () => {
    if (mode !== 'recording') return;
    // Reason rides on 'stopped' so SW finalizes only after drain finals land.
    stopRecording('صدای تب قطع شد؛ ضبط متوقف و ذخیره شد.').catch((err) =>
      sendError(plainError(err)),
    );
  };
  // Never leave the class silently muted: if the reroute context suspends
  // mid-recording, try to resume; if it won't run, stop tracks (via
  // stopRecording teardown) so normal tab audio returns, and say so.
  const ctx = audioCtx;
  let resumeInFlight = false;
  ctxStateHandler = () => {
    if (mode !== 'recording' || audioCtx !== ctx || ctx.state === 'running' || ctx.state === 'closed') return;
    if (resumeInFlight) return;
    resumeInFlight = true;
    ctx
      .resume()
      .catch(() => {})
      .then(() => {
        resumeInFlight = false;
        if (mode === 'recording' && audioCtx === ctx && ctx.state !== 'running') {
          stopRecording('صدای کلاس قطع شد (AudioContext متوقف شد)؛ ضبط متوقف شد تا صدای تب برگردد.').catch(
            (err) => sendError(plainError(err)),
          );
        }
      });
  };
  audioCtx.onstatechange = ctxStateHandler;
  trackMuteHandler = () => {
    if (mode !== 'recording') return;
    send({ type: 'notice', message: 'صدای تب بی‌صدا (mute) شد؛ اگر خودت نبستی، تب کلاس را بررسی کن.' });
    ctxStateHandler();
  };
  trackUnmuteHandler = () => {
    if (mode === 'recording') send({ type: 'notice', message: 'صدای تب برگشت.' });
  };
  for (const track of stream.getAudioTracks()) {
    track.addEventListener('ended', trackEndedHandler);
    track.addEventListener('mute', trackMuteHandler);
    track.addEventListener('unmute', trackUnmuteHandler);
  }

  clockStartPerf = performance.now();
  lastPumpPerf = clockStartPerf;
  mode = 'recording';
  send({ type: 'recording-started', sessionId });

  clearInterval(statsTimer);
  statsTimer = setInterval(sendStats, STATS_INTERVAL_MS);
  clearInterval(pumpTimer);
  pumpTimer = setInterval(pumpQueue, 250);
  sendStats();
}

function onPcmChunk({ pcm, rms }) {
  if (mode !== 'recording') return;
  const now = performance.now();
  if (now - lastLevelSentPerf >= 250) {
    lastLevelSentPerf = now;
    send({ type: 'level', sessionId, rms });
  }
  const item = { pcm, t0: Math.max(0, clockMs() - CHUNK_MS) };
  if (worker && queue.isEmpty && inFlightMs < MAX_IN_FLIGHT_MS) {
    sendAudio(item);
  } else {
    const dropped = queue.push(item);
    if (dropped) queueDroppedMs += CHUNK_MS;
    pumpQueue();
  }
}

function sendAudio(item) {
  worker.postMessage({ type: 'audio', pcm: item.pcm, t0: item.t0 }, [item.pcm.buffer]);
  inFlightMs += CHUNK_MS;
}

function pumpQueue() {
  if (!worker) return;
  const now = performance.now();
  // Assume the recognizer consumes ~2x real-time (TinyASR is fast) so a
  // backlog drains; its stats raise inFlightMs again if it truly lags.
  inFlightMs = Math.max(0, inFlightMs - 2 * (now - lastPumpPerf));
  lastPumpPerf = now;
  while (!queue.isEmpty && inFlightMs < MAX_IN_FLIGHT_MS) {
    sendAudio(queue.shift());
  }
}

function sendStats() {
  if (mode !== 'recording') return;
  send({
    type: 'stats',
    sessionId,
    clockMs: clockMs(),
    lagMs,
    droppedMs: queueDroppedMs + workerDroppedMs,
  });
}

async function teardownAudio() {
  const errors = [];
  const step = (fn) => {
    try {
      fn();
    } catch (err) {
      errors.push(plainError(err));
    }
  };
  if (stream && trackEndedHandler) {
    for (const track of stream.getAudioTracks()) {
      step(() => track.removeEventListener('ended', trackEndedHandler));
      if (trackMuteHandler) step(() => track.removeEventListener('mute', trackMuteHandler));
      if (trackUnmuteHandler) step(() => track.removeEventListener('unmute', trackUnmuteHandler));
    }
  }
  trackEndedHandler = null;
  trackMuteHandler = null;
  trackUnmuteHandler = null;
  if (audioCtx && ctxStateHandler) {
    step(() => {
      audioCtx.onstatechange = null;
    });
  }
  ctxStateHandler = null;
  if (workletNode) {
    step(() => {
      workletNode.port.onmessage = null;
      workletNode.disconnect();
    });
    workletNode = null;
  }
  if (sourceNode) {
    step(() => sourceNode.disconnect());
    sourceNode = null;
  }
  if (muteGain) {
    step(() => muteGain.disconnect());
    muteGain = null;
  }
  if (rerouteGain) {
    step(() => rerouteGain.disconnect());
    rerouteGain = null;
  }
  tabMuted = false;
  if (stream) {
    // Stopping tracks restores normal tab audio for Amir.
    for (const track of stream.getTracks()) step(() => track.stop());
    stream = null;
  }
  if (audioCtx) {
    const ctx = audioCtx;
    audioCtx = null;
    await ctx.close().catch((err) => errors.push(plainError(err)));
  }
  if (errors.length > 0) {
    sendError(`بستن صدا کامل نشد: ${errors.join('; ')}`);
  }
}

async function stopRecording(reason) {
  startGeneration++; // cancel any in-flight start
  if (mode !== 'recording' && mode !== 'starting') {
    send({ type: 'stopped', reason });
    return;
  }
  mode = 'stopping';
  clearInterval(statsTimer);
  statsTimer = null;
  clearInterval(pumpTimer);
  pumpTimer = null;
  await teardownAudio();

  if (worker) {
    // Worker stop drains queued audio, emits the final segment + final
    // stats, then {type:'stopped'} as its very last message. Resolve ONLY
    // on that ack (no flush first — stop already finishes the tail, and a
    // flush stats/final pair is what used to race the waiter). Bounded
    // timeout fallback so teardown never hangs on ASR.
    const drained = new Promise((resolve) => {
      stopWaiter = resolve;
      setTimeout(() => {
        if (stopWaiter === resolve) stopWaiter = null;
        resolve();
      }, STOP_DRAIN_TIMEOUT_MS);
    });
    worker.postMessage({ type: 'stop' });
    await drained;
    workerNeedsInit = true; // next start inits again (or SW closes us)
    workerReady = false;
  }
  queue.clear();
  sessionId = null;
  mode = 'idle'; // worker stays warm in memory; next start re-inits it
  send({ type: 'stopped', reason });
}

async function closeAll() {
  closing = true;
  startGeneration++;
  clearTimeout(reconnectTimer);
  clearInterval(statsTimer);
  clearInterval(pumpTimer);
  await teardownAudio();
  if (worker) {
    worker.terminate();
    worker = null;
    workerReady = false;
    workerNeedsInit = true;
  }
  queue.clear();
  sessionId = null;
  mode = 'idle';
  try {
    port?.disconnect();
  } catch {
    // already gone
  }
  port = null;
}

connect();
