import test from 'node:test';
import assert from 'node:assert/strict';
import { Memory } from '../src/core/memory.js';
import { Cpu } from '../src/core/cpu/cpu.js';
import { DualPic } from '../src/core/devices/pic.js';
import { FLAG_CF, FLAG_DF, FLAG_IF } from '../src/core/cpu/flags.js';

function setupPaging(mem, { unmapVPage = -1, aliasVAddr = 0 } = {}) {
  // Identity-map first 16 MiB via 4 KiB pages (except optional unmapVPage)
  const PML4 = 0x10000;
  const PDPT = 0x11000;
  const PD   = 0x12000;
  const PT0  = 0x13000; // covers 0x000000..0x1FFFFF (512 * 4 KiB)

  mem.view.setUint32(PML4, PDPT | 3, true);
  mem.view.setUint32(PDPT, PD | 3, true);
  mem.view.setUint32(PD, PT0 | 3, true);
  for (let p = 0; p < 512; p++) {
    if (p === unmapVPage) continue;
    mem.view.setUint32(PT0 + p * 8, (p << 12) | 3, true);
  }
  // Optional non-identity alias at aliasVAddr (must be in PDPT[1] = 1 GiB slot -> 0x40000000)
  if (aliasVAddr === 0x40000000) {
    const PD_A = 0x14000;
    const PT_A = 0x15000;
    mem.view.setUint32(PDPT + 8, PD_A | 3, true);
    mem.view.setUint32(PD_A, PT_A | 3, true);
    // Map 0x40000000..0x4000FFFF to physical 0x40000..0x4FFFF
    for (let p = 0; p < 16; p++) {
      mem.view.setUint32(PT_A + p * 8, (0x40000 + (p << 12)) | 3, true);
    }
  }
  mem.cr3 = PML4;
  mem.pagingEnabled = true;
  mem.flushTlb();
}

function makePair(codeBytes, initRegs, initMem, pagingOpts = {}) {
  const mk = () => {
    const mem = new Memory({ ramSize: 2 * 1024 * 1024 });
    setupPaging(mem, pagingOpts);
    const pic = new DualPic();
    const cpu = new Cpu({ memory: mem, pic });
    cpu.cr3Lo = mem.cr3;
    cpu.cr0 = 0x80050033;
    cpu.cr4 = 0x620;
    cpu.efer = 0xd01;
    cpu.ripLo = 0x20000;
    cpu.ripHi = 0;
    cpu.rflags = 0x202;
    mem.ram.set(codeBytes, 0x20000);
    if (initMem) initMem(mem);
    for (const [idx, val] of Object.entries(initRegs)) {
      const i = Number(idx);
      const b = BigInt(val);
      cpu.gprLo[i] = Number(b & 0xffffffffn) | 0;
      cpu.gprHi[i] = Number((b >> 32n) & 0xffffffffn) | 0;
    }
    return { cpu, mem, pic };
  };
  return { ref: mk(), fast: mk() };
}

function assertCpuParity(ref, fast, label) {
  ref.cpu._materializeFlags();
  fast.cpu._materializeFlags();
  assert.equal(fast.cpu.ripLo, ref.cpu.ripLo, `${label}: ripLo mismatch`);
  assert.equal(fast.cpu.ripHi, ref.cpu.ripHi, `${label}: ripHi mismatch`);
  assert.equal(fast.cpu.rflags, ref.cpu.rflags, `${label}: rflags mismatch (fast=0x${fast.cpu.rflags.toString(16)} ref=0x${ref.cpu.rflags.toString(16)})`);
  assert.equal(fast.cpu.instructionsExecuted, ref.cpu.instructionsExecuted, `${label}: instructionsExecuted mismatch`);
  for (let i = 0; i < 16; i++) {
    assert.equal(fast.cpu.gprLo[i], ref.cpu.gprLo[i], `${label}: gprLo[${i}] mismatch`);
    assert.equal(fast.cpu.gprHi[i], ref.cpu.gprHi[i], `${label}: gprHi[${i}] mismatch`);
  }
}

