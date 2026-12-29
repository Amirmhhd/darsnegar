# Any website — site-agnosticism audit & platform matrix

Amir's direction (2026-12-29 22:45): the extension must not be tied to a
specific class platform. Muse itself handles slides/chat extraction; the
extension's unique job is **live Persian tab audio → text**, on any site.
This doc audits whether that is true today, what each real platform does to
tab capture, and what to fix so "any website" stays true.

Audited 2026-12-29 ~19:16 UTC against the code in `extension/` at that
moment (Fixer 1 was editing shell files in parallel; line numbers may have
moved since). Nothing here was tested on Amir's PC — platform rows are
marked **Verified** (official docs), **Likely** (follows from the capture
mechanism), or **Unverified** (needs a real test).

## Verdict

**Yes — site-agnostic by construction today.** The extension never looks at
the page. It captures the tab's mixed audio output and the window's visible
pixels, both below the DOM layer, so the platform (Meet, Skyroom, an LMS
player, a random HTML5 video) cannot tell the difference and neither can we.
The limits that exist are Chrome-level, not site-level: user invocation,
active-tab screenshots, protected pages, DRM pixels, and audio that never
enters a Chrome tab at all (desktop apps, installed PWA windows).

## 1. Code audit — proof of site-agnosticism

| Check | Result |
|---|---|
| Content scripts | **None.** No `content_scripts` in `manifest.json`, no `scripting` permission, no `executeScript` anywhere. Nothing is injected into any page. |
| Host permissions | Only `https://huggingface.co/*` + `https://*.hf.co/*` — the one-time model download. **No `<all_urls>`, no site list.** |
| URL / origin / DOM checks | **None.** Grep of `extension/src` finds no hostname, origin, or URL-pattern logic (the only `chrome://` mention is in a user-facing error string). No selectors, no page-structure assumptions. |
| Audio path | `chrome.tabCapture.getMediaStreamId({targetTabId})` in the service worker → offscreen doc `getUserMedia({audio:{mandatory:{chromeMediaSource:'tab',…}}})` → AudioContext reroute to speakers + AudioWorklet 16 kHz mono → ASR worker. The stream is the tab's **mixed output**: every frame, cross-origin iframes, WebRTC remote participants, `<video>`/`<audio>` elements, WebAudio — whatever the tab would play, mixed by Chrome before we see it. |
| Screenshot path | `chrome.tabs.captureVisibleTab(windowId)` every 8 s, after verifying the window's active tab is still the class tab (never screenshots Amir's other tabs), minimized-window check, downscale + aHash dedupe, backoff + one plain notice on failure. Pixels only; no DOM. |
| Permissions | `tabCapture, offscreen, sidePanel, storage, activeTab, unlimitedStorage`. `activeTab` is the site-agnostic grant: temporary access to whichever tab Amir invokes the extension on, revoked on navigation/close — no per-site permission ever requested. |
| Session title | From `tab.title` at start (available under the activeTab grant). Cosmetic only; capture does not depend on it. |

Why this works on any site, mechanically:

- `tabCapture` "lets you access a MediaStream containing video and audio of
  the current tab" and "can only be called after the user invokes an
  extension, such as by clicking the extension's action button"; only tabs
  with the `activeTab` grant can be the target. Capture is "maintained
  across page navigations within the tab, and stops when the tab is closed"
  ([tabCapture reference](https://developer.chrome.com/docs/extensions/reference/api/tabCapture)).
  Nothing in the API knows or cares what site it is.
- When the stream is obtained "audio in that tab will no longer be played to
  the user" — DarsNegar reroutes it back through an `AudioContext`, exactly
  the pattern Chrome's docs prescribe (same reference). Already implemented,
  with a suspended-context guard that stops tracks to restore tab audio.
- `captureVisibleTab` "captures the visible area of the currently active tab
  in the specified window" and needs `<all_urls>` **or** `activeTab`; it can
  even capture restricted pages (chrome:-scheme, other extensions, data:
  URLs) under `activeTab`, and file URLs only with file access granted
  ([tabs reference](https://developer.chrome.com/docs/extensions/mv2/reference/tabs)).
  Quota: `MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND` = 2 — the 8 s cadence
  and any important-moment shot must stay paced under it.
- `activeTab` "gives an extension temporary access to the currently active
  tab when the user invokes the extension… revoked when the user navigates
  away or closes the tab"
  ([activeTab concept](https://developer.chrome.com/docs/extensions/develop/concepts/activeTab)).
  Consequence: **audio survives in-tab navigation** (capture is maintained),
  but **screenshots can die silently after a cross-origin navigation**
  (grant revoked) until Amir clicks the icon again. Code already degrades
  this to a one-time "slides paused, click the icon" notice; transcription
  is unaffected. This is the single most likely "it stopped working on
  site X" report, and it is not site-specific — any LMS that redirects
  (login → course → room across origins) can trigger it.

### Gaps found in the audit (not site-specific, but they decide whether
### "any website" *feels* true)

1. **Important-moment screenshot not yet in code.** As of the audit snapshot
   there is no `reason='important'` capture on flagged segments (Amir's
   22:45 ask). Periodic 8 s capture exists; the flagged-moment shot must be
   added quota-paced (≥550 ms after any other capture) and linked to the
   segment, bypassing dedupe.
2. **No `tabs.onUpdated` listener at all.** The SW listens only to
   `tabs.onRemoved`. So: user muting the tab mid-class, cross-origin
   navigation, tab discard/freeze are never surfaced. One third-party
   meeting-extension doc claims "tab capture stops if the tab is muted by
   the user via the Chrome tab bar — detect via `chrome.tabs.onUpdated`"
   ([AI NoteX docs](https://be-docs.notexapp.com/docs/meeting-extension/recording),
   unverified against Chrome docs). Whether capture stops or just goes
   silent, today Amir would see a frozen transcript with no explanation.
3. **No start-time sanity checks.** Start does not check `tab.audible`,
   `tab.mutedInfo.muted`, or `tab.discarded`. Starting on a muted/discarded/
   silent tab succeeds and transcribes nothing, with no hint why.
4. **Wrong-tab risk at Start.** Panel sends its window's active tab; the
   invoked (icon-clicked) tab is only a fallback. Switch tabs between icon
   click and Start and DarsNegar records the wrong tab (or fails confusingly
   if that tab has no grant). Checker already flagged this; it matters more
   under "any website" because the failure looks site-specific.
5. **Error message assumes one cause.** The start-failure message says
   "click the icon first… chrome:// pages can't be recorded" for *every*
   `getMediaStreamId` failure, including another extension already capturing
   the tab, incognito without access, or a discarded tab. Plain, but not
   always true.

## 2. Platform matrix

Audio = live Persian transcription path. Screenshot = periodic/important
slide capture. All rows assume the class runs in a normal Chrome tab and
Amir clicked the DarsNegar icon on that tab, then Start.

| Platform | Tab audio | Screenshot | Blockers / notes | Confidence |
|---|---|---|---|---|
| Google Meet (web) | ✅ WebRTC remote audio is ordinary tab output; mixed into tab stream | ✅ visible tab | None known. E2EE meeting mode / org policy may block capture in managed browsers (third-party report, unverified). Amir's own mic is **not** in the stream (only what the tab plays) — teacher yes, Amir's questions no. | Likely (mechanism); mic exclusion Verified by API design |
| Zoom web client | ✅ same WebRTC mechanism | ✅ | Zoom pushes the desktop app; if Amir joins in the **desktop app**, audio never enters a tab → nothing to capture. Web client must be chosen deliberately. | Likely |
| BigBlueButton | ✅ HTML5/WebRTC client, Chrome recommended, no install ([BBB docs](https://bigbluebutton.github.io/)) | ✅ | Often embedded in an LMS (Moodle) — may open same-tab, new tab, or cross-origin iframe. Iframe doesn't matter: tab stream is the whole tab's mix, incl. cross-origin frames. Redirect to the BBB origin can revoke activeTab → slides pause (audio continues). | Likely; BBB tech Verified |
| Skyroom (اسکای‌روم) | ✅ WebRTC, browser-only, no install; Chrome/Firefox recommended ([Skyroom requirements](https://www.skyroom.online/textual-guide/requirement/)) | ✅ | The most likely real platform for Amir. Same redirect caveat if the LMS hands off to a skyroom origin. Nothing Skyroom-specific needed or wanted. | Likely; Skyroom tech Verified |
| Adobe Connect (HTML client) | ✅ HTML client runs in Chrome ≥70 ([Adobe specs](https://helpx.adobe.com/adobe-connect/connect-tech-spec/adobe-connect-11-tech-specs.html)) | ✅ | Connect also has a **desktop meeting app** — same trap as Zoom: app = no tab audio. Some deployments force the app; then DarsNegar cannot help. | Likely; HTML client Verified |
| Microsoft Teams (web) | ✅ WebRTC tab audio | ✅ | Desktop app trap again. Org policy/E2EE caveat as Meet. | Likely |
| HTML5 video / YouTube / Aparat | ✅ `<video>` audio is tab output | ✅ | Autoplay policies don't block us: capture starts from Amir's click, and our reroute AudioContext is created in the offscreen doc after that gesture chain. If the video itself is paused/muted in the player, we faithfully transcribe silence — surface "no audio detected" (see §4). | Likely |
| LMS players (Moodle etc., recorded lectures) | ✅ if plain HTML5/WebRTC | ✅ | Two sub-cases: (a) player in cross-origin iframe — audio still in tab mix ✅; (b) **DRM/protected course players** (Widevine/EME, e.g. some paid-course players): audio path is the tab's decoded output and generally still capturable, but **screenshots of the protected video area can come out black** — hardware-protected (L1) video turns black in captured frames per Chromium graphics discussion ([chromium-dev](https://groups.google.com/a/chromium.org/g/graphics-dev/c/R14cLG4dRrY)); software (L3) desktop decode usually composites real frames. Either way: transcript survives, slide may be a black rectangle. Detect near-uniform-black frames and say so instead of storing them as slides. | Audio Likely; DRM-black Verified for L1, Unverified per-player |
| Desktop apps (Zoom/Teams/Connect/Skyroom app) | ❌ | ❌ | No Chrome tab, no capture. Out of scope; message must say "open the class in a Chrome tab". | Verified by design |
| Installed PWA window | ❌ (probably) | ❌ | Installed PWA windows have no toolbar/tab strip, so there's no icon to invoke and no activeTab grant; extensions don't attach to that window (documented for Edge PWAs; Chrome behavior **Unverified**). Fix is user-side: open the site in a normal tab. | Unverified for Chrome |

Cross-cutting answers:

- **Cross-origin iframe audio:** included. tabCapture taps the tab's audio
  output after Chrome mixes all frames; origin boundaries don't apply to
  the mix. (Third-party meeting extensions rely on exactly this to capture
  Meet/Jitsi participants regardless of embedding.)
- **WebRTC audio:** included, same reason. Meeting audio is not
  EME-protected media; it's decoded and played into the tab like any sound.
- **DRM:** threatens screenshots (black frames), not the transcript. Never
  attempt to defeat it; detect and label.
- **Muted autoplay / player muted:** we capture what the tab plays. A muted
  player or a teacher who hasn't unmuted = silence in, silence transcribed.
  Needs a "no sound yet" indicator, not a site fix.
- **Another extension already capturing the tab:** `getMediaStreamId` can
  fail; Chrome exposes `tabCapture.getCapturedTabs()` to detect this
  ([tabCapture reference](https://developer.chrome.com/docs/extensions/reference/api/tabCapture)).
  Error message should name this possibility.

## 3. Edge cases

| Case | Audio | Screenshot | What happens today / should happen |
|---|---|---|---|
| Amir mutes the tab (tab-strip mute) before Start | ⚠️ | ✅ | No start check. Capture may start silent or fail; reroute would also fight the mute (we'd play audio Amir asked to mute — check `mutedInfo` and respect it: don't reroute, warn in panel). **Unverified** exact Chrome behavior; test on Amir's PC. |
| Amir mutes the tab mid-class | ⚠️ | ✅ | No `onUpdated` listener → silent transcript gap, no message. Add listener; on `mutedInfo.muted` show plain notice, keep session, resume cleanly on unmute. |
| Class tab in another window | ✅ | ✅ if active in its window | `captureVisibleTab(windowId)` targets the class window even unfocused; code verifies active-tab-in-window. Audio unaffected by focus. Panel lives in the window where the icon was clicked — if Amir moves the class tab to another window mid-class, `state.windowId` is stale and slides pause (active-tab check fails safe: no wrong screenshots). Track `tabs.onAttached` to follow the tab. |
| Picture-in-Picture video | ✅ | ⚠️ | PiP is a separate always-on-top window, not part of the tab's visible area: screenshot shows the tab *without* the PiP video (often a "playing in PiP" placeholder). Audio still tab output ✅. If slides are in PiP, slides are lost — tell Amir to exit PiP for slide capture. **Unverified** whether PiP window itself is capturable (assume no). |
| Fullscreen (player or tab) | ✅ | ⚠️ | Audio unaffected. `captureVisibleTab` in fullscreen: expected to return the fullscreen content, but **Unverified**; also the side panel is hidden in fullscreen, so Amir can't see flags live. Test once; if it returns the underlying page, note "exit fullscreen for slides". |
| Tab discarded / frozen (Memory Saver) | ❌→✅ | ❌ | Discarded tab = content unloaded, reloads on activation ([tabs reference](https://developer.chrome.com/docs/extensions/mv2/reference/tabs)). Chrome protects tabs playing audio/video, in calls, or screen-sharing from discard, so a live class tab should survive; a *silent* background class tab (teacher on break, Amir in another tab) is the risk. If discarded mid-session the audio track ends → current code finalizes as interrupted with a plain message ✅. Prevention: `chrome.tabs.update(tabId,{autoDiscardable:false})` at Start, restore at Stop. Frozen tabs can't run tasks/timers — same handling. |
| Bluetooth / output device switch mid-class | ⚠️ | ✅ | Reroute goes to `AudioContext.destination` (default output). Device switch can suspend the context → class muted + transcript gap, clock running. Checker already flagged missing `onstatechange`; fix there covers this. ASR input is the captured stream, independent of output device, so transcript *should* survive even if Amir's hearing doesn't — verify the worklet keeps receiving chunks while destination is disrupted. |
| Class in installed PWA window | ❌ | ❌ | See matrix. No invocation surface. Message: open in a normal Chrome tab. |
| Audio in one tab, slides in another | ⚠️ | ⚠️ | One session = one tab today. If teacher voice is in Meet tab and slides in a PDF tab, Amir must pick: record Meet (slides = Meet screen-share view) or record PDF tab (silence). Real fix is multi-tab capture — **do not build in v0.1**; document the workaround (keep slides visible in the class tab / screen-share view). Revisit only if Amir actually hits it. |
| Incognito window | ❌ unless allowed | ❌ | Extensions don't run in incognito unless Amir enables "Allow in Incognito". Failure message should mention it. |
| chrome:// / Web Store / extension pages | ❌ audio | ✅ screenshot possible under activeTab | No class runs there; error message already covers chrome://. Keep. |
| file:// lecture file | ⚠️ | ⚠️ | Needs "Allow access to file URLs" for screenshots; tabCapture on file tabs **Unverified**. Low priority; mention in test plan only. |
| Teacher shares screen with system audio / plays a video in class | ✅ | ✅ | Shared audio arrives as WebRTC tab audio; included in the mix like the teacher's voice. |
| Amir speaks (asks a question) | ❌ his voice | — | Mic is not in the tab stream. Transcript will have a gap where Amir spoke, then teacher's answer. Study-pack timeline should not pretend otherwise. (Mic capture = phase 2 decision, not an any-site issue.) |

## 4. Recommendations (ranked, for the integration wave)

1. **Important-moment screenshot** (Amir's ask, missing today): on flagged
   final, capture immediately through the same pacer (≥550 ms since last
   capture, respect 2/s quota), `reason='important'`, linked segment id,
   bypass dedupe, still verify active-tab-is-class-tab first. If the class
   tab isn't visible, store `slideMissed:'tab-not-visible'` on the segment
   so the study pack is honest instead of silently slide-less.
2. **Start-time checks + plain messages.** Before `getMediaStreamId`, read
   the tab: `discarded` → «این تب خوابیده است؛ رویش کلیک کن تا بیدار شود، بعد شروع کن»;
   `mutedInfo.muted` → warn and don't reroute over Amir's mute;
   not `audible` → start anyway but show «هنوز صدایی از تب نمی‌آید» until
   first non-silent chunk. Also prefer the recently-invoked tab over the
   panel window's active tab (wrong-tab fix).
3. **`tabs.onUpdated` + `tabs.onAttached` listeners** for the class tab:
   mute/unmute notice, cross-origin navigation → "slides paused, click
   icon" (audio continues), discard/freeze → finalize cleanly, window move
   → follow `windowId`. This one listener family kills most "site X broke
   it" mysteries.
4. **`autoDiscardable:false` during recording**, restored on stop. Cheap
   insurance for silent-break background tabs.
5. **Black-frame detection for slides:** if a capture is near-uniform black
   (mean luminance ≈ 0, low variance) while audio is flowing, store it
   flagged `possiblyProtected:true` once, then suppress repeats and show
   «تصویر این پخش‌کننده محافظت‌شده است؛ متن ادامه دارد». Never store 600
   black rectangles as "slides". (Also fixes uniform-black ≡ uniform-white
   dedupe collision the adversarial tests found.)
6. **Honest start-failure messages.** Branch on what we can check:
   another capture active (`getCapturedTabs()`), incognito, discarded,
   no grant (icon not clicked on this tab), chrome:// page. One plain
   Persian sentence each, with the fix, not the API error.
7. **Docs/test-plan additions:** platform matrix summary in README ("works
   on any site in a Chrome tab; desktop apps and PWA windows can't be
   captured — open the class in a tab"), plus 3 manual tests for Amir:
   Skyroom-or-Meet tab, YouTube/Aparat tab, mute-tab-mid-class. Each
   2 minutes, exact clicks, in TEST-PLAN style.
8. **Keep the invariant:** any future feature that needs page DOM
   (chat scraping, slide-text extraction, per-platform selectors) is
   **rejected by design** — Muse handles that layer when Amir asks.
   DarsNegar's moat is the one thing Muse can't do: live Persian audio →
   text, site-agnostic, on-device. Guard it in review: no content scripts,
   no host permissions beyond the model CDN, no URL checks. If a platform
   ever truly blocks tab capture, the answer is a plain message and the
   study pack still exports what was captured — not a per-site hack.

## Sources

- Chrome tabCapture reference — https://developer.chrome.com/docs/extensions/reference/api/tabCapture
- Chrome tabs reference (captureVisibleTab, discarded/frozen, mutedInfo) — https://developer.chrome.com/docs/extensions/mv2/reference/tabs
- Chrome activeTab concept — https://developer.chrome.com/docs/extensions/develop/concepts/activeTab
- BigBlueButton (HTML5/WebRTC) — https://bigbluebutton.github.io/
- Skyroom requirements (WebRTC, browser-only) — https://www.skyroom.online/textual-guide/requirement/
- Adobe Connect HTML client specs — https://helpx.adobe.com/adobe-connect/connect-tech-spec/adobe-connect-11-tech-specs.html
- Chromium graphics-dev on DRM L1 black frames under tab capture — https://groups.google.com/a/chromium.org/g/graphics-dev/c/R14cLG4dRrY
- AI NoteX meeting-extension recording doc (muted-tab claim, unverified) — https://be-docs.notexapp.com/docs/meeting-extension/recording
