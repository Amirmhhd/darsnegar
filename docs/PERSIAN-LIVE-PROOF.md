# Persian live-text proof — real speech through the real worker

Run 2026-12-29 in the Muse VM (Node 24, shared vCPU — Amir's PC will
differ). Test: `extension/src/asr/tests/live-fa.test.mjs`. It loads the
actual `extension/src/asr/worker.js` in a `vm` (same harness as
`session-reset.test.mjs`), vendored TinyASR WASM, real `fa` model +
Silero VAD from local `.gz` files, and streams real Persian speech in
150 ms chunks at realtime pacing. Nothing is mocked except `fetch`
(local files) and the absent IndexedDB cache.

## Sample provenance

- Mozilla **Common Voice** Persian (`fa`), test split rows 0, 2, 4,
  fetched via the Hugging Face datasets-server rows API on the mirror
  `pymmdrza/Common-Voice-Speech-26.0-Persian-Clean` (the upstream
  `mozilla-foundation/common_voice_17_0` HF repo is currently empty;
  FLEURS `fa_ir` rows API refuses with a scan-size limit; Tatoeba
  Persian has no audio). Common Voice audio/text is **CC0**.
- 3 clips, 24 kHz mono WAV, 8.5 s + 5.7 s + 3.9 s, concatenated with
  0.8 s silence gaps = 20.5 s stream. Decoded/resampled to 16 kHz mono
  by the test's own WAV parser (linear resample; ffmpeg exists in the
  VM but was not needed).
- Reference transcript (dataset-provided):
  > برای توضیح بیشتر خوب است عرض کنم که من روز گذشته خواسته بودم او را دستگیر کنم حلقهی ایفلند که بالاترین جایزهی تئاتر آلمان است همه چیز عالی پیش میرفت

## Result (two runs, identical transcript)

> برای توضیح بیشتر خوب است عرض کنم که من روز گذشته خواسته بودم او را دستگیر کنم. حلقهی ایفلند که بالاترین جایزهی تئاتر آلمان است. همه چیز عالی پیش می‌رفت.

- **Word overlap 29/30 = 97%** of reference words present (normalized:
  Arabic/Persian letter variants, ZWNJ, punctuation). The one "miss"
  is میرفت vs می‌رفت — the model actually produced the better ZWNJ
  form. Punctuation (sentence periods) added by the model.
- Keywords توضیح، دستگیر، آلمان، عالی all present in the final.
- **Streaming is real:** 13 partials arrived during the stream, first
  at **1.61–1.62 s** after the first chunk («برای»), growing word by
  word and self-correcting («خوبه؟» → «خوب است», «آورد» → «آلمان است»).
  First partial precedes first final and lands while audio is still
  streaming — asserted in the test.
- Model ready in **~1.5 s** from local `.gz` (gunzip + load, no cache).
- `droppedMs=0`, worker `lagMs=0` at realtime pacing; 20.5 s of audio
  streamed in 21.0–22.4 s wall in this VM (chunk sends occasionally
  block on synchronous drain — single-thread WASM on a shared vCPU is
  near realtime here, not comfortably faster; Amir's PC CPU is the
  real measurement).

## Honest caveats / findings

1. **One final for the whole 20 s.** 0.8 s silence gaps did not trigger
   end-of-turn segmentation; the single `final` only arrived on
   `stop` (final lag 3.4–4.7 s past audio end, entirely because of
   that). Partials carry the live text fine, but anything keyed on
   finals — ⭐ keyword flagging, important-moment screenshot — would
   wait. In a real class, teacher pauses may segment better, but do
   not rely on it: consider a periodic `flush` (e.g. every 20–30 s or
   on partial-stable timeout) or flagging on partials too. This is
   the top tuning item from this proof.
2. **Partial is cumulative** for the open segment (`tStart` stayed at
   800 ms, text grows). Panel must render it as a growing line, not
   append each partial.
3. Clean read speech ≠ noisy class: Common Voice is close-mic,
   scripted, formal Persian. Upstream reports fa WER 5.5 (FLEURS) /
   11.7 (Common Voice); a teacher over a meeting codec, colloquial,
   with English terms will be worse. This proof shows the pipeline
   works end to end, not the class WER.
4. Latency here is VM/Node, not Chrome on Amir's PC; tabCapture →
   worklet → worker adds its own buffering (~150 ms chunks).

## Tuning knobs if lag/WER look bad on Amir's PC

- Final segmentation: flush cadence / EOU sensitivity (finding 1).
- Chunk size 150 ms → 100 ms for snappier partials (more messages).
- `en-fa` model if English-heavy classes garble terms (older/smaller,
  likely worse Persian — measure, don't guess).
- Multithread WASM variant only if lag stats demand it (COOP/COEP
  risk to tabCapture, see `docs/asr-integration.md`).

## Reproduce

```sh
cd extension/src/asr
node tests/live-fa.test.mjs            # fetches CV fa sample, ~25 s
DARSNEGAR_FA_WAV=clip.wav DARSNEGAR_FA_REF="متن مرجع" node tests/live-fa.test.mjs
```

Skips cleanly (exit 0) if the model `.gz` files or the sample are
unreachable. Amir can drop in any WAV of his teacher/class to test
with his own reference text.
