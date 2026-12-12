import test from 'node:test';
import assert from 'node:assert/strict';
import { Memory } from '../src/core/memory.js';
import { Cpu, CpuDiagnosticError } from '../src/core/cpu/cpu.js';
import { DualPic } from '../src/core/devices/pic.js';
import { VgaDevice } from '../src/core/devices/vga.js';
import { IoBus, UnsupportedIoPortError } from '../src/core/devices/io-bus.js';
import { PitDevice } from '../src/core/devices/pit.js';
import { RtcDevice } from '../src/core/devices/rtc.js';
import { Ps2Controller } from '../src/core/devices/ps2.js';
import { IdeController } from '../src/core/devices/ide.js';
import { PciBus } from '../src/core/devices/pci.js';
import { HostBridge } from '../src/core/devices/bridge.js';
import { FLAG_IF } from '../src/core/cpu/flags.js';

test('4-level x86-64 page walker resolves 2 MiB non-identity alias 0x100_000A0000 to VGA aperture', () => {
  const vga = new VgaDevice();
  const mem = new Memory({ ramSize: 8 * 1024 * 1024, vga });
  // Build minimal 4-level tables at 0x10000 (PML4), 0x11000 (PDPT), 0x12000 (PD)
  const pml4 = 0x10000;
  const pdpt = 0x11000;
  const pd = 0x12000;
  // PML4[0] -> pdpt, PML4[2] (0x100_00000000) -> pdpt (TempleOS uncached alias!)
  mem.view.setBigUint64(pml4 + 0 * 8, BigInt(pdpt | 0x7), true);
  mem.view.setBigUint64(pml4 + 2 * 8, BigInt(pdpt | 0x7), true);
  // PDPT[0] -> pd
  mem.view.setBigUint64(pdpt + 0 * 8, BigInt(pd | 0x7), true);
  // PD[0] -> 2 MiB large page at phys 0x00000000 (PS=0x80 | P | RW | US)
  mem.view.setBigUint64(pd + 0 * 8, 0x0000000000000087n, true);

  mem.cr3 = pml4;
  mem.pagingEnabled = true;
  mem.flushTlb();

  // Write to virtual 0x00000100_000A0000 -> must hit VGA plane aperture offset 0!
  vga.ioWrite8(0x3c4, 0x02);
  vga.ioWrite8(0x3c5, 0x0f);
  mem.write8(0x000a0000, 0x00000100, 0xa5);
  assert.equal(vga.planes[0], 0xa5);
  assert.equal(vga.planes[65536], 0xa5);
  assert.equal(mem.read8(0x000a0000, 0x00000100), 0xa5);
});

test('STI interrupt shadow allows STI; HLT before taking pending PIC IRQ, then IRETQ returns cleanly', () => {
  const mem = new Memory({ ramSize: 64 * 1024 });
  mem.pagingEnabled = false;
  const pic = new DualPic();
  pic.master.irqBase = 0x20;
  pic.master.imr = 0xfe; // unmask IRQ0
  const cpu = new Cpu({ memory: mem, ioBus: null, pic });

  // Setup 64-bit IDT entry for vector 0x20 pointing to handler at 0x2000
  const idtBase = 0x4000;
  cpu.idtrBaseLo = idtBase;
  cpu.idtrLimit = 0xfff;
  const off = idtBase + 0x20 * 16;
  mem.view.setUint16(off + 0, 0x2000, true); // target low
  mem.view.setUint16(off + 2, 0x0040, true); // CS selector
  mem.view.setUint8(off + 4, 0);             // IST=0
  mem.view.setUint8(off + 5, 0x8e);          // Present 64-bit Interrupt Gate
  mem.view.setUint16(off + 6, 0, true);
  mem.view.setUint32(off + 8, 0, true);

  // Main code at 0x1000: STI (fb); HLT (f4); MOV EAX, 0x42 (b8 42 00 00 00)
  mem.ram.set([0xfb, 0xf4, 0xb8, 0x42, 0x00, 0x00, 0x00], 0x1000);
  // ISR at 0x2000: MOV EBX, 0x99 (bb 99 00 00 00); IRETQ (48 cf)
  mem.ram.set([0xbb, 0x99, 0x00, 0x00, 0x00, 0x48, 0xcf], 0x2000);

  cpu.ripLo = 0x1000;
  cpu.gprLo[4] = 0x8000;
  cpu.segSel[1] = 0x40;
  cpu.segSel[2] = 0x60;
  cpu.rflags = 0x002; // IF=0 initially

  // Raise IRQ0 while IF=0
  pic.pulseIrq(0);

  // Step 1: STI -> IF=1, interruptShadow=true (must NOT deliver IRQ0 before HLT!)
  cpu.step();
  assert.equal(Boolean(cpu.rflags & FLAG_IF), true);
  assert.equal(cpu.ripLo, 0x1001);

  // Step 2: HLT executes under STI shadow -> halted=true, RIP=0x1002
  cpu.step();
  assert.equal(cpu.halted, true);
  assert.equal(cpu.ripLo, 0x1002);

  // Step 3: Pending IRQ0 wakes HLT and enters ISR at 0x2000 (executes MOV EBX, 0x99)
  cpu.step();
  assert.equal(cpu.halted, false);
  assert.equal(cpu.getReg32(3), 0x99);
  assert.equal(cpu.ripLo, 0x2005);

  // Step 4: IRETQ returns to 0x1002 with IF=1 restored
  cpu.step();
  assert.equal(cpu.ripLo, 0x1002);
  assert.equal(Boolean(cpu.rflags & FLAG_IF), true);

  // Step 5: MOV EAX, 0x42
  cpu.step();
  assert.equal(cpu.getReg32(0), 0x42);
});

