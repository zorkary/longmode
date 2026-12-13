import test from 'node:test';
import assert from 'node:assert/strict';
import { Memory } from '../src/core/memory.js';
import { accelerator } from '../src/wasm/accelerator.js';
import { Cpu } from '../src/core/cpu/cpu.js';
import { DualPic } from '../src/core/devices/pic.js';
import { IoBus } from '../src/core/devices/io-bus.js';

function makePair(codeBytes, initRegs = {}) {
  const makeOne = (wasmMode) => {
    const mem = new Memory({ ramSize: 2 * 1024 * 1024, accelerator: wasmMode === 'off' ? null : accelerator });
    mem.pagingEnabled = false;
    const pic = new DualPic();
    const io = new IoBus({});
    const cpu = new Cpu({ memory: mem, ioBus: io, pic, wasmMode });
    cpu.ripLo = 0x10000;
    cpu.ripHi = 0;
    cpu.gprLo[4] = 0x80000; // RSP
    cpu.gprHi[4] = 0;
    cpu.rflags = 0x202;
    for (const [idx, [lo, hi]] of Object.entries(initRegs)) {
      cpu.gprLo[Number(idx)] = lo | 0;
      cpu.gprHi[Number(idx)] = hi | 0;
    }
    mem.ram.set(codeBytes, 0x10000);
    return { mem, cpu };
  };
  return [makeOne('off'), makeOne('interp')];
}

function assertExactCpuParity(a, b, label) {
  a.cpu._materializeFlags();
  b.cpu._materializeFlags();
  assert.equal(a.cpu.instructionsExecuted, b.cpu.instructionsExecuted, `${label}: instr`);
  assert.equal(a.cpu.ripLo, b.cpu.ripLo, `${label}: ripLo`);
  assert.equal(a.cpu.ripHi, b.cpu.ripHi, `${label}: ripHi`);
  assert.equal(a.cpu.rflags, b.cpu.rflags, `${label}: rflags (0x${a.cpu.rflags.toString(16)} vs 0x${b.cpu.rflags.toString(16)})`);
  assert.deepEqual(Array.from(a.cpu.gprLo), Array.from(b.cpu.gprLo), `${label}: gprLo`);
  assert.deepEqual(Array.from(a.cpu.gprHi), Array.from(b.cpu.gprHi), `${label}: gprHi`);
}

test('Prototype 1 Wasm interpreter matches pure-JS bit-for-bit on ALU, shifts, IMUL, BT, stack, and loops', () => {
  // Hand-assembled x86-64 test kernel exercising loops, ALU64/32, shifts, IMUL, BT/BTS, CALL/RET, stack, RDTSC
  const code = [
    // Loop: sum i*i + (i<<3) ^ (i>>1) for rcx = 1..50, store to [0x40000 + rcx*8]
    0x48, 0xc7, 0xc0, 0x00, 0x00, 0x00, 0x00, // mov rax, 0
    0x48, 0xc7, 0xc1, 0x32, 0x00, 0x00, 0x00, // mov rcx, 50
    0x48, 0xc7, 0xc7, 0x00, 0x00, 0x04, 0x00, // mov rdi, 0x40000
    // loop_top (offset 21):
    0x48, 0x89, 0xca,                         // mov rdx, rcx
    0x48, 0x0f, 0xaf, 0xd1,                   // imul rdx, rcx
    0x48, 0x89, 0xcb,                         // mov rbx, rcx
    0x48, 0xc1, 0xe3, 0x03,                   // shl rbx, 3
    0x48, 0x01, 0xda,                         // add rdx, rbx
    0x48, 0x89, 0xce,                         // mov rsi, rcx
    0x48, 0xc1, 0xee, 0x01,                   // shr rsi, 1
    0x48, 0x31, 0xf2,                         // xor rdx, rsi
    0x48, 0x01, 0xd0,                         // add rax, rdx
    0x48, 0x89, 0x17,                         // mov [rdi], rdx
    0x48, 0x83, 0xc7, 0x08,                   // add rdi, 8
    0x48, 0x0f, 0xba, 0xe8, 0x05,             // bts rax, 5
    0x48, 0xff, 0xc9,                         // dec rcx
    0x48, 0x83, 0xf9, 0x00,                   // cmp rcx, 0
    0x7f, 0xd0,                               // jg loop_top (-48)
    // call helper (+6 bytes -> offset 75)
    0xe8, 0x06, 0x00, 0x00, 0x00,             // call +6
    // rdtsc + hlt
    0x0f, 0x31,                               // rdtsc (clobbers rax/rdx -> save rax first? keep to test rdtsc!)
    0xf4,                                     // hlt
    0x90, 0x90, 0x90,                         // pad
    // helper (offset 75? wait: call ends at 21+48+5=74, +6 = 80; pad 3 bytes -> 74+2+1+3=80):
    0x55,                                     // push rbp
    0x48, 0x89, 0xe5,                         // mov rbp, rsp
    0x49, 0x89, 0xc0,                         // mov r8, rax
    0x49, 0xf7, 0xd8,                         // neg r8
    0x49, 0x6b, 0xc8, 0x07,                   // imul r9, r8, 7
    0xc9,                                     // leave
    0xc3,                                     // ret
  ];
  const [jsVm, wVm] = makePair(code);
  for (const vm of [jsVm, wVm]) {
    vm.cpu.runBurst(2000, 1000, 2);
  }
  assertExactCpuParity(jsVm, wVm, 'alu-loop-call-ret');
  assert.ok(wVm.cpu.wasmStats.interpInstr > 500, `expected batched Wasm execution, got ${wVm.cpu.wasmStats.interpInstr}`);
  assert.equal(wVm.mem.view.getInt32(0x40000, true), jsVm.mem.view.getInt32(0x40000, true));
});

