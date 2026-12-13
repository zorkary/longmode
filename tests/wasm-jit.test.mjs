import test from 'node:test';
import assert from 'node:assert/strict';
import { Memory } from '../src/core/memory.js';
import { Cpu } from '../src/core/cpu/cpu.js';
import { DualPic } from '../src/core/devices/pic.js';
import { IoBus } from '../src/core/devices/io-bus.js';
import { accelerator } from '../src/wasm/accelerator.js';

function makePair(codeBytes, initRegs = {}) {
  const makeOne = (wasmMode) => {
    const mem = new Memory({
      ramSize: 2 * 1024 * 1024,
      accelerator: wasmMode === 'off' ? null : accelerator,
    });
    mem.pagingEnabled = false;
    const pic = new DualPic();
    const io = new IoBus({});
    const cpu = new Cpu({ memory: mem, ioBus: io, pic, wasmMode });
    cpu.ripLo = 0x10000;
    cpu.ripHi = 0;
    cpu.gprLo[4] = 0x80000;
    cpu.gprHi[4] = 0;
    cpu.rflags = 0x202;
    for (const [idx, [lo, hi]] of Object.entries(initRegs)) {
      cpu.gprLo[Number(idx)] = lo | 0;
      cpu.gprHi[Number(idx)] = hi | 0;
    }
    mem.ram.set(codeBytes, 0x10000);
    return { mem, cpu };
  };
  return [makeOne('off'), makeOne('jit')];
}

function assertExactParity(a, b, label) {
  a.cpu._materializeFlags();
  b.cpu._materializeFlags();
  assert.equal(a.cpu.instructionsExecuted, b.cpu.instructionsExecuted, `${label}: instr`);
  assert.equal(a.cpu.ripLo, b.cpu.ripLo, `${label}: ripLo`);
  assert.equal(a.cpu.ripHi, b.cpu.ripHi, `${label}: ripHi`);
  assert.equal(a.cpu.rflags, b.cpu.rflags, `${label}: rflags (0x${a.cpu.rflags.toString(16)} vs 0x${b.cpu.rflags.toString(16)})`);
  assert.deepEqual(Array.from(a.cpu.gprLo), Array.from(b.cpu.gprLo), `${label}: gprLo`);
  assert.deepEqual(Array.from(a.cpu.gprHi), Array.from(b.cpu.gprHi), `${label}: gprHi`);
  assert.equal(a.cpu.x87.fsw, b.cpu.x87.fsw, `${label}: x87.fsw`);
  assert.equal(a.cpu.x87.ftw, b.cpu.x87.ftw, `${label}: x87.ftw`);
  assert.deepEqual(Array.from(a.cpu.x87.regs), Array.from(b.cpu.x87.regs), `${label}: x87.regs`);
  for (const key of ['halted', 'interruptShadow', 'interruptsDelivered', 'cr2Lo', 'cr2Hi', 'cr3Lo', 'cr3Hi']) {
    assert.equal(b.cpu[key], a.cpu[key], `${label}: ${key}`);
  }
  // Include unexpected writes, but keep assertion diffs small even for paged RAM.
  assert.equal(b.mem.ram.length, a.mem.ram.length);
  if (Buffer.compare(a.mem.ram, b.mem.ram) !== 0) {
    const diff = a.mem.ram.findIndex((byte, i) => byte !== b.mem.ram[i]);
    assert.equal(b.mem.ram[diff], a.mem.ram[diff], `${label}: RAM at 0x${diff.toString(16)}`);
  }
}

function checkBurst(ref, jit, budget, expected, label) {
  const start = ref.cpu.instructionsExecuted * 2;
  for (let i = 0; i < expected; i++) {
    ref.cpu.virtualTimeNs = ref.mem.virtualTimeNs = start + i * 2;
    assert.ok(ref.cpu.step(), `${label}: oracle stopped at step ${i}`);
  }
  assert.equal(jit.cpu.runBurst(budget, start, 2), expected, `${label}: steps`);
  assertExactParity(ref, jit, label);
}