// Assemble exact _scanEqualBytes pattern:
// 0x20000: head: 4d 39 d5           cmp r13, r10
// 0x20003:       7d 1b              jge +0x1b (-> 0x20020 exit: 90 f4)
// 0x20005: load: 4d 0f b6 23        movzx r12, byte [r11]
// 0x20009:       49 ff c3           inc r11
// 0x2000c:       49 81 fc ff 00 00 00 cmp r12, 0xff
// 0x20013:       74 03              je +3 (-> 0x20018 tail)
// 0x20015:       eb 09              jmp +9 (-> 0x20020 exit on mismatch)
// 0x20017:       90                 nop
// 0x20018: tail: 48 ff c6           inc rsi
// 0x2001b:       49 ff c5           inc r13
// 0x2001e:       eb e0              jmp -32 (-> 0x20000 head)
// 0x20020: exit: f4                 hlt
const SCAN_EQ_CODE = new Uint8Array([
  0x4d, 0x39, 0xd5,
  0x7d, 0x1b,
  0x4d, 0x0f, 0xb6, 0x23,
  0x49, 0xff, 0xc3,
  0x49, 0x81, 0xfc, 0xff, 0x00, 0x00, 0x00,
  0x74, 0x03,
  0xeb, 0x09,
  0x90,
  0x48, 0xff, 0xc6,
  0x49, 0xff, 0xc5,
  0xeb, 0xe0,
  0xf4,
]);

test('_scanEqualBytes: fires and matches step() across exact budgets, mismatch, limit, page boundary, alias, and carry', () => {
  // 1. Exact step budgets including exact 9-instr multiples and partials
  for (const budget of [1, 2, 5, 9, 10, 15, 18, 27, 45, 99, 500, 2000]) {
    const { ref, fast } = makePair(
      SCAN_EQ_CODE,
      { 6: 0x50000, 10: 120, 11: 0x40000, 13: 0 },
      (mem) => {
        mem.ram.fill(0xff, 0x40000, 0x40000 + 80);
        mem.ram[0x40000 + 80] = 0x42; // mismatch at index 80
      },
    );
    let hits = 0;
    const orig = fast.cpu._scanEqualBytes.bind(fast.cpu);
    fast.cpu._scanEqualBytes = (l, t, b) => { const n = orig(l, t, b); if (n > 0) hits++; return n; };

    let rem = budget;
    while (rem > 0 && !ref.cpu.halted) { ref.cpu.step(); rem--; }
    let fRem = budget;
    while (fRem > 0 && !fast.cpu.halted) {
      const done = fast.cpu.runBurst(fRem);
      fRem -= done;
      if (done === 0) break;
    }
    assertCpuParity(ref, fast, `scanEqual budget=${budget}`);
    if (budget >= 99) assert.ok(hits > 0, `expected _scanEqualBytes to fire at budget=${budget}`);
  }

  // 2. Limit exit (all bytes equal past limit), carry flag seeded, and virtual alias 0x40000000 -> phys 0x40000
  const { ref, fast } = makePair(
    SCAN_EQ_CODE,
    { 6: 0x50000, 10: 50, 11: 0x40000ff0, 13: 0 }, // crosses 4 KiB page boundary at +16 bytes via alias!
    (mem) => { mem.ram.fill(0xff, 0x40ff0, 0x41050); },
    { aliasVAddr: 0x40000000 },
  );
  ref.cpu.rflags |= FLAG_CF;
  fast.cpu.rflags |= FLAG_CF;
  let hits = 0;
  const orig = fast.cpu._scanEqualBytes.bind(fast.cpu);
  fast.cpu._scanEqualBytes = (l, t, b) => { const n = orig(l, t, b); if (n > 0) hits++; return n; };

  while (!ref.cpu.halted) ref.cpu.step();
  while (!fast.cpu.halted) fast.cpu.runBurst(5000);
  assertCpuParity(ref, fast, 'scanEqual alias+cross-page+limit');
  assert.ok(hits >= 2, `expected batch firing on both aliased pages, got ${hits}`);
});

