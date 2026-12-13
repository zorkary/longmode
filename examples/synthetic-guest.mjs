/**
 * Standalone, asset-free x86-64 long-mode example for longmode.
 *
 * Requires NO TempleOS ISO, disk image, or external harness.
 * Assembles a tiny 64-bit long-mode guest in RAM with 4-level IA-32e paging
 * that:
 *   1. Draws a 640x1 visible bar into VGA Mode 12h planar video RAM (0xA0000).
 *   2. Reads a random host challenge from port 0xE9, computes a checksum,
 *      and sends "ECHO:<challenge>:<chk>\n" back to the host via OutU8(0xE9).
 *   3. Polls the 8042 PS/2 keyboard controller (ports 0x64/0x60), reads a
 *      real Scancode Set 1 make code, emits "KEY:<hex>\n" on port 0xE9, and halts.
 *
 * Exercises both TOSNAP v1 (full sparse) and TOSNAP v2 (demand-paged cold RAM).
 * With displayTest: true, a v1 monitor pattern replaces steps 1 and 2.
 */

import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { TempleMachine } from '../src/core/machine.js';
import { encodeSnapshot, SNAPSHOT_PAGE_SIZE } from '../src/core/snapshot.js';
import { GROUP_BYTES } from '../src/core/snapshot-pages.js';

const RAM_SIZE = 4 * 1024 * 1024; // 4 MiB synthetic guest RAM
const CODE_ADDR = 0x10000;
const DATA_ADDR = 0x20000; // Separate 128 KiB group (group 1) to exercise TOSNAP v2 cold demand paging
const STACK_TOP = 0x18000;

function writeU64(ram, addr, val) {
  const dv = new DataView(ram.buffer, ram.byteOffset + addr, 8);
  dv.setBigUint64(0, val, true);
}

/**
 * Hand-assembled clean-room x86-64 long-mode machine code (at RIP = 0x10000):
 *   - Writes 80 bytes of 0xFF into VGA plane 0 at 0xA0000 (640 visible blue pixels on row 0)
 *   - Copies prefix from cold page at DATA_ADDR ("ECHO:") to port 0xE9
 *   - Loops reading bytes from port 0xE9 until 0x00 or 0x0A, echoing each byte and summing
 *   - Emits ':' + ('A' + sum % 26) + '\n' to port 0xE9
 *   - Polls port 0x64 bit 0 until PS/2 scancode ready, reads port 0x60
 *   - Emits "KEY:" + 2 hex digits + '\n' to port 0xE9, then executes CLI + HLT
 */
function assembleSyntheticGuest(displayTest) {
  const b = [];
  const emit = (...xs) => b.push(...xs);
  const u32 = (v) => emit(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);

  // Select Sequencer Map Mask register, leaving DX at its data port.
  emit(0x66, 0xba, 0xc4, 0x03);
  emit(0xb0, 0x02, 0xee);
  emit(0x66, 0xff, 0xc2);

  if (displayTest) emitDisplayTest(b, emit, u32);
  else emitEchoExample(b, emit, u32);
  emitKeyboard(b, emit, u32);
  return new Uint8Array(b);
}