function warmStoreLoop(vector) {
  const pair = makePair([
    0x48, 0x83, 0xc0, 0x01, // add rax, 1
    0x48, 0x89, 0x03,       // mov [rbx], rax
    0x48, 0xff, 0xc9,       // dec rcx
    0x75, 0xf4,             // jnz loop
    0xf4,
  ], { 0: [-100, 0], 1: [4000, 0], 3: [0x40000, 0] });
  for (const { cpu, mem } of pair) {
    // Only the first 2 MiB are mapped. Both gates point to HLT at 0x18000.
    mem.pagingEnabled = true;
    cpu.cr3Lo = mem.cr3 = 0x20000;
    mem.view.setUint32(0x20000, 0x21003, true);
    mem.view.setUint32(0x21000, 0x22003, true);
    mem.view.setUint32(0x22000, 0x83, true);
    mem.flushTlb();
    cpu.idtrBaseLo = 0x16000;
    cpu.idtrLimit = 0xfff;
    const gate = cpu.idtrBaseLo + vector * 16;
    mem.view.setUint32(gate, 0x00088000, true);
    mem.view.setUint32(gate + 4, 0x00018e00, true);
    mem.ram[0x18000] = 0xf4;
  }
  checkBurst(...pair, 12000, 12000, 'store loop warmup');
  assert.ok(pair[1].cpu.wasmStats.jitInstr > 0);
  return pair;
}

test('Wasm JIT stops before, on and after a hot back edge and takes IRQ before the next store', () => {
  const pair = warmStoreLoop(0x20);
  const { cpu, mem } = pair[1];
  const before = cpu.wasmStats.jitInstr;
  for (const [budget, rip] of [[0, 0x10000], [7, 0x1000a], [1, 0x10000], [4, 0x10000], [5, 0x10004]]) {
    checkBurst(...pair, budget, budget, `budget ${budget}`);
    assert.equal(cpu.ripLo, rip);
  }
  assert.ok(cpu.wasmStats.jitInstr > before);
  for (const vm of pair) {
    vm.cpu.pic.master.irqBase = 0x20;
    vm.cpu.pic.master.imr = 0;
    vm.cpu.pic.pulseIrq(0);
  }
  checkBurst(...pair, 8, 1, 'pending IRQ');
  assert.ok(cpu.halted);
  assert.equal(cpu.interruptsDelivered, 1);
  assert.equal(mem.view.getUint32(cpu.gprLo[4], true), 0x10004);
});

test('Wasm JIT counts a page fault as a step but retires only the preceding add', () => {
  const pair = warmStoreLoop(14);
  for (const vm of pair) vm.cpu.gprLo[3] = 0x200000;
  const { cpu, mem } = pair[1];
  const retired = cpu.instructionsExecuted;
  checkBurst(...pair, 8, 2, 'unmapped store');
  assert.equal(cpu.instructionsExecuted, retired + 1);
  assert.equal(cpu.cr2Lo, 0x200000);
  assert.equal(cpu.ripLo, 0x18000);
  assert.equal(mem.view.getUint32(cpu.gprLo[4], true), 2); // non-present write
  assert.equal(mem.view.getUint32(cpu.gprLo[4] + 8, true), 0x10004);
  checkBurst(...pair, 4, 1, 'fault handler');
  assert.ok(cpu.halted);
});

test('Prototype 2 Wasm hot-region compiler matches pure-JS bit-for-bit on hot loop + inline x87', () => {
  // Run 3000 iterations so region compiles past HOT_THRESHOLD and runs in native Wasm!
  // Computes integer + x87 double accumulator: f_sum += sqrt(i * 1.5 + 2.0), stores truncated int64!
  const code = new Uint8Array(128).fill(0x90);
  // 0x10000: mov rcx, 3000; mov rbx, 0x40000; mov rax, 0
  let p = 0;
  const emit = (...xs) => { for (const x of xs) code[p++] = x; };
  emit(0x48, 0xc7, 0xc1, 0xb8, 0x0b, 0x00, 0x00); // mov rcx, 3000
  emit(0x48, 0xc7, 0xc3, 0x00, 0x00, 0x04, 0x00); // mov rbx, 0x40000
  emit(0x48, 0xc7, 0xc0, 0x00, 0x00, 0x00, 0x00); // mov rax, 0
  const loopOff = p;
  emit(0x48, 0x89, 0x0b);                         // mov [rbx], rcx
  emit(0xdf, 0x2b);                               // fild qword [rbx]      (ST0 = double(rcx))
  emit(0xdc, 0x4b, 0x08);                         // fmul qword [rbx+8]    (ST0 *= 1.5)
  emit(0xdc, 0x43, 0x10);                         // fadd qword [rbx+16]   (ST0 += 2.0)
  emit(0xd9, 0xfa);                               // fsqrt                 (ST0 = sqrt(...))
  emit(0xdd, 0x4b, 0x18);                         // fisttp qword [rbx+24] (pop -> int64)
  emit(0x48, 0x03, 0x43, 0x18);                   // add rax, [rbx+24]
  emit(0x48, 0xff, 0xc9);                         // dec rcx
  emit(0x48, 0x83, 0xf9, 0x00);                   // cmp rcx, 0
  const rel = loopOff - (p + 2);
  emit(0x7f, rel & 0xff);                         // jg loop
  emit(0xf4);                                     // hlt

  const [jsVm, jitVm] = makePair(code);
  for (const vm of [jsVm, jitVm]) {
    vm.mem.view.setFloat64(0x40008, 1.5, true);
    vm.mem.view.setFloat64(0x40010, 2.0, true);
  }
  checkBurst(jsVm, jitVm, 100000, 3 + 3000 * 10 + 1, 'hot-loop-x87');
  assert.ok(jitVm.cpu.halted);
  assert.ok(jitVm.cpu.wasmJit.getStats().regionsCompiled >= 1, 'expected at least 1 compiled Wasm region');
  assert.ok(jitVm.cpu.wasmStats.jitInstr > 20000, `expected >20k JIT instructions, got ${jitVm.cpu.wasmStats.jitInstr}`);
});

