// DarsNegar ASR worker — TinyASR (Telegram) WASM, streaming, on-device only.
//
// Contract (BRIEF.md):
//   IN : {type:'init', model:'fa'|'en-fa'}
//        {type:'audio', pcm:Float32Array /*16k mono*/, t0:number /*ms, session clock*/}
//        {type:'flush'}   finalize current segment, keep listening (new engine session)
//        {type:'stop'}    drain, finalize, free everything (model, session, DB).
//                         {type:'stopped'} is the very last message (after the
//                         final segment + final stats); it is also acked when
//                         stop arrives while idle/already stopped, so the
//                         offscreen document never hangs waiting. Send 'init'
//                         again (or terminate the worker) for the next class;
//                         an 'init' sent during stop is queued and starts
//                         right after the 'stopped' ack.
//   OUT: {type:'ready'} {type:'progress', loaded, total}
//        {type:'partial', text, tStart} {type:'final', text, tStart, tEnd, words}
//        {type:'error', message} {type:'stats', lagMs, droppedMs}
//        {type:'stopped'}
//
// Nothing is uploaded, ever. The only network traffic is the one-time model
// download from Hugging Face; after that everything runs from IndexedDB cache.
//
// Engine facts this glue is written against (upstream dkaraush/tinyasr,
// include/tinyasr.h + web/wasm/src/lib.rs + web/index.html, read 2026-12-29):
//  - Single-thread WASM imports only env.now() -> seconds; exports its memory.
//  - tinyasr_alloc(n)/tinyasr_dealloc(p, n): same n, 16-byte aligned.
//  - tinyasr_load(asrPtr, asrLen, vadPtr, vadLen, errPtr, errLen) copies both
//    buffers; the Silero VAD file is mandatory, not optional. NULL + err text
//    on a corrupt / wrong-version model (never crashes).
//  - tinyasr_session_new(models, langCStr, tinyasr_clock(), beam, lowCpu, err, n)
//    Exactly ONE language code; a list or empty string is an error.
//  - tinyasr_session_push(session, pcmPtr, nSamples) and _finish return a
//    NUL-terminated JSON string owned by the session, valid only until the
//    next call on it — decode a copy immediately.
//    Events: {type:'commit', words:[{text,start,end,join?}]}
//            {type:'partial', open:[words], tail:[words]}
//            {type:'eou', at, p}          end-of-turn head at a pause
//            {type:'replace', words}      only with tinypar loaded (we don't)
//    Word start/end are seconds on the engine's own audio timeline (samples
//    pushed into this session / 16000), NOT the session clock — see anchors.
//  - beam=1 (greedy full-context pass; upstream demo's choice, beam 4 ~20%
//    slower in WASM for the second pass). Streaming text is always greedy.

'use strict';

/* ------------------------------------------------------------------ config */

const HF_BASE = 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/main/models/';

// gz = download size, raw = decompressed size (bytes). fa/vad exact sizes from
// a pinned-revision listing (pub.dev farsi_speech_to_text, read 2026-12-29);
// en-fa gz from the HF file listing (30.1 MB), raw unknown -> 0 = grow as needed.
// Sizes are expectations for progress/preallocation/sanity, not hard gates:
// upstream 'main' can move, and tinyasr_load itself validates the model.
const FILES = {
  fa:     { file: 'fa.tzf.gz',          gz: 35815690, raw: 40114515, lang: 'fa' },
  'en-fa':{ file: 'en-fa.tzf.gz',       gz: 30111631, raw: 0,        lang: 'fa' },
  vad:    { file: 'silero_vad.onnx.gz', gz: 1936861,  raw: 2204103 },
};
const CACHE_VERSION = 1; // bump to force a fresh model download
const DB_NAME = 'darsnegar-asr';
const DB_STORE = 'models';

const SAMPLE_RATE = 16000;
const MAX_QUEUE_MS = 8000;        // bounded audio queue: drop oldest beyond 8 s
const MAX_CHUNK_SAMPLES = 16000;  // slice anything bigger than 1 s before push
const FINAL_MAX_MS = 20000;       // force-finalize a segment after 20 s ...
const FINAL_MAX_WORDS = 60;       // ... or 60 committed words, whichever first
const STATS_EVERY_MS = 2000;      // stats throttle (session-clock ms of audio)
const DOWNLOAD_RETRIES = 3;
const DRAIN_BUDGET_MS = 12;       // max WASM work per macrotask while draining

/* ------------------------------------------------------------------- state */