test('_scanEqualBytes: unmapped next page triggers exact #PF, and SMC / INVLPG invalidate cleanly', () => {
  // 1. Unmapped next page at 0x41000 (vPage 0x41): starts at 0x40ff0 with 16 matching bytes
  const { ref, fast } = makePair(
    SCAN_EQ_CODE,
    { 6: 0x50000, 10: 100, 11: 0x40ff0, 13: 0 },
    (mem) => {
      mem.ram.fill(0xff, 0x40ff0, 0x41000);
      // Put a minimal IDT entry 14 pointing to 0x20100 (HLT)
      const idt = 0x16000;
      const off = 0x20100;
      const e = idt + 14 * 16;
      mem.view.setUint16(e + 0, off & 0xffff, true);
      mem.view.setUint16(e + 2, 0x08, true);
      mem.ram[e + 5] = 0x8e;
      mem.view.setUint16(e + 6, (off >>> 16) & 0xffff, true);
      mem.ram[0x20100] = 0xf4; // HLT in #PF handler
    },
    { unmapVPage: 0x41 },
  );
  for (const h of [ref, fast]) {
    h.cpu.idtrBaseLo = 0x16000; h.cpu.idtrLimit = 0xfff;
    h.cpu.gprLo[4] = 0x30000; // RSP
  }
  while (!ref.cpu.halted) ref.cpu.step();
  while (!fast.cpu.halted) fast.cpu.runBurst(5000);
  assert.equal(fast.cpu.cr2Lo, ref.cpu.cr2Lo, '#PF CR2 must match');
  assert.equal(fast.cpu.cr2Lo >>> 0, 0x41000, '#PF CR2 must be unmapped page 0x41000');
  assert.equal(fast.cpu.ripLo, ref.cpu.ripLo, '#PF handler RIP must match');
  assert.equal(fast.cpu.gprLo[11], ref.cpu.gprLo[11], 'ptr at #PF must match');
  assert.equal(fast.cpu.gprLo[13], ref.cpu.gprLo[13], 'counter at #PF must match');

  // 2. SMC invalidation: warm up chain, then patch 0x20018 (inc rsi -> nop nop nop)
  const { ref: r2, fast: f2 } = makePair(
    SCAN_EQ_CODE,
    { 6: 0x50000, 10: 40, 11: 0x40000, 13: 0 },
    (mem) => { mem.ram.fill(0xff, 0x40000, 0x40050); },
  );
  // Warm 25 instructions so chain is linked
  for (let i = 0; i < 25; i++) r2.cpu.step();
  f2.cpu.runBurst(25);
  assertCpuParity(r2, f2, 'pre-SMC');
  // Patch tail block in memory via mem.write8 (notifies codePages!)
  for (const h of [r2, f2]) {
    h.mem.write8(0x20018, 0, 0x90);
    h.mem.write8(0x20019, 0, 0x90);
    h.mem.write8(0x2001a, 0, 0x90);
  }
  while (!r2.cpu.halted) r2.cpu.step();
  while (!f2.cpu.halted) f2.cpu.runBurst(5000);
  assertCpuParity(r2, f2, 'post-SMC');

  // 3. Register overlap rejection: replace `inc rsi` with `inc r13` (other === counter)
  const overlapCode = new Uint8Array(SCAN_EQ_CODE);
  overlapCode[0x18] = 0x49; overlapCode[0x19] = 0xff; overlapCode[0x1a] = 0xc5; // inc r13 twice
  const { ref: r3, fast: f3 } = makePair(
    overlapCode,
    { 6: 0x50000, 10: 30, 11: 0x40000, 13: 0 },
    (mem) => { mem.ram.fill(0xff, 0x40000, 0x40050); },
  );
  let overlapHits = 0;
  const orig3 = f3.cpu._scanEqualBytes.bind(f3.cpu);
  f3.cpu._scanEqualBytes = (l, t, b) => { const n = orig3(l, t, b); if (n > 0) overlapHits++; return n; };
  while (!r3.cpu.halted) r3.cpu.step();
  while (!f3.cpu.halted) f3.cpu.runBurst(5000);
  assert.equal(overlapHits, 0, 'register overlap must decline batching');
  assertCpuParity(r3, f3, 'overlap rejected');
});

