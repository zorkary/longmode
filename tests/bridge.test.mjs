import test from 'node:test';
import assert from 'node:assert/strict';
import { HostBridge } from '../src/core/devices/bridge.js';

test('0xE9 bridge round-trips newline-delimited messages and returns 0x00 when empty', () => {
  const received = [];
  const bridge = new HostBridge({
    maxLineBytes: 32,
    maxRxBytes: 64,
    onMessage: (m) => received.push(m),
  });

  // Empty queue returns 0x00
  assert.equal(bridge.read8(), 0x00);

  // Host -> guest
  const res = bridge.pushBridgeData('MODE=DEMO;SEQ=42\n');
  assert.equal(res.accepted, 17);
  assert.equal(res.dropped, 0);

  let readBack = '';
  for (let b = bridge.read8(); b !== 0; b = bridge.read8()) {
    readBack += String.fromCharCode(b);
  }
  assert.equal(readBack, 'MODE=DEMO;SEQ=42\n');
  assert.equal(bridge.read8(), 0x00);

  // Guest -> host (CRLF normalized, newline emits message)
  for (const ch of 'HELLO_HOST\r\nSECOND\n') {
    bridge.write8(ch.charCodeAt(0));
  }
  assert.deepEqual(received, ['HELLO_HOST', 'SECOND']);
});

test('0xE9 bridge enforces bounded TX line length and bounded RX queue cleanly', () => {
  const received = [];
  const bridge = new HostBridge({
    maxLineBytes: 8,
    maxRxBytes: 10,
    onMessage: (m) => received.push(m),
  });

  // Overflow TX line (> 8 bytes) is safely discarded until newline, then next valid line succeeds
  for (const ch of '1234567890overflow\nOK\n') {
    bridge.write8(ch.charCodeAt(0));
  }
  assert.equal(bridge.txOverflowCount, 1);
  assert.deepEqual(received, ['OK']);

  // Overflow RX queue (> 10 bytes) bounds cleanly without throwing
  const r = bridge.pushBridgeData('0123456789ABCDEF');
  assert.equal(r.accepted, 10);
  assert.equal(r.dropped, 6);
  assert.equal(bridge.rxPending, 10);

  // Reset clears both queues
  bridge.reset();
  assert.equal(bridge.rxPending, 0);
  assert.equal(bridge.read8(), 0x00);
});
