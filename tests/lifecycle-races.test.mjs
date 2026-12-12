import test from 'node:test';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TempleMachine } from '../src/core/machine.js';
import { encodeSnapshot } from '../src/core/snapshot.js';
import { buildSyntheticGuestSnapshot } from '../examples/synthetic-guest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workerModuleUrl = pathToFileURL(path.resolve(__dirname, '../src/worker/emulator-worker.js')).href;

async function spawnMockWorker(tag) {
  const events = [];
  const origSelf = globalThis.self;
  const mockSelf = {
    postMessage(msg) {
      events.push(msg);
    },
    onmessage: null,
  };
  globalThis.self = mockSelf;
  await import(`${workerModuleUrl}?raceTest=${encodeURIComponent(tag)}_${Date.now()}_${Math.random()}`);
  const onmessage = mockSelf.onmessage;
  globalThis.self = origSelf;
  return {
    events,
    send(data) {
      // Execute with mockSelf bound as globalThis.self for the synchronous start;
      // note emulator-worker.js uses `self.postMessage` after awaits too, so we keep mockSelf
      // installed via a helper wrapper for single-worker sequential tests.
      globalThis.self = mockSelf;
      return onmessage({ data });
    },
    restoreSelf() {
      globalThis.self = origSelf;
    },
  };
}

async function makeCustomSyntheticRaw({ guestVersion = 'v-test', ripHex = '0000000000020000', ramSize = 2 << 20 } = {}) {
  const page = new Uint8Array(4096);
  page[0] = 0xf4; // HLT
  const { bytes } = await encodeSnapshot({
    guest: { os: 'SyntheticTest', version: guestVersion },
    ramSize,
    cpu: {
      gpr: Object.fromEntries('rax rcx rdx rbx rsp rbp rsi rdi r8 r9 r10 r11 r12 r13 r14 r15'.split(' ').map((k) => [k, '0'])),
      rip: ripHex,
      rflags: 0x202,
      cr0: 0x80050033,
      cr2: '0',
      cr3: '0000000000010000',
      cr4: 0x620,
      efer: 0xd01,
      segments: {
        es: { sel: 0x10 }, cs: { sel: 0x08 }, ss: { sel: 0x10 },
        ds: { sel: 0x10 }, fs: { sel: 0x10, base: '0' }, gs: { sel: 0x10, base: '0' },
        tr: { sel: 0x18, base: '0', limit: 0x67 },
      },
      gdt: { base: '0', limit: 0x3f },
      idt: { base: '0', limit: 0xfff },
    },
  }, page, new Uint32Array([0x20, 0]));
  return bytes;
}

