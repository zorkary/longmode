import test from 'node:test';
import assert from 'node:assert/strict';
import { Memory } from '../src/core/memory.js';
import { Cpu } from '../src/core/cpu/cpu.js';
import { DualPic } from '../src/core/devices/pic.js';
import { VgaDevice, VGA_WIDTH, VGA_HEIGHT } from '../src/core/devices/vga.js';

function setupPaging(mem) {
  const PML4 = 0x10000;
  const PDPT = 0x11000;
  const PD   = 0x12000;
  const PT0  = 0x13000;
  mem.view.setUint32(PML4, PDPT | 3, true);
  mem.view.setUint32(PDPT, PD | 3, true);
  mem.view.setUint32(PD, PT0 | 3, true);
  for (let p = 0; p < 512; p++) {
    mem.view.setUint32(PT0 + p * 8, (p << 12) | 3, true);
  }
  mem.cr3 = PML4;
  mem.pagingEnabled = true;
  mem.flushTlb();
}

function makePair(codeBytes, initRegs, initMem) {
  const mk = () => {
    const mem = new Memory({ ramSize: 2 * 1024 * 1024 });
    setupPaging(mem);
    const pic = new DualPic();
    const cpu = new Cpu({ memory: mem, pic });
    cpu.cr3Lo = mem.cr3;
    cpu.cr0 = 0x80050033;
    cpu.cr4 = 0x620;
    cpu.efer = 0xd01;
    cpu.ripLo = 0x20000;
    cpu.ripHi = 0;
    cpu.rflags = 0x202;
    cpu.tscOffset = 13_000_000_000n;
    mem.ram.set(codeBytes, 0x20000);
    if (initMem) initMem(mem);
    for (const [idx, val] of Object.entries(initRegs)) {
      const i = Number(idx);
      const b = BigInt(val);
      cpu.gprLo[i] = Number(b & 0xffffffffn) | 0;
      cpu.gprHi[i] = Number((b >> 32n) & 0xffffffffn) | 0;
    }
    return { cpu, mem };
  };
  return { ref: mk(), fast: mk() };
}

function runParity(ref, fast, steps, label, checkMemRanges = []) {
  for (let i = 0; i < steps; i++) {
    ref.cpu.virtualTimeNs = i * 2;
    ref.mem.virtualTimeNs = i * 2;
    if (!ref.cpu.step()) break;
  }
  fast.cpu.runBurst(steps, 0, 2);
  ref.cpu._materializeFlags();
  fast.cpu._materializeFlags();
  assert.equal(fast.cpu.ripLo, ref.cpu.ripLo, `${label}: ripLo mismatch`);
  assert.equal(fast.cpu.ripHi, ref.cpu.ripHi, `${label}: ripHi mismatch`);
  assert.equal(fast.cpu.rflags, ref.cpu.rflags, `${label}: rflags mismatch`);
  assert.equal(fast.cpu.instructionsExecuted, ref.cpu.instructionsExecuted, `${label}: instr count mismatch`);
  for (let i = 0; i < 16; i++) {
    assert.equal(fast.cpu.gprLo[i], ref.cpu.gprLo[i], `${label}: gprLo[${i}]`);
    assert.equal(fast.cpu.gprHi[i], ref.cpu.gprHi[i], `${label}: gprHi[${i}]`);
  }
  for (const [start, len] of checkMemRanges) {
    assert.deepEqual(
      fast.mem.ram.subarray(start, start + len),
      ref.mem.ram.subarray(start, start + len),
      `${label}: memory mismatch at 0x${start.toString(16)}`,
    );
  }
}

