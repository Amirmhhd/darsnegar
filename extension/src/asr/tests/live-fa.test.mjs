// Live Persian speech -> text proof (Node, no browser): drives the REAL
// worker.js + vendored TinyASR WASM + real fa model with real Persian
// speech (Mozilla Common Voice fa, CC0, via the HF datasets-server rows
// API on a CV mirror), streamed in 150 ms chunks at realtime pacing.
// Asserts streaming is real (partials before finals), the final text
// contains expected Persian keywords, and measures latency:
// time-to-first-partial and per-final lag vs the session clock.
//
// Usage:
//   node live-fa.test.mjs
//   DARSNEGAR_FA_WAV=/path/clip.wav DARSNEGAR_FA_REF="متن مرجع" node live-fa.test.mjs
// Model .gz defaults to /tmp/darsnegar-model/*.gz (TINYASR_MODEL_GZ /
// TINYASR_VAD_GZ override). Skips (exit 0) if model or sample unreachable.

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

// --- Sample: real Persian speech with known transcript --------------------
// Common Voice fa test split rows 0, 2, 4 (CC0). Signed asset URLs expire,
// so fetch fresh rows each run; fall back to a user-supplied WAV.
const ROWS_URL = 'https://datasets-server.huggingface.co/rows?dataset=' +
  'pymmdrza%2FCommon-Voice-Speech-26.0-Persian-Clean&config=default' +
  '&split=test&offset=0&length=5';
const ROW_IDX = [0, 2, 4];

async function getClips() {
  if (process.env.DARSNEGAR_FA_WAV) {
    return [{
      wav: readFileSync(process.env.DARSNEGAR_FA_WAV),
      text: process.env.DARSNEGAR_FA_REF || '',
    }];
  }
  const resp = await fetch(ROWS_URL);
  if (!resp.ok) throw new Error('rows API HTTP ' + resp.status);
  const data = await resp.json();
  const clips = [];
  for (const i of ROW_IDX) {
    const row = data.rows[i].row;
    const audioResp = await fetch(row.audio[0].src);
    if (!audioResp.ok) throw new Error('audio HTTP ' + audioResp.status);
    clips.push({ wav: Buffer.from(await audioResp.arrayBuffer()), text: row.text });
  }
  return clips;
}

// Minimal WAV parser: PCM16 / float32, any rate/channels -> 16 kHz mono.
function wavTo16kMono(buf) {
  assert.strictEqual(buf.toString('ascii', 0, 4), 'RIFF', 'not a WAV file');
  let fmt = null, data = null;
  for (let off = 12; off + 8 <= buf.length;) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = buf.subarray(off + 8, off + 8 + size);
    if (id === 'fmt ') {
      fmt = {
        format: body.readUInt16LE(0), channels: body.readUInt16LE(2),
        rate: body.readUInt32LE(4), bits: body.readUInt16LE(14),
      };
    } else if (id === 'data') data = body;
    off += 8 + size + (size % 2);
  }
  assert.ok(fmt && data, 'WAV missing fmt/data chunk');
  const bytesPer = fmt.bits / 8;
  const frames = Math.floor(data.length / (bytesPer * fmt.channels));
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < fmt.channels; c++) {
      const p = (i * fmt.channels + c) * bytesPer;
      sum += fmt.format === 3 ? data.readFloatLE(p)
        : fmt.bits === 16 ? data.readInt16LE(p) / 32768
        : fmt.bits === 32 ? data.readInt32LE(p) / 2147483648
        : (data[p] - 128) / 128;
    }
    mono[i] = sum / fmt.channels;
  }
  if (fmt.rate === 16000) return mono;
  const out = new Float32Array(Math.round(frames * 16000 / fmt.rate));
  for (let i = 0; i < out.length; i++) {
    const src = i * fmt.rate / 16000;
    const lo = Math.floor(src), frac = src - lo;
    out[i] = mono[lo] * (1 - frac) + (mono[lo + 1] || 0) * frac;
  }
  return out;
}

