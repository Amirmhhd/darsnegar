// Worker lifecycle regression test (Node, no browser): loads the real
// worker.js in a vm with stubbed fetch (vendored WASM + local model .gz
// files; IndexedDB absent so the cache path is skipped) and drives the
// message contract end to end. Covers checker findings:
//   🔴1 session-clock state reset between sessions (lag/stats/dropped)
//   🔴4 burst of queued audio after ready must not overflow-drop
//   🔴5 stop-during-download + queued quick restart (no racing inits)
//   contract: {type:'stopped'} is the last message of a stop, and is acked
//             even when stop arrives while idle / already stopping.
//
// Usage:
//   node session-reset.test.mjs
//   TINYASR_MODEL_GZ=fa.tzf.gz TINYASR_VAD_GZ=silero_vad.onnx.gz node session-reset.test.mjs
// Defaults to /tmp/darsnegar-model/*.gz; skips (exit 0) if files are absent.

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert';
import vm from 'node:vm';

const here = dirname(fileURLToPath(import.meta.url));
const asrDir = join(here, '..');
const modelGzPath = process.env.TINYASR_MODEL_GZ || '/tmp/darsnegar-model/fa.tzf.gz';
const vadGzPath = process.env.TINYASR_VAD_GZ || '/tmp/darsnegar-model/silero_vad.onnx.gz';
if (!existsSync(modelGzPath) || !existsSync(vadGzPath)) {
  console.log('SKIP: model .gz files not found (set TINYASR_MODEL_GZ/TINYASR_VAD_GZ)');
  process.exit(0);
}
const files = {
  'tinyasr-relaxed.wasm': readFileSync(join(asrDir, 'tinyasr-relaxed.wasm')),
  'tinyasr.wasm': readFileSync(join(asrDir, 'tinyasr.wasm')),
  'fa.tzf.gz': readFileSync(modelGzPath),
  'silero_vad.onnx.gz': readFileSync(vadGzPath),
};
const workerSource = readFileSync(join(asrDir, 'worker.js'), 'utf8');

function makeWorker({ gzDelayMs = 0 } = {}) {
  const messages = [];
  let gzFetches = 0;
  const fetchStub = (url, opts = {}) => {
    const name = String(url).split('/').pop();
    const body = files[name];
    if (!body) return Promise.resolve(new Response('not found', { status: 404 }));
    const respond = () => new Response(body, {
      status: 200,
      headers: { 'content-length': String(body.length) },
    });
    // Delay only the FIRST model download so stop-during-download can land;
    // the queued restart then downloads at full speed.
    if (gzDelayMs && name.endsWith('.gz') && gzFetches++ === 0) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(respond()), gzDelayMs);
        if (opts.signal) {
          opts.signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new DOMException('aborted', 'AbortError'));
          }, { once: true });
        }
      });
    }
    return Promise.resolve(respond());
  };
  const self = {
    location: { href: 'file:///extension/src/asr/worker.js' },
    postMessage: (msg) => messages.push(msg),
    onmessage: null,
  };
  const sandbox = {
    self, console, performance, setTimeout, clearTimeout, queueMicrotask,
    fetch: fetchStub, crypto, Blob, DecompressionStream,
    TextEncoder, TextDecoder, URL, AbortController, DOMException,
    // indexedDB deliberately absent: worker must treat cache as unavailable
  };
  vm.createContext(sandbox);
  vm.runInContext(workerSource, sandbox, { filename: 'worker.js' });
  const WorkerFloat32Array = vm.runInContext('Float32Array', sandbox);
  const send = (msg) => self.onmessage({ data: msg });
  const silence = (ms) => new WorkerFloat32Array(Math.round((ms / 1000) * 16000));
  async function waitFor(pred, label, timeoutMs = 60000) {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = messages.find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) {
        throw new Error('timeout waiting for ' + label + '; got: ' +
          messages.map((m) => m.type).join(','));
      }
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  const errors = () => messages.filter((m) => m.type === 'error');
  return { messages, send, silence, waitFor, errors };
}

const types = (w) => w.messages.map((m) => m.type);

