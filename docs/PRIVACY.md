# DarsNegar privacy

Plain version: **your class audio never leaves your computer.** It is
transcribed on-device by a local model, the audio itself is not saved, and
the only network request the extension itself makes is downloading that model
once. One deliberate exception to "text stays inside the extension" arrives
with the v0.2 Muse bridge (below): if — and only if — you turn it on, a
capped tail of the live transcript is mirrored into the class page's DOM so
Muse in the browser can read it. The bridge is **off by default**. This document says exactly what is captured, where it is stored, and
how to delete it. If the code ever disagrees with this document, the code is
buggy — treat the mismatch as a bug to fix, not a doc to quietly edit.

## What is captured, and when

Only after you click the DarsNegar icon on a tab and press Start:

- **That tab's audio** (the teacher/video sound), streamed to the local
  speech model in small chunks. Chunks are discarded after transcription.
  Raw audio is **not** written to disk, not kept in memory beyond a few
  seconds of queue, and not uploaded anywhere.
- **Screenshots of that tab's visible area**, every ~8 seconds, only while
  it is the active tab. Duplicates are discarded; kept slides are stored
  locally (below). Other tabs are never screenshotted.
- **The transcript** produced from the audio, with timestamps and keyword
  flags.

Nothing is captured before Start, after Stop, from other tabs, from your
microphone, or from your camera. There is no browsing-history access, no
analytics, no telemetry, no account. DarsNegar does not scrape page text or
chat. In v0.2, if you enable the Muse bridge, it *writes* one element into
the class page (next section); it still does not read the page's content.

## The Muse bridge (v0.2, off by default) — transcript tail in the page DOM

Muse driving the browser cannot see inside the extension, so the bridge
mirrors a small live view of the session into the class page itself as one
element, `#darsnegar-bridge`: recording status and elapsed time, ⭐ flagged
moments with timestamps, a capped tail of recent transcript, and the live
partial line (each part can be toggled off in settings). Muse reads that
element from the DOM, or sees the pill/overlay in a screenshot. Full design:
`docs/MUSE-BRIDGE.md`.

Say it plainly: **any script running on the class page can read that
element.** That includes the class platform itself, anything it embeds
(analytics, third-party tags), and other extensions with access to the tab.
The platform already has the class audio, but a clean live text feed in its
own page is new exposure. If you start recording on the wrong tab with the
bridge on, that page gets the transcript tail. A visible pill/overlay also
appears if you share your screen, and any injected element is detectable by
platforms that scan the DOM (including proctoring/anti-cheat tools) — hidden
mode reduces visibility, it does not make the element undetectable.

Mitigations, all mandatory in the design:

- **Off by default.** Enabling it is your explicit choice, with a Persian
  warning next to the setting saying the class site can see the text too.
  The panel shows bridge state while recording, so you always know whether
  the page currently contains transcript text.
- **Tail only, hard-capped** (last flagged moments + recent segments +
  partial; see `docs/MUSE-BRIDGE.md` for exact caps). Never the full
  transcript, never audio, never slide images, never the source URL/title
  or join tokens.
- **Removed on Stop** (also on session end, tab close, or toggling the
  bridge off mid-class). Nothing is written to page storage — no
  localStorage/cookies from the bridge script.
- **No control channel back.** The bridge ignores page-originated messages;
  page scripts cannot command the extension. They can *tamper* with the
  element (fake transcript) — Muse is instructed to treat bridge content as
  class data, and the exported study pack remains the source of truth.
- Injection happens only into the tab you invoked DarsNegar on, only while
  recording, via `chrome.scripting` + the existing `activeTab` grant. No
  `<all_urls>`, no declared content script running on every page.

One more interaction: a visible pill/overlay can appear in DarsNegar's own
slide screenshots (it is part of the visible tab), and therefore in the
study pack. Hidden mode avoids that; if you use a visible mode, check
exported slides before sharing, same as for chat text or names on screen.

## Network

One request type, ever:

- **First run:** download of the TinyASR Persian model pack (~34 MiB) from
  Hugging Face (`TelegramMessenger/TinyASR` and its CDN redirect host).
  Like any download, Hugging Face/CDN sees your IP address and the time of
  the request. No audio, transcript, or identifiers are sent.
- After that the model is cached locally and the extension works offline.
  Recording, transcription, slides, bridge updates, and export make **zero**
  network requests from the extension. (Developer check for this is in
  `docs/TEST-PLAN.md`.) Note the bridge caveat above: the extension sends
  nothing, but a page script that reads the bridge element could send what
  it read — that is the platform's code acting on text you chose to put in
  its page, which is why the bridge defaults off.

Exporting a study pack downloads files to your computer. Sharing that pack
with Muse (or anyone) is your manual action, outside the extension — check
slide screenshots before sharing; they can contain classmates' names, chat
text, or anything else that was on screen.

## Permissions, and why each one exists

