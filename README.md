# DarsNegar (درس‌نگار)

**درس‌نگار** یک افزونهٔ کروم است که صدای کلاس آنلاین را همان لحظه و روی
دستگاه خودتان به متن فارسی تبدیل می‌کند، جمله‌های مهم (مثل «این در امتحان
می‌آید») را علامت می‌زند، از اسلایدها عکس می‌گیرد و در پایان کلاس یک «بستهٔ
مطالعه» می‌سازد تا به Muse بدهید و خلاصهٔ نکات مهم را بگیرید. هیچ صدایی از
کامپیوتر شما بیرون نمی‌رود.

> **Status: v0.1, in development. Not yet tested on Amir's PC.** Until it has
> been loaded unpacked and run through a real class tab, treat every claim
> below as "built to do this", not "proven to do this".

## What it is

A Chrome extension (Manifest V3) that sits in your online-class tab and:

1. **Transcribes the teacher's Persian speech live, on-device**, using
   Telegram's TinyASR Persian model running as WebAssembly. No server, no
   upload, no account.
2. **Flags important moments** — when a finished sentence contains words like
   امتحان، آزمون، مهم، حتماً، نمره، تکلیف، پروژه، میان‌ترم، پایان‌ترم
   (the list is editable), the segment is starred (⭐) with the sentences
   before/after it kept as context.
3. **Captures slide screenshots** every few seconds while the class tab is
   visible, throws away duplicates (perceptual hash), and ties each kept
   slide to the transcript timestamp.
4. **Exports a study pack** after class: Markdown + JSON transcript with
   timestamps and flags, plus the slide images as files, and a ready-made
   "copy for Muse" prompt.

## Why

The useful moment in a class is small: the teacher says *"this will be in the
exam"* while a specific slide is on screen. DarsNegar catches that moment —
the sentence, its timestamp, and the slide that was showing — so after class
you hand Muse the study pack and get back the important points, matched to
the slides they belong to, instead of re-watching two hours of class.

## Architecture

```mermaid
flowchart LR
    subgraph Tab["Class tab (teacher audio + slides)"]
        A["Tab audio"]
        S["Visible slide"]
    end

    subgraph Ext["DarsNegar extension"]
        SW["Service worker<br/>start/stop, slide timer"]
        OFF["Offscreen document<br/>owns audio stream + session clock<br/>reroutes audio back to speakers"]
        WK["AudioWorklet<br/>downmix + resample<br/>16 kHz mono"]
        ASR["ASR worker<br/>TinyASR WASM (Persian)"]
        PANEL["Side panel (RTL)<br/>live text, ⭐ flags,<br/>slides, export"]
        IDB[("IndexedDB<br/>sessions, segments,<br/>slides, cached model")]
    end

    HF["Hugging Face<br/>TinyASR model pack<br/>(downloaded once)"]
    CLAUDE["Muse<br/>(after class, via study pack)"]

    A -->|"tabCapture (your click)"| OFF
    OFF --> WK -->|"PCM chunks"| ASR
    ASR -->|"partial / final segments"| PANEL
    ASR --> IDB
    S -->|"captureVisibleTab ~8 s,<br/>dedupe by hash"| SW
    SW --> IDB
    PANEL --> IDB
    HF -.->|"first run only, ~34 MiB"| ASR
    PANEL -->|"study pack: .md + .json + slide files"| CLAUDE
```

Details, lifecycle traps, and storage schema: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
ASR/model integration: [docs/asr-integration.md](docs/asr-integration.md).
Privacy and permissions: [docs/PRIVACY.md](docs/PRIVACY.md).
Testing: [docs/TEST-PLAN.md](docs/TEST-PLAN.md).

## Install (unpacked, Windows Chrome)

You need Chrome 116 or newer (check at `chrome://settings/help`).

1. Get the code: on the GitHub repo page click **Code → Download ZIP**, then
   right-click the ZIP → **Extract All…**. (Or `git clone` if you prefer.)
2. In Chrome, open a new tab and go to `chrome://extensions`.
3. Turn on **Developer mode** (toggle, top-right of that page). Leave it on —
   unpacked extensions are disabled when Developer mode is off.
4. Click **Load unpacked** (top-left).
5. In the folder picker, select the **`extension`** folder inside the
   extracted project — the folder that contains `manifest.json` — and click
   **Select Folder**.