function emitDisplayTest(b, emit, u32) {
  // Mode 12h starts blank. Select planes by color, then fill a rectangle
  // in the guest. X and width are in 8-pixel cells; Y and height are lines.
  function rect(x, y, width, height, color, bits = 0xff, rowXor = 0) {
    emit(0xb0, color, 0xee); // mov al, color; out dx, al
    emit(0xbf); u32(0xa0000 + y * 80 + x);
    emit(0xbb); u32(height);
    emit(0xb0, bits);
    const row = b.length;
    emit(0xb9); u32(width);
    emit(0xf3, 0xaa); // rep stosb
    emit(0x83, 0xc7, 80 - width); // add edi, stride - width
    if (rowXor) emit(0x34, rowXor); // xor al, rowXor
    emit(0xff, 0xcb, 0x75, (row - (b.length + 4)) & 0xff); // dec ebx; jnz row
  }

  // Sweep through bright and dark hues, swapping intensities below each bar.
  const bars = [15, 14, 10, 11, 9, 13, 12, 7, 8, 4, 5, 1, 3, 2, 6, 0];
  bars.forEach((color, i) => {
    rect(i * 5, 32, 5, 168, color);
    rect(i * 5, 200, 5, 16, color ^ 8);
  });

  // Center reticle and 40-pixel registration ticks.
  rect(0, 239, 80, 2, 8);
  for (let x = 5; x < 80; x += 5) {
    const half = x === 40 ? 20 : x % 10 === 0 ? 10 : 5;
    rect(x - 1, 240 - half, 1, half * 2, 11, 0x01);
    rect(x, 240 - half, 1, half * 2, 11, 0x80);
  }
  rect(38, 239, 4, 2, 15);

  // Neutral steps, then mirrored line pairs converging on a 1px checker.
  [0, 8, 7, 15].forEach((color, i) => rect(i * 20, 264, 20, 72, color));
  [0xf0, 0xcc, 0xaa, 0xff, 0xff, 0xaa, 0xcc, 0xf0].forEach((bits, i) => {
    rect(i * 10, 344, 10, 64, 15, bits, i === 3 || i === 4 ? 0xff : 0);
  });
  rect(35, 344, 10, 64, 15, 0xaa, 0xff);
  [1, 3, 2, 6, 4, 5, 13, 12, 14, 10, 11, 9].forEach((color, i) => {
    rect(4 + i * 6, 416, 6, 32, color);
  });

  // Single-pixel overscan lines, corner marks and top/bottom rulers.
  for (const y of [0, 479]) rect(0, y, 80, 1, 15);
  for (const y of [12, 460]) rect(1, y, 78, 8, 7, 0x81);
  for (const y of [1, 448]) {
    rect(0, y, 1, 31, 15, 0x80);
    rect(79, y, 1, 31, 15, 0x01);
  }
}

function emitEchoExample(b, emit, u32) {
  // 1. Enable plane 0 only.
  emit(0xb0, 0x01, 0xee);

  // Draw 80 bytes (640 pixels on scanline 0) into 0xA0000:
  // mov edi, 0xA0000; mov ecx, 80; mov al, 0xFF; rep stosb
  emit(0xbf); u32(0x000a0000);
  emit(0xb9); u32(80);
  emit(0xb0, 0xff);
  emit(0xf3, 0xaa);

  // 2. Emit "ECHO:" from DATA_ADDR (touches group 1 / page 32 to prove cold page loading in v2)
  // mov esi, DATA_ADDR; mov ecx, 5
  emit(0xbe); u32(DATA_ADDR);
  emit(0xb9); u32(5);
  const L_prefix = b.length;
  // lodsb; out 0xE9, al; dec ecx; jnz L_prefix
  emit(0xac, 0xe6, 0xe9, 0xff, 0xc9, 0x75, (L_prefix - (b.length + 7)) & 0xff);

  // 3. Wait for first byte on port 0xE9 (supports interactive browser pushBridgeData),
  //    then echo until 0x00 or 0x0A while summing bytes in EBX.
  // xor ebx, ebx
  emit(0x31, 0xdb);
  const L_wait_e9 = b.length;
  // in al, 0xE9; test al, al; jz L_wait_e9
  emit(0xe4, 0xe9, 0x84, 0xc0, 0x74, (L_wait_e9 - (b.length + 6)) & 0xff);
  const L_chal_proc = b.length;
  // cmp al, 10; je L_chal_done
  emit(0x3c, 0x0a);
  const J_done2 = b.length; emit(0x74, 0x00);
  // out 0xE9, al; movzx eax, al; add ebx, eax
  emit(0xe6, 0xe9);
  emit(0x0f, 0xb6, 0xc0);
  emit(0x01, 0xc3);
  // in al, 0xE9; test al, al; jnz L_chal_proc
  emit(0xe4, 0xe9, 0x84, 0xc0, 0x75, (L_chal_proc - (b.length + 6)) & 0xff);

  const L_chal_done = b.length;
  b[J_done2 + 1] = (L_chal_done - (J_done2 + 2)) & 0xff;

  // Emit ':' + ('A' + (ebx % 26)) + '\n'
  // mov al, ':'; out 0xE9, al
  emit(0xb0, 0x3a, 0xe6, 0xe9);
  // mov eax, ebx; xor edx, edx; mov ecx, 26; div ecx; mov al, dl; add al, 'A'; out 0xE9, al
  emit(0x89, 0xd8, 0x31, 0xd2, 0xb9); u32(26);
  emit(0xf7, 0xf1, 0x88, 0xd0, 0x04, 0x41, 0xe6, 0xe9);
  // mov al, 10; out 0xE9, al
  emit(0xb0, 0x0a, 0xe6, 0xe9);
}