let clips;
try {
  clips = await getClips();
} catch (e) {
  console.log('SKIP: Persian sample unreachable (' + e.message +
    '); set DARSNEGAR_FA_WAV + DARSNEGAR_FA_REF to run offline');
  process.exit(0);
}
const GAP_MS = 800;
const parts = [];
let reference = '';
for (const clip of clips) {
  parts.push(wavTo16kMono(clip.wav));
  parts.push(new Float32Array(GAP_MS * 16)); // silence between sentences
  reference += (reference ? ' ' : '') + clip.text;
}
const totalSamples = parts.reduce((n, p) => n + p.length, 0);
const pcmAll = new Float32Array(totalSamples);
let at = 0;
for (const p of parts) { pcmAll.set(p, at); at += p.length; }
const audioMs = totalSamples / 16;
console.log(`sample: ${clips.length} clip(s), ${(audioMs / 1000).toFixed(1)}s audio (incl. gaps)`);
console.log('reference:', reference);

// --- Worker harness (same pattern as session-reset.test.mjs) --------------
const files = {
  'tinyasr-relaxed.wasm': readFileSync(join(asrDir, 'tinyasr-relaxed.wasm')),
  'tinyasr.wasm': readFileSync(join(asrDir, 'tinyasr.wasm')),
  'fa.tzf.gz': readFileSync(modelGzPath),
  'silero_vad.onnx.gz': readFileSync(vadGzPath),
};
const messages = []; // {msg, wallMs} wallMs relative to first audio chunk
let tFirstChunk = 0;
const self = {
  location: { href: 'file:///extension/src/asr/worker.js' },
  postMessage: (msg) => messages.push({
    msg, wallMs: tFirstChunk ? performance.now() - tFirstChunk : -1,
  }),
  onmessage: null,
};
const sandbox = {
  self, console, performance, setTimeout, clearTimeout, queueMicrotask,
  fetch: (url) => {
    const body = files[String(url).split('/').pop()];
    return Promise.resolve(body
      ? new Response(body, { status: 200, headers: { 'content-length': String(body.length) } })
      : new Response('not found', { status: 404 }));
  },
  crypto, Blob, DecompressionStream, TextEncoder, TextDecoder, URL,
  AbortController, DOMException,
};
vm.createContext(sandbox);
vm.runInContext(readFileSync(join(asrDir, 'worker.js'), 'utf8'), sandbox,
  { filename: 'worker.js' });