// Exact masked byte-copy loop (both _copyNonSentinelBytes and _scanEqualBytes paths):
// 0x20000: head:   4d 39 d5             cmp r13, r10
// 0x20003:         7d 20                jge +0x20 (-> 0x20025: 90 f4)
// 0x20005: load:   4d 0f b6 23          movzx r12, byte [r11]
// 0x20009:         49 ff c3             inc r11
// 0x2000c:         49 81 fc ff 00 00 00 cmp r12, 0xff
// 0x20013:         74 08                je +0x08 (-> 0x2001d skip)
// 0x20015: copy:   44 88 26             mov [rsi], r12b
// 0x20018:         48 ff c6             inc rsi
// 0x2001b:         eb 03                jmp +0x03 (-> 0x20020 incCnt)
// 0x2001d: skip:   48 ff c6             inc rsi
// 0x20020: incCnt: 49 ff c5             inc r13
// 0x20023:         eb db                jmp -0x25 (-> 0x20000 head)
// 0x20025: exit:   90 f4                nop; hlt
const MASKED_BLIT_CODE = new Uint8Array([
  0x4d, 0x39, 0xd5,
  0x7d, 0x20,
  0x4d, 0x0f, 0xb6, 0x23,
  0x49, 0xff, 0xc3,
  0x49, 0x81, 0xfc, 0xff, 0x00, 0x00, 0x00,
  0x74, 0x08,
  0x44, 0x88, 0x26,
  0x48, 0xff, 0xc6,
  0xeb, 0x03,
  0x48, 0xff, 0xc6,
  0x49, 0xff, 0xc5,
  0xeb, 0xdb,
  0x90, 0xf4,
]);

test('_copyNonSentinelBytes matches scalar step() bit-for-bit across opaque, mixed, sentinel, overlap, and budget stops', () => {
  const srcAddr = 0x40000;
  const dstAddr = 0x50000;
  const initBuf = (mem) => {
    for (let i = 0; i < 64; i++) mem.ram[srcAddr + i] = (i % 17 === 0) ? 0xff : ((i * 7 + 3) & 0xfe);
    mem.ram.fill(0xaa, dstAddr, dstAddr + 64);
  };
  // Full run to completion
  const p1 = makePair(MASKED_BLIT_CODE, { 13: 0, 10: 64, 11: srcAddr, 6: dstAddr }, initBuf);
  runParity(p1.ref, p1.fast, 2000, 'full-mixed-blit', [[dstAddr, 64]]);
  assert.equal(p1.fast.cpu.halted, true);

  // Stop mid-run at several exact instruction budgets (verifies exact lazy flags & RIP at budget boundary!)
  for (const budget of [50, 77, 133, 211]) {
    const p2 = makePair(MASKED_BLIT_CODE, { 13: 0, 10: 64, 11: srcAddr, 6: dstAddr }, initBuf);
    runParity(p2.ref, p2.fast, budget, `budget-${budget}`, [[dstAddr, 64]]);
  }

  // Same-page forward overlap (dst = src + 1): must match scalar byte-by-byte propagation
  const p3 = makePair(
    MASKED_BLIT_CODE,
    { 13: 0, 10: 20, 11: srcAddr, 6: srcAddr + 1 },
    (mem) => {
      mem.ram[srcAddr] = 0x42;
      for (let i = 1; i < 24; i++) mem.ram[srcAddr + i] = i;
    },
  );
  runParity(p3.ref, p3.fast, 500, 'overlap-blit', [[srcAddr, 24]]);

  // Code-page SMC hazard: writing into a page containing executed code must NOT skip invalidation
  const p4 = makePair(
    MASKED_BLIT_CODE,
    { 13: 0, 10: 8, 11: srcAddr, 6: 0x20100 },
    (mem) => {
      for (let i = 0; i < 8; i++) mem.ram[srcAddr + i] = 0x90;
    },
  );
  runParity(p4.ref, p4.fast, 500, 'code-page-write', [[0x20100, 8]]);
});