let state = 'idle'; // idle | loading | ready | stopping
// Generation token: bumped by every init claim and every stop. An async
// init/flush that resumes with a stale generation owns only its local
// pointers and must free those — never the globals, which may already
// belong to a newer session (stop-during-download + quick restart).
let generation = 0;
let activeInit = null;    // {gen, controller, promise} while state==='loading'
let pendingInitModel = null; // init requested during stop; starts after 'stopped'
let stopAckWaiters = 0;   // extra stop() calls received while already stopping
let flushing = false;
let ex = null;      // WASM exports (published only by the current generation)
let modelsPtr = 0;  // tinyasr_models*
let sessionPtr = 0; // tinyasr_session*
let lang = 'fa';
let dbPromise = null;

let queue = [];           // [{pcm:Float32Array, t0}] not yet pushed
let queueMs = 0;
let processing = false;   // a drain macrotask is scheduled
let draining = false;     // a drain slice is executing right now (reentrancy guard)
let droppedMs = 0;        // cumulative, this init..stop run
let lastReceivedEndMs = 0;
let lastProcessedEndMs = 0;
let lastStatsAtMs = -Infinity;
let lastDropStatsAt = 0; // wall-clock throttle for drop notifications
let erroredAudioBeforeReady = false;
// Engine error after ready: report once per run, not once per audio chunk
// (a broken engine would otherwise flood the panel/SW with errors).
let engineErrorReported = false;

// Engine timeline -> session clock. Each pushed chunk records where it landed
// on both clocks. Word times (engine seconds) map through the nearest anchor
// at-or-before them. This stays correct across dropped audio (a gap in t0
// with no gap in engine time) and across flush (engine session restarts at 0,
// so engineBaseSec keeps the engine timeline monotonic for the whole run).
let anchors = [];         // [{engineSec, sessionMs}] ascending engineSec
let engineSamples = 0;    // total samples ever pushed this run
let engineBaseSec = 0;    // engineSamples/16000 at current session start

let pendingWords = [];    // committed words not yet emitted as a final
let lastPartialText = null;

// Reused PCM scratch inside WASM memory (grow-only, freed on stop) so the
// per-chunk path does zero alloc/free churn.
let scratchPtr = 0;
let scratchBytes = 0;

const post = (msg) => self.postMessage(msg);
const postError = (message) => post({ type: 'error', message: String(message) });

// Every session-clock / per-run counter, reset on BOTH init and stop. The
// session clock restarts at 0 each class: carrying lastReceivedEndMs /
// lastProcessedEndMs / lastStatsAtMs across sessions makes lagMs lie,
// kills the stats throttle, and stalls the offscreen pump (checker 🔴1).
function resetSessionState() {
  queue = [];
  queueMs = 0;
  droppedMs = 0;
  lastReceivedEndMs = 0;
  lastProcessedEndMs = 0;
  lastStatsAtMs = -Infinity;
  lastDropStatsAt = 0;
  erroredAudioBeforeReady = false;
  engineErrorReported = false;
  anchors = [];
  pendingWords = [];
  engineSamples = 0;
  engineBaseSec = 0;
  lastPartialText = null;
}

/* ------------------------------------------------------------- WASM helpers */

// WASM memory growth detaches the old ArrayBuffer: never cache a view or the
// buffer across a call into the engine. Always re-read ex.memory.buffer.
const memU8 = (engine = ex) => new Uint8Array(engine.memory.buffer);

function readCString(ptr, engine = ex) {
  if (!ptr) return '';
  const m = memU8(engine);
  let end = ptr;
  while (end < m.length && m[end] !== 0) end++;
  return new TextDecoder().decode(m.slice(ptr, end)); // slice = copy, safe
}

// Copy bytes into WASM memory, run fn(ptr, len), always free with the same n.
// `engine` is explicit so a still-loading init works on its own instance and
// never touches a newer session's globals.
function withWasmBytes(bytes, fn, engine = ex) {
  const n = Math.max(1, bytes.length);
  const ptr = engine.tinyasr_alloc(n);
  if (!ptr) throw new Error('tinyasr_alloc failed (' + n + ' bytes)');
  try {
    memU8(engine).set(bytes, ptr);
    return fn(ptr, bytes.length);
  } finally {
    engine.tinyasr_dealloc(ptr, n);
  }
}

function withErrBuffer(size, fn, engine = ex) {
  const ptr = engine.tinyasr_alloc(size);
  if (!ptr) throw new Error('tinyasr_alloc failed (err buffer)');
  try {
    memU8(engine)[ptr] = 0;
    const result = fn(ptr, size);
    return { result, err: readCString(ptr, engine) };
  } finally {
    engine.tinyasr_dealloc(ptr, size);
  }
}