6. DarsNegar appears in the extensions list. Click the puzzle-piece icon
   (🧩) in Chrome's toolbar and **pin** DarsNegar so its icon stays visible.
7. First run only: open the panel (next section) and let it download the
   Persian model pack (~34 MiB) from Hugging Face. Progress is shown in the
   panel. After that it is cached on your machine and works offline.

To update later: replace the files, go to `chrome://extensions`, and click the
**reload** (↻) icon on the DarsNegar card. Your saved sessions and the cached
model stay.

## Use it in class

1. Join the class and make sure the **class tab is the active tab** and you
   can hear the teacher.
2. Click the **DarsNegar icon** in the toolbar *while on the class tab*.
   This click is what gives the extension permission to capture that tab —
   Chrome requires it; the extension cannot start on its own. The side panel
   opens.
3. Click **Start** (شروع) in the panel. You should keep hearing the class
   normally (the audio is routed back to your speakers), and Persian text
   starts appearing: a live partial line, then finished segments with
   timestamps. ⭐ marks flagged moments; slide thumbnails appear as slides
   change.
4. Keep the class tab visible when you want slide screenshots. If you switch
   tabs, transcription keeps going but slides pause until you come back —
   Chrome can only screenshot the active tab.
5. At the end, click **Stop** (پایان). Tab audio returns to normal.
6. Click **Export study pack** to download the Markdown + JSON + slide
   images, or **Copy for Muse** and paste it into your Muse with the
   slide files attached. Ask for the important points and exam flags.

## Privacy, in one paragraph

Everything runs on your machine. Audio is transcribed locally by the WASM
model and is never uploaded or even saved to disk — only the resulting text,
flags, and slide screenshots are stored, in the extension's local IndexedDB.
The **only** network request the extension makes is downloading the model
pack once from Hugging Face (`TelegramMessenger/TinyASR`) on first run.
There is no analytics, no account, no telemetry. Full details, including why
each permission exists: [docs/PRIVACY.md](docs/PRIVACY.md).

## Honest limits

- **Your click is required, on the class tab.** Chrome's `tabCapture` only
  starts after you invoke the extension on that tab. It cannot auto-join a
  class or start silently.
- **Some pages can't be captured** — `chrome://` pages and certain protected
  pages. Normal class platforms and video sites are the target.
- **Slides only while the class tab is the active, visible tab.** Switch away
  and screenshots pause (transcription continues).
- **Accuracy is good, not perfect.** Upstream reports the Persian pack at
  roughly 5.5% WER on FLEURS / 11.7% on Common Voice — clean lecture audio
  should be very usable, but fast speech, noise, overlapping students, and
  technical terms will produce errors. Flags are keyword matches on the
  transcript, so a misheard امتحان can be missed, and a casual "مهم نیست"
  can be flagged. The context sentences are kept so you/Muse can judge.
- **The extension alone can't talk to Muse.** v0.1 exports the study pack;
  you hand it over after class. Live drafting is phase 2 (below).
- **Untested on Amir's PC until he loads it unpacked** and runs the test in
  [docs/TEST-PLAN.md](docs/TEST-PLAN.md).

## Roadmap

- **v0.1 (now):** live Persian transcription, keyword flags, deduplicated
  slides, study-pack export.
- **Phase 2:** Muse in the loop *during* class — the panel shows a drafted
  answer/suggestion when the teacher asks something, based on the live
  transcript and current slide. **Suggestion only: Amir reads it and sends
  it himself. The extension never auto-posts, auto-sends, or speaks.**
- Later ideas, only if v0.1 proves itself in real classes: better flag
  ranking (negation handling), per-course keyword lists, session search.

## Credits and licenses

- [TinyASR](https://github.com/dkaraush/tinyasr) by Telegram / dkaraush —
  the on-device speech model and WASM engine. **Apache-2.0.** Model pack
  hosted at `TelegramMessenger/TinyASR` on Hugging Face; downloaded at first
  run, not committed to this repo.
- [Silero VAD](https://github.com/snakers4/silero-vad) — voice activity
  detection, if/when bundled for segmenting speech. **MIT.**
- Exact vendored components and versions are recorded in
  [docs/asr-integration.md](docs/asr-integration.md). Respect upstream
  licenses for any code copied from other projects.