test('Prototype 2 Wasm hot-region compiler invalidates cleanly on self-modifying code (SMC)', () => {
  // Call a hot function 4000 times (forcing Wasm compilation past HOT_THRESHOLD), then patch its immediate, then call again!
  const code = new Uint8Array(128).fill(0x90);
  // 0x10000: mov rcx, 4000; mov rax, 0; mov rbx, 0x10041
  code.set([0x48, 0xc7, 0xc1, 0xa0, 0x0f, 0x00, 0x00], 0x00);
  code.set([0x48, 0xc7, 0xc0, 0x00, 0x00, 0x00, 0x00], 0x07);
  code.set([0x48, 0xc7, 0xc3, 0x41, 0x00, 0x01, 0x00], 0x0e);
  // 0x10015 (loop): call 0x10040 (next=0x1001a, disp=+0x26)
  code.set([0xe8, 0x26, 0x00, 0x00, 0x00], 0x15);
  // 0x1001a: add rax, rdx; dec rcx; jnz loop (next=0x10022, disp=-13 = 0xf3)
  code.set([0x48, 0x01, 0xd0, 0x48, 0xff, 0xc9, 0x75, 0xf3], 0x1a);
  // 0x10022: mov byte [rbx], 10 (patch `mov edx, 3` -> `mov edx, 10` inside compiled Wasm region!)
  code.set([0xc6, 0x03, 0x0a], 0x22);
  // 0x10025: call 0x10040 (next=0x1002a, disp=+0x16)
  code.set([0xe8, 0x16, 0x00, 0x00, 0x00], 0x25);
  // 0x1002a: add rax, rdx; hlt
  code.set([0x48, 0x01, 0xd0, 0xf4], 0x2a);
  // 0x10040: mov edx, 3; ret
  code.set([0xba, 0x03, 0x00, 0x00, 0x00, 0xc3], 0x40);

  const [jsVm, jitVm] = makePair(code);
  const warmup = 3 + 4000 * 6;
  checkBurst(jsVm, jitVm, warmup, warmup, 'before code patch');
  assert.equal(jitVm.cpu.ripLo, 0x10022);
  assert.equal(jitVm.cpu.gprLo[0], 4000 * 3);
  assert.ok(jitVm.cpu.wasmStats.jitInstr > 0);
  assert.ok(jitVm.cpu.wasmJit.getStats().regionsCompiled >= 1);
  const before = jitVm.cpu.wasmJit.getStats().regionsInvalidated;
  checkBurst(jsVm, jitVm, 8, 6, 'jit-smc-invalidation');
  assert.equal(jitVm.mem.ram[0x10041], 10);
  assert.equal(jitVm.cpu.gprLo[0], 4000 * 3 + 10);
  assert.ok(jitVm.cpu.wasmJit.getStats().regionsInvalidated > before);
});

