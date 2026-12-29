# DarsNegar (درس‌نگار)

**درس‌نگار** یک افزونهٔ کروم است که صدای کلاس آنلاین را همان لحظه و روی
دستگاه خودتان به متن فارسی تبدیل می‌کند، جمله‌های مهم (مثل «این در امتحان
می‌آید») را علامت می‌زند، از اسلایدها عکس می‌گیرد و در پایان کلاس یک «بستهٔ
مطالعه» می‌سازد تا به Muse بدهید و خلاصهٔ نکات مهم را بگیرید. هیچ صدایی از
کامپیوتر شما بیرون نمی‌رود.

> **Status: v0.1.0 works on Amir's PC** (confirmed 2026-12-29: live
> transcription, flags, slides, and export all working). **v0.2.2 is
> unreleased and untested** — v0.2.0 added the Muse bridge + optimizer,
> but the coworker Muse in the browser could not see the bridge (it reads
> accessibility/text, not raw DOM; the JSON script block was stripped from
> its view), and v0.2.1's screen-reader-only hidden mode was filtered by
> its reader too, while pill/overlay were visible. v0.2.2 renders hidden
> mode as a 3 px, `opacity:.05` corner dot with no clip (contract v1.1 in
> [docs/MUSE-BRIDGE.md](docs/MUSE-BRIDGE.md)). Treat v0.2.x claims as
> "built to do this" until the coworker Muse re-check + bridge test matrix
> in [docs/TEST-PLAN.md](docs/TEST-PLAN.md) pass on Amir's machine.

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
5. **(v0.2, optional, off by default) Mirrors the live session into the
   class page** as one accessibility status region, `#darsnegar-bridge`, so
   Muse in the browser — which cannot see inside the extension and reads
   the page as accessibility/text — can read the live transcript tail and
   ⭐ flagged moments from the page text or a screenshot, during class.
   See [Muse bridge](#claude-bridge-v02-optional) below.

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

In v0.2 the service worker also pushes a capped copy of the live state
(status, ⭐ flags, transcript tail, partial) into `#darsnegar-bridge` in the
class tab, at most twice a second, when the bridge is enabled. Details,
lifecycle traps, and storage schema: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
Bridge design: [docs/MUSE-BRIDGE.md](docs/MUSE-BRIDGE.md).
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

## Muse bridge (v0.2, optional)

Muse driving your browser can't see the side panel or the extension's
storage — but it can read the class page as accessibility/text and
screenshot it. The bridge puts a small live view of the session into the
page itself: one `role="status"` region, `#darsnegar-bridge`, appended to
the page body, with recording status/elapsed time, ⭐ flagged moments with
timestamps, a capped tail of recent transcript, and the live partial line,
as readable text plus the same data as plain-text JSON in a `<pre>`
(`#darsnegar-bridge-data`). Plain text matters: v0.2.0 put the JSON in a
`<script>` block and Muse's text reader stripped it — the bridge was
invisible to it. v0.2.1 removed the script element but hid the text
screen-reader-only (clipped 1×1), which the reader filtered too, even
though it saw pill/overlay. v0.2.2 renders hidden mode as a genuinely
rendered 3 px dot at `opacity:.05`, no clip anywhere.

**Modes** (panel setting «پل موزه», applied live, persisted):

- **Off** (خاموش) — nothing is injected. **This is the default.**
- **Hidden** (پنهان) — a 3 px, `opacity:.05` dot in a page corner:
  practically invisible, but rendered (no clip), so Muse reads the
  status region from the page text. The dot may barely appear in
  screenshots / screen-share.
- **Pill** (نشان کوچک) — tiny corner badge (● recording, elapsed, ⭐ count).
  Screenshot-readable at a glance; the status-region text still carries
  the full tail.
- **Overlay** (پنل روی صفحه) — readable panel on the page: status, ⭐ list,
  transcript tail, live partial. Settings: size S/M/L, corner, opacity,
  font size, and toggles for partial/flags/recent sections. It doesn't
  block class clicks (`pointer-events: none` by default).

**Using it with Muse:** enable a mode, start recording, then click
**Copy for Muse** in the bridge section and paste the instruction block to
Muse in the browser. It tells Muse to look for the "DarsNegar live
transcript" status region in its page text (readable text + plain-text
JSON block), check the updated-at time in that text, treat absence of the
region as "not recording", and draft answers for you to send yourself —
never post or speak as you. Page-text reading (hidden/pill/overlay) gives
exact text and timestamps; screenshot reading (pill/overlay) gives status
at a glance — combine both with Muse's own view of slides/chat, which the
extension deliberately does not scrape. Hidden mode is the dot described
above because field tests proved Muse's reader filters clipped
screen-reader-only geometry while keeping rendered elements (see
[docs/MUSE-BRIDGE.md](docs/MUSE-BRIDGE.md)).