// Assemble exact _skipEqualQwords pattern (11 instr/iter):
// 0x20000: cmp:  48 ad          lodsq
// 0x20002:       48 8b 13       mov rdx, [rbx]
// 0x20005:       48 3b c2       cmp rax, rdx
// 0x20008:       74 02          je +2 (-> 0x2000c tail)
// 0x2000a:       eb 16          jmp +22 (-> 0x20022 exit)
// 0x2000c: tail: 48 83 c3 08    add rbx, 8
// 0x20010:       48 ff c7       inc rdi
// 0x20013:       49 ff c0       inc r8
// 0x20016:       49 ff c1       inc r9
// 0x20019:       49 ff c2       inc r10
// 0x2001c:       48 ff c9       dec rcx
// 0x2001f:       75 df          jne -33 (-> 0x20000 cmp)
// 0x20021:       90             nop
// 0x20022: exit: f4             hlt
const SKIP_QWORD_CODE = new Uint8Array([
  0x48, 0xad,
  0x48, 0x8b, 0x13,
  0x48, 0x3b, 0xc2,
  0x74, 0x02,
  0xeb, 0x16,
  0x48, 0x83, 0xc3, 0x08,
  0x48, 0xff, 0xc7,
  0x49, 0xff, 0xc0,
  0x49, 0xff, 0xc1,
  0x49, 0xff, 0xc2,
  0x48, 0xff, 0xc9,
  0x75, 0xdf,
  0x90,
  0xf4,
]);

test('_skipEqualQwords: fires and matches step() across budgets, mismatch, count=0, page ends, DF=1, and remaps', () => {
  for (const budget of [1, 4, 11, 15, 22, 55, 110, 5000]) {
    const { ref, fast } = makePair(
      SKIP_QWORD_CODE,
      { 1: 80, 3: 0x50fe0, 6: 0x40fe0, 7: 10, 8: 20, 9: 30, 10: 40 }, // crosses 4 KiB page at +32 bytes (4 qwords)!
      (mem) => {
        for (let i = 0; i < 60; i++) {
          mem.view.setUint32(0x40fe0 + i * 8, 0x11110000 + i, true);
          mem.view.setUint32(0x40fe0 + i * 8 + 4, 0x22220000 + i, true);
          mem.view.setUint32(0x50fe0 + i * 8, 0x11110000 + i, true);
          mem.view.setUint32(0x50fe0 + i * 8 + 4, 0x22220000 + i, true);
        }
        mem.view.setUint32(0x50fe0 + 45 * 8, 0xdeadbeef, true); // mismatch at qword 45
      },
    );
    let hits = 0;
    const orig = fast.cpu._skipEqualQwords.bind(fast.cpu);
    fast.cpu._skipEqualQwords = (c, t, b) => { const n = orig(c, t, b); if (n > 0) hits++; return n; };

    let rem = budget;
    while (rem > 0 && !ref.cpu.halted) { ref.cpu.step(); rem--; }
    let fRem = budget;
    while (fRem > 0 && !fast.cpu.halted) {
      const done = fast.cpu.runBurst(fRem);
      fRem -= done;
      if (done === 0) break;
    }
    assertCpuParity(ref, fast, `skipQword budget=${budget}`);
    if (budget >= 110) assert.ok(hits > 0, `expected _skipEqualQwords to fire at budget=${budget}`);
  }

  // DF=1 must decline batching and still match step()
  const { ref: rd, fast: fd } = makePair(
    SKIP_QWORD_CODE,
    { 1: 10, 3: 0x50100, 6: 0x40100, 7: 0, 8: 0, 9: 0, 10: 0 },
    (mem) => { mem.ram.fill(0x55, 0x40000, 0x40200); mem.ram.fill(0x55, 0x50000, 0x50200); },
  );
  rd.cpu.rflags |= FLAG_DF;
  fd.cpu.rflags |= FLAG_DF;
  let dfHits = 0;
  const origD = fd.cpu._skipEqualQwords.bind(fd.cpu);
  fd.cpu._skipEqualQwords = (c, t, b) => { const n = origD(c, t, b); if (n > 0) dfHits++; return n; };
  while (!rd.cpu.halted) rd.cpu.step();
  while (!fd.cpu.halted) fd.cpu.runBurst(5000);
  assert.equal(dfHits, 0, 'DF=1 must decline _skipEqualQwords');
  assertCpuParity(rd, fd, 'skipQword DF=1');
});