test('WRMSR / RDMSR IA32_FS_BASE, XLATB, and FXSAVE / FXRSTOR round-trip', () => {
  const mem = new Memory({ ramSize: 64 * 1024 });
  mem.pagingEnabled = false;
  const pic = new DualPic();
  const cpu = new Cpu({ memory: mem, ioBus: null, pic });
  cpu.ripLo = 0x1000;
  cpu.gprLo[4] = 0x8000;

  // Test WRMSR IA32_FS_BASE (0xC0000100) + XLATB + FXSAVE/FXRSTOR
  mem.ram.set([
    0xb9, 0x00, 0x01, 0x00, 0xc0, // mov ecx, 0xc0000100
    0xb8, 0x00, 0x50, 0x00, 0x00, // mov eax, 0x5000
    0x31, 0xd2,                   // xor edx, edx
    0x0f, 0x30,                   // wrmsr
    0xbb, 0x00, 0x30, 0x00, 0x00, // mov ebx, 0x3000
    0xb0, 0x05,                   // mov al, 5
    0xd7,                         // xlatb -> al = [0x3005]
    0xd9, 0xeb,                   // fldpi
    0x0f, 0xae, 0x03,             // fxsave [rbx]
    0xdb, 0xe3,                   // fninit
    0x0f, 0xae, 0x0b,             // fxrstor [rbx]
  ], 0x1000);
  mem.ram[0x3005] = 0x77;

  for (let i = 0; i < 4; i++) cpu.step();
  assert.equal(cpu.fsBaseLo, 0x5000);

  for (let i = 0; i < 3; i++) cpu.step();
  assert.equal(cpu.getReg8(0, false), 0x77);

  // FLDPI -> FXSAVE -> FNINIT -> FXRSTOR
  cpu.step();
  assert.ok(Math.abs(cpu.x87.st(0) - Math.PI) < 1e-12);
  cpu.step(); // fxsave
  cpu.step(); // fninit (clears stack)
  assert.equal(cpu.x87.st(0), 0);
  cpu.step(); // fxrstor
  assert.ok(Math.abs(cpu.x87.st(0) - Math.PI) < 1e-12);
});

test('Unsupported opcode and unknown I/O port fail loudly with structured diagnostics', () => {
  const mem = new Memory({ ramSize: 64 * 1024 });
  mem.pagingEnabled = false;
  const pic = new DualPic();
  const ioBus = new IoBus({
    pic,
    pit: new PitDevice(),
    rtc: new RtcDevice(),
    ps2: new Ps2Controller(),
    vga: new VgaDevice(),
    ide: new IdeController(),
    pci: new PciBus(),
    bridge: new HostBridge(),
  });
  const cpu = new Cpu({ memory: mem, ioBus, pic });
  cpu.ripLo = 0x1000;
  mem.ram[0x1000] = 0x06; // Invalid in 64-bit mode (PUSH ES)

  assert.throws(
    () => cpu.step(),
    (err) => err instanceof CpuDiagnosticError && err.diagnostic.rip === '0x0000000000001000',
  );

  assert.throws(
    () => ioBus.read(0x1234, 1, 0),
    (err) => err instanceof UnsupportedIoPortError && err.port === 0x1234,
  );
});

test('CPUID exposes the complete 48-byte longmode brand in EAX, EBX, ECX, EDX order', () => {
  const mem = new Memory({ ramSize: 64 * 1024 });
  mem.pagingEnabled = false;
  const cpu = new Cpu({ memory: mem, ioBus: null, pic: new DualPic() });
  mem.ram.set([0x0f, 0xa2], 0x1000);
  const brand = Buffer.alloc(48);
  let offset = 0;
  for (let leaf = 0x80000002; leaf <= 0x80000004; leaf++) {
    cpu.ripLo = 0x1000;
    cpu.setReg32(0, leaf);
    cpu.step();
    for (const reg of [0, 3, 1, 2]) {
      offset = brand.writeUInt32LE(cpu.getReg32(reg) >>> 0, offset);
    }
  }
  assert.equal(brand.toString('latin1'), 'longmode clean-room x86-64 CPU'.padEnd(48, '\0'));
});
