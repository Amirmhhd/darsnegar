// Bridge content-script tests with a minimal fake DOM (no deps).
// bridge.js is a classic injected script, so each scenario loads it fresh
// in a vm context with stubbed document/chrome/MutationObserver/timers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const bridgePath = path.join(
  path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'bridge', 'bridge.js',
);
const bridgeSource = readFileSync(bridgePath, 'utf8');

// ------------------------------------------------------------ fake DOM

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.style = {};
    this.className = '';
    this.id = '';
    this._text = '';
    this.shadowRoot = null;
    this.scrollHeight = 100;
    this.scrollTop = 0;
  }

  get firstChild() { return this.children[0] ?? null; }

  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === this.ownerDocument.documentElement;
  }

  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    if (child.parentNode === this) child.parentNode = null;
    return child;
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'id') this.id = String(value);
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  attachShadow({ mode }) {
    const root = new FakeElement('#shadow-root', this.ownerDocument);
    root.mode = mode;
    root.host = this;
    this.shadowRoot = root;
    return root;
  }

  set textContent(value) {
    this._text = String(value);
    for (const child of this.children) child.parentNode = null;
    this.children = [];
  }

  get textContent() {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
}

function findById(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const child of node.children) {
    const found = findById(child, id);
    if (found) return found;
  }
  return null;
}

function countById(node, id) {
  if (!node) return 0;
  return (node.id === id ? 1 : 0) +
    node.children.reduce((sum, c) => sum + countById(c, id), 0);
}

function makeEnv() {
  const clock = { now: 1_000_000, timers: new Map(), nextId: 1 };
  const setTimeoutFake = (fn, ms) => {
    const id = clock.nextId++;
    clock.timers.set(id, { fn, at: clock.now + ms });
    return id;
  };
  const clearTimeoutFake = (id) => clock.timers.delete(id);
  const advance = (ms) => {
    const target = clock.now + ms;
    for (;;) {
      let due = null;
      for (const [id, t] of clock.timers) {
        if (t.at <= target && (!due || t.at < due.t.at)) due = { id, t };
      }
      if (!due) break;
      clock.timers.delete(due.id);
      clock.now = due.t.at;
      due.t.fn();
    }
    clock.now = target;
  };
  class FakeDate extends Date {
    static now() { return clock.now; }
  }

  const document = {
    documentElement: null,
    createElement: (tag) => new FakeElement(tag, document),
    getElementById: (id) => findById(document.documentElement, id),
    addEventListener() {},
    removeEventListener() {},
  };
  document.documentElement = new FakeElement('html', document);
  document.documentElement.setAttribute('dir', 'rtl');
  document.body = new FakeElement('body', document);
  document.documentElement.appendChild(document.body);

  const ports = [];
  const chrome = {
    runtime: {
      connect({ name }) {
        const port = {
          name,
          posted: [],
          disconnected: false,
          messageListeners: [],
          disconnectListeners: [],
          onMessage: {
            addListener: (fn) => port.messageListeners.push(fn),
            removeListener: (fn) => {
              port.messageListeners = port.messageListeners.filter((f) => f !== fn);
            },
          },
          onDisconnect: {
            addListener: (fn) => port.disconnectListeners.push(fn),
            removeListener: (fn) => {
              port.disconnectListeners = port.disconnectListeners.filter((f) => f !== fn);
            },
          },
          postMessage: (msg) => port.posted.push(msg),
          disconnect: () => { port.disconnected = true; },
        };
        ports.push(port);
        return port;
      },
    },
  };

  const observers = [];
  class FakeMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.disconnected = false;
      observers.push(this);
    }

    observe(target, options) { this.target = target; this.options = options; }
    disconnect() { this.disconnected = true; }
    trigger() { if (!this.disconnected) this.callback([], this); }
  }

  const sandbox = {
    document,
    chrome,
    MutationObserver: FakeMutationObserver,
    setTimeout: setTimeoutFake,
    clearTimeout: clearTimeoutFake,
    Date: FakeDate,
    console,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);

  return {
    document,
    ports,
    observers,
    advance,
    load: () => vm.runInContext(bridgeSource, sandbox),
    send: (msg) => {
      const port = ports[ports.length - 1];
      for (const fn of [...port.messageListeners]) fn(msg);
    },
    host: () => document.getElementById('darsnegar-bridge'),
    sandbox,
  };
}

