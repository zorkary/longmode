import test from 'node:test';
import assert from 'node:assert/strict';
import { Memory } from '../src/core/memory.js';
import { Cpu } from '../src/core/cpu/cpu.js';
import { DualPic } from '../src/core/devices/pic.js';
import { IoBus } from '../src/core/devices/io-bus.js';

function makePair(codeBytes, initRegs = {}) {
  const makeOne = (wasmMode) => {
    const mem = new Memory({ ramSize: 2 * 1024 * 1024 });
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
}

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
    vm.cpu.runBurst(100000, 0, 2);
  }
  assertExactParity(jsVm, jitVm, 'hot-loop-x87');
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
  for (const vm of [jsVm, jitVm]) {
    vm.cpu.runBurst(100000, 0, 2);
  }
  assertExactParity(jsVm, jitVm, 'jit-smc-invalidation');
  assert.equal(jitVm.cpu.gprLo[0], 4000 * 3 + 10);
  assert.ok(jitVm.cpu.wasmJit.getStats().regionsCompiled >= 1);
  assert.ok(jitVm.cpu.wasmJit.getStats().regionsInvalidated >= 1);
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
    vm.cpu.runBurst(100000, 0, 2);
  }
  assertExactParity(jsVm, jitVm, 'jit-indirect-jmp');
  assert.equal(jitVm.cpu.gprLo[0], 1500 * 3 + 1500 * 7);
  assert.ok(jitVm.cpu.wasmStats.jitInstr > 500, `expected indirect loop in JIT, got ${jitVm.cpu.wasmStats.jitInstr}`);
});
