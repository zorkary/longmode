import test from 'node:test';
import assert from 'node:assert/strict';
import { Memory } from '../src/core/memory.js';
import { Cpu } from '../src/core/cpu/cpu.js';
import { DualPic } from '../src/core/devices/pic.js';
import { FLAG_CF, FLAG_ZF, FLAG_OF } from '../src/core/cpu/flags.js';

function makeCpu(codeBytes) {
  const mem = new Memory({ ramSize: 64 * 1024 });
  mem.pagingEnabled = false;
  const pic = new DualPic();
  const cpu = new Cpu({ memory: mem, ioBus: null, pic });
  cpu.ripLo = 0x1000;
  cpu.ripHi = 0;
  cpu.gprLo[4] = 0x8000; // RSP
  cpu.gprHi[4] = 0;
  mem.ram.set(codeBytes, 0x1000);
  return { cpu, mem };
}

test('32-bit writes zero-extend to 64-bit, while 8/16-bit writes preserve high bits', () => {
  const { cpu } = makeCpu([
    0x48, 0xb8, 0xef, 0xcd, 0xab, 0x89, 0x67, 0x45, 0x23, 0x01, // mov rax, 0x0123456789abcdef
    0xb0, 0x11,                                                 // mov al, 0x11
    0x66, 0xb8, 0x34, 0x12,                                     // mov ax, 0x1234
    0xb8, 0x78, 0x56, 0x34, 0x12,                               // mov eax, 0x12345678 (zero-extends!)
  ]);
  cpu.step();
  assert.equal(cpu.getRegBigInt(0), 0x0123456789abcdefn);
  cpu.step();
  assert.equal(cpu.getRegBigInt(0), 0x0123456789abcd11n);
  cpu.step();
  assert.equal(cpu.getRegBigInt(0), 0x0123456789ab1234n);
  cpu.step();
  assert.equal(cpu.getRegBigInt(0), 0x0000000012345678n);
});

test('Count-zero shift leaves flags untouched; count-1 SHL/SHR sets CF and OF', () => {
  const { cpu } = makeCpu([
    0xb8, 0x01, 0x00, 0x00, 0x80, // mov eax, 0x80000001
    0x31, 0xc9,                   // xor ecx, ecx (CL=0, ZF=1, CF=0)
    0xf9,                         // stc (CF=1)
    0xd3, 0xe0,                   // shl eax, cl (count=0 -> CF and ZF must remain unchanged!)
    0xd1, 0xe0,                   // shl eax, 1  (0x80000001 << 1 = 0x00000002 -> CF=1, OF=1, ZF=0)
  ]);
  cpu.step(); cpu.step(); cpu.step();
  const flagsBefore = cpu.rflags;
  cpu.step(); // count=0 shift
  assert.equal(cpu.rflags, flagsBefore);
  assert.equal(cpu.getReg32(0), 0x80000001);
  cpu.step(); // count=1 shift
  assert.equal(cpu.getReg32(0), 0x00000002);
  assert.equal(Boolean(cpu.rflags & FLAG_CF), true);
  assert.equal(Boolean(cpu.rflags & FLAG_OF), true);
  assert.equal(Boolean(cpu.rflags & FLAG_ZF), false);
});

test('64-bit signed IDIV and FS/GS base overrides with RIP-relative immediate addressing', () => {
  const { cpu, mem } = makeCpu([
    0x48, 0xc7, 0xc0, 0xf6, 0xff, 0xff, 0xff, // mov rax, -10
    0x48, 0x99,                               // cqo (RDX = -1)
    0x48, 0xc7, 0xc1, 0x03, 0x00, 0x00, 0x00, // mov rcx, 3
    0x48, 0xf7, 0xf9,                         // idiv rcx -> RAX=-3, RDX=-1
    0x64, 0x48, 0x8b, 0x1c, 0x25, 0x08, 0x00, 0x00, 0x00, // mov rbx, fs:[0x8]
    0x48, 0x83, 0x3d, 0x00, 0x00, 0x00, 0x00, 0x05,       // cmp qword ptr [rip + 0], 5 (points right after imm8!)
  ]);
  // Put test value at FS:[0x8]
  cpu.fsBaseLo = 0x2000;
  mem.write64(0x2008, 0, 0xdeadbeef | 0, 0x11223344);
  // Put qword 5 right after the CMP instruction (code length = 36 bytes -> 0x1024)
  mem.write64(0x1024, 0, 5, 0);

  cpu.step(); cpu.step(); cpu.step(); cpu.step();
  assert.equal(BigInt.asIntN(64, cpu.getRegBigInt(0)), -3n);
  assert.equal(BigInt.asIntN(64, cpu.getRegBigInt(2)), -1n);

  cpu.step(); // FS override load
  assert.equal(cpu.getRegBigInt(3), 0x11223344deadbeefn);

  cpu.step(); // RIP-relative CMP with imm8
  assert.equal(Boolean(cpu.rflags & FLAG_ZF), true);
});

test('Signed negative memory bit offset in BTS updates earlier memory byte', () => {
  const { cpu, mem } = makeCpu([
    0x48, 0xc7, 0xc7, 0x00, 0x30, 0x00, 0x00, // mov rdi, 0x3000
    0x48, 0xc7, 0xc0, 0xfd, 0xff, 0xff, 0xff, // mov rax, -3 (byte 0x2fff, bit 5!)
    0x48, 0x0f, 0xab, 0x07,                   // bts [rdi], rax
  ]);
  mem.ram[0x2fff] = 0x00;
  cpu.step(); cpu.step(); cpu.step();
  assert.equal(Boolean(cpu.rflags & FLAG_CF), false);
  assert.equal(mem.ram[0x2fff], 1 << 5);
});