function payload(overrides = {}) {
  return {
    attrs: {
      'data-darsnegar-status': 'recording',
      'data-darsnegar-clock': '12:04',
      'data-darsnegar-flagged': '1',
      'data-evil': 'nope',
    },
    text: 'DarsNegar bridge · status=recording\n⭐ [12:04] بچه‌ها این تو امتحان میاد',
    json: {
      format: 'darsnegar-bridge',
      version: 1,
      status: 'recording',
      clock: '12:04',
      flaggedTotal: 1,
      flagged: [{ tStart: 724000, at: '12:04', text: 'بچه‌ها این تو امتحان میاد', keywords: ['امتحان'] }],
      transcript: [{ tStart: 720000, at: '12:00', text: 'سلام بچه‌ها' }],
      partial: { tStart: 730000, text: 'این رو هم حتما' },
      updatedAt: '2026-12-30T00:10:00.000Z',
    },
    ...overrides,
  };
}

function visualOf(host) {
  return host.shadowRoot.children[1];
}

function textNodeOf(host) {
  return host.children.find((c) => c.id === 'darsnegar-bridge-text');
}

function dataNodeOf(host) {
  return host.children.find((c) => c.id === 'darsnegar-bridge-data');
}

function announcerOf(host) {
  return host.children.find((c) => c.id === 'darsnegar-bridge-announcer');
}

// ------------------------------------------------------------------ tests

test('idempotent inject: one element, one port, re-hello on reinject', () => {
  const env = makeEnv();
  env.load();
  env.load();
  assert.equal(countById(env.document.documentElement, 'darsnegar-bridge'), 1);
  assert.equal(env.ports.length, 1);
  assert.equal(env.ports[0].name, 'darsnegar-bridge');
  const hellos = env.ports[0].posted.filter((m) => m.type === 'bridge-hello');
  assert.equal(hellos.length, 2); // install + reinject nudge
  assert.equal(hellos[0].id, 'darsnegar-bridge');
});

test('foreign element squatting on the id gets a suffixed bridge id', () => {
  const env = makeEnv();
  const squatter = env.document.createElement('div');
  squatter.id = 'darsnegar-bridge';
  env.document.body.appendChild(squatter);
  env.load();
  const host = env.document.getElementById('darsnegar-bridge-2');
  assert.ok(host);
  assert.equal(env.ports[0].posted[0].id, 'darsnegar-bridge-2');
});