**Read this before enabling:** any script on the class page can read the
bridge element — the platform and anything it embeds included. Exposure is
capped (tail + flags only, never the full transcript, audio, slides, or
URL/tokens), the element is removed on Stop, and nothing is written to page
storage. A visible pill/overlay also shows if you share your screen, is
detectable by DOM-scanning proctoring tools, and **can appear in
DarsNegar's own slide screenshots** (photobomb) and thus in the study pack.
Hidden mode's 3 px dot may also barely appear in screenshots/screen-share,
but carries no readable text visually. Full details:
[docs/PRIVACY.md](docs/PRIVACY.md) and
[docs/MUSE-BRIDGE.md](docs/MUSE-BRIDGE.md).

## Privacy, in one paragraph

Everything runs on your machine. Audio is transcribed locally by the WASM
model and is never uploaded or even saved to disk — only the resulting text,
flags, and slide screenshots are stored, in the extension's local IndexedDB.
The **only** network request the extension itself makes is downloading the
model pack once from Hugging Face (`TelegramMessenger/TinyASR`) on first
run. There is no analytics, no account, no telemetry. The one deliberate
exception is the optional v0.2 Muse bridge (above, off by default): it puts
a capped transcript tail into the class page as readable text, where page
scripts can read it. Full details, including why each permission exists:
[docs/PRIVACY.md](docs/PRIVACY.md).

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
  you hand it over after class. The v0.2 bridge narrows the gap — Muse in
  the browser reads the live tail/flags from the page — but it is still
  Muse reading a capped mirror, not a live channel into the extension, and
  it only works while the class tab is the one you invoked DarsNegar on.
  Cross-origin navigation (e.g. LMS → Skyroom redirect) pauses the bridge
  and slide capture until you click the icon again; transcription continues.
- **Bridge visibility cuts both ways.** Hidden mode is a 3 px,
  `opacity:.05` dot (page-text read; may barely show in screenshots);
  pill/overlay are screenshot-readable but visible on screen-share,
  detectable, and can photobomb slide screenshots. Fullscreen class video
  hides pill/overlay (the element is not in the fullscreen subtree);
  hidden dot mode still works as page text.
- **v0.1.0 is proven on Amir's PC; v0.2.2 is not yet.** v0.2.0's bridge was
  invisible to the coworker Muse (script-JSON stripped by its text
  reader) and v0.2.1's clipped hidden mode was filtered too, while
  pill/overlay were seen; v0.2.2's dot geometry needs the coworker
  re-check plus the matrix in [docs/TEST-PLAN.md](docs/TEST-PLAN.md) on
  his machine before it's called working.

## Roadmap

- **v0.1.0 (shipped, works on Amir's PC):** live Persian transcription,
  tiered phrase flags (including sneaky hints like «داشته باشید برای سوالات
  دیگه»), deduplicated slides + important-moment screenshots, AI-readable
  study-pack export.
- **v0.2.0 (unreleased):** Muse bridge (above) so Muse in the browser can
  follow the class live; optimizer work (adaptive slide cadence — backoff
  on duplicate slides — and reduced heartbeat/storage churn). **Suggestion
  only, as always: Muse drafts, Amir reads and sends it himself. The
  extension never auto-posts, auto-sends, or speaks.**
- **v0.2.1 (unreleased):** bridge contract v1.1 — `role="status"` region
  on `document.body`, JSON as plain text in a `<pre>`, Copy-for-Muse text
  updated — after the coworker Muse reported the v0.2.0 bridge invisible
  to its accessibility/text reader. Its clipped hidden mode was then
  filtered in the field too (pill/overlay visible).
- **v0.2.2 (unreleased, untested):** hidden mode rendered as a 3 px,
  `opacity:.05` corner dot, no clip anywhere — geometry only, contract
  unchanged. Coworker re-check is the gate.
- Later ideas: tier-3 attention moments surfaced in panel/bridge, better
  flag ranking (negation handling), per-course keyword lists, session
  search.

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