function emitKeyboard(b, emit, u32) {
  // Wait for a PS/2 scancode byte (port 0x64 bit 0 == 1) and read port 0x60
  const L_ps2 = b.length;
  emit(0xe4, 0x64, 0xa8, 0x01, 0x74, (L_ps2 - (b.length + 6)) & 0xff);
  // in al, 0x60; mov bl, al
  emit(0xe4, 0x60, 0x88, 0xc3);

  // Emit "KEY:" from DATA_ADDR + 8
  emit(0xbe); u32(DATA_ADDR + 8);
  emit(0xb9); u32(4);
  const L_kpre = b.length;
  emit(0xac, 0xe6, 0xe9, 0xff, 0xc9, 0x75, (L_kpre - (b.length + 7)) & 0xff);

  // High nibble of BL -> hex char via lookup table at DATA_ADDR + 16
  // movzx eax, bl; shr eax, 4; mov al, [rax + DATA_ADDR + 16]; out 0xE9, al
  emit(0x0f, 0xb6, 0xc3, 0xc1, 0xe8, 0x04);
  emit(0x8a, 0x80); u32(DATA_ADDR + 16);
  emit(0xe6, 0xe9);
  // Low nibble of BL
  // movzx eax, bl; and eax, 0x0F; mov al, [rax + DATA_ADDR + 16]; out 0xE9, al
  emit(0x0f, 0xb6, 0xc3, 0x83, 0xe0, 0x0f);
  emit(0x8a, 0x80); u32(DATA_ADDR + 16);
  emit(0xe6, 0xe9);
  // Newline + CLI + HLT
  emit(0xb0, 0x0a, 0xe6, 0xe9, 0xfa, 0xf4);
}