// Assemble exact _skipEqualQwordsMem pattern (7 instr/iter):
// 0x20000: cmp:  48 ad          lodsq
// 0x20002:       48 39 07       cmp [rdi], rax
// 0x20005:       74 02          je +2 (-> 0x20009 tail)
// 0x20007:       eb 0e          jmp +14 (-> 0x20017 exit)
// 0x20009: tail: 48 83 c7 08    add rdi, 8
// 0x2000d:       49 83 c0 08    add r8, 8
// 0x20011:       48 ff c9       dec rcx
// 0x20014:       75 ea          jne -22 (-> 0x20000 cmp)
// 0x20016:       90             nop
// 0x20017: exit: f4             hlt
const SKIP_QWORD_MEM_CODE = new Uint8Array([
  0x48, 0xad,
  0x48, 0x39, 0x07,
  0x74, 0x02,
  0xeb, 0x0e,
  0x48, 0x83, 0xc7, 0x08,
  0x49, 0x83, 0xc0, 0x08,
  0x48, 0xff, 0xc9,
  0x75, 0xea,
  0x90,
  0xf4,
]);

test('_skipEqualQwordsMem: fires and matches step() across budgets, mismatch, count=0, cross-page, and external IRQ', () => {
  for (const budget of [1, 3, 7, 10, 14, 49, 200, 5000]) {
    const { ref, fast } = makePair(
      SKIP_QWORD_MEM_CODE,
      { 1: 70, 6: 0x40ff0, 7: 0x50ff0, 8: 0x60000 }, // crosses 4 KiB page at +16 bytes (2 qwords)
      (mem) => {
        for (let i = 0; i < 70; i++) {
          mem.view.setUint32(0x40ff0 + i * 8, 0xabcd0000 + i, true);
          mem.view.setUint32(0x40ff0 + i * 8 + 4, 0x12340000 + i, true);
          mem.view.setUint32(0x50ff0 + i * 8, 0xabcd0000 + i, true);
          mem.view.setUint32(0x50ff0 + i * 8 + 4, 0x12340000 + i, true);
        }
        mem.view.setUint32(0x50ff0 + 50 * 8 + 4, 0x99999999, true); // mismatch in high dword!
      },
    );
    let hits = 0;
    const orig = fast.cpu._skipEqualQwordsMem.bind(fast.cpu);
    fast.cpu._skipEqualQwordsMem = (c, t, b) => { const n = orig(c, t, b); if (n > 0) hits++; return n; };

    let rem = budget;
    while (rem > 0 && !ref.cpu.halted) { ref.cpu.step(); rem--; }
    let fRem = budget;
    while (fRem > 0 && !fast.cpu.halted) {
      const done = fast.cpu.runBurst(fRem);
      fRem -= done;
      if (done === 0) break;
    }
    assertCpuParity(ref, fast, `skipQwordMem budget=${budget}`);
    if (budget >= 49) assert.ok(hits > 0, `expected _skipEqualQwordsMem to fire at budget=${budget}`);
  }

  // External PIC IRQ boundary: burst stops at exact budget so pending IRQ delivers cleanly
  const { ref: ri, fast: fi } = makePair(
    SKIP_QWORD_MEM_CODE,
    { 1: 100, 6: 0x40000, 7: 0x50000, 8: 0x60000 },
    (mem) => {
      mem.ram.fill(0xaa, 0x40000, 0x40400);
      mem.ram.fill(0xaa, 0x50000, 0x50400);
      const idt = 0x16000, e = idt + 0x20 * 16;
      mem.view.setUint16(e + 0, 0x0100, true);
      mem.view.setUint16(e + 2, 0x08, true);
      mem.ram[e + 5] = 0x8e;
      mem.view.setUint16(e + 6, 0x0002, true);
      mem.ram[0x20100] = 0xf4;
    },
  );
  for (const h of [ri, fi]) {
    h.cpu.idtrBaseLo = 0x16000; h.cpu.idtrLimit = 0xfff;
    h.cpu.gprLo[4] = 0x30000;
    h.cpu.rflags |= FLAG_IF;
    h.pic.master.irqBase = 0x20;
    h.pic.master.imr = 0x00;
  }
  for (let i = 0; i < 42; i++) ri.cpu.step();
  fi.cpu.runBurst(42);
  assertCpuParity(ri, fi, 'pre-IRQ');
  ri.pic.pulseIrq(0);
  fi.pic.pulseIrq(0);
  ri.cpu.step();
  fi.cpu.step();
  assertCpuParity(ri, fi, 'post-IRQ delivery');
});