The manifest must contain exactly these (plus the narrow host permission);
anything extra is a bug. Chrome's warning text for some permissions is
broader than what DarsNegar actually does — noted honestly where so.

| Permission | Why | What it does *not* do here |
|---|---|---|
| `tabCapture` | Capture the class tab's audio stream after your click. Chrome's install warning for this is "Read and change all your data on all websites" — that's Chrome's generic wording for the API; DarsNegar only captures the one tab you invoked it on, only while recording. | No page reading, no data changing, no background capture without your click. |
| `activeTab` | Temporary access to the tab you clicked the icon on: lets `tabCapture` target it and lets slide screenshots work. Revoked when you navigate that tab to another origin or close it. | No access to other tabs, no persistent site access. Chosen instead of `<all_urls>` on purpose. |
| `offscreen` | Create the hidden document that holds the audio stream, reroutes sound to your speakers, and runs the speech worker (service workers can't do DOM/audio). | Not a visible page; closed when recording stops. |
| `sidePanel` | Show the transcript/flags/slides panel next to the class. | — |
| `storage` | Save settings (keyword list, toggles) in `chrome.storage.local`. | Transcript/slides live in IndexedDB, not here; nothing syncs to a Google account (`storage.sync` is not used). |
| `unlimitedStorage` | Keep the ~34 MiB cached model and slide images from being evicted by Chrome under storage pressure, and lift the small default quota. | Doesn't send anything anywhere; storage is still only on your disk, and still capped by the app (slide cap per session). |
| `scripting` *(v0.2, Muse bridge)* | Inject the bundled bridge script into the one class tab you invoked DarsNegar on, so `#darsnegar-bridge` can mirror the live transcript tail into the page for Muse. Used only while recording and only when the bridge is enabled (default off); combined with `activeTab`, which is what actually authorizes that tab. | No `<all_urls>`, no declared content script, no injection into other tabs or outside a recording session, no reading of page content. Without `activeTab` for a tab, `scripting` alone grants access to nothing.
| Host permission: Hugging Face hosts only (exact patterns in `manifest.json` / `docs/asr-integration.md`) | Fetch the model pack once, cross-origin, from the extension. | No other hosts. In particular **no `<all_urls>`**, no access to class-platform sites. |

Deliberately **not** requested: `tabs` (no need to read every tab's URL/
title), declared content scripts / `<all_urls>` (bridge injection is
programmatic, one invoked tab, recording-only), `downloads`
(export uses normal browser downloads), microphone/camera (tab audio only),
`history`, `cookies`, `webRequest`.

## What is stored where

All local to your Chrome profile, in the extension's own storage origin:

| Data | Where | Kept until |
|---|---|---|
| Transcript segments, timestamps, flags | IndexedDB `darsnegar` → `segments` | You delete the session or remove the extension |
| Slide screenshots (JPEG, downscaled, deduplicated) | IndexedDB → `slides` | Same |
| Session list/metadata | IndexedDB → `sessions` | Same |
| Cached model pack | IndexedDB → `modelCache` | You delete it / remove extension; re-downloads on next use |
| Settings (keywords, toggles, bridge mode/size/style) | `chrome.storage.local` | You change them / remove extension |
| Bridge element (`#darsnegar-bridge`: status, flagged moments, transcript tail, partial) | The class page's DOM, in memory only | Removed on Stop / session end / tab close / bridge toggled off. Not written to page storage. While present, readable by page scripts (see bridge section) |
| Raw audio | **Nowhere** — memory-only chunks, discarded after transcription | Seconds |

Note: Chrome does **not** clear extension storage when you clear browsing
data, so "clear history" does not delete DarsNegar sessions. Use the
deletion routes below.

## Deleting your data

- **One session:** delete it from the panel's session list (removes its
  segments and slide images from IndexedDB). Export first if you want to
  keep the study pack — deletion is permanent.
- **Cached model:** delete it from the panel/settings if offered, or remove
  the extension (below). It re-downloads on next first run.
- **Everything:** `chrome://extensions` → DarsNegar → **Remove**. This
  deletes the extension and its local storage (sessions, slides, model,
  settings). Exported study-pack files in your Downloads folder are yours
  and are not touched — delete those yourself if wanted.

In-panel session deletion exists (v0.1); "remove the whole extension" is
the route for the cached model and settings. For the bridge, Stop is the
deletion: the element is removed from the page and nothing bridge-related
persists there. If a page script already read/copied the transcript tail
while the bridge was on, DarsNegar cannot recall that copy — another reason
the bridge defaults off.

## Consent / classroom note

DarsNegar records and transcribes your class for your own study. Whether
recording a class is allowed is between you and your university/teacher —
the extension can't know your institution's rules. The same goes for the
visible bridge overlay during screen-share or proctored sessions: it is
visible/detectable, so treat enabling it as a deliberate choice. Live
answer drafting is suggestion-only: the extension never posts, sends, or
speaks anything on your behalf, and neither does the bridge — Muse drafts,
you send.
