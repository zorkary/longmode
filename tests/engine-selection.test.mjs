import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { TempleMachine } from '../src/core/machine.js';
import { buildSyntheticGuestSnapshot } from '../examples/synthetic-guest.mjs';

async function demo(mode) {
  const { snapshotGz } = await buildSyntheticGuestSnapshot();
  const messages = [];
  const vm = new TempleMachine({ wasmMode: mode, onBridgeMessage: m => messages.push(m) });
  try {
    await vm.init(snapshotGz);
    assert.equal(vm.cpu.wasmMode, vm.wasmMode);
    assert.equal(Boolean(vm.mem.wasmMemory), vm.wasmMode !== 'off');
    vm.pushBridgeData('hello\n');
    vm.keyDown('KeyA');
    vm.keyUp('KeyA');
    vm.run({ maxInstructions: 50_000, maxVirtualNs: 10e6 });
    assert.deepEqual(messages, ['ECHO:hello:M', 'KEY:1e']);
    const digest = createHash('sha256').update(vm.mem.ram).update(vm.renderFrame(true).rgba).digest('hex');
    return { mode: vm.wasmMode, digest };
  } finally {
    vm.dispose();
  }
}

test('standard and unrecognised modes never touch WebAssembly', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'WebAssembly');
  try {
    Object.defineProperty(globalThis, 'WebAssembly', {
      configurable: true,
      get() { throw Error('unexpected reference to WebAssembly'); },
    });
    for (const mode of [undefined, 'off', 'unknown']) assert.equal((await demo(mode)).mode, 'off');
  } finally {
    Object.defineProperty(globalThis, 'WebAssembly', descriptor);
  }
});

test('explicit acceleration preserves synthetic guest output and RAM', async () => {
  const reference = await demo('off');
  for (const mode of ['interp', 'jit']) {
    assert.deepEqual(await demo(mode), { ...reference, mode });
  }
});

test('acceleration denied by runtime falls back before executing a single guest instruction', async () => {
  const api = globalThis.WebAssembly;
  try {
    globalThis.WebAssembly = undefined;
    assert.equal((await demo('jit')).mode, 'off');
    const blocked = Object.create(api);
    blocked.Module = class { constructor() { throw new api.CompileError('compilation unavailable'); } };
    globalThis.WebAssembly = blocked;
    assert.equal((await demo('interp')).mode, 'off');
    assert.equal((await demo('jit')).mode, 'off');
  } finally {
    globalThis.WebAssembly = api;
  }
});
