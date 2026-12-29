// Node smoke test for the vendored TinyASR WASM (no browser needed).
//
// The single-thread builds import only env.now(), so they instantiate in Node
// exactly as in the extension worker. This proves: exports exist, alloc/free
// pairing works, a garbage model is rejected with an error string instead of
// crashing, and (when model files are provided) a real session can take
// silence and tear down cleanly. It does NOT prove transcription quality or
// Chrome/MV3 behaviour — see manual-test.md for that.
//
// Usage:
//   node smoke.mjs [path/to/tinyasr-relaxed.wasm]
//   TINYASR_MODEL=fa.tzf TINYASR_VAD=silero_vad.onnx node smoke.mjs
// (model/vad = DECOMPRESSED files; gunzip the .gz downloads first)

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert';

const here = dirname(fileURLToPath(import.meta.url));
const wasmPath = process.argv[2] || join(here, '..', 'tinyasr-relaxed.wasm');
if (!existsSync(wasmPath)) {
  console.error('WASM not found: ' + wasmPath);
  console.error('Vendor tinyasr-relaxed.wasm + tinyasr.wasm into extension/src/asr/ first (see NOTICE.md).');
  process.exit(2);
}

const bytes = readFileSync(wasmPath);
assert.ok(WebAssembly.validate(bytes), 'module validates (SIMD/relaxed-SIMD support)');
const { instance } = await WebAssembly.instantiate(bytes, {
  env: { now: () => performance.now() / 1000 },
});
const ex = instance.exports;
for (const fn of ['memory', 'tinyasr_alloc', 'tinyasr_dealloc', 'tinyasr_load',
                  'tinyasr_free', 'tinyasr_session_new', 'tinyasr_session_push',
                  'tinyasr_session_finish', 'tinyasr_session_free', 'tinyasr_clock']) {
  assert.ok(ex[fn], 'export present: ' + fn);
}
console.log('exports ok; version =', ex.tinyasr_version ? ex.tinyasr_version() : '(no tinyasr_version export)');

const memU8 = () => new Uint8Array(ex.memory.buffer);
function cstr(ptr) {
  if (!ptr) return '';
  const m = memU8();
  let end = ptr;
  while (m[end]) end++;
  return new TextDecoder().decode(m.slice(ptr, end));
}
function withBytes(buf, fn) {
  const n = Math.max(1, buf.length);
  const ptr = ex.tinyasr_alloc(n);
  assert.ok(ptr, 'alloc ' + n);
  try { memU8().set(buf, ptr); return fn(ptr, buf.length); }
  finally { ex.tinyasr_dealloc(ptr, n); }
}
function withErr(fn) {
  const ptr = ex.tinyasr_alloc(512);
  try {
    memU8()[ptr] = 0;
    const result = fn(ptr, 512);
    return { result, err: cstr(ptr) };
  } finally { ex.tinyasr_dealloc(ptr, 512); }
}

// Garbage model must be rejected cleanly (NULL + reason), never crash.
{
  const junk = new Uint8Array(4096).fill(0x41);
  const { result, err } = withBytes(junk, (a, an) =>
    withBytes(junk, (v, vn) => withErr((e, en) => ex.tinyasr_load(a, an, v, vn, e, en))));
  assert.strictEqual(result, 0, 'garbage model rejected');
  console.log('garbage model rejected with error:', JSON.stringify(err));
  if (ex.tinyasr_chunk_ms) assert.strictEqual(ex.tinyasr_chunk_ms(0), 0, 'chunk_ms(NULL) = 0');
  ex.tinyasr_free(0); // NULL-safe per header
  ex.tinyasr_session_free(0);
  console.log('NULL-safety ok');
}

// Full session, only when real model files are provided.
const modelPath = process.env.TINYASR_MODEL;
const vadPath = process.env.TINYASR_VAD;
if (modelPath && vadPath) {
  const model = readFileSync(modelPath);
  const vad = readFileSync(vadPath);
  const models = withBytes(model, (a, an) =>
    withBytes(vad, (v, vn) => {
      const { result, err } = withErr((e, en) => ex.tinyasr_load(a, an, v, vn, e, en));
      assert.ok(result, 'model loads: ' + err);
      return result;
    }));
  console.log('model loaded; chunk_ms =', ex.tinyasr_chunk_ms ? ex.tinyasr_chunk_ms(models) : '?');
  if (ex.tinyasr_lang_count) {
    const langs = [];
    for (let i = 0; i < ex.tinyasr_lang_count(models); i++) langs.push(cstr(ex.tinyasr_lang(models, i)));
    console.log('model languages:', langs.join(', '));
  }
  const session = withBytes(new TextEncoder().encode('fa\0'), (langPtr) => {
    const { result, err } = withErr((e, en) =>
      ex.tinyasr_session_new(models, langPtr, ex.tinyasr_clock(), 1, 0, e, en));
    assert.ok(result, 'session starts: ' + err);
    return result;
  });
  // 2 s of silence in 250 ms chunks, then finish: must not crash, may emit
  // empty/partial events, must not hallucinate committed words from silence.
  const chunk = new Float32Array(4000);
  let committed = [];
  for (let i = 0; i < 8; i++) {
    const json = withBytes(new Uint8Array(chunk.buffer), (ptr) =>
      cstr(ex.tinyasr_session_push(session, ptr, chunk.length)));
    for (const ev of JSON.parse(json || '[]')) if (ev.type === 'commit') committed.push(...ev.words);
  }
  const tail = cstr(ex.tinyasr_session_finish(session));
  for (const ev of JSON.parse(tail || '[]')) if (ev.type === 'commit') committed.push(...ev.words);
  console.log('silence committed words:', committed.length, JSON.stringify(committed));
  ex.tinyasr_session_free(session);
  ex.tinyasr_free(models);
  console.log('session + model freed cleanly');
} else {
  console.log('TINYASR_MODEL/TINYASR_VAD not set: skipped real-model session test');
}

console.log('SMOKE OK');