test('hidden mode: 3px low-opacity dot in body, no clip, text first, JSON pre', () => {
  const env = makeEnv();
  env.load();
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'hidden' } });
  const host = env.host();
  // Host in <body>. Hidden v2: NO clip/clipPath/sr-only anywhere —
  // field proof: the browser reader filters clipped 1px elements
  // (pill/overlay surfaced, sr-only hidden did not). A 3px dot at
  // opacity .05 with 1px font is present for the reader, invisible
  // to Amir.
  assert.equal(host.parentNode, env.document.body);
  assert.equal(host.style.position, 'fixed');
  assert.equal(host.style.bottom, '0');
  assert.equal(host.style.right, '0'); // inline-start on RTL page
  assert.equal(host.style.left, 'auto');
  assert.equal(host.style.width, '3px');
  assert.equal(host.style.height, '3px');
  assert.equal(host.style.overflow, 'hidden');
  assert.equal(host.style.clip, 'auto');
  assert.equal(host.style.clipPath, 'none');
  assert.equal(host.style.opacity, '0.05');
  assert.equal(host.style.fontSize, '1px');
  assert.equal(host.style.lineHeight, '1');
  assert.equal(host.style.color, '#888');
  assert.equal(host.style.margin, '0');
  assert.equal(host.style.padding, '0');
  assert.equal(host.style.border, '0');
  assert.equal(host.style.pointerEvents, 'none');
  assert.equal(host.style.zIndex, '2147483647');
  assert.notEqual(host.style.display, 'none');
  assert.equal(host.getAttribute('aria-hidden'), null);
  // Order: readable text FIRST, announcer, JSON label, JSON pre last
  // (extractor budgets truncate tails; JSON must not eat the text).
  assert.deepEqual(host.children.map((c) => c.id), [
    'darsnegar-bridge-text',
    'darsnegar-bridge-announcer',
    'darsnegar-bridge-json-label',
    'darsnegar-bridge-data',
  ]);
  assert.equal(host.getAttribute('data-darsnegar-version'), '1.1');
  const text = textNodeOf(host);
  assert.equal(text.tagName, 'SECTION');
  // Transcript is NOT a live region (announcement spam); only the
  // small announcer is role=status.
  assert.equal(text.getAttribute('role'), null);
  assert.equal(text.getAttribute('aria-live'), 'off');
  assert.equal(text.getAttribute('aria-label'), 'DarsNegar live transcript');
  assert.equal(text.getAttribute('aria-hidden'), null);
  // Hidden mode: children unclipped, inheriting the host's 1px font.
  assert.equal(text.style.clip, 'auto');
  assert.equal(text.style.clipPath, 'none');
  assert.equal(text.style.fontSize, 'inherit');
  assert.equal(text.style.width, 'auto');
  assert.notEqual(text.style.display, 'none'); // readers strip display:none
  const announcer = announcerOf(host);
  assert.equal(announcer.getAttribute('role'), 'status');
  assert.equal(announcer.getAttribute('aria-live'), 'polite');
  assert.equal(announcer.style.clip, 'auto');
  assert.match(announcer.textContent, /DarsNegar status: recording/);
  assert.match(announcer.textContent, /⭐.*امتحان میاد/);
  const label = host.children[2];
  assert.equal(label.textContent, 'DarsNegar JSON:');
  assert.equal(label.getAttribute('aria-live'), 'off');
  // Semantic structure: heading + status p + flagged li, not one blob.
  const tags = [];
  (function walk(n) { tags.push(n.tagName); n.children.forEach(walk); })(text);
  assert.ok(tags.includes('H2'), 'heading present');
  assert.ok(tags.includes('P'), 'status line element present');
  assert.ok(tags.includes('LI'), 'flagged line element present');
  assert.match(text.textContent, /DarsNegar live class transcript/);
  assert.match(text.textContent, /status=recording/);
  assert.match(text.textContent, /updated-at=2026-12-30T00:10:00\.000Z/,
    'freshness in readable text, not only stripped data-* attrs');
  assert.match(text.textContent, /امتحان میاد/);
  // JSON is plain text in <pre>, never a script element.
  const data = dataNodeOf(host);
  assert.equal(data.tagName, 'PRE');
  assert.equal(data.getAttribute('type'), null);
  assert.equal(data.getAttribute('aria-live'), 'off');
  assert.equal(data.style.clip, 'auto'); // unclipped child in hidden mode
  assert.equal(data.style.clipPath, 'none');
  assert.equal(data.style.fontSize, 'inherit');
  assert.notEqual(data.style.display, 'none');
  assert.equal(visualOf(host).style.display, 'none');
  assert.equal(host.getAttribute('data-mode'), 'hidden');
  assert.equal(host.getAttribute('data-status'), 'recording');
  assert.equal(host.getAttribute('data-flagged-count'), '1');
  assert.equal(host.getAttribute('data-evil'), null); // attr allowlist
  const json = JSON.parse(dataNodeOf(host).textContent);
  assert.equal(json.flagged[0].text, 'بچه‌ها این تو امتحان میاد');
});