async function instantiateWasm(signal) {
  // Relaxed-SIMD build first (faster int8 dot product, identical results),
  // plain SIMD128 as fallback. WebAssembly.validate rejects a module using
  // relaxed-SIMD opcodes on a browser without support — same feature-detect
  // the upstream demo uses. Multi-thread (-mt) builds are deliberately not
  // used: they need SharedArrayBuffer + cross-origin isolation (COOP/COEP),
  // which an MV3 offscreen document + dedicated worker cannot be assumed to
  // have, plus nested helper workers. See docs/asr-integration.md.
  const imports = { env: { now: () => performance.now() / 1000 } };
  const candidates = ['tinyasr-relaxed.wasm', 'tinyasr.wasm'];
  let lastErr = null;
  for (const name of candidates) {
    try {
      if (signal && signal.aborted) throw signal.reason || new Error('aborted');
      const url = new URL('./' + name, self.location.href);
      const resp = await fetch(url, { signal });
      if (!resp.ok) throw new Error(name + ': HTTP ' + resp.status);
      const bytes = await resp.arrayBuffer();
      if (!WebAssembly.validate(bytes)) {
        lastErr = new Error(name + ': not supported by this browser (SIMD)');
        continue;
      }
      const { instance } = await WebAssembly.instantiate(bytes, imports);
      const e = instance.exports;
      for (const fn of ['memory', 'tinyasr_alloc', 'tinyasr_dealloc', 'tinyasr_load',
                        'tinyasr_free', 'tinyasr_session_new', 'tinyasr_session_push',
                        'tinyasr_session_finish', 'tinyasr_session_free', 'tinyasr_clock']) {
        if (!e[fn]) throw new Error(name + ': missing export ' + fn);
      }
      return e;
    } catch (err) {
      if (signal && signal.aborted) throw err; // stop() owns the outcome
      lastErr = err;
    }
  }
  throw new Error('could not load TinyASR WASM: ' + (lastErr && lastErr.message));
}

/* --------------------------------------------------------- model download */

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    // A failed open must not poison later attempts.
    dbPromise.catch(() => { dbPromise = null; });
  }
  return dbPromise;
}

function idbGet(db, key) {
  return new Promise((resolve, reject) => {
    const req = db.transaction(DB_STORE, 'readonly').objectStore(DB_STORE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

function idbPut(db, key, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB write aborted'));
  });
}

function idbDelete(db, key) {
  return new Promise((resolve) => {
    const tx = db.transaction(DB_STORE, 'readwrite');
    tx.objectStore(DB_STORE).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve(); // best effort; a stale entry fails hash check
    tx.onabort = () => resolve();
  });
}

async function sha256Hex(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Download one .gz file with progress; resume a dropped connection with a
// Range request when the server honours it (206), restart cleanly when it
// doesn't (200). Returns the compressed bytes. Only a complete download is
// ever cached, so an interrupted first run simply re-downloads next time.
async function downloadGz(spec, onProgress, signal) {
  const url = HF_BASE + spec.file;
  let parts = [];
  let got = 0;
  let total = spec.gz || 0;
  let lastErr = null;

  for (let attempt = 0; attempt < DOWNLOAD_RETRIES; attempt++) {
    try {
      const headers = got > 0 ? { Range: 'bytes=' + got + '-' } : {};
      const resp = await fetch(url, { headers, signal });
      if (resp.status === 200 && got > 0) { parts = []; got = 0; } // no resume support
      if (!resp.ok && resp.status !== 206) throw new Error(spec.file + ': HTTP ' + resp.status);
      const len = Number(resp.headers.get('content-length')) || 0;
      if (resp.status === 200 && len) total = len;
      if (resp.status === 206 && len) total = got + len;
      // If a proxy already decoded the gzip (Content-Encoding), fetch hands
      // us raw bytes; flag it so gunzip() passes them through untouched.
      const alreadyRaw = /\bgzip\b/.test(resp.headers.get('content-encoding') || '');
      const reader = resp.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        got += value.length;
        onProgress(got, total);
      }
      if (total && got < total) throw new Error(spec.file + ': truncated (' + got + '/' + total + ')');
      const buf = new Uint8Array(got);
      let off = 0;
      for (const p of parts) { buf.set(p, off); off += p.length; }
      parts = []; // release chunk refs before gunzip allocates the raw model
      return { bytes: buf, alreadyRaw };
    } catch (err) {
      if (signal && signal.aborted) throw err; // stop() aborted: no retries
      lastErr = err;
      if (attempt + 1 < DOWNLOAD_RETRIES) {
        // Abortable backoff so stop-during-download settles immediately.
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 1000 * (attempt + 1));
          if (signal) signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(signal.reason || new Error('aborted'));
          }, { once: true });
        });
      }
    }
  }
  throw new Error('download failed: ' + (lastErr && lastErr.message));
}

