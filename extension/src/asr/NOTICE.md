# Vendored TinyASR WASM — provenance & attribution

✅ **Vendored 2026-12-29 with Amir's explicit approval**, from a sparse clone
of https://github.com/dkaraush/tinyasr at commit
`c2e03f26442ab2e4b9e14c3919a85eede2f86d84` (paths `web` + `include` only — a
full clone pulls ~1.3 GB of models). Builder B wrote original glue
(`worker.js`) against the documented API; nothing from the GPL-3.0
third-party app that was also inspected was copied.

| File | Upstream path | Size (bytes) | SHA-256 |
|---|---|---:|---|
| `tinyasr-relaxed.wasm` | `web/tinyasr-relaxed.wasm` | 881,201 | `02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d` |
| `tinyasr.wasm` | `web/tinyasr.wasm` | 885,977 | `feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7` |
| `LICENSE.tinyasr` | `LICENSE` | 11,358 | `cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30` |

Smoke test run 2026-12-29, both modes pass (`SMOKE OK`): exports/version,
garbage-model rejection, NULL-safety; and with the real downloaded
`fa.tzf` (40,114,515 B raw; gz SHA-256
`88dce8f9af55e337f325834222808017fe5764a35e5a8ac52375b4779808e71f`) +
`silero_vad.onnx` (2,204,103 B raw; gz SHA-256
`4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13`):
model loads, reports language `fa`, silence commits 0 words, session +
model freed cleanly. Still untested: real Persian speech and Amir's PC.

The `-mt` / `-mt-relaxed` builds (940,066 / 935,138 bytes) are deliberately
not vendored: they need SharedArrayBuffer + cross-origin isolation, which an
MV3 offscreen document cannot be assumed to provide. See
`docs/asr-integration.md`.

## Attribution

- TinyASR speech recognition engine + Persian model: Telegram / dkaraush,
  https://github.com/dkaraush/tinyasr and
  https://huggingface.co/TelegramMessenger/TinyASR.
- Voice activity detection: Silero VAD (MIT), https://github.com/snakers4/silero-vad.
- Models trained primarily on YODAS v3 (ESPnet, CC BY 3.0).

## Licence — discrepancy to resolve before public distribution

The GitHub repo's `README.md`/`LICENSE` in the clone read on 2026-12-29 say
**Apache License 2.0** (including model files). The Hugging Face model card
and several third-party write-ups the same week say **GPL-3.0 or later**
(including models). Both cannot be the whole story; possibly the licence
changed between the GitHub repo and the HF release, or one is stale.
DarsNegar's own source is going on GitHub either way, which satisfies GPL
source obligations if GPL is the real licence — but confirm which licence
governs the exact WASM + model files being shipped, and keep the matching
licence text in this directory, before any public/store release.