test('pill and overlay modes render in shadow DOM, RTL-aware corners', () => {
  const env = makeEnv();
  env.load();
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'pill' } });
  // Visual mode: host back to unclipped anchor so pill is not clipped.
  assert.equal(env.host().style.width, '0');
  assert.equal(env.host().style.overflow, 'visible');
  assert.equal(env.host().style.clip, 'auto');
  assert.equal(env.host().style.clipPath, 'none');
  assert.equal(env.host().style.opacity, '1'); // dot opacity restored
  assert.equal(env.host().style.fontSize, '');
  assert.equal(env.host().parentNode, env.document.body);
  // Visual modes: host is unclipped anchor, so light-DOM children clip.
  assert.equal(textNodeOf(env.host()).style.clip, 'rect(0 0 0 0)');
  assert.equal(dataNodeOf(env.host()).style.clip, 'rect(0 0 0 0)');
  assert.equal(announcerOf(env.host()).style.clip, 'rect(0 0 0 0)');
  let visual = visualOf(env.host());
  assert.equal(visual.style.display, 'block');
  assert.match(visual.className, /dn-pill/);
  assert.match(visual.textContent, /⭐1/);
  assert.equal(visual.style.pointerEvents, 'none');
  // bottom-start on an RTL page = bottom-right
  assert.equal(visual.style.bottom, '12px');
  assert.equal(visual.style.right, '12px');
  assert.equal(visual.style.left, 'auto');

  env.send({
    type: 'bridge-state',
    payload: payload(),
    settings: { mode: 'overlay', size: 'l', position: 'top-end', opacity: 0.8 },
  });
  visual = visualOf(env.host());
  assert.match(visual.className, /dn-overlay/);
  assert.equal(visual.style.width, '440px');
  assert.equal(visual.style.maxHeight, '70vh');
  assert.equal(visual.style.fontSize, '17px');
  assert.equal(visual.style.top, '12px');
  assert.equal(visual.style.left, '12px'); // top-end on RTL = top-left
  assert.equal(visual.style.opacity, '0.8');
  assert.match(visual.textContent, /لحظه‌های مهم/);
  assert.match(visual.textContent, /این رو هم حتما/); // live partial
  assert.equal(env.host().style.clipPath, 'none'); // overlay host unclipped
  // Back to hidden: 3px dot again, no clip anywhere.
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'hidden' } });
  assert.equal(env.host().style.width, '3px');
  assert.equal(env.host().style.height, '3px');
  assert.equal(env.host().style.opacity, '0.05');
  assert.equal(env.host().style.clip, 'auto');
  assert.equal(env.host().style.clipPath, 'none');
  assert.equal(textNodeOf(env.host()).style.clip, 'auto'); // unclipped again
  assert.equal(textNodeOf(env.host()).style.fontSize, 'inherit');
  assert.equal(visual.scrollTop, visual.scrollHeight); // pinned to bottom
});

test('update via port re-asserts tampered text and escapes JSON', () => {
  const env = makeEnv();
  env.load();
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'hidden' } });
  const host = env.host();
  textNodeOf(host).textContent = 'tampered by page';
  dataNodeOf(host).remove();

  const evil = payload();
  evil.json.flagged[0].text = '</script><b>امتحان</b>';
  evil.text = '⭐ </script> امتحان';
  env.send({ type: 'bridge-state', payload: evil, settings: { mode: 'hidden' } });

  assert.match(textNodeOf(host).textContent, /امتحان/);
  assert.doesNotMatch(textNodeOf(host).textContent, /tampered/);
  assert.equal(textNodeOf(host).getAttribute('aria-live'), 'off');
  assert.equal(announcerOf(host).getAttribute('role'), 'status');
  assert.equal(dataNodeOf(host).tagName, 'PRE');
  const raw = dataNodeOf(host).textContent;
  assert.ok(!raw.includes('</script>'), 'JSON must not contain a script close tag');
  assert.ok(raw.includes('\\u003c/script>'));
  assert.equal(JSON.parse(raw).flagged[0].text, '</script><b>امتحان</b>');
});

test('bridge-remove and port disconnect both fully clean up', () => {
  const env = makeEnv();
  env.load();
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'pill' } });
  env.send({ type: 'bridge-remove' });
  assert.equal(env.host(), null);
  assert.equal(env.observers[0].disconnected, true);
  assert.equal(env.ports[0].disconnected, true);
  assert.equal(env.sandbox.__darsnegarBridge, undefined);
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'pill' } });
  assert.equal(env.host(), null); // dead instance never resurrects

  const env2 = makeEnv();
  env2.load();
  env2.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'overlay' } });
  for (const fn of [...env2.ports[0].disconnectListeners]) fn();
  assert.equal(env2.host(), null);
  assert.equal(env2.observers[0].disconnected, true);
});