test('new cached ops (RDTSC, ALU32_MI, ALU8_RI/MI, PUSH_IMM, PUSH_M64, unaligned 32-bit, 16-bit, INC/DEC_M64, BT_M_IMM, string ops) match scalar step()', () => {
  const code = new Uint8Array([
    0x0f, 0x31,                               // rdtsc
    0x48, 0xb8, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, // mov rax, imm64
    0x6a, 0xf8,                               // push -8
    0x68, 0x78, 0x56, 0x34, 0x12,             // push 0x12345678
    0xff, 0x33,                               // push qword [rbx]
    0x81, 0x7b, 0x08, 0xff, 0x00, 0x00, 0x00, // cmp dword [rbx+8], 0xff
    0x80, 0x43, 0x10, 0x05,                   // add byte [rbx+0x10], 5
    0x80, 0xc1, 0x03,                         // add cl, 3
    0x48, 0x0f, 0xb7, 0x53, 0x12,             // movzx rdx, word [rbx+0x12]
    0x66, 0x89, 0x53, 0x14,                   // mov word [rbx+0x14], dx
    0x8b, 0x6b, 0x15,                         // mov ebp, dword [rbx+0x15] (unaligned!)
    0x89, 0x6b, 0x19,                         // mov dword [rbx+0x19], ebp (unaligned!)
    0x48, 0xff, 0x03,                         // inc qword [rbx]
    0x48, 0xff, 0x4b, 0x08,                   // dec qword [rbx+8]
    0x48, 0x0f, 0xba, 0x6b, 0x00, 0x05,       // bts qword [rbx], 5
    0xac,                                     // lodsb
    0xaa,                                     // stosb
    0xad,                                     // lodsd
    0xab,                                     // stosd
    0xf4,                                     // hlt
  ]);
  const dataBase = 0x40000;
  const initMem = (mem) => {
    mem.view.setUint32(dataBase, 0xffffffff, true);
    mem.view.setUint32(dataBase + 4, 0x00000001, true);
    mem.view.setUint32(dataBase + 8, 0x000000ff, true);
    mem.view.setUint32(dataBase + 12, 0x00000000, true);
    mem.ram[dataBase + 0x10] = 0xfe;
    mem.view.setUint16(dataBase + 0x12, 0xbeef, true);
    mem.view.setUint32(dataBase + 0x15, 0xdeadc0de, true);
    mem.ram.set([0x12, 0x34, 0x56, 0x78, 0x9a], 0x42000);
  };
  const p = makePair(code, { 1: 0x07, 3: dataBase, 4: 0x38000, 6: 0x42000, 7: 0x43000 }, initMem);
  runParity(p.ref, p.fast, 100, 'new-cached-ops', [[dataBase, 64], [0x37fd0, 48], [0x43000, 16]]);
  assert.equal(p.fast.cpu.halted, true);
});

test('VgaDevice.memWrite32 and SPREAD4 syncRgba match byte-by-byte memWrite8 exactly', () => {
  const vgaRef = new VgaDevice();
  const vgaFast = new VgaDevice();

  for (let plane = 0; plane < 4; plane++) {
    vgaRef.ioWrite8(0x3c4, 2); vgaRef.ioWrite8(0x3c5, 1 << plane);
    vgaFast.ioWrite8(0x3c4, 2); vgaFast.ioWrite8(0x3c5, 1 << plane);
    for (let off = 0; off < 320; off += 4) {
      const val = ((plane * 0x11111111) ^ (off * 0x01030507)) >>> 0;
      vgaRef.memWrite8(off, val & 0xff);
      vgaRef.memWrite8(off + 1, (val >>> 8) & 0xff);
      vgaRef.memWrite8(off + 2, (val >>> 16) & 0xff);
      vgaRef.memWrite8(off + 3, (val >>> 24) & 0xff);
      vgaFast.memWrite32(off, val);
    }
  }

  const rgbaRef = new Uint8ClampedArray(VGA_WIDTH * VGA_HEIGHT * 4);
  const rgbaFast = new Uint8ClampedArray(VGA_WIDTH * VGA_HEIGHT * 4);
  vgaRef.renderRgba(rgbaRef);
  vgaFast.renderRgba(rgbaFast);
  assert.deepEqual(rgbaFast, rgbaRef);
  assert.equal(vgaFast.writeCount, vgaRef.writeCount);
});