// Returns a Uint8Array. Avoids a second ~40 MB copy: the preallocated
// output is handed over as-is when it filled exactly (the known-size case);
// only an over-allocated buffer is sliced down so the slack can be freed.
async function gunzipToBytes(bytes, alreadyRaw, expectedRaw) {
  const isGz = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  if (alreadyRaw || !isGz) return bytes;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  // Preallocate the known raw size; grow (doubling) only if upstream changed.
  let out = new Uint8Array(expectedRaw > 0 ? expectedRaw : 1 << 20);
  let used = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (used + value.length > out.length) {
      const bigger = new Uint8Array(Math.max(out.length * 2, used + value.length));
      bigger.set(out.subarray(0, used));
      out = bigger;
    }
    out.set(value, used);
    used += value.length;
  }
  return used === out.length ? out : out.slice(0, used);
}

// Cache-first load of one model file (raw/decompressed bytes).
// Integrity: SHA-256 stored at download time, re-verified on every cache
// read; a mismatch (corruption, partial write, tampering) evicts the entry
// and re-downloads once. Upstream publishes no hash we could pin against
// (checked 2026-12-29), and tinyasr_load validates the model format itself.
async function loadModelFile(spec, onProgress, signal) {
  const key = spec.file + '@' + CACHE_VERSION;
  let db = null;
  try { db = await openDb(); } catch { db = null; } // cache is an optimisation
  if (signal && signal.aborted) throw signal.reason || new Error('aborted');

  if (db) {
    try {
      const hit = await idbGet(db, key);
      if (hit && hit.bytes && hit.bytes.byteLength > 0) {
        const hash = await sha256Hex(hit.bytes);
        if (hash === hit.sha256 && hit.bytes.byteLength === hit.size) {
          onProgress(spec.gz, spec.gz); // instant, but keep the bar honest/full
          const bytes = hit.bytes instanceof Uint8Array ? hit.bytes : new Uint8Array(hit.bytes);
          return { bytes, fromCache: true };
        }
        console.warn('[asr] cached ' + spec.file + ' failed integrity check, re-downloading');
        await idbDelete(db, key);
      }
    } catch (err) {
      if (signal && signal.aborted) throw err;
      console.warn('[asr] cache read failed for ' + spec.file, err);
    }
  }

  const { bytes: gzBytes, alreadyRaw } = await downloadGz(spec, onProgress, signal);
  const rawBytes = await gunzipToBytes(gzBytes, alreadyRaw, spec.raw);
  if (rawBytes.byteLength < 1024) throw new Error(spec.file + ': decompressed model is implausibly small');
  if (signal && signal.aborted) throw signal.reason || new Error('aborted');

  if (db) {
    try {
      const sha256 = await sha256Hex(rawBytes);
      await idbPut(db, key, {
        bytes: rawBytes, sha256, size: rawBytes.byteLength,
        source: HF_BASE + spec.file, savedAt: Date.now(),
      });
    } catch (err) {
      // Quota/private-mode: recognition still works, it just re-downloads
      // next class. Warn in console, don't fail the session over cache.
      console.warn('[asr] could not cache ' + spec.file, err);
    }
  }
  return { bytes: rawBytes, fromCache: false };
}

async function evictCached(spec) {
  try {
    const db = await openDb();
    await idbDelete(db, spec.file + '@' + CACHE_VERSION);
  } catch { /* cache unavailable: nothing to evict */ }
}

/* -------------------------------------------------------------- init/stop */

// Synchronous claim, async work: state/generation are taken before the
// first await so a stop or second init in the same tick can never race us.
function init(modelId) {
  if (state === 'loading' || state === 'ready') return; // idempotent
  if (state === 'stopping') {
    // Quick restart: queue it; it starts right after the 'stopped' ack,
    // once the old init has provably settled (checker 🔴5).
    pendingInitModel = modelId;
    return;
  }
  const gen = ++generation;
  const controller = new AbortController();
  state = 'loading';
  resetSessionState();
  const promise = initInner(modelId, gen, controller.signal)
    .catch(() => {}) // initInner reports its own errors; never unhandled
    .finally(() => {
      if (activeInit && activeInit.gen === gen) activeInit = null;
    });
  activeInit = { gen, controller, promise };
}