test("mode 'off' is a privacy gate: element and port go away", () => {
  const env = makeEnv();
  env.load();
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'pill' } });
  assert.ok(env.host());
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'off' } });
  assert.equal(env.host(), null);
  assert.equal(env.ports[0].disconnected, true);
});

test('observer re-attaches after page wipe, throttled and capped', () => {
  const env = makeEnv();
  env.load();
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'hidden' } });
  const host = env.host();

  assert.equal(env.observers[0].options.subtree, undefined,
    'observer watches direct children only, not the whole busy page');
  assert.equal(env.observers[env.observers.length - 1].target, env.document.body,
    'observer watches body, the actual parent');
  host.remove();
  env.observers[0].trigger();
  env.advance(250);
  assert.equal(host.isConnected, true, 're-attached after wipe');
  assert.match(textNodeOf(host).textContent, /امتحان/, 'content re-asserted');

  // Keep wiping: after the cap the bridge reports and tears down instead
  // of fighting the page forever.
  for (let i = 0; i < 25 && env.host(); i++) {
    env.host().remove();
    env.observers[0].trigger();
    env.advance(2000);
  }
  assert.equal(env.host(), null);
  assert.ok(env.ports[0].posted.some(
    (m) => m.type === 'bridge-removed' && m.reason === 'page-wiped',
  ));
  assert.equal(env.observers[0].disconnected, true);
});

test('settings are allowlist-validated and clamped, never injected', () => {
  const env = makeEnv();
  env.load();
  env.send({
    type: 'bridge-state',
    payload: payload(),
    settings: {
      mode: 'overlay',
      size: 'huge; background:url(evil)',
      position: 'fixed; inset:0',
      opacity: 99,
      fontSize: 999,
    },
  });
  let visual = visualOf(env.host());
  assert.equal(visual.style.width, '340px'); // size fell back to m
  assert.equal(visual.style.fontSize, '15px');
  assert.equal(visual.style.opacity, '1'); // clamped to spec max
  assert.equal(visual.style.bottom, '12px'); // position fell back

  env.send({
    type: 'bridge-state',
    payload: payload(),
    settings: { mode: 'overlay', opacity: 0 },
  });
  visual = visualOf(env.host());
  assert.equal(visual.style.opacity, '0.6'); // spec floor, never invisible

  env.send({
    type: 'bridge-state',
    payload: payload(),
    settings: { mode: 'nonsense' },
  });
  assert.equal(visualOf(env.host()).style.display, 'none'); // fell back to hidden
  assert.equal(env.host().getAttribute('data-mode'), 'hidden');

  // Serializer/checker vocabulary aliases.
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'visible' } });
  assert.match(visualOf(env.host()).className, /dn-overlay/);
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'visual-mini' } });
  assert.match(visualOf(env.host()).className, /dn-pill/);
});

test('unknown messages are ignored; no page control channel', () => {
  const env = makeEnv();
  env.load();
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'pill' } });
  const before = textNodeOf(env.host()).textContent;
  env.send({ type: 'bridge-evil', payload: payload() });
  env.send(null);
  env.send('bridge-remove');
  assert.equal(textNodeOf(env.host()).textContent, before);
  assert.ok(env.host());
});

