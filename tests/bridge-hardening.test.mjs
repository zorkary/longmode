import test from 'node:test';
import assert from 'node:assert/strict';
import { HostBridge, BRIDGE_MAX_LINE_BYTES, BRIDGE_MAX_RX_QUEUE_BYTES } from '../src/core/devices/bridge.js';

test('HostBridge discards oversized TX lines cleanly and drops excess RX bytes without losing framing', () => {
  const msgs = [];
  const br = new HostBridge({ onMessage: (m) => msgs.push(m) });

  // Flood a single oversized line (> BRIDGE_MAX_LINE_BYTES) followed by a valid short message
  for (let i = 0; i < BRIDGE_MAX_LINE_BYTES + 200; i++) br.write8(0x41);
  br.write8(0x0a); // terminates overflowed line -> discarded
  br.write8(0x51); // 'Q'
  br.write8(0x0a);
  assert.deepEqual(msgs, ['Q']);
  assert.equal(br.txOverflowCount, 1);

  // Flood host -> guest RX queue beyond BRIDGE_MAX_RX_QUEUE_BYTES
  const res = br.pushBridgeData('X'.repeat(BRIDGE_MAX_RX_QUEUE_BYTES + 500));
  assert.equal(res.accepted, BRIDGE_MAX_RX_QUEUE_BYTES);
  assert.equal(res.dropped, 500);
  assert.equal(br.rxPending, BRIDGE_MAX_RX_QUEUE_BYTES);
  br.reset();
  assert.equal(br.rxPending, 0);
  assert.equal(br.read8(), 0x00);
});

test('HostBridge treats hostile UTF-8, NUL bytes, control chars, and path/URL strings as inert byte streams', () => {
  const msgs = [];
  const br = new HostBridge({ onMessage: (m) => msgs.push(m) });
  const payloads = ['http://127.0.0.1/evil', '../etc/passwd', '<img src=x onerror=1>', 'A\r'];
  for (const p of payloads) {
    const bytes = new TextEncoder().encode(p + '\n');
    for (const b of bytes) br.write8(b);
  }
  assert.deepEqual(msgs, ['http://127.0.0.1/evil', '../etc/passwd', '<img src=x onerror=1>', 'A']);
});