function buildBaseHeader() {
  const zero16 = '0000000000000000';
  const seg = (sel, flags) => ({ sel, base: zero16, limit: 0xffffffff, flags });
  return {
    createdAt: '2026-01-01T00:00:00.000Z',
    guest: { os: 'SyntheticLongMode', version: 'Example 1.0' },
    ramSize: RAM_SIZE,
    cpu: {
      gpr: {
        rax: zero16, rcx: zero16, rdx: zero16, rbx: zero16,
        rsp: STACK_TOP.toString(16).padStart(16, '0'), rbp: zero16, rsi: zero16, rdi: zero16,
        r8: zero16, r9: zero16, r10: zero16, r11: zero16, r12: zero16, r13: zero16, r14: zero16, r15: zero16,
      },
      rip: CODE_ADDR.toString(16).padStart(16, '0'),
      rflags: 0x00000002,
      cpl: 0,
      halted: false,
      cr0: 0x80000031,
      cr2: zero16,
      cr3: '0000000000001000',
      cr4: 0x000000b0,
      efer: 0x00000500,
      tsc: '1000000',
      gdt: { base: zero16, limit: 0 },
      idt: { base: zero16, limit: 0 },
      segments: {
        es: seg(0x10, 0xc093), cs: seg(0x08, 0xa09b), ss: seg(0x10, 0xc093),
        ds: seg(0x10, 0xc093), fs: seg(0x10, 0xc093), gs: seg(0x10, 0xc093),
        tr: { sel: 0, base: zero16, limit: 0 },
      },
      msrs: { fsBase: zero16, gsBase: zero16, kernelGsBase: zero16 },
      x87: { fcw: 0x037f, fsw: 0, ftw: 0xffff, fop: 0, mxcsr: 0x1f80, st: Array(8).fill(0) },
    },
    devices: {
      pic: { master: { imr: 0xff, irr: 0, isr: 0, irqBase: 0x20 }, slave: { imr: 0xff, irr: 0, isr: 0, irqBase: 0x28 } },
      pit: { ch0Reload: 1193, ch0Mode: 2, ch2Reload: 0, ch2Mode: 3, port61: 0 },
      ps2: { configByte: 0x45, mouseEnabled: false },
      rtc: { baseEpochMs: Date.UTC(2026, 0, 1, 0, 0, 0) },
      vga: { mode: '12h-640x480x16' },
    },
  };
}

function buildSyntheticRam(displayTest) {
  const ram = new Uint8Array(RAM_SIZE);
  // 4-level identity page tables using 2 MiB pages covering 0..4 MiB
  writeU64(ram, 0x1000, 0x2003n);
  writeU64(ram, 0x2000, 0x3003n);
  writeU64(ram, 0x3000, 0x00000083n);
  writeU64(ram, 0x3008, 0x00200083n);

  ram.set(assembleSyntheticGuest(displayTest), CODE_ADDR);
  const enc = new TextEncoder();
  ram.set(enc.encode('ECHO:'), DATA_ADDR);
  ram.set(enc.encode('KEY:'), DATA_ADDR + 8);
  ram.set(enc.encode('0123456789abcdef'), DATA_ADDR + 16);
  return ram;
}

export async function buildSyntheticGuestSnapshot({ pagedV2 = false, displayTest = false } = {}) {
  // The standalone monitor diagnostic always uses a self-contained v1 snapshot.
  if (displayTest) pagedV2 = false;
  const ram = buildSyntheticRam(displayTest);
  const header = buildBaseHeader();
  const zeros = new Uint8Array(SNAPSHOT_PAGE_SIZE);
  const pages = [];
  const mappings = [];
  const coldGroups = [];
  const coldData = new Map();

  for (let p = 0; p < RAM_SIZE / SNAPSHOT_PAGE_SIZE; p++) {
    const slice = ram.subarray(p * SNAPSHOT_PAGE_SIZE, (p + 1) * SNAPSHOT_PAGE_SIZE);
    let nonZero = false;
    for (let i = 0; i < slice.length; i++) if (slice[i] !== 0) { nonZero = true; break; }
    if (!nonZero) continue;
    if (pagedV2 && p >= 32) {
      // Place DATA_ADDR page in cold group 1
      const gIdx = Math.floor(p / 32);
      const bit = p % 32;
      let block = coldData.get(gIdx);
      if (!block) { block = new Uint8Array(GROUP_BYTES); coldData.set(gIdx, block); }
      block.set(slice, bit * SNAPSHOT_PAGE_SIZE);
      let entry = coldGroups.find(g => g.index === gIdx);
      if (!entry) { entry = { index: gIdx, mask: 0, hash: '' }; coldGroups.push(entry); }
      entry.mask = (entry.mask | (1 << bit)) >>> 0;
    } else {
      mappings.push(p, pages.length);
      pages.push(slice);
    }
  }
  void zeros;

  for (const g of coldGroups) {
    g.hash = crypto.createHash('sha256').update(coldData.get(g.index)).digest('hex');
  }

  const uniqueBytes = new Uint8Array(pages.length * SNAPSHOT_PAGE_SIZE);
  pages.forEach((s, i) => uniqueBytes.set(s, i * SNAPSHOT_PAGE_SIZE));
  const hdr = pagedV2 ? { ...header, coldGroups } : header;
  const { bytes } = await encodeSnapshot(hdr, uniqueBytes, new Uint32Array(mappings));
  return { snapshotGz: new Uint8Array(gzipSync(bytes, { level: 9 })), coldData };
}