async function initInner(modelId, gen, signal) {
  const spec = FILES[modelId] || FILES.fa;
  const myLang = spec.lang;
  // Local ownership until publish: a superseded init frees ONLY these.
  let myEx = null;
  let myModels = 0;
  let mySession = 0;
  let published = false;
  const isCurrent = () => gen === generation && !signal.aborted;
  try {
    myEx = await instantiateWasm(signal);
    if (!isCurrent()) throw signal.reason || new Error('init superseded');

    // Combined progress across model + VAD so the bar never goes backwards.
    const totals = { model: spec.gz, vad: FILES.vad.gz };
    const loaded = { model: 0, vad: 0 };
    const report = () => {
      if (!isCurrent()) return; // a stale init must not move the new bar
      post({
        type: 'progress',
        loaded: loaded.model + loaded.vad,
        total: totals.model + totals.vad,
      });
    };
    report();
    const fetchBoth = async () => {
      const model = await loadModelFile(spec, (got, total) => {
        loaded.model = got; if (total) totals.model = total; report();
      }, signal);
      if (!isCurrent()) throw signal.reason || new Error('init superseded');
      const vad = await loadModelFile(FILES.vad, (got, total) => {
        loaded.vad = got; if (total) totals.vad = total; report();
      }, signal);
      if (!isCurrent()) throw signal.reason || new Error('init superseded');
      return { model, vad };
    };
    // tinyasr_load copies both buffers; our copies are freed in finally.
    const loadEngine = (model, vad) => withWasmBytes(model.bytes, (asrPtr, asrLen) =>
      withWasmBytes(vad.bytes, (vadPtr, vadLen) => {
        const { result, err } = withErrBuffer(512, (errPtr, errLen) =>
          myEx.tinyasr_load(asrPtr, asrLen, vadPtr, vadLen, errPtr, errLen), myEx);
        if (!result) throw new Error('model load failed: ' + (err || 'unknown error'));
        return result;
      }, myEx), myEx);

    let { model, vad } = await fetchBoth();
    try {
      myModels = loadEngine(model, vad);
    } catch (err) {
      // A cached model the engine rejects (eviction damage that passed the
      // hash, or an upstream format change) must not fail every start
      // forever: evict both entries, re-download fresh, retry exactly once.
      // A fresh download that still fails is a real error — surface it,
      // never loop.
      if (!isCurrent() || (!model.fromCache && !vad.fromCache)) throw err;
      console.warn('[asr] cached model rejected by engine, evicting and re-downloading:', err.message);
      await evictCached(spec);
      await evictCached(FILES.vad);
      if (!isCurrent()) throw signal.reason || new Error('init superseded');
      loaded.model = 0; loaded.vad = 0; report();
      ({ model, vad } = await fetchBoth());
      myModels = loadEngine(model, vad);
    }
    if (!isCurrent()) throw signal.reason || new Error('init superseded');

    mySession = startSession(myEx, myModels, myLang);
    if (!isCurrent()) throw signal.reason || new Error('init superseded');

    // Publish atomically: from here the globals are this generation's.
    ex = myEx;
    modelsPtr = myModels;
    sessionPtr = mySession;
    lang = myLang;
    engineBaseSec = engineSamples / SAMPLE_RATE; // 0 after reset; kept explicit
    published = true;
    state = 'ready';
    post({ type: 'ready' });
    // Audio queued during download: drain a budget slice right now, the
    // rest via macrotasks — never one-chunk-per-timer (checker 🔴4).
    drainSlice(DRAIN_BUDGET_MS);
    if (queue.length) scheduleDrain();
  } catch (err) {
    if (published) {
      // Only reachable if posting/draining threw after publish, and only
      // this generation may tear the globals down.
      if (gen === generation) teardownEngine();
    } else {
      // Free only our own pointers; globals may belong to a newer session.
      if (myEx && mySession) { try { myEx.tinyasr_session_free(mySession); } catch { /* gone */ } }
      if (myEx && myModels) { try { myEx.tinyasr_free(myModels); } catch { /* gone */ } }
      mySession = 0;
      myModels = 0;
      myEx = null;
    }
    if (!isCurrent()) return; // stop() owns state + the 'stopped' ack
    state = 'idle';
    postError(err && err.message ? err.message : err);
  }
}

function startSession(engine = ex, models = modelsPtr, sessionLang = lang) {
  const langBytes = new TextEncoder().encode(sessionLang + '\0');
  const ptr = withWasmBytes(langBytes, (langPtr) => {
    const { result, err } = withErrBuffer(512, (errPtr, errLen) =>
      engine.tinyasr_session_new(models, langPtr, engine.tinyasr_clock(), 1, 0, errPtr, errLen), engine);
    if (!result) throw new Error('session start failed: ' + (err || 'unknown error'));
    return result;
  }, engine);
  if (engine === ex) engineBaseSec = engineSamples / SAMPLE_RATE;
  return ptr;
}

