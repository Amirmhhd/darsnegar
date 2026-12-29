// DarsNegar Muse bridge — injected into the class tab (isolated world,
// top frame) via chrome.scripting.executeScript + the activeTab grant.
//
// Purpose: mirror a small, capped, live view of the session into the page
// DOM at #darsnegar-bridge so Muse in the browser (which cannot see the
// extension) can read it from the DOM or a screenshot. See
// docs/MUSE-BRIDGE.md for the contract and docs/ITERATION2-CHECKER.md
// for the risks this code is shaped by.
//
// Contract with the service worker (port 'darsnegar-bridge'):
//   SW -> bridge  {type:'bridge-state', payload:{attrs,text,json}, settings}
//                 {type:'bridge-remove'}
//   bridge -> SW  {type:'bridge-hello', version:1, id}
//                 {type:'bridge-removed', reason:'page-wiped'}
// payload comes from lib/bridge-state.js serializeBridgeState().
// settings: {mode:'off'|'hidden'|'pill'|'overlay', size:'s'|'m'|'l',
//            position:'bottom-start'|'bottom-end'|'top-start'|'top-end',
//            opacity:0.6..1, fontSize:13|15|17,
//            showPartial/showFlags/showTranscript:boolean}
// ('visible'/'visual' are accepted as overlay, 'visual-mini' as pill,
//  'hidden-dom' as hidden, for serializer/checker vocabulary compat.)
//
// Safety rules enforced here, not trusted from the payload:
//   - textContent only; transcript is never parsed as HTML.
//   - Settings are allowlist-validated and mapped to fixed styles; no
//     payload value is ever interpolated into CSS text.
//   - No page -> extension channel: no window message listener at all.
//   - Mode 'off', bridge-remove, or port disconnect = full teardown:
//     element, observer, listeners and timers all gone. Nothing
//     bridge-related persists in the page after Stop.
(function () {
  'use strict';

  var VERSION = 1;
  var HOST_ID = 'darsnegar-bridge';
  var DATA_ID = 'darsnegar-bridge-data';
  var TEXT_ID = 'darsnegar-bridge-text';
  var PORT_NAME = 'darsnegar-bridge';
  var MAX_REATTACH = 20; // consecutive page wipes before giving up
  var REATTACH_MIN_MS = 1000; // at most one re-attach per second
  var OBSERVER_CHECK_MS = 250; // mutation bursts coalesce into one check
  var MAX_TEXT_CHARS = 16384; // serializer caps at 8 KB; belt and braces
  var MAX_JSON_CHARS = 32768;
  var MAX_ATTR_CHARS = 128;

  var MODES = { off: 1, hidden: 1, pill: 1, overlay: 1 };
  var MODE_ALIASES = {
    visible: 'overlay', visual: 'overlay',
    'visual-mini': 'pill', 'hidden-dom': 'hidden', dom: 'hidden',
  };
  var SIZES = {
    s: { width: '260px', maxHeight: '40vh', fontSize: '13px' },
    m: { width: '340px', maxHeight: '55vh', fontSize: '15px' },
    l: { width: '440px', maxHeight: '70vh', fontSize: '17px' },
  };
  var POSITIONS = {
    'bottom-start': 1, 'bottom-end': 1, 'top-start': 1, 'top-end': 1,
  };
  var FONT_SIZES = { 13: '13px', 15: '15px', 17: '17px' };
  var STATUSES = {
    idle: 'آماده', preparing: 'در حال آماده‌سازی', ready: 'آماده',
    starting: 'در حال شروع', recording: 'در حال ضبط',
    stopping: 'در حال توقف', stopped: 'متوقف', error: 'خطا',
  };

  // Idempotent install: a second executeScript in the same document must
  // not stack a second element/port. If the previous instance is alive,
  // nudge it to re-hello (SW may have restarted) and stop here.
  var existing = globalThis.__darsnegarBridge;
  if (existing && existing.alive) {
    existing.rehello();
    return;
  }

  // ---------------------------------------------------------- validation

  function clampNumber(value, min, max, fallback) {
    return typeof value === 'number' && isFinite(value)
      ? Math.min(max, Math.max(min, value))
      : fallback;
  }

  function validateSettings(raw) {
    var s = raw && typeof raw === 'object' ? raw : {};
    var mode = typeof s.mode === 'string' ? s.mode : '';
    if (MODE_ALIASES[mode]) mode = MODE_ALIASES[mode];
    if (!MODES[mode]) mode = 'hidden';
    return {
      mode: mode,
      size: SIZES[s.size] ? s.size : 'm',
      position: POSITIONS[s.position] ? s.position : 'bottom-start',
      // Spec opacity range 0.6..1.0 — never fully transparent (a bridge
      // Amir can't see in visual mode is a privacy surprise) and never
      // an arbitrary CSS value.
      opacity: clampNumber(s.opacity, 0.6, 1, 0.92),
      fontSize: FONT_SIZES[s.fontSize] ? s.fontSize : null,
      showPartial: s.showPartial !== false,
      showFlags: s.showFlags !== false,
      showTranscript: s.showTranscript !== false,
    };
  }

  function cleanString(value, maxChars) {
    if (typeof value !== 'string') return '';
    return value.length > maxChars ? value.slice(0, maxChars) : value;
  }

  // --------------------------------------------------------------- state

  var alive = true;
  var port = null;
  var host = null;
  var hostId = HOST_ID;
  var dataNode = null;
  var textNode = null;
  var shadow = null;
  var visual = null;
  var observer = null;
  var observerTimer = null;
  var reattachTimer = null;
  var reattachCount = 0;
  var lastReattachAt = 0;
  var lastPayload = null;
  var lastSettings = validateSettings(null);
  var domReadyHandler = null;

  function nowMs() {
    return Date.now();
  }

  // ------------------------------------------------------------ DOM build

  // Static shadow styles. Nothing from settings/payload is interpolated
  // into this text; dynamic values go through element.style properties
  // mapped from allowlists above.
  var SHADOW_CSS = [
    ':host{all:initial}',
    '.dn-visual{position:fixed;z-index:2147483647;pointer-events:none;',
    'font-family:system-ui,-apple-system,"Segoe UI",Tahoma,sans-serif;',
    'direction:rtl;text-align:right;color:#f5f5f4;',
    'background:rgba(12,20,20,.92);border:1px solid rgba(20,184,166,.55);',
    'border-radius:12px;box-shadow:0 4px 24px rgba(0,0,0,.35);',
    'line-height:1.9;unicode-bidi:plaintext}',
    '.dn-pill{padding:2px 12px;border-radius:999px;white-space:nowrap;',
    'overflow:hidden;text-overflow:ellipsis;max-width:70vw}',
    '.dn-overlay{padding:10px 14px;overflow-y:auto;overflow-x:hidden}',
    '.dn-head{font-weight:700;color:#5eead4}',
    '.dn-flag{color:#fde68a}',
    '.dn-line{white-space:pre-wrap;word-break:break-word}',
    '.dn-partial{color:#a7f3d0}',
    '.dn-dim{opacity:.75}',
  ].join('');

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text != null) node.textContent = text;
    return node;
  }

  function pickHostId() {
    // A foreign element squatting on our id: suffix ours and report the
    // actual id in the hello so SW/panel/Muse use the right one.
    var candidate = HOST_ID;
    for (var n = 2; n < 10; n++) {
      var found = document.getElementById(candidate);
      if (!found || found === host) return candidate;
      if (found.getAttribute && found.getAttribute('data-darsnegar-owned') === '1') {
        return candidate; // ours from a previous install in this document
      }
      candidate = HOST_ID + '-' + n;
    }
    return candidate;
  }

  function ensureHost() {
    if (host && host.isConnected) return host;
    if (!host) {
      hostId = pickHostId();
      host = document.createElement('div');
      host.id = hostId;
      host.setAttribute('data-darsnegar-owned', '1');
      host.setAttribute('data-darsnegar-version', String(VERSION));
      // Host is a zero-size fixed anchor; the light-DOM text clips itself
      // and the shadow visual positions itself. Overflow visible so the
      // pill/overlay are not clipped by the host box.
      var hs = host.style;
      hs.position = 'fixed';
      hs.top = '0';
      hs.left = '0';
      hs.width = '0';
      hs.height = '0';
      hs.overflow = 'visible';
      hs.zIndex = '2147483647';
      hs.pointerEvents = 'none';

      dataNode = document.createElement('script');
      dataNode.id = DATA_ID;
      dataNode.setAttribute('type', 'application/json');
      host.appendChild(dataNode);

      textNode = document.createElement('section');
      textNode.id = TEXT_ID;
      textNode.setAttribute('aria-label', 'DarsNegar live transcript');
      host.appendChild(textNode);

      // Open shadow: data lives in light DOM anyway; closed would only
      // hide the visual from AI DOM tooling, buying no privacy.
      shadow = host.attachShadow({ mode: 'open' });
      var style = document.createElement('style');
      style.textContent = SHADOW_CSS;
      shadow.appendChild(style);
      visual = document.createElement('div');
      visual.className = 'dn-visual';
      shadow.appendChild(visual);
    }
    // Append to <html>, not <body>: body is what SPA frameworks own and
    // re-render; documentElement survives far more of them.
    document.documentElement.appendChild(host);
    return host;
  }

  function clipHide(node) {
    // Visually hidden but present in DOM/accessibility tree. NOT
    // display:none / visibility:hidden — extractors skip those, which
    // would defeat the bridge in hidden mode.
    var s = node.style;
    s.position = 'fixed';
    s.width = '1px';
    s.height = '1px';
    s.overflow = 'hidden';
    s.clipPath = 'inset(50%)';
    s.whiteSpace = 'nowrap';
    s.pointerEvents = 'none';
  }

  // -------------------------------------------------------------- render

  function applyAttrs(attrs, settings, json, payloadUpdatedAt) {
    if (!host) return;
    host.setAttribute('data-darsnegar-version', String(VERSION));
    host.setAttribute('data-darsnegar-owned', '1');
    host.setAttribute('data-mode', settings.mode);
    if (attrs && typeof attrs === 'object') {
      for (var key in attrs) {
        if (!Object.prototype.hasOwnProperty.call(attrs, key)) continue;
        // Allowlist: data-darsnegar-* names only, short string values.
        if (!/^data-darsnegar-[a-z0-9-]+$/.test(key)) continue;
        host.setAttribute(key, cleanString(String(attrs[key]), MAX_ATTR_CHARS));
      }
    }
    // Spec-named aliases so Muse can rely on either vocabulary.
    var status = json && typeof json.status === 'string' ? json.status : '';
    if (STATUSES[status]) host.setAttribute('data-status', status);
    var flaggedCount = json && typeof json.flaggedTotal === 'number'
      ? json.flaggedTotal
      : (json && Array.isArray(json.flagged) ? json.flagged.length : null);
    if (flaggedCount != null && isFinite(flaggedCount)) {
      host.setAttribute('data-flagged-count', String(Math.max(0, Math.floor(flaggedCount))));
    }
    if (json && typeof json.clock === 'string') {
      host.setAttribute('data-elapsed', cleanString(json.clock, 16));
    }
    var updatedAt = (json && typeof json.updatedAt === 'string' && json.updatedAt) ||
      (typeof payloadUpdatedAt === 'string' && payloadUpdatedAt) ||
      new Date(nowMs()).toISOString();
    host.setAttribute('data-updated-at', cleanString(updatedAt, 40));
    if (json && typeof json.sessionStartedAt === 'string' && json.sessionStartedAt) {
      host.setAttribute('data-session', cleanString(json.sessionStartedAt, 40));
    }
  }

  function segLine(seg) {
    var at = seg && typeof seg.at === 'string' ? seg.at : '';
    var text = cleanString(seg && typeof seg.text === 'string' ? seg.text : '', 500);
    return (at ? '[' + at + '] ' : '') + text;
  }

  function positionVisual(settings) {
    var s = visual.style;
    var rtl = (document.documentElement.getAttribute('dir') || '').toLowerCase() === 'rtl';
    var startSide = rtl ? 'right' : 'left';
    var endSide = rtl ? 'left' : 'right';
    var vertical = settings.position.indexOf('top') === 0 ? 'top' : 'bottom';
    var horizontal = settings.position.slice(-5) === 'start' ? startSide : endSide;
    s.top = vertical === 'top' ? '12px' : 'auto';
    s.bottom = vertical === 'bottom' ? '12px' : 'auto';
    s.left = horizontal === 'left' ? '12px' : 'auto';
    s.right = horizontal === 'right' ? '12px' : 'auto';
    s.opacity = String(settings.opacity);
    s.pointerEvents = 'none';
  }

  function renderVisual(settings, json) {
    while (visual.firstChild) visual.removeChild(visual.firstChild);
    var size = SIZES[settings.size];
    var fontSize = settings.fontSize ? FONT_SIZES[settings.fontSize] : size.fontSize;
    visual.style.fontSize = fontSize;

    if (settings.mode === 'hidden' || settings.mode === 'off') {
      visual.style.display = 'none';
      visual.className = 'dn-visual';
      return;
    }
    visual.style.display = 'block';
    positionVisual(settings);

    var status = json && STATUSES[json.status] ? json.status : 'recording';
    var clock = json && typeof json.clock === 'string' ? json.clock : '';
    var flagged = json && Array.isArray(json.flagged) ? json.flagged.slice(-20) : [];
    var flaggedTotal = json && typeof json.flaggedTotal === 'number'
      ? json.flaggedTotal : flagged.length;
    var transcript = json && Array.isArray(json.transcript) ? json.transcript.slice(-30) : [];
    var partial = json && json.partial && typeof json.partial.text === 'string'
      ? json.partial : null;

    if (settings.mode === 'pill') {
      visual.className = 'dn-visual dn-pill';
      visual.style.width = 'auto';
      visual.style.maxHeight = 'none';
      var pillText = '● درس‌نگار ' + clock + ' · ⭐' + flaggedTotal;
      if (settings.showFlags && flagged.length) {
        pillText += ' · ' + cleanString(flagged[flagged.length - 1].text || '', 80);
      }
      visual.appendChild(el('span', 'dn-head', pillText));
      return;
    }

    // overlay
    visual.className = 'dn-visual dn-overlay';
    visual.style.width = size.width;
    visual.style.maxHeight = size.maxHeight;
    visual.appendChild(el('div', 'dn-head',
      '● درس‌نگار — ' + STATUSES[status] + (clock ? ' ' + clock : '') +
      ' · ⭐' + flaggedTotal));
    if (settings.showFlags && flagged.length) {
      visual.appendChild(el('div', 'dn-dim', '⭐ لحظه‌های مهم'));
      flagged.forEach(function (seg) {
        visual.appendChild(el('div', 'dn-line dn-flag', segLine(seg)));
      });
    }
    if (settings.showTranscript && transcript.length) {
      visual.appendChild(el('div', 'dn-dim', 'متن اخیر'));
      transcript.forEach(function (seg) {
        visual.appendChild(el('div', 'dn-line', segLine(seg)));
      });
    }
    if (settings.showPartial && partial) {
      visual.appendChild(el('div', 'dn-line dn-partial',
        '🎙 ' + cleanString(partial.text, 500)));
    }
    // Pin scroll to the newest line.
    if (typeof visual.scrollHeight === 'number') {
      visual.scrollTop = visual.scrollHeight;
    }
  }

  function render(payload, settings) {
    if (!alive) return;
    ensureHost();
    // Re-assert structure every update: if the page tampered with or
    // removed our children, the next push restores them verbatim.
    if (!dataNode.isConnected || dataNode.parentNode !== host) host.appendChild(dataNode);
    if (!textNode.isConnected || textNode.parentNode !== host) host.appendChild(textNode);

    var json = payload && payload.json && typeof payload.json === 'object'
      ? payload.json : {};
    applyAttrs(payload && payload.attrs, settings, json, payload && payload.updatedAt);

    var jsonText = '';
    try {
      // \u003c escaping: a segment containing a script-close tag cannot
      // break out of the JSON block.
      jsonText = JSON.stringify(json).replace(/</g, '\\u003c');
    } catch (e) {
      jsonText = '{}';
    }
    dataNode.textContent = cleanString(jsonText, MAX_JSON_CHARS);

    clipHide(textNode);
    textNode.textContent = cleanString(
      payload && typeof payload.text === 'string' ? payload.text : '',
      MAX_TEXT_CHARS,
    );

    renderVisual(settings, json);
  }

  // ------------------------------------------------------------- observer

  function scheduleObserverCheck() {
    if (observerTimer != null || !alive) return;
    observerTimer = setTimeout(function () {
      observerTimer = null;
      checkAttached();
    }, OBSERVER_CHECK_MS);
  }

  function checkAttached() {
    if (!alive || !host) return;
    if (host.isConnected) {
      // Stable for a while: earlier wipes were incidents, not a fight.
      if (reattachCount > 0 && nowMs() - lastReattachAt > 30000) reattachCount = 0;
      return;
    }
    if (reattachCount >= MAX_REATTACH) {
      giveUp();
      return;
    }
    var wait = REATTACH_MIN_MS - (nowMs() - lastReattachAt);
    if (wait > 0) {
      if (reattachTimer == null) {
        reattachTimer = setTimeout(function () {
          reattachTimer = null;
          checkAttached();
        }, wait);
      }
      return;
    }
    reattachCount += 1;
    lastReattachAt = nowMs();
    document.documentElement.appendChild(host);
    // Re-assert content after a wipe: the page may have kept the node
    // but emptied it, or a fresh node needs the last known state.
    if (lastPayload) render(lastPayload, lastSettings);
    if (reattachCount >= MAX_REATTACH && !host.isConnected) giveUp();
  }

  function startObserver() {
    if (observer || typeof MutationObserver !== 'function') return;
    observer = new MutationObserver(scheduleObserverCheck);
    // Host is a direct child of <html>, so direct-child watching catches
    // removal without paying for every mutation in a busy class page.
    observer.observe(document.documentElement, { childList: true });
  }

  function giveUp() {
    // Page keeps wiping us: report once, then full teardown. Never
    // fight the page in a loop.
    try {
      if (port) port.postMessage({ type: 'bridge-removed', reason: 'page-wiped' });
    } catch (e) { /* port already dead */ }
    teardown();
  }

  // -------------------------------------------------------------- teardown

  function teardown() {
    if (!alive) return;
    alive = false;
    if (observerTimer != null) { clearTimeout(observerTimer); observerTimer = null; }
    if (reattachTimer != null) { clearTimeout(reattachTimer); reattachTimer = null; }
    if (observer) { observer.disconnect(); observer = null; }
    if (domReadyHandler && document.removeEventListener) {
      document.removeEventListener('DOMContentLoaded', domReadyHandler);
      domReadyHandler = null;
    }
    if (host) {
      if (host.remove) host.remove();
      else if (host.parentNode) host.parentNode.removeChild(host);
    }
    host = null;
    dataNode = null;
    textNode = null;
    shadow = null;
    visual = null;
    lastPayload = null;
    if (port) {
      var p = port;
      port = null;
      try {
        if (p.onMessage && p.onMessage.removeListener) p.onMessage.removeListener(onPortMessage);
        if (p.onDisconnect && p.onDisconnect.removeListener) {
          p.onDisconnect.removeListener(onPortDisconnect);
        }
      } catch (e) { /* already gone */ }
      try { p.disconnect(); } catch (e) { /* already gone */ }
    }
    if (globalThis.__darsnegarBridge === api) {
      delete globalThis.__darsnegarBridge;
    }
  }

  // ----------------------------------------------------------------- port

  function onPortMessage(message) {
    if (!alive || !message || typeof message !== 'object') return;
    if (message.type === 'bridge-remove' || message.type === 'bridge-stop') {
      teardown();
      return;
    }
    if (message.type !== 'bridge-state') return;
    var payload = message.payload && typeof message.payload === 'object'
      ? message.payload : {};
    var rawSettings = message.settings ||
      payload.settings ||
      (payload.json && payload.json.settings) || null;
    var settings = validateSettings(rawSettings);
    lastSettings = settings;
    if (settings.mode === 'off') {
      // Off is a privacy gate, not a render mode: element and port go.
      // SW reinjects if Amir turns it back on mid-session.
      teardown();
      return;
    }
    lastPayload = payload;
    render(payload, settings);
  }

  function onPortDisconnect() {
    // SW gone / session over / tab navigating: nothing bridge-related
    // may persist in the page.
    teardown();
  }

  function connect() {
    port = chrome.runtime.connect({ name: PORT_NAME });
    port.onMessage.addListener(onPortMessage);
    port.onDisconnect.addListener(onPortDisconnect);
    port.postMessage({ type: 'bridge-hello', version: VERSION, id: hostId });
  }

  function rehello() {
    if (!alive) return;
    ensureHost();
    try {
      if (port) port.postMessage({ type: 'bridge-hello', version: VERSION, id: hostId });
    } catch (e) {
      teardown();
    }
  }

  var api = {
    version: VERSION,
    get alive() { return alive; },
    rehello: rehello,
    teardown: teardown,
  };
  globalThis.__darsnegarBridge = api;

  function install() {
    ensureHost();
    startObserver();
    // Render a hidden placeholder until the first state push so the
    // element Muse looks for exists from injection time.
    render({ attrs: {}, text: 'DarsNegar bridge · waiting for state…', json: { version: VERSION, status: 'starting' } },
      validateSettings({ mode: 'hidden' }));
    connect();
  }

  if (document.documentElement) {
    install();
  } else if (document.addEventListener) {
    domReadyHandler = function () {
      domReadyHandler = null;
      if (alive) install();
    };
    document.addEventListener('DOMContentLoaded', domReadyHandler);
  }
})();