test('source hygiene: textContent only, no page message listener', () => {
  assert.ok(!bridgeSource.includes('innerHTML'), 'bridge must never use innerHTML');
  assert.ok(!/addEventListener\(\s*['"]message['"]/.test(bridgeSource),
    'bridge must not listen for page postMessage');
  assert.ok(!bridgeSource.includes('eval('), 'no eval in bridge');
  assert.ok(!/setAttribute\(\s*['"]aria-hidden['"]/.test(bridgeSource),
    'no aria-hidden anywhere: readers strip it');
  assert.ok(!/createElement\(\s*['"]script['"]\)/.test(bridgeSource),
    'JSON must not be a script element: readers strip it');
});

test('no body yet: falls back to documentElement, moves into body later', () => {
  const env = makeEnv();
  const body = env.document.body;
  body.remove();
  env.document.body = null;
  env.load();
  assert.equal(env.host().parentNode, env.document.documentElement);
  env.document.documentElement.appendChild(body);
  env.document.body = body;
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'hidden' } });
  assert.equal(env.host().parentNode, body);
  assert.equal(env.observers[env.observers.length - 1].target, body);
});

test('announcer: change-only, no partials, no rebuild spam', () => {
  const env = makeEnv();
  env.load();
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'hidden' } });
  const announcer = announcerOf(env.host());
  const afterFirst = announcer.children.length;
  assert.ok(afterFirst >= 2, 'status + first flag announced');
  const firstChild = announcer.children[0];

  // Same state again (partial changed only): nothing new announced,
  // existing announcement nodes untouched (no rebuild).
  const p2 = payload();
  p2.json.partial = { tStart: 731000, text: 'جزئی جدید' };
  p2.text = 'DarsNegar bridge · status=recording\n🎙 جزئی جدید';
  env.send({ type: 'bridge-state', payload: p2, settings: { mode: 'hidden' } });
  env.send({ type: 'bridge-state', payload: p2, settings: { mode: 'hidden' } });
  assert.equal(announcer.children.length, afterFirst);
  assert.equal(announcer.children[0], firstChild, 'announcer never rebuilt');
  assert.doesNotMatch(announcer.textContent, /جزئی جدید/, 'partials never announced');

  // New flagged moment: exactly one new announcement.
  const p3 = payload();
  p3.json.flaggedTotal = 2;
  p3.json.flagged = [...p3.json.flagged,
    { tStart: 800000, at: '13:20', text: 'این مهمه شاید بیاد', keywords: ['مهمه'] }];
  env.send({ type: 'bridge-state', payload: p3, settings: { mode: 'hidden' } });
  assert.equal(announcer.children.length, afterFirst + 1);
  assert.match(announcer.children[announcer.children.length - 1].textContent,
    /⭐ \[13:20\] این مهمه/);
  // Re-push same flags: deduped by key.
  env.send({ type: 'bridge-state', payload: p3, settings: { mode: 'hidden' } });
  assert.equal(announcer.children.length, afterFirst + 1);

  // Status change announces once.
  const p4 = payload();
  p4.json.status = 'stopping';
  p4.json.flaggedTotal = 2;
  p4.json.flagged = p3.json.flagged;
  env.send({ type: 'bridge-state', payload: p4, settings: { mode: 'hidden' } });
  assert.match(announcer.textContent, /DarsNegar status: stopping/);
  const n = announcer.children.length;
  env.send({ type: 'bridge-state', payload: p4, settings: { mode: 'hidden' } });
  assert.equal(announcer.children.length, n);
  assert.ok(announcer.children.length <= 5, 'announcer capped');
});

test('text section mutates only changed lines when shape is stable', () => {
  const env = makeEnv();
  env.load();
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'hidden' } });
  const text = textNodeOf(env.host());
  const heading = text.children[0];
  const statusLine = text.children[1];
  const p2 = payload();
  p2.json.updatedAt = '2026-12-30T00:11:00.000Z';
  env.send({ type: 'bridge-state', payload: p2, settings: { mode: 'hidden' } });
  assert.equal(text.children[0], heading, 'unchanged heading node kept');
  assert.equal(text.children[1], statusLine, 'changed line mutated in place');
  assert.match(statusLine.textContent, /updated-at=2026-12-30T00:11:00/);
});

test('hello and placeholder carry contract version 1.1', () => {
  const env = makeEnv();
  env.load();
  assert.equal(env.ports[0].posted[0].version, '1.1');
  assert.equal(env.host().getAttribute('data-darsnegar-version'), '1.1');
  // Placeholder already in contract order with label + announcer.
  assert.deepEqual(env.host().children.map((c) => c.id), [
    'darsnegar-bridge-text',
    'darsnegar-bridge-announcer',
    'darsnegar-bridge-json-label',
    'darsnegar-bridge-data',
  ]);
  assert.match(textNodeOf(env.host()).textContent, /updated-at=/);
});