test('Prototype 2 Wasm hot-region compiler learns indirect JMP_R64 targets and matches pure-JS', () => {
  // Alternating jump table: rcx toggles between targetA (0x10040) and targetB (0x10050) for 3000 iterations
  const code = new Uint8Array(128).fill(0x90);
  // Store table at 0x40000: [0x10040, 0x10050]
  let p = 0;
  const emit = (...xs) => { for (const x of xs) code[p++] = x; };
  emit(0x48, 0xc7, 0xc1, 0xb8, 0x0b, 0x00, 0x00); // mov rcx, 3000
  emit(0x48, 0xc7, 0xc0, 0x00, 0x00, 0x00, 0x00); // mov rax, 0
  emit(0x48, 0xc7, 0xc3, 0x00, 0x00, 0x04, 0x00); // mov rbx, 0x40000
  const loopOff = p; // 0x10015
  emit(0x48, 0x89, 0xca);                         // mov rdx, rcx
  emit(0x48, 0x83, 0xe2, 0x01);                   // and rdx, 1
  emit(0x48, 0x8b, 0x34, 0xd3);                   // mov rsi, [rbx + rdx*8]
  emit(0xff, 0xe6);                               // jmp rsi (OP_JMP_R64!)
  const joinOff = 0x30;
  // 0x10030 (join): dec rcx; jnz loopOff; hlt
  code.set([0x48, 0xff, 0xc9, 0x75, (loopOff - 0x35) & 0xff, 0xf4], joinOff);
  // 0x10040 (targetA): add rax, 3; jmp join (0x30 - 0x46 = -22 = 0xea)
  code.set([0x48, 0x83, 0xc0, 0x03, 0xeb, (joinOff - 0x46) & 0xff], 0x40);
  // 0x10050 (targetB): add rax, 7; jmp join (0x30 - 0x56 = -38 = 0xda)
  code.set([0x48, 0x83, 0xc0, 0x07, 0xeb, (joinOff - 0x56) & 0xff], 0x50);

  const [jsVm, jitVm] = makePair(code);
  for (const vm of [jsVm, jitVm]) {
    vm.mem.view.setUint32(0x40000, 0x10040, true);
    vm.mem.view.setUint32(0x40004, 0, true);
    vm.mem.view.setUint32(0x40008, 0x10050, true);
    vm.mem.view.setUint32(0x4000c, 0, true);
  }
  checkBurst(jsVm, jitVm, 100000, 3 + 3000 * 8 + 1, 'jit-indirect-jmp');
  assert.equal(jitVm.cpu.gprLo[0], 1500 * 3 + 1500 * 7);
  assert.ok(jitVm.cpu.wasmStats.jitInstr > 500, `expected indirect loop in JIT, got ${jitVm.cpu.wasmStats.jitInstr}`);
});