test('Prototype 1 Wasm interpreter handles self-modifying code (SMC) identically to pure-JS', () => {
  // Code at 0x10000 executes a loop twice, patching the immediate in `mov eax, 0x11` -> `mov eax, 0x42`
  const code = [
    // 0x10000: mov rbx, 0x10018 (address of immediate inside target block)
    0x48, 0xc7, 0xc3, 0x18, 0x00, 0x01, 0x00, // 7 bytes (0..6)
    // 0x10007: call target (0x10017 -> rel = +11)
    0xe8, 0x0b, 0x00, 0x00, 0x00,             // 5 bytes (7..11 -> next=0x1000c; +11=0x10017)
    // 0x1000c: mov r8, rax (save first result = 0x11)
    0x49, 0x89, 0xc0,                         // 3 bytes (12..14)
    // 0x1000f: mov byte [rbx], 0x42 (SMC write to code page!)
    0xc6, 0x03, 0x42,                         // 3 bytes (15..17)
    // 0x10012: call target (0x10017 -> rel = 0)
    0xe8, 0x00, 0x00, 0x00, 0x00,             // 5 bytes (18..22 -> next=0x10017; wait let's jump over target)
  ];
  // Cleaner layout: target at 0x10020
  const smcCode = new Uint8Array(64).fill(0x90);
  // 0x10000: mov rbx, 0x10021
  smcCode.set([0x48, 0xc7, 0xc3, 0x21, 0x00, 0x01, 0x00], 0x00);
  // 0x10007: call 0x10020 (next=0x1000c, disp=+0x14)
  smcCode.set([0xe8, 0x14, 0x00, 0x00, 0x00], 0x07);
  // 0x1000c: mov r8, rax
  smcCode.set([0x49, 0x89, 0xc0], 0x0c);
  // 0x1000f: mov byte [rbx], 0x42  (SMC write into 0x10021!)
  smcCode.set([0xc6, 0x03, 0x42], 0x0f);
  // 0x10012: call 0x10020 (next=0x10017, disp=+0x09)
  smcCode.set([0xe8, 0x09, 0x00, 0x00, 0x00], 0x12);
  // 0x10017: hlt
  smcCode.set([0xf4], 0x17);
  // 0x10020: mov eax, 0x11 ; ret
  smcCode.set([0xb8, 0x11, 0x00, 0x00, 0x00, 0xc3], 0x20);

  const [jsVm, wVm] = makePair(smcCode);
  jsVm.cpu.runBurst(200, 0, 2);
  wVm.cpu.runBurst(200, 0, 2);
  assertExactCpuParity(jsVm, wVm, 'smc-patch');
  assert.equal(wVm.cpu.gprLo[8], 0x11);
  assert.equal(wVm.cpu.gprLo[0], 0x42);
  assert.ok(wVm.mem.codeInvalidations >= 1);
});

test('Prototype 1 Wasm interpreter matches pure-JS across exact budget splits and fused CMP+Jcc', () => {
  // Tight loop with fused CMP+Jcc stepped with tiny odd budgets (3, 5, 7) to stress mid-block & fused-op boundaries
  const code = [
    0x48, 0xc7, 0xc0, 0x00, 0x00, 0x00, 0x00, // mov rax, 0
    0x48, 0xc7, 0xc1, 0x00, 0x00, 0x00, 0x00, // mov rcx, 0
    // loop (offset 14):
    0x48, 0x01, 0xc8,                         // add rax, rcx
    0x48, 0xff, 0xc1,                         // inc rcx
    0x48, 0x83, 0xf9, 0x14,                   // cmp rcx, 20
    0x7c, 0xf4,                               // jl loop (-12)
    0xf4,                                     // hlt
  ];
  const [jsVm, wVm] = makePair(code);
  for (let step = 0; step < 50 && !jsVm.cpu.halted; step++) {
    const budget = (step % 5) + 1;
    jsVm.cpu.runBurst(budget, step * 10, 2);
    wVm.cpu.runBurst(budget, step * 10, 2);
    assertExactCpuParity(jsVm, wVm, `split-step-${step}-b${budget}`);
  }
  assert.equal(wVm.cpu.gprLo[0], 190);
});