// --- Scenario A: idle-stop ack, burst drain, reset across sessions --------
{
  const w = makeWorker();
  w.send({ type: 'stop' }); // idle: must still ack, never hang offscreen
  assert.deepStrictEqual(types(w), ['stopped'], 'stop-when-idle acks stopped');

  w.send({ type: 'init', model: 'fa' });
  await w.waitFor((m) => m.type === 'ready', 'ready (session 1)');
  // Burst: 100 x 150 ms = 15 s of audio delivered back-to-back. The old
  // one-chunk-per-macrotask drain overflowed the 8 s queue and dropped
  // retained audio; synchronous budgeted drain must keep droppedMs at 0.
  for (let i = 0; i < 100; i++) {
    w.send({ type: 'audio', pcm: w.silence(150), t0: i * 150 });
  }
  w.send({ type: 'stop' });
  await w.waitFor((m, i) => m.type === 'stopped' && i > 0, 'stopped (session 1)');
  assert.strictEqual(types(w).at(-1), 'stopped', 'stopped is last message');
  const stats1 = w.messages.filter((m) => m.type === 'stats').at(-1);
  assert.strictEqual(stats1.droppedMs, 0, 'burst audio not dropped, got ' + stats1.droppedMs);
  assert.deepStrictEqual(w.errors(), [], 'no errors in session 1');

  // Session 2 on the same worker: session clock restarts at 0. Without the
  // reset, lagMs would read ~12 s (stale lastReceivedEndMs) and stats
  // would be throttled dead by the stale lastStatsAtMs.
  const mark = w.messages.length;
  w.send({ type: 'init', model: 'fa' });
  await w.waitFor((m, i) => m.type === 'ready' && i >= mark, 'ready (session 2)');
  for (let i = 0; i < 20; i++) {
    w.send({ type: 'audio', pcm: w.silence(150), t0: i * 150 });
  }
  w.send({ type: 'flush' });
  w.send({ type: 'stop' });
  await w.waitFor((m, i) => m.type === 'stopped' && i >= mark, 'stopped (session 2)');
  assert.strictEqual(types(w).at(-1), 'stopped', 'stopped is last message (session 2)');
  const stats2 = w.messages.slice(mark).filter((m) => m.type === 'stats');
  assert.ok(stats2.length > 0, 'stats emitted in session 2 (throttle reset)');
  const last2 = stats2.at(-1);
  assert.strictEqual(last2.droppedMs, 0, 'droppedMs reset, got ' + last2.droppedMs);
  assert.ok(last2.lagMs <= 1000, 'lagMs honest after reset, got ' + last2.lagMs);
  assert.deepStrictEqual(w.errors(), [], 'no errors in session 2');
  console.log('scenario A ok (idle ack, burst drain, session reset)');
}

// --- Scenario B: stop-during-download + queued quick restart --------------
{
  const w = makeWorker({ gzDelayMs: 500 });
  w.send({ type: 'init', model: 'fa' });   // download in flight (delayed)
  w.send({ type: 'stop' });                // abort it
  w.send({ type: 'stop' });                // already stopping: ack this too
  w.send({ type: 'init', model: 'fa' });   // quick restart: queued, not racing
  await w.waitFor((m) => m.type === 'ready', 'ready after queued restart');
  const beforeReady = types(w).slice(0, types(w).indexOf('ready'));
  assert.strictEqual(
    beforeReady.filter((t) => t === 'stopped').length, 2,
    'both stops acked before restart ready, got: ' + beforeReady.join(','));
  assert.deepStrictEqual(w.errors(), [], 'no errors from aborted init');
  // The restarted engine must actually work, and stop cleanly.
  for (let i = 0; i < 10; i++) {
    w.send({ type: 'audio', pcm: w.silence(150), t0: i * 150 });
  }
  w.send({ type: 'stop' });
  await w.waitFor((m, i) => m.type === 'stopped' && i > types(w).indexOf('ready'),
    'final stopped');
  assert.strictEqual(types(w).at(-1), 'stopped', 'stopped is last message (restart)');
  assert.deepStrictEqual(w.errors(), [], 'no errors after restart');
  console.log('scenario B ok (stop-during-download + queued restart)');
}

console.log('SESSION-RESET OK');