test('TempleMachine async init and restoreFromLoadedSnapshot stay disposed and respect newer lifecycle generation', async () => {
  const { snapshotGz } = await buildSyntheticGuestSnapshot();
  const rawFast = await makeCustomSyntheticRaw({ guestVersion: 'fast-raw-winner', ramSize: 1 << 20 });

  // 1. init() disposed before async parseSnapshot resolves must NOT recreate RAM/CPU/snapshot or emit callbacks
  const speakerEvents = [];
  let diskDisposed = false;
  const fakeDisk = {
    readSector: () => true,
    writeSector: () => true,
    cancelPending: () => {},
    dispose: () => { diskDisposed = true; },
  };
  const vm1 = new TempleMachine({
    deterministic: true,
    onSpeakerChange: (st) => speakerEvents.push(st),
  });
  const initP1 = vm1.init(snapshotGz, fakeDisk);
  vm1.dispose();
  const res1 = await initP1;
  assert.equal(res1, null);
  assert.equal(vm1.mem, null);
  assert.equal(vm1.cpu, null);
  assert.equal(vm1._retainedSnapshotBytes, null);
  assert.equal(diskDisposed, true);
  assert.deepEqual(speakerEvents, []);

  // 2. Reordered init1 (gzipped, slower) superseded by init2 (uncompressed raw, faster): init2 MUST win!
  const vm2 = new TempleMachine({ deterministic: true });
  const slowInit = vm2.init(snapshotGz, null);
  const fastInit = vm2.init(rawFast, null);
  const [slowRes, fastRes] = await Promise.all([slowInit, fastInit]);
  assert.equal(slowRes, null, 'superseded init1 must abort cleanly');
  assert.ok(fastRes && fastRes.header.guest.version === 'fast-raw-winner');
  assert.equal(vm2.mem.ramSize, 1 << 20, 'newer init2 RAM size must win');
  assert.equal(vm2._snapshotHeader.guest.version, 'fast-raw-winner');

  // 3. Async restoreFromLoadedSnapshot() disposed mid-flight must NOT resurrect RAM/CPU
  const vm3 = new TempleMachine({ deterministic: true });
  await vm3.init(snapshotGz, null);
  const resetP = vm3.restoreFromLoadedSnapshot();
  vm3.dispose();
  const applied = await resetP;
  assert.equal(applied, false);
  assert.equal(vm3.mem, null);
  assert.equal(vm3.cpu, null);

  // 4. Async restoreFromLoadedSnapshot() superseded by newer init2 must NOT clobber init2
  const vm4 = new TempleMachine({ deterministic: true });
  await vm4.init(snapshotGz, null);
  const staleReset = vm4.restoreFromLoadedSnapshot();
  const newerInit = vm4.init(rawFast, null);
  const [resetApplied, newerInfo] = await Promise.all([staleReset, newerInit]);
  assert.equal(resetApplied, false);
  assert.equal(newerInfo.header.guest.version, 'fast-raw-winner');
  assert.equal(vm4.mem.ramSize, 1 << 20);
  vm2.dispose();
  vm4.dispose();
});

