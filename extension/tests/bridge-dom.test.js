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
  env.document.documentElement.appendChild(squatter);
  env.load();
  const host = env.document.getElementById('darsnegar-bridge-2');
  assert.ok(host);
  assert.equal(env.ports[0].posted[0].id, 'darsnegar-bridge-2');
});

test('hidden mode: clip-hidden light DOM, no visual, data readable', () => {
  const env = makeEnv();
  env.load();
  env.send({ type: 'bridge-state', payload: payload(), settings: { mode: 'hidden' } });
  const host = env.host();
  const text = textNodeOf(host);
  assert.equal(text.style.clipPath, 'inset(50%)');
  assert.equal(text.style.width, '1px');
  assert.notEqual(text.style.display, 'none'); // extractors skip display:none
  assert.match(text.textContent, /امتحان میاد/);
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
});