test('Prototype 2 verified CR3 identity fast path handles non-identity aliases, PDE write revocation, and demand paging', () => {
  // 8 MiB RAM with 4-level paging:
  //   PML4 at 0x20000 (entry 0 -> PDPT at 0x21000, entry 2 -> PDPT_ALIAS at 0x23000 for 0x100_00000000)
  //   PDPT at 0x21000 (entry 0 -> PD at 0x22000)
  //   PD   at 0x22000 (entries 0..3 -> 2 MiB identity pages 0x000000, 0x200000, 0x400000, 0x600000)
  //   PDPT_ALIAS at 0x23000 (entry 0 -> PD at 0x22000, so 0x100_00400000 aliases phys 0x400000!)
  // Guest runs a hot loop (3000 iters) writing to 0x400000 and reading back through alias 0x100_00400000,
  // then patches PD[2] (at 0x22010) to remap vAddr 0x400000 -> phys 0x600000, reloads CR3, and reads [0x400000]!
  const code = new Uint8Array(160).fill(0x90);
  let p = 0;
  const emit = (...xs) => { for (const x of xs) code[p++] = x; };
  emit(0x48, 0xc7, 0xc1, 0xb8, 0x0b, 0x00, 0x00); // mov rcx, 3000
  emit(0x48, 0xc7, 0xc0, 0x00, 0x00, 0x00, 0x00); // mov rax, 0
  emit(0x48, 0xc7, 0xc3, 0x00, 0x00, 0x40, 0x00); // mov rbx, 0x400000
  // mov r8, 0x100_00400000
  emit(0x49, 0xb8, 0x00, 0x00, 0x40, 0x00, 0x00, 0x01, 0x00, 0x00);
  const loopOff = p;
  emit(0x48, 0x89, 0x0b);                         // mov [rbx], rcx        (identity window fast path)
  emit(0x49, 0x03, 0x00);                         // add rax, [r8]         (non-identity alias via TLB!)
  emit(0x48, 0xff, 0xc9);                         // dec rcx
  const rel = loopOff - (p + 2);
  emit(0x75, rel & 0xff);                         // jnz loop
  // Patch PD[2] at 0x22010 -> 0x600083 (remap 0x400000 -> phys 0x600000!)
  emit(0x48, 0xc7, 0xc2, 0x10, 0x20, 0x02, 0x00); // mov rdx, 0x22010
  emit(0x48, 0xc7, 0x02, 0x83, 0x00, 0x60, 0x00); // mov qword [rdx], 0x600083
  // Flush TLB via mov r9, cr3; mov cr3, r9 (REX.B=1 -> 0x41)
  emit(0x41, 0x0f, 0x20, 0xd9);                   // mov r9, cr3
  emit(0x41, 0x0f, 0x22, 0xd9);                   // mov cr3, r9
  // Read [0x400000] (now physical 0x600000, pre-seeded with 0x12345678!)
  emit(0x48, 0x8b, 0x33);                         // mov rsi, [rbx]
  emit(0xf4);                                     // hlt

  const setupPaged = (wasmMode) => {
    const mem = new Memory({
      ramSize: 8 * 1024 * 1024,
      accelerator: wasmMode === 'off' ? null : accelerator,
    });
    mem.pagingEnabled = true;
    mem.cr3 = 0x20000;
    // PML4[0] -> 0x21003, PML4[2] -> 0x23003 (2 * 512 GiB = 0x100_00000000)
    mem.view.setUint32(0x20000, 0x21003, true);
    mem.view.setUint32(0x20010, 0x23003, true);
    // PDPT[0] -> 0x22003, PDPT_ALIAS[0] -> 0x22003
    mem.view.setUint32(0x21000, 0x22003, true);
    mem.view.setUint32(0x23000, 0x22003, true);
    // PD[0..3] -> 2 MiB identity pages
    for (let i = 0; i < 4; i++) {
      mem.view.setUint32(0x22000 + i * 8, (i * 0x200000) | 0x83, true);
    }
    // Seed phys 0x600000 with sentinel value 0x12345678
    mem.view.setUint32(0x600000, 0x12345678, true);
    mem.ram.set(code, 0x10000);
    mem.flushTlb();
    const pic = new DualPic();
    const io = new IoBus({});
    const cpu = new Cpu({ memory: mem, ioBus: io, pic, wasmMode });
    cpu.cr3Lo = 0x20000;
    cpu.cr3Hi = 0;
    cpu.ripLo = 0x10000;
    cpu.ripHi = 0;
    cpu.gprLo[4] = 0x80000;
    cpu.rflags = 0x202;
    return { mem, cpu };
  };

  const jsVm = setupPaged('off');
  const jitVm = setupPaged('jit');
  assert.equal(jitVm.mem.identityEnd, 8 * 1024 * 1024, 'expected 8 MiB verified identity window initially');
  assert.ok((jitVm.mem.identityRangeI32[0] >>> 0) > 0, 'expected nonzero Wasm identity range');

  checkBurst(jsVm, jitVm, 100000, 4 + 3000 * 4 + 6, 'jit-identity-window-remap');
  assert.equal(jitVm.cpu.gprLo[6], 0x12345678, 'remapped [0x400000] must read sentinel from phys 0x600000');
  assert.equal(jitVm.mem.identityEnd, 0x400000, 'recomputed identity window must stop before remapped PD[2]');
  assert.ok(jitVm.mem.codeInvalidations >= 1, 'PDE write must trigger ptPages revocation');
  assert.ok(jitVm.cpu.wasmStats.jitInstr > 5000, `expected hot loop in JIT, got ${jitVm.cpu.wasmStats.jitInstr}`);

  // Verify a PDE write immediately clears identityEnd/identityRangeI32 even before a CR3 reload
  jitVm.mem.write32(0x22008, 0, 0x400083); // modify PD[1] inside active ptPages
  assert.equal(jitVm.mem.identityEnd, 0, 'PDE write must immediately revoke identityEnd');
  assert.equal(jitVm.mem.identityRangeI32[0], 0, 'PDE write must immediately zero Wasm identityRange');

  // Also verify demand-paged mode always disables the identity window (returns 0)
  jitVm.mem.ensurePage = () => {};
  assert.equal(jitVm.mem.recomputeIdentityWindow(), 0);
  assert.equal(jitVm.mem.identityRangeI32[0], 0);
});
