import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSyntheticGuestSnapshot } from '../examples/synthetic-guest.mjs';
import { TempleMachine } from '../src/core/machine.js';

test('synthetic v1 guest draws a VGA diagnostic and halts after one PS/2 key', async t => {
  const { snapshotGz, coldData } = await buildSyntheticGuestSnapshot({ displayTest: true });
  assert.equal(coldData.size, 0);
  const messages = [];
  const vm = new TempleMachine({ deterministic: true, onBridgeMessage: m => messages.push(m) });
  t.after(() => vm.dispose());
  const { header } = await vm.init(snapshotGz, null, { verifyHash: true });
  assert.equal(header.formatVersion, 1);
  assert.equal(vm.renderFrame(true).rgba[0], 0);

  assert.equal(vm.run({ maxInstructions: 100000 }).halted, false);
  assert.deepEqual(messages, []);
  const { rgba } = vm.renderFrame(true);
  assert.equal(rgba.length, 640 * 480 * 4);
  const rgb = (x, y) => {
    const i = (y * 640 + x) * 4;
    return (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
  };
  const bars = Array.from({ length: 16 }, (_, i) => rgb(i * 40 + 20, 100));
  assert.equal(new Set(bars).size, 16);
  assert.deepEqual([80, 240, 400, 560].map(x => rgb(x, 300)), [0, 0x555555, 0xaaaaaa, 0xffffff]);
  assert.deepEqual([rgb(320, 344), rgb(321, 344), rgb(320, 345)], [0xffffff, 0, 0]);
  assert.equal(rgb(0, 0), 0xffffff);
  assert.equal(rgb(639, 479), 0xffffff);

  vm.keyDown('KeyB');
  vm.keyUp('KeyB');
  assert.equal(vm.run({ maxInstructions: 1000 }).halted, true);
  assert.deepEqual(messages, ['KEY:30']);
});