const WorkerFloat32Array = vm.runInContext('Float32Array', sandbox);
const send = (msg) => self.onmessage({ data: msg });
async function waitFor(pred, label, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = messages.find((m) => pred(m.msg));
    if (hit) return hit;
    if (Date.now() > deadline) {
      throw new Error('timeout waiting for ' + label + '; got: ' +
        messages.map((m) => m.msg.type).join(','));
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

const initStart = performance.now();
send({ type: 'init', model: 'fa' });
await waitFor((m) => m.type === 'ready', 'ready');
console.log(`model ready in ${Math.round(performance.now() - initStart)}ms (local .gz, no IDB cache)`);

// Stream at realtime pacing: 150 ms chunk every 150 ms of wall time.
const CHUNK = 2400; // 150 ms @ 16 kHz
tFirstChunk = performance.now();
for (let off = 0, i = 0; off < pcmAll.length; off += CHUNK, i++) {
  const slice = pcmAll.subarray(off, Math.min(off + CHUNK, pcmAll.length));
  const chunk = new WorkerFloat32Array(slice.length);
  chunk.set(slice);
  send({ type: 'audio', pcm: chunk, t0: i * 150 });
  const due = tFirstChunk + (i + 1) * 150;
  const wait = due - performance.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}
const streamWallMs = performance.now() - tFirstChunk;
send({ type: 'stop' });
await waitFor((m) => m.type === 'stopped', 'stopped');
const totalWallMs = performance.now() - tFirstChunk;

// --- Results ----------------------------------------------------------------
const partials = messages.filter((m) => m.msg.type === 'partial' && m.msg.text.trim());
const finals = messages.filter((m) => m.msg.type === 'final' && m.msg.text.trim());
const errors = messages.filter((m) => m.msg.type === 'error');
const stats = messages.filter((m) => m.msg.type === 'stats').at(-1)?.msg;
const transcript = finals.map((m) => m.msg.text.trim()).join(' ');

console.log('\n--- live events ---');
for (const m of messages) {
  if (m.msg.type === 'partial' || m.msg.type === 'final') {
    console.log(`[wall ${String(Math.round(m.wallMs)).padStart(6)}ms] ${m.msg.type}` +
      ` t=${Math.round(m.msg.tStart)}..${Math.round(m.msg.tEnd ?? m.msg.tStart)}ms: ${m.msg.text.trim()}`);
  }
}
console.log('\ntranscript:', transcript);
console.log('reference :', reference);

const norm = (s) => s
  .replace(/[يى]/g, 'ی').replace(/ك/g, 'ک').replace(/ة/g, 'ه')
  .replace(/[ً-ٰٟ]/g, '').replace(/‌/g, ' ')
  .replace(/[.,!?؟،؛:«»"()…]/g, ' ').split(/\s+/).filter(Boolean);
const refWords = norm(reference), hypWords = norm(transcript);
const bag = new Map();
for (const w of hypWords) bag.set(w, (bag.get(w) || 0) + 1);
let hit = 0;
for (const w of refWords) {
  if (bag.get(w) > 0) { hit++; bag.set(w, bag.get(w) - 1); }
}
const overlap = refWords.length ? hit / refWords.length : 0;

const firstPartial = partials[0];
const firstFinal = finals[0];
console.log('\n--- latency ---');
console.log(`audio ${(audioMs / 1000).toFixed(1)}s streamed in ${(streamWallMs / 1000).toFixed(1)}s wall; ` +
  `stop->stopped total ${(totalWallMs / 1000).toFixed(1)}s`);
if (firstPartial) {
  console.log(`time-to-first-partial: ${Math.round(firstPartial.wallMs)}ms after first chunk ` +
    `(partial covers tStart=${Math.round(firstPartial.msg.tStart)}ms)`);
}
for (const f of finals) {
  console.log(`final lag: text ending at audio ${Math.round(f.msg.tEnd)}ms arrived at wall ` +
    `${Math.round(f.wallMs)}ms (lag ${Math.round(f.wallMs - f.msg.tEnd)}ms)`);
}
if (stats) console.log(`worker stats: lagMs=${stats.lagMs} droppedMs=${stats.droppedMs}`);
console.log(`word overlap: ${hit}/${refWords.length} = ${(overlap * 100).toFixed(0)}% of reference words present`);

assert.deepStrictEqual(errors.map((m) => m.msg.message), [], 'no worker errors');
assert.ok(partials.length > 0, 'partials arrived (streaming)');
assert.ok(finals.length > 0, 'finals arrived');
assert.ok(firstPartial.wallMs < firstFinal.wallMs,
  'first partial before first final (live, not batch)');
assert.ok(firstPartial.wallMs < audioMs,
  'first partial while audio still streaming');
for (const kw of ['توضیح', 'دستگیر', 'آلمان', 'عالی']) {
  if (norm(reference).includes(kw)) {
    assert.ok(norm(transcript).includes(kw), `final text contains keyword «${kw}»`);
  }
}
assert.ok(overlap >= 0.5, `word overlap >= 50%, got ${(overlap * 100).toFixed(0)}%`);
assert.strictEqual(stats?.droppedMs ?? 0, 0, 'no audio dropped at realtime pacing');
console.log('\nLIVE-FA OK');