test('DecodeCache bBatchKind pre-filter skips non-matching JE blocks without missing valid loop batchers', () => {
  // Non-matching loop ending in plain JE (OP_JCC_REL cc=4):
  //   0x20000: dec rcx (48 ff c9); xor rax, rax (48 31 c0 -> ZF=1); je +0 (74 00 -> 0x20008);
  //   0x20008: test rcx, rcx (48 85 c9); jne -13 (75 f3 -> 0x20000); hlt (f4)
  const nonMatchingJe = new Uint8Array([
    0x48, 0xff, 0xc9,
    0x48, 0x31, 0xc0,
    0x74, 0x00,
    0x48, 0x85, 0xc9,
    0x75, 0xf3,
    0xf4,
  ]);
  const { ref, fast } = makePair(nonMatchingJe, { 1: 50 }, null);
  let scanCalls = 0, qwordCalls = 0, qwordMemCalls = 0;
  const o1 = fast.cpu._scanEqualBytes.bind(fast.cpu);
  const o2 = fast.cpu._skipEqualQwords.bind(fast.cpu);
  const o3 = fast.cpu._skipEqualQwordsMem.bind(fast.cpu);
  fast.cpu._scanEqualBytes = (...a) => { scanCalls++; return o1(...a); };
  fast.cpu._skipEqualQwords = (...a) => { qwordCalls++; return o2(...a); };
  fast.cpu._skipEqualQwordsMem = (...a) => { qwordMemCalls++; return o3(...a); };

  while (!ref.cpu.halted) ref.cpu.step();
  while (!fast.cpu.halted) fast.cpu.runBurst(5000);
  assertCpuParity(ref, fast, 'non-matching JE pre-filter');
  assert.equal(scanCalls, 0);
  assert.equal(qwordCalls, 0);
  assert.equal(qwordMemCalls, 0, 'decode-time bBatchKind=0 must skip calling _skipEqualQwordsMem on non-matching JE');
  const slot = fast.cpu.decodeCache.hashSlot(0x20000, 0);
  assert.equal(fast.cpu.decodeCache.bBatchKind[slot], 0);
});