function teardownEngine() {
  // Order matters: session before models (session borrows the models),
  // scratch last. Every pointer zeroed so a double-stop is a no-op.
  if (ex && sessionPtr) { try { ex.tinyasr_session_free(sessionPtr); } catch { /* already gone */ } }
  sessionPtr = 0;
  if (ex && modelsPtr) { try { ex.tinyasr_free(modelsPtr); } catch { /* already gone */ } }
  modelsPtr = 0;
  if (ex && scratchPtr) { try { ex.tinyasr_dealloc(scratchPtr, scratchBytes); } catch { /* ignore */ } }
  scratchPtr = 0;
  scratchBytes = 0;
  ex = null; // instance + its linear memory become garbage-collectable
}

async function stop() {
  if (state === 'idle') {
    post({ type: 'stopped' }); // ack anyway: offscreen must never hang
    return;
  }
  if (state === 'stopping') {
    stopAckWaiters++;            // ack this stop too, when teardown lands
    pendingInitModel = null;     // a later stop cancels a queued restart
    return;
  }
  // Synchronous claim: invalidate in-flight init/flush, abort any download.
  // State stays 'stopping' until the old init has settled, so a quick
  // restart can never run two init()s concurrently (checker 🔴5).
  state = 'stopping';
  generation++;
  const initToSettle = activeInit;
  if (initToSettle) initToSettle.controller.abort();
  try {
    if (initToSettle) await initToSettle.promise;
    if (sessionPtr) {
      await drainQueueBounded(); // budgeted slices; final still precedes 'stopped'
      if (sessionPtr) {
        handleEvents(readEventsJson(ex.tinyasr_session_finish(sessionPtr)));
      }
      emitFinal();
      postStats(true);
    }
  } catch (err) {
    postError(err && err.message ? err.message : err);
  } finally {
    teardownEngine();
    resetSessionState();
    flushing = false;
    if (dbPromise) {
      const p = dbPromise;
      dbPromise = null;
      p.then((db) => db.close()).catch(() => {});
    }
    state = 'idle';
    post({ type: 'stopped' }); // very last message of this stop
    while (stopAckWaiters > 0) {
      stopAckWaiters--;
      post({ type: 'stopped' });
    }
    if (pendingInitModel !== null) {
      const model = pendingInitModel;
      pendingInitModel = null;
      init(model); // queued quick restart starts only now
    }
  }
}

async function flush() {
  if (state !== 'ready' || !sessionPtr || flushing) return;
  flushing = true;
  const gen = generation;
  try {
    // Only the audio queued at flush time belongs to the old segment;
    // chunks arriving during the budgeted drain wait for the new session.
    await drainQueueBounded(queue.length);
    if (gen !== generation || state !== 'ready' || !sessionPtr) return; // stop owns it now
    // finish() is the only way to force the engine to commit its open tail;
    // it ends the session, so start a fresh one. engineBaseSec (set in
    // startSession) keeps word timestamps on one monotonic timeline.
    handleEvents(readEventsJson(ex.tinyasr_session_finish(sessionPtr)));
    ex.tinyasr_session_free(sessionPtr);
    sessionPtr = 0;
    emitFinal();
    sessionPtr = startSession();
    postStats(true);
  } catch (err) {
    if (gen === generation) postError(err && err.message ? err.message : err);
  } finally {
    // A superseded flush must not clear a newer flush's flag; stop() clears
    // it for the aborted case.
    if (gen === generation) {
      flushing = false;
      if (state === 'ready' && queue.length) scheduleDrain();
    }
  }
}

/* ------------------------------------------------------------------- audio */

function onAudio(pcm, t0) {
  if (!(pcm instanceof Float32Array) || pcm.length === 0) return;
  const durMs = (pcm.length / SAMPLE_RATE) * 1000;
  const startMs = Number.isFinite(t0) ? t0 : lastReceivedEndMs;
  lastReceivedEndMs = Math.max(lastReceivedEndMs, startMs + durMs);

  if (state === 'idle' || state === 'stopping') {
    if (!erroredAudioBeforeReady) {
      erroredAudioBeforeReady = true;
      postError('audio received before init/ready; dropping it');
    }
    droppedMs += durMs;
    return;
  }
  // Bounded queue: if inference ever falls behind (slow PC, thermal throttle)
  // drop the OLDEST audio and say so in stats — never grow without bound
  // over a 2-hour class. Newest audio is what the live transcript needs.
  queue.push({ pcm, t0: startMs });
  queueMs += durMs;
  let droppedNow = false;
  while (queueMs > MAX_QUEUE_MS && queue.length > 1) {
    const old = queue.shift();
    const oldMs = (old.pcm.length / SAMPLE_RATE) * 1000;
    queueMs -= oldMs;
    droppedMs += oldMs;
    droppedNow = true;
  }
  if (droppedNow && performance.now() - lastDropStatsAt >= 1000) {
    lastDropStatsAt = performance.now();
    postStats(true); // UI surfaces "audio dropped while model loads / lagging"
  }
  if (state === 'ready' && !flushing) {
    // Drain synchronously on arrival (budgeted): when the model becomes
    // ready, ~100 queued audio messages can land before any drain timer
    // fires, and one-chunk-per-macrotask let the 8 s bound drop retained
    // audio that inference could easily have kept up with (checker 🔴4).
    drainSlice(DRAIN_BUDGET_MS);
    if (queue.length) scheduleDrain();
  }
}