test('emulator-worker emits zero late events after dispose, ignores stale init/reset errors, and lets newer init win', async () => {
  const { snapshotGz } = await buildSyntheticGuestSnapshot();
  const rawFast = await makeCustomSyntheticRaw({ guestVersion: 'worker-winner', ramSize: 1 << 20 });

  // Corrupt gzipped snapshot (valid gzip header -> enters async DecompressionStream, then rejects asynchronously!)
  const corruptGz = new Uint8Array(snapshotGz);
  corruptGz[corruptGz.length - 1] ^= 0xff;
  corruptGz[corruptGz.length - 2] ^= 0xff;

  // 1. init -> dispose before parse completes: strictly ['disposed']
  {
    const w = await spawnMockWorker('init-dispose');
    try {
      const pInit = w.send({ type: 'init', autoStart: false, snapshot: snapshotGz });
      await w.send({ type: 'dispose' });
      await pInit;
      assert.deepEqual(w.events.map((e) => e.type), ['disposed']);
    } finally {
      w.restoreSelf();
    }
  }

  // 2. Failing async init -> dispose before rejection: strictly ['disposed'], ZERO late 'error'
  {
    const w = await spawnMockWorker('corrupt-init-dispose');
    try {
      const pInit = w.send({ type: 'init', autoStart: false, snapshot: corruptGz });
      await w.send({ type: 'dispose' });
      await pInit;
      assert.deepEqual(w.events.map((e) => e.type), ['disposed']);
    } finally {
      w.restoreSelf();
    }
  }

  // 3. Reordered failing init1 + succeeding init2: init2 wins, ZERO 'error' from stale init1
  {
    const w = await spawnMockWorker('reordered-error-init');
    try {
      const pBad = w.send({ type: 'init', autoStart: false, snapshot: corruptGz });
      const pGood = w.send({ type: 'init', autoStart: false, snapshot: rawFast });
      await Promise.all([pBad, pGood]);
      const types = w.events.map((e) => e.type);
      assert.equal(types.includes('error'), false, `stale init1 error leaked: ${JSON.stringify(types)}`);
      const readyEvents = w.events.filter((e) => e.type === 'ready');
      assert.equal(readyEvents.length, 1);
      assert.equal(readyEvents[0].header.guest.version, 'worker-winner');
      await w.send({ type: 'dispose' });
    } finally {
      w.restoreSelf();
    }
  }

  // 4. Stale async reset error (reset sent right before dispose/newer init) emits ZERO late 'error'
  {
    const w = await spawnMockWorker('stale-reset-error');
    try {
      await w.send({ type: 'init', autoStart: false, snapshot: snapshotGz });
      w.events.length = 0;
      // Trigger async reset, then immediately dispose before parse completes
      const pReset = w.send({ type: 'reset' });
      await w.send({ type: 'dispose' });
      await pReset;
      assert.deepEqual(w.events.map((e) => e.type), ['disposed']);
    } finally {
      w.restoreSelf();
    }
  }

  // 5. Reordered reset1 (corrupted/slow) vs newer init2: init2 wins cleanly with zero stale reset error
  {
    const w = await spawnMockWorker('stale-reset-vs-init');
    try {
      // Start an init with a valid snapshot, wait for ready, then start reset and immediately supersede with init2
      await w.send({ type: 'init', autoStart: false, snapshot: snapshotGz });
      w.events.length = 0;
      const pReset = w.send({ type: 'reset' });
      const pInit2 = w.send({ type: 'init', autoStart: false, snapshot: rawFast });
      await Promise.all([pReset, pInit2]);
      const types = w.events.map((e) => e.type);
      assert.equal(types.includes('resetDone'), false, `stale resetDone leaked: ${JSON.stringify(types)}`);
      assert.equal(types.includes('error'), false, `stale error leaked: ${JSON.stringify(types)}`);
      const readyEvents = w.events.filter((e) => e.type === 'ready');
      assert.equal(readyEvents.length, 1);
      assert.equal(readyEvents[0].header.guest.version, 'worker-winner');
      await w.send({ type: 'dispose' });
    } finally {
      w.restoreSelf();
    }
  }

  // 6. Stale async reset REJECTION (deferred decompression error) after dispose & after newer init2:
  //    MUST NOT emit a late 'error' message!
  {
    const OrigDS = globalThis.DecompressionStream;
    let triggerFail = null;
    class FailingDeferredDS {
      constructor() {
        let rejectRead;
        const readPromise = new Promise((_, rej) => { rejectRead = rej; });
        triggerFail = () => rejectRead(new Error('Simulated async reset decompression failure'));
        this.writable = {
          getWriter: () => ({
            write: () => Promise.resolve(),
            close: () => Promise.resolve(),
            abort: () => Promise.resolve(),
          }),
        };
        this.readable = {
          getReader: () => ({
            read: () => readPromise,
            cancel: () => Promise.resolve(),
            releaseLock: () => {},
          }),
        };
      }
    }

    const w = await spawnMockWorker('stale-async-reset-reject');
    try {
      await w.send({ type: 'init', autoStart: false, snapshot: snapshotGz });
      w.events.length = 0;

      // Intercept decompression ONLY for the stale reset
      globalThis.DecompressionStream = FailingDeferredDS;
      const pResetReject = w.send({ type: 'reset' });
      globalThis.DecompressionStream = OrigDS;

      // Supersede with a valid newer init2 BEFORE the stale reset rejects!
      const pInit2 = w.send({ type: 'init', autoStart: false, snapshot: rawFast });
      await pInit2;
      // Now fire the stale async reset rejection
      triggerFail();
      await pResetReject;

      const types = w.events.map((e) => e.type);
      assert.equal(types.includes('error'), false, `stale async reset rejection leaked error: ${JSON.stringify(types)}`);
      assert.equal(types.includes('resetDone'), false);
      assert.equal(w.events.filter((e) => e.type === 'ready').length, 1);

      // Now test stale async reset rejection raced against dispose()!
      await w.send({ type: 'init', autoStart: false, snapshot: snapshotGz });
      w.events.length = 0;
      globalThis.DecompressionStream = FailingDeferredDS;
      const pResetDisposeReject = w.send({ type: 'reset' });
      globalThis.DecompressionStream = OrigDS;
      await w.send({ type: 'dispose' });
      triggerFail();
      await pResetDisposeReject;
      assert.deepEqual(w.events.map((e) => e.type), ['disposed']);
    } finally {
      globalThis.DecompressionStream = OrigDS;
      w.restoreSelf();
    }
  }

  // 7. Guest-triggered PS/2 0xFE onSystemReset raced against dispose (both success & async error):
  //    must emit zero late events after dispose!
  {
    const { bytes: resetGuest } = await (async () => {
      // Tiny guest: out 0x64, 0xfe (triggers PS/2 system reset!); hlt
      const pml4 = new Uint8Array(4096); new DataView(pml4.buffer).setUint32(0, 0x11003, true);
      const pdpt = new Uint8Array(4096); new DataView(pdpt.buffer).setUint32(0, 0x12003, true);
      const pd   = new Uint8Array(4096); new DataView(pd.buffer).setUint32(0, 0x13003, true);
      const pt   = new Uint8Array(4096);
      const pv   = new DataView(pt.buffer);
      for (let p = 0; p < 512; p++) pv.setUint32(p * 8, (p << 12) | 3, true);
      const code = new Uint8Array(4096);
      code.set([0xb0, 0xfe, 0xe6, 0x64, 0xf4], 0); // mov al, 0xfe; out 0x64, al; hlt
      const pages = new Uint8Array(5 * 4096);
      pages.set(pml4, 0); pages.set(pdpt, 4096); pages.set(pd, 8192); pages.set(pt, 12288); pages.set(code, 16384);
      const res = await encodeSnapshot({
        guest: { os: 'SysResetRace', version: '1' },
        ramSize: 2 << 20,
        cpu: {
          gpr: Object.fromEntries('rax rcx rdx rbx rsp rbp rsi rdi r8 r9 r10 r11 r12 r13 r14 r15'.split(' ').map((k) => [k, '0'])),
          rip: '0000000000020000', rflags: 0x002,
          cr0: 0x80050033, cr2: '0', cr3: '0000000000010000', cr4: 0x620, efer: 0xd01,
          segments: {
            es: { sel: 0x10 }, cs: { sel: 0x08 }, ss: { sel: 0x10 },
            ds: { sel: 0x10 }, fs: { sel: 0x10, base: '0' }, gs: { sel: 0x10, base: '0' },
            tr: { sel: 0x18, base: '0', limit: 0x67 },
          },
          gdt: { base: '0', limit: 0x3f }, idt: { base: '0', limit: 0xfff },
        },
      }, pages, new Uint32Array([0x10, 0, 0x11, 1, 0x12, 2, 0x13, 3, 0x20, 4]));
      return res;
    })();

    const { gzipSync } = await import('node:zlib');
    const resetGuestGz = new Uint8Array(gzipSync(resetGuest));
    const OrigDS = globalThis.DecompressionStream;
    let rejectSysReset = null;
    class DeferredSysResetDS {
      constructor() {
        const p = new Promise((_, rej) => { rejectSysReset = rej; });
        this.writable = { getWriter: () => ({ write: () => Promise.resolve(), close: () => Promise.resolve(), abort: () => Promise.resolve() }) };
        this.readable = { getReader: () => ({ read: () => p, cancel: () => Promise.resolve(), releaseLock: () => {} }) };
      }
    }
    const w = await spawnMockWorker('sysreset-dispose-reject');
    try {
      await w.send({ type: 'init', autoStart: false, snapshot: resetGuestGz });
      w.events.length = 0;
      // Arm deferred failure for the async restore triggered by guest `out 0x64, 0xfe`, then resume 1 tick
      globalThis.DecompressionStream = DeferredSysResetDS;
      await w.send({ type: 'resume' });
      const deadline = Date.now() + 1000;
      while (!rejectSysReset && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
      globalThis.DecompressionStream = OrigDS;
      assert.ok(rejectSysReset, 'guest out 0x64, 0xfe must trigger async onSystemReset');
      w.events.length = 0;
      await w.send({ type: 'dispose' });
      rejectSysReset(new Error('Simulated stale onSystemReset error'));
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(w.events.map((e) => e.type), ['disposed']);
    } finally {
      globalThis.DecompressionStream = OrigDS;
      w.restoreSelf();
    }
  }
});
