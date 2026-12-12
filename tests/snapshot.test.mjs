import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeSnapshot, parseSnapshot, SNAPSHOT_PAGE_SIZE } from '../src/core/snapshot.js';

function makeDummyHeader(ramSize) {
  return {
    ramSize,
    cpu: {
      gpr: { rax: '0', rcx: '0', rdx: '0', rbx: '0', rsp: '0', rbp: '0', rsi: '0', rdi: '0', r8: '0', r9: '0', r10: '0', r11: '0', r12: '0', r13: '0', r14: '0', r15: '0' },
      rip: '0',
      rflags: 0x202,
      segments: { cs: { sel: 0x40 }, ds: { sel: 0x60 }, es: { sel: 0x60 }, fs: { sel: 0x60, base: '0' }, gs: { sel: 0x60, base: '0' }, ss: { sel: 0x60 }, tr: { sel: 0x80, base: '0', limit: 0 } },
      gdt: { base: '0', limit: 0 },
      idt: { base: '0', limit: 0 },
      cr0: 0x80000031,
      cr3: '0',
      cr4: 0xb0,
      efer: 0x500,
    },
  };
}

test('TOSNAP v1 encodes, verifies SHA-256, and restores deduplicated sparse RAM', async () => {
  const pageA = new Uint8Array(SNAPSHOT_PAGE_SIZE).fill(0xaa);
  const pageB = new Uint8Array(SNAPSHOT_PAGE_SIZE).fill(0x55);
  const unique = new Uint8Array(SNAPSHOT_PAGE_SIZE * 2);
  unique.set(pageA, 0);
  unique.set(pageB, SNAPSHOT_PAGE_SIZE);

  // Map page 1 -> A, page 3 -> B, page 5 -> A (dedup!)
  const mappings = new Uint32Array([1, 0, 3, 1, 5, 0]);
  const { bytes } = await encodeSnapshot(makeDummyHeader(8 * SNAPSHOT_PAGE_SIZE), unique, mappings);

  const parsed = await parseSnapshot(bytes, { verifyHash: true });
  const ram = new Uint8Array(8 * SNAPSHOT_PAGE_SIZE);
  parsed.restoreRam(ram);

  assert.equal(ram[0], 0x00);
  assert.equal(ram[1 * SNAPSHOT_PAGE_SIZE], 0xaa);
  assert.equal(ram[2 * SNAPSHOT_PAGE_SIZE], 0x00);
  assert.equal(ram[3 * SNAPSHOT_PAGE_SIZE], 0x55);
  assert.equal(ram[5 * SNAPSHOT_PAGE_SIZE], 0xaa);
});

test('TOSNAP v1 cleanly rejects corrupted payload, bad magic, and wrong version', async () => {
  const unique = new Uint8Array(SNAPSHOT_PAGE_SIZE).fill(0x11);
  const mappings = new Uint32Array([0, 0]);
  const { bytes } = await encodeSnapshot(makeDummyHeader(2 * SNAPSHOT_PAGE_SIZE), unique, mappings);

  // Corrupt one byte in payload
  const corruptPayload = new Uint8Array(bytes);
  corruptPayload[corruptPayload.length - 1] ^= 0xff;
  await assert.rejects(() => parseSnapshot(corruptPayload, { verifyHash: true }), /integrity check failed/i);

  // Corrupt magic
  const badMagic = new Uint8Array(bytes);
  badMagic[0] = 0x00;
  await assert.rejects(() => parseSnapshot(badMagic), /Invalid snapshot magic/i);

  // Unsupported version
  const badVer = new Uint8Array(bytes);
  badVer[4] = 99;
  await assert.rejects(() => parseSnapshot(badVer), /Unsupported snapshot version/i);
});