async function runExample() {
  const challenge = crypto.randomBytes(4).toString('hex');
  const expectedSum = [...challenge].reduce((s, ch) => s + ch.charCodeAt(0), 0);
  const expectedEcho = `ECHO:${challenge}:${String.fromCharCode(65 + (expectedSum % 26))}`;

  // 1. Run TOSNAP v1 full sparse synthetic guest
  const { snapshotGz: snapV1 } = await buildSyntheticGuestSnapshot({ pagedV2: false });
  const v1Msgs = [];
  const vm1 = new TempleMachine({ deterministic: true, onBridgeMessage: m => v1Msgs.push(m) });
  await vm1.init(snapV1, null, { verifyHash: true });
  vm1.pushBridgeData(challenge + '\n');
  vm1.keyDown('KeyA');
  vm1.keyUp('KeyA');
  vm1.run({ maxInstructions: 50000, maxVirtualNs: 10e6 });
  const { rgba } = vm1.renderFrame(true);
  let litPixels = 0;
  for (let i = 0; i < rgba.length; i += 4) if (rgba[i] || rgba[i + 1] || rgba[i + 2]) litPixels++;
  const v1Stats = vm1.getStats();
  vm1.dispose();

  if (litPixels !== 640 || v1Msgs[0] !== expectedEcho || v1Msgs[1] !== 'KEY:1e') {
    throw new Error(`Synthetic v1 example mismatch: lit=${litPixels}, msgs=${JSON.stringify(v1Msgs)}`);
  }

  // 2. Run TOSNAP v2 demand-paged synthetic guest (proves cold RAM group demand loading!)
  const { snapshotGz: snapV2, coldData } = await buildSyntheticGuestSnapshot({ pagedV2: true });
  const v2Msgs = [];
  let coldMisses = 0;
  const vm2 = new TempleMachine({
    deterministic: true,
    onBridgeMessage: m => v2Msgs.push(m),
    readSnapshotPage: (idx, expectedHash) => {
      const raw = coldData.get(idx);
      if (!raw || crypto.createHash('sha256').update(raw).digest('hex') !== expectedHash) {
        throw new Error('Cold page integrity failure');
      }
      coldMisses++;
      return raw;
    },
  });
  const init2 = await vm2.init(snapV2, null, { verifyHash: true });
  vm2.pushBridgeData(challenge + '\n');
  vm2.keyDown('KeyA');
  vm2.keyUp('KeyA');
  vm2.run({ maxInstructions: 50000, maxVirtualNs: 10e6 });
  vm2.dispose();

  if (init2.header.formatVersion !== 2 || coldMisses !== 1 || v2Msgs[0] !== expectedEcho || v2Msgs[1] !== 'KEY:1e') {
    throw new Error(`Synthetic v2 example mismatch: ver=${init2.header.formatVersion}, cold=${coldMisses}, msgs=${JSON.stringify(v2Msgs)}`);
  }

  console.log(JSON.stringify({
    example: 'synthetic-long-mode-x86-64',
    guestAssetsRequired: false,
    v1SnapshotGzipBytes: snapV1.byteLength,
    v2SnapshotGzipBytes: snapV2.byteLength,
    instructionsExecuted: v1Stats.instructionsExecuted,
    vgaLitPixels: litPixels,
    challengeVerified: true,
    ps2KeyMakeVerified: v1Msgs[1] === 'KEY:1e',
    v2ColdGroupDemandLoaded: coldMisses === 1,
  }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runExample().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
