// DarsNegar Muse bridge — injected into the class tab (isolated world,
// top frame) via chrome.scripting.executeScript + the activeTab grant.
//
// Purpose: mirror a small, capped, live view of the session into the page
// at #darsnegar-bridge so Muse in the browser (which cannot see the
// extension) can read it. Live-tested 2026-12-30: that reader reads the
// page like a text/accessibility reader, NOT raw DOM — display:none,
// aria-hidden and JSON <script> blocks are stripped for it. So the host
// lives in <body>, hidden mode is a tiny low-opacity dot (see below),
// the transcript is semantic
// heading/list lines (aria-live=off: snapshot readers don't need
// announcements, and a live transcript would spam real screen readers),
// a SMALL role=status announcer (status changes + newly flagged only),
// and the JSON is plain text in a <pre> after the readable text, never
// a script. Field proof 2026-12-30, round 2: the reader ALSO filters
// 1px clip/clip-path sr-only elements (pill/overlay visible, hidden
// not), so hidden mode is now a 3px, opacity:.05, 1px-font dot at the
// bottom corner — no clip anywhere, effectively invisible to Amir but
// geometrically present for the reader. See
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

  var VERSION = '1.1';
  var HOST_ID = 'darsnegar-bridge';
  var DATA_ID = 'darsnegar-bridge-data';
  var TEXT_ID = 'darsnegar-bridge-text';
  var ANNOUNCER_ID = 'darsnegar-bridge-announcer';
  var JSON_LABEL_ID = 'darsnegar-bridge-json-label';
  var MAX_ANNOUNCEMENTS = 5; // announcer keeps only the newest few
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
  var announcerNode = null;
  var jsonLabelNode = null;
  var announcedStatus = null;
  var announcedFlagKeys = null; // Set of flagged keys already announced
  var lastFlaggedTotal = 0;
  var shadow = null;
  var visual = null;
  var observer = null;
  var observedParent = null;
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
    if (!host) {
      hostId = pickHostId();
      host = document.createElement('div');
      host.id = hostId;
      host.setAttribute('data-darsnegar-owned', '1');
      host.setAttribute('data-darsnegar-version', String(VERSION));
      applyHostMode(lastSettings);

      // Order matters: readable text FIRST (extractor text budgets
      // truncate tails), then the small announcer, then the JSON label
      // + plain-text JSON <pre> (never a script: readers strip those).
      textNode = document.createElement('section');
      textNode.id = TEXT_ID;
      // NOT a live region: pushes arrive <=2/s with partials, and a
      // rebuilt live transcript queues endless announcements for real
      // screen-reader users. Snapshot readers still surface it from
      // the accessibility tree; announcements live in the announcer.
      textNode.setAttribute('aria-live', 'off');
      textNode.setAttribute('aria-label', 'DarsNegar live transcript');
      host.appendChild(textNode);

      // Small announcer: the ONLY role=status live region. Mutated
      // only on status change / newly flagged moment, never partials.
      announcerNode = document.createElement('div');
      announcerNode.id = ANNOUNCER_ID;
      announcerNode.setAttribute('role', 'status');
      announcerNode.setAttribute('aria-live', 'polite');
      announcerNode.setAttribute('aria-atomic', 'false');
      announcerNode.setAttribute('aria-label', 'DarsNegar announcements');
      host.appendChild(announcerNode);

      jsonLabelNode = document.createElement('p');
      jsonLabelNode.id = JSON_LABEL_ID;
      jsonLabelNode.setAttribute('aria-live', 'off');
      jsonLabelNode.textContent = 'DarsNegar JSON:';
      host.appendChild(jsonLabelNode);

      dataNode = document.createElement('pre');
      dataNode.id = DATA_ID;
      dataNode.setAttribute('aria-live', 'off');
      host.appendChild(dataNode);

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
    // Append to <body>: accessibility/text readers scan body content and
    // may prune nodes hanging off <html>. Fall back to documentElement
    // only if body does not exist yet; a later render moves it into body
    // once body appears. SPA wipes are handled by the observer.
    var parent = targetParent();
    if (host.parentNode !== parent) parent.appendChild(host);
    return host;
  }

  function targetParent() {
    return document.body || document.documentElement;
  }

  function applyHostMode(settings) {
    if (!host) return;
    var hs = host.style;
    hs.position = 'fixed';
    hs.zIndex = '2147483647';
    hs.pointerEvents = 'none';
    hs.margin = '0';
    hs.padding = '0';
    hs.border = '0';
    if (settings && (settings.mode === 'pill' || settings.mode === 'overlay')) {
      // Visual modes: zero-size anchor, overflow visible so the shadow
      // pill/overlay is not clipped by the host box.
      hs.top = '0';
      hs.bottom = 'auto';
      hs.left = '0';
      hs.right = 'auto';
      hs.width = '0';
      hs.height = '0';
      hs.overflow = 'visible';
      hs.clip = 'auto';
      hs.clipPath = 'none';
      hs.whiteSpace = 'normal';
      hs.opacity = '1';
      hs.fontSize = '';
      hs.lineHeight = '';
      hs.color = '';
    } else {
      // Hidden v2 (field-proven): NO clip/clipPath/sr-only — the
      // browser reader filters clipped 1px elements out of its
      // accessibility/text snapshot even though pill/overlay surface.
      // A 3px dot at the bottom inline-start corner, opacity .05,
      // 1px font: geometrically present for the reader, effectively
      // invisible to Amir. Never display:none / visibility:hidden /
      // aria-hidden — readers prune all of those.
      var rtl = (document.documentElement.getAttribute('dir') || '')
        .toLowerCase() === 'rtl';
      hs.top = 'auto';
      hs.bottom = '0';
      hs.left = rtl ? 'auto' : '0';
      hs.right = rtl ? '0' : 'auto';
      hs.width = '3px';
      hs.height = '3px';
      hs.overflow = 'hidden';
      hs.clip = 'auto';
      hs.clipPath = 'none';
      hs.whiteSpace = 'normal';
      hs.opacity = '0.05';
      hs.fontSize = '1px';
      hs.lineHeight = '1';
      hs.color = '#888';
    }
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
    s.clip = 'rect(0 0 0 0)';
    s.clipPath = 'inset(50%)';
    s.whiteSpace = 'nowrap';
    s.margin = '-1px';
    s.padding = '0';
    s.border = '0';
    s.pointerEvents = 'none';
  }

  function unclip(node) {
    // Hidden mode: no clip on host or children (reader filters it);
    // the 3px/opacity host box alone keeps it off Amir's screen, and
    // children inherit its 1px font. Pill/overlay clip children
    // instead, since the host is an unclipped anchor there and
    // light-DOM text must not paint.
    var s = node.style;
    s.position = 'static';
    s.width = 'auto';
    s.height = 'auto';
    s.overflow = 'visible';
    s.clip = 'auto';
    s.clipPath = 'none';
    s.whiteSpace = node.tagName === 'PRE' ? 'pre-wrap' : 'normal';
    s.margin = '0';
    s.padding = '0';
    s.border = '0';
    s.fontSize = 'inherit';
    s.lineHeight = 'inherit';
    s.color = 'inherit';
    s.opacity = '1';
    s.pointerEvents = 'none';
  }

  function applyChildClip(settings) {
    var nodes = [textNode, announcerNode, jsonLabelNode, dataNode];
    for (var i = 0; i < nodes.length; i++) {
      if (!nodes[i]) continue;
      if (settings.mode === 'pill' || settings.mode === 'overlay') clipHide(nodes[i]);
      else unclip(nodes[i]);
    }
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
    return cleanString(updatedAt, 40);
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

  // Build the light-DOM transcript as semantic elements (heading,
  // status line, flagged/transcript list items, partial) from the
  // serializer's plain-text block, so nothing in that block is lost and
  // a text/accessibility reader sees real lines, not one blob. Falls
  // back to json segments if text is absent. textContent only.
  // Reconciled line-by-line: when the structure is unchanged only
  // changed lines are mutated (the section is aria-live=off, so this
  // is about not churning the a11y tree, not announcement spam).
  function textDescriptors(payload, json, updatedAt) {
    var out = [{ tag: 'h2', text: 'DarsNegar live class transcript · درس‌نگار' }];
    var text = cleanString(
      payload && typeof payload.text === 'string' ? payload.text : '',
      MAX_TEXT_CHARS,
    );
    var lines = text.split('\n');
    var inList = false;
    var sawContent = false;
    var firstLine = true;
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].replace(/\s+$/, '');
      if (!line) { inList = false; continue; }
      sawContent = true;
      if (firstLine) {
        // Freshness must be in the readable text itself: data-*
        // attributes are stripped by the browser reader.
        line += ' · updated-at=' + updatedAt;
        firstLine = false;
      }
      if (/^⭐ Important moments/.test(line) || /^Transcript \(recent\):/.test(line)) {
        out.push({ tag: 'h3', text: line });
        out.push({ tag: 'ul', text: '' });
        inList = true;
      } else if (inList || line.indexOf('⭐') === 0) {
        if (!inList) { out.push({ tag: 'ul', text: '' }); inList = true; }
        out.push({ tag: 'li', text: line, inList: true });
      } else {
        out.push({ tag: 'p', text: line });
      }
    }
    if (sawContent) return out;
    // No text block: synthesize the same structure from json.
    var status = json && STATUSES[json.status] ? STATUSES[json.status] : '';
    var clock = json && typeof json.clock === 'string' ? json.clock : '';
    out.push({ tag: 'p', text: 'DarsNegar bridge · ' + status +
      (clock ? ' · ' + clock : '') + ' · updated-at=' + updatedAt });
    var flagged = json && Array.isArray(json.flagged) ? json.flagged.slice(-10) : [];
    if (flagged.length) {
      out.push({ tag: 'h3', text: '⭐ Important moments' });
      out.push({ tag: 'ul', text: '' });
      flagged.forEach(function (seg) {
        out.push({ tag: 'li', text: '⭐ ' + segLine(seg), inList: true });
      });
    }
    var transcript = json && Array.isArray(json.transcript) ? json.transcript.slice(-12) : [];
    if (transcript.length) {
      out.push({ tag: 'h3', text: 'Transcript (recent):' });
      out.push({ tag: 'ul', text: '' });
      transcript.forEach(function (seg) {
        out.push({ tag: 'li', text: segLine(seg), inList: true });
      });
    }
    if (json && json.partial && typeof json.partial.text === 'string' && json.partial.text) {
      out.push({ tag: 'p', text: '🎙 ' + cleanString(json.partial.text, 500) });
    }
    return out;
  }

  function flattenTextDom() {
    var flat = [];
    for (var i = 0; i < textNode.children.length; i++) {
      var child = textNode.children[i];
      flat.push({ node: child, tag: child.tagName.toLowerCase() });
      if (child.tagName === 'UL') {
        for (var j = 0; j < child.children.length; j++) {
          flat.push({ node: child.children[j], tag: 'li', inList: true });
        }
      }
    }
    return flat;
  }

  function renderText(payload, json, updatedAt) {
    var want = textDescriptors(payload, json, updatedAt);
    var have = flattenTextDom();
    var sameShape = have.length === want.length && want.every(function (d, i) {
      return have[i].tag === d.tag && !!have[i].inList === !!d.inList;
    });
    if (sameShape) {
      // Mutate only changed lines; untouched nodes stay untouched.
      want.forEach(function (d, i) {
        if (d.tag !== 'ul' && have[i].node.textContent !== d.text) {
          have[i].node.textContent = d.text;
        }
      });
      return;
    }
    textNode.textContent = ''; // clears children + any page-tampered text
    while (textNode.firstChild) textNode.removeChild(textNode.firstChild);
    var list = null;
    want.forEach(function (d) {
      if (d.tag === 'ul') {
        list = document.createElement('ul');
        textNode.appendChild(list);
      } else if (d.inList && list) {
        list.appendChild(el('li', null, d.text));
      } else {
        list = null;
        textNode.appendChild(el(d.tag, null, d.text));
      }
    });
  }

  // Announcer: append-only, change-only. Status changes and newly
  // flagged moments only — never partials, never the transcript tail,
  // never a rebuild (rebuilt live regions re-announce everything).
  function flagKey(seg) {
    if (seg && typeof seg.id === 'string' && seg.id) return 'id:' + seg.id;
    return 't:' + (seg && seg.tStart) + '|' + (seg && seg.text);
  }

  function announce(text) {
    announcerNode.appendChild(el('p', null, text));
    while (announcerNode.children.length > MAX_ANNOUNCEMENTS) {
      announcerNode.removeChild(announcerNode.firstChild);
    }
  }

  function renderAnnouncer(json) {
    if (!announcedFlagKeys) announcedFlagKeys = new Set();
    var flagged = json && Array.isArray(json.flagged) ? json.flagged : [];
    var flaggedTotal = json && typeof json.flaggedTotal === 'number'
      ? json.flaggedTotal : flagged.length;
    if (flaggedTotal < lastFlaggedTotal) {
      // New session: forget announced flags so its moments announce.
      announcedFlagKeys.clear();
      announcerNode.textContent = '';
      while (announcerNode.firstChild) announcerNode.removeChild(announcerNode.firstChild);
      announcedStatus = null;
    }
    lastFlaggedTotal = flaggedTotal;
    var status = json && typeof json.status === 'string' ? json.status : '';
    if (status && STATUSES[status] && status !== announcedStatus) {
      announcedStatus = status;
      announce('DarsNegar status: ' + status + ' · ' + STATUSES[status] +
        ' · ⭐' + flaggedTotal);
    }
    flagged.forEach(function (seg) {
      var key = flagKey(seg);
      if (announcedFlagKeys.has(key)) return;
      announcedFlagKeys.add(key);
      announce('⭐ ' + segLine(seg));
    });
    // Bound the key set on very long sessions (oldest keys drop first;
    // those moments have long left the capped flagged tail anyway).
    while (announcedFlagKeys.size > 200) {
      announcedFlagKeys.delete(announcedFlagKeys.values().next().value);
    }
  }

  function render(payload, settings) {
    if (!alive) return;
    ensureHost();
    // Re-assert structure/order if the page tampered: readable text,
    // announcer, JSON label, JSON pre. Only touch the DOM when the
    // order is actually wrong (moving a live region can re-announce).
    var order = [textNode, announcerNode, jsonLabelNode, dataNode];
    var inOrder = host.children.length === order.length &&
      order.every(function (node, i) { return host.children[i] === node; });
    if (!inOrder) {
      order.forEach(function (node) { host.appendChild(node); });
    }

    var json = payload && payload.json && typeof payload.json === 'object'
      ? payload.json : {};
    applyHostMode(settings);
    applyChildClip(settings);
    // Semantic attrs re-asserted every push (tamper-proofing). Only
    // the announcer is a live region; transcript/JSON are aria-live=off.
    textNode.removeAttribute && textNode.removeAttribute('role');
    textNode.setAttribute('aria-live', 'off');
    textNode.setAttribute('aria-label', 'DarsNegar live transcript');
    announcerNode.setAttribute('role', 'status');
    announcerNode.setAttribute('aria-live', 'polite');
    announcerNode.setAttribute('aria-atomic', 'false');
    jsonLabelNode.setAttribute('aria-live', 'off');
    if (jsonLabelNode.textContent !== 'DarsNegar JSON:') {
      jsonLabelNode.textContent = 'DarsNegar JSON:';
    }
    dataNode.setAttribute('aria-live', 'off');
    var updatedAt = applyAttrs(
      payload && payload.attrs, settings, json, payload && payload.updatedAt);

    renderText(payload, json, updatedAt);
    renderAnnouncer(json);

    var jsonText = '';
    try {
      // \u003c escaping kept: inert in a <pre> via textContent, but
      // harmless if anything ever copies this into markup.
      jsonText = JSON.stringify(json).replace(/</g, '\\u003c');
    } catch (e) {
      jsonText = '{}';
    }
    if (dataNode.textContent !== cleanString(jsonText, MAX_JSON_CHARS)) {
      dataNode.textContent = cleanString(jsonText, MAX_JSON_CHARS);
    }

    renderVisual(settings, json);
    startObserver();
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
    targetParent().appendChild(host);
    startObserver();
    // Re-assert content after a wipe: the page may have kept the node
    // but emptied it, or a fresh node needs the last known state.
    if (lastPayload) render(lastPayload, lastSettings);
    if (reattachCount >= MAX_REATTACH && !host.isConnected) giveUp();
  }

  function startObserver() {
    if (typeof MutationObserver !== 'function') return;
    var parent = targetParent();
    if (observer && observedParent === parent) return;
    if (observer) observer.disconnect();
    observer = new MutationObserver(scheduleObserverCheck);
    observedParent = parent;
    // Host is a direct child of its parent (body), so direct-child
    // watching catches removal without subtree cost on a busy page.
    // Re-pointed if the parent changes (body appearing after fallback).
    observer.observe(parent, { childList: true });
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
    if (observer) { observer.disconnect(); observer = null; observedParent = null; }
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
    announcerNode = null;
    jsonLabelNode = null;
    announcedStatus = null;
    announcedFlagKeys = null;
    lastFlaggedTotal = 0;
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
