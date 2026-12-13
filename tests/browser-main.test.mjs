import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick } from 'node:timers/promises';

let moduleId = 0;

function element() {
  const listeners = new Map();
  return {
    addEventListener(name, fn) { listeners.set(name, fn); },
    fire(name, event = {}) { listeners.get(name)({ preventDefault() {}, ...event }); },
    classList: { add() {}, remove() {}, toggle() {} },
    dataset: {},
    setAttribute() {},
    focus() {},
    blur() {},
    getContext: () => ({ fillRect() {} }),
  };
}

async function demo(t, { search = '', hidden = false, fetchResponse = () => new Response('{}') } = {}) {
  const nodes = new Map();
  const get = (id) => {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  };
  const document = { ...element(), hidden, getElementById: get, querySelectorAll: () => [] };
  const window = { ...element(), location: { search } };
  const workers = [];
  class Worker {
    sent = [];
    constructor() { workers.push(this); }
    postMessage(message) { this.sent.push(message); }
    terminate() { this.terminated = true; }
    emit(type, fields = {}) { this.onmessage({ data: { type, ...fields } }); }
    ready(wasmMode = 'off') {
      this.emit('ready', { wasmMode, header: { guest: { os: 'test', version: '1' } } });
    }
  }
  for (const [key, value] of Object.entries({ window, document, Worker, fetch: fetchResponse })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else delete globalThis[key];
    });
  }
  await import(`../browser/main.js?case=${++moduleId}`);
  await tick();
  const api = window.__longmodeDemo;
  function hide(value) {
    document.hidden = value;
    document.fire('visibilitychange');
  }
  return { api, metrics: api.getMetrics(), workers, get, hide, window };
}

test('browser requests acceleration only on exact opt-in and reports the worker result', async (t) => {
  for (const [mode, advertised, expected] of [
    ['', true, 'off'], ['bad', true, 'off'], ['jit', 'true', 'off'],
    ['interp', false, 'off'], ['interp', true, 'interp'], ['jit', true, 'jit'],
  ]) {
    await t.test(`${mode || 'default'} with ${JSON.stringify(advertised)}`, async (t) => {
      const { workers, metrics, get } = await demo(t, {
        search: mode ? `?paged=0&wasm=${mode}` : '',
        fetchResponse: (url) => new Response(url === '/browser/capabilities.json'
          ? JSON.stringify({ wasmEnabled: advertised }) : '{}'),
      });
      const worker = workers[0];
      assert.equal(worker.sent[0].wasmMode, expected);
      const actual = expected === 'jit' ? 'off' : expected;
      worker.ready(actual);
      assert.equal(metrics.wasmMode, actual);
      assert.match(get('status').textContent, new RegExp(`wasm=${actual}`));
    });
  }
});

test('bridge history evicts by count and UTF-8 bytes, including after benchmark clear', async (t) => {
  const { workers, metrics } = await demo(t);
  const send = (message) => workers[0].emit('bridge', { message });
  for (let i = 0; i < 140; i++) send(String(i));
  assert.equal(metrics.bridgeMessages.length, 128);
  assert.equal(metrics.bridgeMessages[0], '12');
  metrics.bridgeMessages.length = 0;
  for (let i = 0; i < 10; i++) send('\u20ac'.repeat(4096));
  send('x'.repeat(4097));
  assert.equal(metrics.bridgeMessages.length, 5);
  metrics.bridgeMessages.length = 0;
  send('ok');
  assert.deepEqual(metrics.bridgeMessages, ['ok']);
});

test('new boots and dispose invalidate pending responses and old callbacks', async (t) => {
  let finish, pending;
  const { api, workers, metrics, get } = await demo(t, {
    fetchResponse: (_, { signal }) => new Promise((resolve) => {
      pending = signal;
      finish = resolve;
    }),
  });
  const load = () => api.loadLocalBuffers(new ArrayBuffer(1), new ArrayBuffer(1));
  await load();
  assert.ok(pending.aborted);
  finish(new Response('{}'));
  await tick();
  assert.equal(workers.length, 1);
  await load();
  assert.ok(workers[0].terminated);
  workers[0].ready();
  workers[0].emit('disposed');
  workers[0].onerror({ message: 'late' });
  assert.equal(metrics.ready, false);
  assert.equal(metrics.errors.length, 0);
  workers[1].ready();
  assert.ok(metrics.ready);
  get('btn-dispose').fire('click');
  assert.ok(workers[1].terminated);
  workers[1].ready();
  assert.equal(metrics.ready, false);
  get('btn-dispose').fire('click');
  get('btn-dispose').fire('click');
  assert.ok(pending.aborted);
  finish(new Response('{}'));
  await tick();
  assert.equal(workers.length, 2);
});

test('hidden boot and reset stay stopped; manual pause survives visibility changes', async (t) => {
  const { workers, get, hide, window } = await demo(t, { hidden: true });
  const worker = workers[0];
  const types = () => worker.sent.map((msg) => msg.type);
  assert.equal(worker.sent[0].autoStart, false);
  worker.ready();
  assert.deepEqual(types(), ['init']);
  hide(false);
  get('screen').fire('keydown', { code: 'KeyA' });
  get('btn-rclick').fire('click');
  get('btn-toggle').fire('click');
  assert.deepEqual(types().slice(1), ['resume', 'keyDown', 'mouseButton', 'releaseAllKeys', 'pause']);
  worker.emit('resumed');
  get('screen').fire('keydown', { code: 'KeyB' });
  hide(true);
  hide(false);
  assert.equal(types().at(-1), 'pause');
  get('btn-toggle').fire('click');
  assert.equal(types().at(-1), 'resume');
  get('btn-reset').fire('click');
  hide(true);
  worker.emit('resetDone');
  assert.equal(types().at(-1), 'reset');
  hide(false);
  hide(true);
  assert.deepEqual(types().slice(-3), ['resume', 'releaseAllKeys', 'pause']);
  hide(false);
  window.fire('pagehide', { persisted: true });
  assert.equal(types().at(-1), 'pause');
  window.fire('pageshow');
  assert.equal(types().at(-1), 'resume');
});

test('reject oversized declared snapshot and disk lengths before buffering', async (t) => {
  for (const label of ['snapshot', 'disk']) {
    await t.test(label, async (t) => {
      const { workers, get } = await demo(t, {
        search: '?disk=full&paged=0',
        fetchResponse: (url) => new Response('x', {
          headers: { 'Content-Length': url.endsWith('.raw.gz') === (label === 'disk') ? '999999999' : '1' },
        }),
      });
      assert.equal(workers.length, 0);
      assert.match(get('error-box').textContent, new RegExp(label + ' exceeds byte limit'));
    });
  }
});

test('cancel manifest stream exceeding limit despite understated length', async (t) => {
  let cancelled = false;
  const { workers, get } = await demo(t, {
    search: '?paged=0',
    fetchResponse: (url) => url.endsWith('manifest.json')
      ? new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(2 * 1024 * 1024));
          controller.enqueue(new Uint8Array(1));
        },
        cancel() { cancelled = true; },
      }), { headers: { 'Content-Length': '1' } })
      : new Response('x'),
  });
  assert.ok(cancelled);
  assert.equal(workers.length, 0);
  assert.match(get('error-box').textContent, /manifest exceeds byte limit/);
});