function scheduleDrain() {
  if (processing) return;
  processing = true;
  setTimeout(() => {
    processing = false;
    if (state !== 'ready' || flushing) return;
    drainSlice(DRAIN_BUDGET_MS);
    if (queue.length) scheduleDrain();
  }, 0);
}

// Push queued chunks until the time budget runs out (always at least one,
// so progress is guaranteed). Yielding between slices lets audio/stop
// messages interleave instead of piling up unseen while WASM blocks.
function drainSlice(budgetMs, maxItems = Infinity) {
  if (draining || !sessionPtr) return 0;
  draining = true;
  let done = 0;
  try {
    const deadline = performance.now() + budgetMs;
    while (queue.length && done < maxItems) {
      const item = queue.shift();
      queueMs -= (item.pcm.length / SAMPLE_RATE) * 1000;
      if (queueMs < 0) queueMs = 0;
      try {
        pushChunk(item.pcm, item.t0);
      } catch (err) {
        if (!engineErrorReported) {
          engineErrorReported = true;
          postError(err && err.message ? err.message : err);
        }
        done++;
        break; // engine is broken; don't hammer it chunk after chunk
      }
      done++;
      if (performance.now() >= deadline) break;
    }
  } finally {
    draining = false;
  }
  return done;
}

// Drain up to `maxItems` queued chunks in budgeted slices, yielding to the
// event loop between slices so flush/stop never block past the offscreen
// timeout — while still emitting the final segment before 'stopped'.
async function drainQueueBounded(maxItems = Infinity) {
  let remaining = maxItems;
  while (remaining > 0 && queue.length && sessionPtr) {
    const done = drainSlice(DRAIN_BUDGET_MS, remaining);
    remaining -= done;
    if (remaining <= 0 || !queue.length) break;
    // done===0 means another slice (flush vs stop) is mid-flight; wait a
    // macrotask and retry rather than spin.
    await new Promise((r) => setTimeout(r, 0));
  }
  if (!queue.length) queueMs = 0;
}

function pushChunk(pcm, t0) {
  // Slice oversized chunks so the WASM scratch buffer stays <= 64 KiB.
  for (let off = 0; off < pcm.length; off += MAX_CHUNK_SAMPLES) {
    const slice = pcm.subarray(off, Math.min(off + MAX_CHUNK_SAMPLES, pcm.length));
    const sliceT0 = t0 + (off / SAMPLE_RATE) * 1000;
    anchors.push({ engineSec: engineSamples / SAMPLE_RATE, sessionMs: sliceT0 });
    pruneAnchors();

    const bytes = slice.length * 4;
    if (bytes > scratchBytes) {
      if (scratchPtr) ex.tinyasr_dealloc(scratchPtr, scratchBytes);
      scratchPtr = ex.tinyasr_alloc(bytes);
      if (!scratchPtr) { scratchBytes = 0; throw new Error('tinyasr_alloc failed (pcm scratch)'); }
      scratchBytes = bytes;
    }
    new Float32Array(ex.memory.buffer, scratchPtr, slice.length).set(slice);
    const jsonPtr = ex.tinyasr_session_push(sessionPtr, scratchPtr, slice.length);
    engineSamples += slice.length;
    lastProcessedEndMs = sliceT0 + (slice.length / SAMPLE_RATE) * 1000;
    handleEvents(readEventsJson(jsonPtr));
  }
  postStats(false);
}

// Anchors only need to cover words not yet finalized. Keep everything from
// the last finalized word onward (plus one anchor before it for interpolation).
function pruneAnchors() {
  const keepFromSec = pendingWords.length
    ? pendingWords[0].engineStartSec
    : engineSamples / SAMPLE_RATE - 30;
  let drop = 0;
  while (drop + 1 < anchors.length && anchors[drop + 1].engineSec <= keepFromSec) drop++;
  if (drop > 0) anchors.splice(0, drop);
}

