# DarsNegar privacy

Plain version: **your class audio never leaves your computer.** It is
transcribed on-device by a local model, the audio itself is not saved, and
the only network request the extension ever makes is downloading that model
once. This document says exactly what is captured, where it is stored, and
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
microphone, or from your camera. There is no content script reading page
text, no browsing-history access, no analytics, no telemetry, no account.

## Network

One request type, ever:

- **First run:** download of the TinyASR Persian model pack (~34 MiB) from
  Hugging Face (`TelegramMessenger/TinyASR` and its CDN redirect host).
  Like any download, Hugging Face/CDN sees your IP address and the time of
  the request. No audio, transcript, or identifiers are sent.
- After that the model is cached locally and the extension works offline.
  Recording, transcription, slides, and export make **zero** network
  requests. (Developer check for this is in `docs/TEST-PLAN.md`.)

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
| `unlimitedStorage` *(recommended — add before v0.1 is called done, or document the eviction handling instead; see `docs/ARCHITECTURE.md` trap 9)* | Keep the ~34 MiB cached model and slide images from being evicted by Chrome under storage pressure, and lift the small default quota. | Doesn't send anything anywhere; storage is still only on your disk, and still capped by the app (slide cap per session). |
| Host permission: Hugging Face hosts only (exact patterns in `manifest.json` / `docs/asr-integration.md`) | Fetch the model pack once, cross-origin, from the extension. | No other hosts. In particular **no `<all_urls>`**, no access to class-platform sites. |

Deliberately **not** requested: `tabs` (no need to read every tab's URL/
title), `scripting`/content scripts (no page injection), `downloads`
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
| Settings (keywords, toggles) | `chrome.storage.local` | You change them / remove extension |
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

Requirement for builders: in-panel session deletion (and ideally model-cache
deletion) must exist before v0.1 is called done; "remove the whole
extension" alone is not an acceptable deletion story for class recordings.

## Consent / classroom note

DarsNegar records and transcribes your class for your own study. Whether
recording a class is allowed is between you and your university/teacher —
the extension can't know your institution's rules. Phase 2 (live answer
drafting) is suggestion-only: the extension never posts, sends, or speaks
anything on your behalf.