function engineSecToSessionMs(engineSec) {
  if (!anchors.length) return Math.round(engineSec * 1000);
  let lo = 0, hi = anchors.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (anchors[mid].engineSec <= engineSec) lo = mid; else hi = mid - 1;
  }
  const a = anchors[lo];
  let ms = a.sessionMs + (engineSec - a.engineSec) * 1000;
  // Don't extrapolate across a dropped-audio gap into the next chunk's time.
  if (lo + 1 < anchors.length) ms = Math.min(ms, anchors[lo + 1].sessionMs);
  return Math.round(ms);
}

/* ------------------------------------------------------------------ events */

function readEventsJson(ptr) {
  if (!ptr) return [];
  const text = readCString(ptr); // copy now: valid only until the next call
  if (!text) return [];
  try {
    const ev = JSON.parse(text);
    return Array.isArray(ev) ? ev : [];
  } catch {
    console.warn('[asr] unparseable engine event JSON');
    return [];
  }
}

function joinWords(words) {
  let text = '';
  for (const w of words) {
    if (!w.text) continue;
    text += (text && !w.join ? ' ' : '') + w.text;
  }
  return text.trim();
}

function normalizeWord(w) {
  // Engine word times are relative to the current session; lift them onto
  // the run-wide engine timeline before mapping to the session clock.
  const engineStartSec = engineBaseSec + (Number(w.start) || 0);
  const engineEndSec = engineBaseSec + (Number(w.end) || Number(w.start) || 0);
  return {
    text: String(w.text || ''),
    join: !!w.join,
    engineStartSec,
    engineEndSec,
    tStart: engineSecToSessionMs(engineStartSec),
    tEnd: engineSecToSessionMs(engineEndSec),
  };
}

function handleEvents(events) {
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'commit' && Array.isArray(ev.words)) {
      for (const w of ev.words) {
        if (w.text === '\n' || w.text === '\n\n') continue; // tinypar only; defensive
        pendingWords.push(normalizeWord(w));
      }
      maybeEmitFinal();
    } else if (ev.type === 'partial') {
      const open = (ev.open || []).map(normalizeWord);
      const tail = (ev.tail || []).map(normalizeWord);
      // Live line = committed-but-not-final words + open + tail, so text
      // never vanishes between a commit and its final segment.
      const all = pendingWords.concat(open, tail);
      const text = joinWords(all);
      if (text && text !== lastPartialText) {
        lastPartialText = text;
        post({ type: 'partial', text, tStart: all[0].tStart });
      }
    } else if (ev.type === 'eou') {
      // End of turn at a pause (p > 0.5): the natural segment boundary.
      if (Number(ev.p) > 0.5) emitFinal();
    } else if (ev.type === 'replace') {
      // Only emitted when tinypar is loaded; we never load it (its
      // replace-all semantics don't fit segment export). Ignore defensively.
      console.warn('[asr] unexpected replace event ignored');
    }
  }
}

function maybeEmitFinal() {
  if (!pendingWords.length) return;
  const spanMs = pendingWords[pendingWords.length - 1].tEnd - pendingWords[0].tStart;
  if (spanMs >= FINAL_MAX_MS || pendingWords.length >= FINAL_MAX_WORDS) emitFinal();
}

function emitFinal() {
  if (!pendingWords.length) return;
  const words = pendingWords;
  pendingWords = [];
  lastPartialText = null;
  const text = joinWords(words);
  if (!text) return;
  post({
    type: 'final',
    text,
    tStart: words[0].tStart,
    tEnd: words[words.length - 1].tEnd,
    words: words.map((w) => ({ text: w.text, tStart: w.tStart, tEnd: w.tEnd })),
  });
}

function postStats(force) {
  if (!force && lastProcessedEndMs - lastStatsAtMs < STATS_EVERY_MS) return;
  lastStatsAtMs = lastProcessedEndMs;
  post({
    type: 'stats',
    lagMs: Math.max(0, Math.round(lastReceivedEndMs - lastProcessedEndMs)),
    droppedMs: Math.round(droppedMs),
  });
}

/* ----------------------------------------------------------------- dispatch */

self.onmessage = (ev) => {
  const msg = ev.data || {};
  try {
    switch (msg.type) {
      case 'init':
        init(msg.model);
        break;
      case 'audio':
        onAudio(msg.pcm, msg.t0);
        break;
      case 'flush':
        flush();
        break;
      case 'stop':
        stop();
        break;
      default:
        console.warn('[asr] unknown message type:', msg.type);
    }
  } catch (err) {
    postError(err && err.message ? err.message : err);
  }
};
