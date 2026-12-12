import test from 'node:test';
import assert from 'node:assert/strict';
import { Memory } from '../src/core/memory.js';
import { Cpu } from '../src/core/cpu/cpu.js';
import { DualPic } from '../src/core/devices/pic.js';
import { mul64Unsigned, mul64Signed, div64Unsigned, div64Signed, bsf64, bsr64 } from '../src/core/cpu/math64.js';

function makeFlatPagedRam(mem) {
  // Identity-map 0..4 MiB via two 2 MiB pages, PLUS alias 0x400000..0x5FFFFF -> phys 0..2 MiB
  const pml4 = 0x10000;
  const pdpt = 0x11000;
  const pd = 0x12000;
  const ptAlias = 0x13000;
  mem.view.setBigUint64(pml4 + 0, BigInt(pdpt | 0x07), true);
  mem.view.setBigUint64(pdpt + 0, BigInt(pd | 0x07), true);
  // PD[0]: 2 MiB identity page 0x000000..0x1FFFFF
  mem.view.setBigUint64(pd + 0, BigInt(0x000000 | 0x87), true);
  // PD[1]: 4 KiB PT for 0x200000..0x3FFFFF (maps 0x200000 -> phys 0x200000, 0x201000 -> phys 0x201000)
  mem.view.setBigUint64(pd + 8, BigInt(ptAlias | 0x07), true);
  for (let i = 0; i < 64; i++) {
    mem.view.setBigUint64(ptAlias + i * 8, BigInt((0x200000 + i * 0x1000) | 0x07), true);
  }
  // PD[2]: 2 MiB alias 0x400000..0x5FFFFF -> phys 0x000000..0x1FFFFF
  mem.view.setBigUint64(pd + 16, BigInt(0x000000 | 0x87), true);
  mem.cr3 = pml4;
  mem.pagingEnabled = true;
  mem.flushTlb();
  return { pml4, pdpt, pd, ptAlias };
}

function makeHarness(CpuCls = Cpu, MemCls = Memory) {
  const mem = new MemCls({ ramSize: 8 * 1024 * 1024 });
  const pic = new DualPic();
  const tables = makeFlatPagedRam(mem);
  const ioBus = { read: () => 0, write: () => {} };
  const cpu = new CpuCls({ memory: mem, ioBus, pic });
  cpu.cr0 = 0x80000031;
  cpu.cr3Lo = tables.pml4;
  cpu.cr3Hi = 0;
  cpu.cr4 = 0xb0;
  cpu.efer = 0x500;
  cpu.rflags = 0x202;
  cpu.setRegBigInt(4, 0x80000n); // RSP
  return { mem, pic, cpu, tables };
}

test('math64: mul64Unsigned, mul64Signed, div64Unsigned, div64Signed, bsf64, bsr64 match BigInt across edge & random cases', () => {
  const edges = [
    0n, 1n, 2n, 3n, 7n, 16n, 31n, 32n, 63n, 64n,
    0xffffffffn, 0x100000000n, 0x7fffffffn, 0x80000000n,
    0x7fffffffffffffffn, 0x8000000000000000n, 0xffffffffffffffffn,
    0x000fffff12345678n, 0xfff00000fedcba98n,
    0x0010000000000000n, 0xfff0000000000000n,
  ];
  // Deterministic PRNG for reproducible fuzzing
  let seed = 0x12345678;
  const rand32 = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return seed >>> 0;
  };
  for (let i = 0; i < 60; i++) {
    edges.push((BigInt(rand32()) << 32n) | BigInt(rand32()));
  }

  const out4 = new Int32Array(4);
  const MASK64 = 0xffffffffffffffffn;
  for (const a of edges) {
    const aLo = Number(a & 0xffffffffn) | 0;
    const aHi = Number((a >> 32n) & 0xffffffffn) | 0;

    // BSF / BSR
    const expectedBsf = a === 0n ? -1 : (() => { let k = 0; while (((a >> BigInt(k)) & 1n) === 0n) k++; return k; })();
    const expectedBsr = a === 0n ? -1 : (() => { let k = 63; while (((a >> BigInt(k)) & 1n) === 0n) k--; return k; })();
    assert.equal(bsf64(aLo, aHi), expectedBsf);
    assert.equal(bsr64(aLo, aHi), expectedBsr);

    for (let j = 0; j < 20; j++) {
      const b = edges[(j * 7 + Number(a & 15n)) % edges.length];
      const bLo = Number(b & 0xffffffffn) | 0;
      const bHi = Number((b >> 32n) & 0xffffffffn) | 0;

      // Unsigned multiply
      const ovU = mul64Unsigned(aLo, aHi, bLo, bHi, out4);
      const prodU = a * b;
      const gotLoU = (BigInt(out4[1] >>> 0) << 32n) | BigInt(out4[0] >>> 0);
      const gotHiU = (BigInt(out4[3] >>> 0) << 32n) | BigInt(out4[2] >>> 0);
      assert.equal(gotLoU, prodU & MASK64);
      assert.equal(gotHiU, (prodU >> 64n) & MASK64);
      assert.equal(ovU, (prodU >> 64n) !== 0n);

      // Signed multiply
      const ovS = mul64Signed(aLo, aHi, bLo, bHi, out4);
      const prodS = BigInt.asIntN(64, a) * BigInt.asIntN(64, b);
      const gotLoS = (BigInt(out4[1] >>> 0) << 32n) | BigInt(out4[0] >>> 0);
      const gotHiS = (BigInt(out4[3] >>> 0) << 32n) | BigInt(out4[2] >>> 0);
      assert.equal(gotLoS, BigInt.asUintN(64, prodS));
      assert.equal(gotHiS, BigInt.asUintN(64, prodS >> 64n));
      assert.equal(ovS, BigInt.asIntN(64, prodS) !== prodS);

      // Unsigned & signed division (with rdx=0 / sign-ext)
      if (b !== 0n) {
        const stU = div64Unsigned(aLo, aHi, bLo, bHi, 0, 0, out4);
        assert.equal(stU, 0);
        const qU = (BigInt(out4[1] >>> 0) << 32n) | BigInt(out4[0] >>> 0);
        const rU = (BigInt(out4[3] >>> 0) << 32n) | BigInt(out4[2] >>> 0);
        assert.equal(qU, a / b);
        assert.equal(rU, a % b);

        const sA = BigInt.asIntN(64, a);
        const sB = BigInt.asIntN(64, b);
        const rdxSign = aHi < 0 ? -1 : 0;
        const stS = div64Signed(aLo, aHi, bLo, bHi, rdxSign, rdxSign, out4);
        if (sA === -(1n << 63n) && sB === -1n) {
          assert.equal(stS, -1); // #DE overflow
        } else {
          assert.equal(stS, 0);
          const qS = BigInt.asIntN(64, (BigInt(out4[1] >>> 0) << 32n) | BigInt(out4[0] >>> 0));
          const rS = BigInt.asIntN(64, (BigInt(out4[3] >>> 0) << 32n) | BigInt(out4[2] >>> 0));
          assert.equal(qS, sA / sB);
          assert.equal(rS, sA % sB);
        }
      }
    }
  }
});

test('SMC: self-modifying code in-place, inside same basic block, via virtual alias, cross-page, and CR3 remap', () => {
  const { mem, cpu, tables } = makeHarness(Cpu, Memory);

  // 1. In-place SMC after block has executed and been cached
  // 0x20000: mov rax, 0x11111111 (48 c7 c0 11 11 11 11); ret (c3)
  const code1 = [0x48, 0xc7, 0xc0, 0x11, 0x11, 0x11, 0x11, 0xc3];
  mem.ram.set(code1, 0x20000);
  // Caller at 0x20100: call 0x20000; mov byte ptr [0x20003], 0x22; call 0x20000; hlt
  // 0x20100: e8 fb fe ff ff (call -0x105 -> 0x20000)
  // 0x20105: c6 04 25 03 00 02 00 22 (mov byte [0x20003], 0x22)
  // 0x2010d: e8 ee fe ff ff (call -0x112 -> 0x20000)
  // 0x20112: f4 (hlt)
  const caller1 = [
    0xe8, 0xfb, 0xfe, 0xff, 0xff,
    0xc6, 0x04, 0x25, 0x03, 0x00, 0x02, 0x00, 0x22,
    0xe8, 0xee, 0xfe, 0xff, 0xff,
    0xf4,
  ];
  mem.ram.set(caller1, 0x20100);
  cpu.ripLo = 0x20100;
  cpu.ripHi = 0;
  for (let i = 0; i < 20 && !cpu.halted; i++) cpu.runBurst ? cpu.runBurst(10, 0) : cpu.step();
  assert.equal(cpu.getRegBigInt(0), 0x11111122n, 'In-place SMC after caching must invalidate cached block');

  // 2. Self-modifying code INSIDE the exact same basic block
  // 0x21000: mov byte ptr [rip + 3], 0x77 (c6 05 03 00 00 00 77)  (len 7, next rip 0x21007, target 0x2100a)
  // 0x21007: mov rax, 0x00000011 (48 c7 c0 11 00 00 00) -> imm byte at 0x2100a patched to 0x77!
  // 0x2100e: hlt (f4)
  cpu.halted = false;
  const smcSameBlock = [
    0xc6, 0x05, 0x03, 0x00, 0x00, 0x00, 0x77,
    0x48, 0xc7, 0xc0, 0x11, 0x00, 0x00, 0x00,
    0xf4,
  ];
  mem.ram.set(smcSameBlock, 0x21000);
  cpu.ripLo = 0x21000;
  cpu.ripHi = 0;
  if (cpu.runBurst) cpu.runBurst(20, 0);
  else { while (!cpu.halted) cpu.step(); }
  assert.equal(cpu.getRegBigInt(0), 0x77n, 'Same-block SMC must take effect on the immediately following instruction');

  // 3. Virtual alias SMC: execute at 0x22000 (phys 0x22000), overwrite through alias 0x422000 (phys 0x22000), re-execute!
  cpu.halted = false;
  mem.ram.set([0x48, 0xc7, 0xc0, 0x05, 0x00, 0x00, 0x00, 0xc3], 0x22000); // mov rax, 5; ret
  // 0x22100: call 0x22000 (e8 fb fe ff ff)
  // 0x22105: mov rbx, 0x422003 (48 c7 c3 03 20 42 00)
  // 0x2210c: mov byte ptr [rbx], 0x55 (c6 03 55)
  // 0x2210f: call 0x22000 (e8 ec fe ff ff)
  // 0x22114: hlt
  mem.ram.set([
    0xe8, 0xfb, 0xfe, 0xff, 0xff,
    0x48, 0xc7, 0xc3, 0x03, 0x20, 0x42, 0x00,
    0xc6, 0x03, 0x55,
    0xe8, 0xec, 0xfe, 0xff, 0xff,
    0xf4,
  ], 0x22100);
  cpu.ripLo = 0x22100;
  cpu.ripHi = 0;
  for (let i = 0; i < 20 && !cpu.halted; i++) cpu.runBurst ? cpu.runBurst(10, 0) : cpu.step();
  assert.equal(cpu.getRegBigInt(0), 0x55n, 'Writing via a different virtual alias to the same physical page must invalidate cached block');

  // 4. Cross-page instruction invalidation: instruction starts at 0x200FFD (page 0x200) and ends in page 0x201!
  // 0x200FFD: 48 c7 c0 [11 22 33 44] -> 48 c7 c0 at FFD, FFE, FFF; imm32 at 0x201000..0x201003; ret at 0x201004
  cpu.halted = false;
  mem.ram.set([0x48, 0xc7, 0xc0, 0x11, 0x22, 0x33, 0x44, 0xc3], 0x200ffd);
  // First call: execute cross-page instruction so it gets cached across BOTH pages 0x200 and 0x201
  cpu.ripLo = 0x200ffd;
  cpu.setRegBigInt(4, 0x80000n);
  mem.write64(0x80000, 0, 0x202000, 0);
  mem.ram[0x202000] = 0xf4; // hlt
  for (let i = 0; i < 10 && !cpu.halted; i++) cpu.runBurst ? cpu.runBurst(10, 0) : cpu.step();
  assert.equal(cpu.getRegBigInt(0), 0x44332211n);

  // Now modify ONLY the second page (0x201000) via guest memory write and re-run from 0x200ffd!
  mem.write8(0x201000, 0, 0x99);
  cpu.halted = false;
  cpu.ripLo = 0x200ffd;
  cpu.setRegBigInt(4, 0x80000n);
  mem.write64(0x80000, 0, 0x202000, 0);
  for (let i = 0; i < 10 && !cpu.halted; i++) cpu.runBurst ? cpu.runBurst(10, 0) : cpu.step();
  assert.equal(cpu.getRegBigInt(0), 0x44332299n, 'Modifying the 2nd page of a cross-page instruction must invalidate cached block');

  // 5. Page table remapping + INVLPG invalidation:
  // Map virtual 0x205000 -> phys 0x205000 (mov rax, 0xAA; hlt), run it, then remap 0x205000 -> phys 0x206000 (mov rax, 0xBB; hlt), INVLPG, run!
  mem.ram.set([0x48, 0xc7, 0xc0, 0xaa, 0x00, 0x00, 0x00, 0xf4], 0x205000);
  mem.ram.set([0x48, 0xc7, 0xc0, 0xbb, 0x00, 0x00, 0x00, 0xf4], 0x206000);
  cpu.halted = false;
  cpu.ripLo = 0x205000;
  for (let i = 0; i < 10 && !cpu.halted; i++) cpu.runBurst ? cpu.runBurst(10, 0) : cpu.step();
  assert.equal(cpu.getRegBigInt(0), 0xaan);

  // Remap PT entry 5 (0x205000) -> phys 0x206000 and invalidate TLB
  mem.view.setBigUint64(tables.ptAlias + 5 * 8, BigInt(0x206000 | 0x07), true);
  mem.invalidatePage(0x205000, 0);
  cpu.halted = false;
  cpu.ripLo = 0x205000;
  for (let i = 0; i < 10 && !cpu.halted; i++) cpu.runBurst ? cpu.runBurst(10, 0) : cpu.step();
  assert.equal(cpu.getRegBigInt(0), 0xbbn, 'Remapping + INVLPG must invalidate cached block for remapped virtual RIP');
});

test('Differential: optimized Cpu matches single-instruction step() interpreter bit-for-bit across ALU, lazy flags, shifts, bit ops, branches, and memory', () => {
  // Deterministic program exercising every cached op family + lazy flag materialization + branches + PUSHFQ
  const prog = [
    // RAX = 0x7fffffffffffffff, RBX = 1, RCX = -5, RDX = 0x123456789abcdef0
    0x48, 0xb8, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x7f,
    0x48, 0xc7, 0xc3, 0x01, 0x00, 0x00, 0x00,
    0x48, 0xc7, 0xc1, 0xfb, 0xff, 0xff, 0xff,
    0x48, 0xba, 0xf0, 0xde, 0xbc, 0x9a, 0x78, 0x56, 0x34, 0x12,
    // ADD RAX, RBX (signed overflow + sign flip!)
    0x48, 0x01, 0xd8,
    0x9c, 0x5e, // pushfq; pop rsi (capture exact RFLAGS after ADD64 overflow)
    // SUB RAX, RBX (reverse overflow)
    0x48, 0x29, 0xd8,
    0x9c, 0x5f, // pushfq; pop rdi
    // INC RCX (must preserve CF!)
    0x48, 0xff, 0xc1,
    0x9c, 0x41, 0x58, // pushfq; pop r8
    // CMP RDX, RCX; JGE +4; ADD R9, 1; ...
    0x49, 0xc7, 0xc1, 0x00, 0x00, 0x00, 0x00, // mov r9, 0
    0x48, 0x39, 0xca,                         // cmp rdx, rcx (positive > negative signed)
    0x7d, 0x04,                               // jge +4 (should be taken)
    0x49, 0x83, 0xc1, 0x01,                   // add r9, 1 (skipped)
    // Unsigned compare: JB (RDX < RCX unsigned because RCX = -4 = 0xffff...fffc!)
    0x72, 0x04,                               // jb +4 (should be taken)
    0x49, 0x83, 0xc1, 0x02,                   // add r9, 2 (skipped)
    // BT RDX, 0x38 + ADC R9, 0 + SHL R9, 1 (TempleOS GrUpdateScreen pattern!)
    0x48, 0x0f, 0xba, 0xe2, 0x38,
    0x49, 0x83, 0xd1, 0x00,
    0x49, 0xd1, 0xe1,
    // IMUL R10, RDX, 37; IMUL R10, RCX
    0x4c, 0x6b, 0xd2, 0x25,
    0x4c, 0x0f, 0xaf, 0xd1,
    // Memory store/load + MOVZX + MOVSXD + LEA
    0x48, 0xc7, 0xc5, 0x00, 0x00, 0x03, 0x00, // mov rbp, 0x30000
    0x4c, 0x89, 0x55, 0x00,                   // mov [rbp], r10
    0x4c, 0x0f, 0xb6, 0x5d, 0x00,             // movzx r11, byte [rbp]
    0x4c, 0x63, 0x65, 0x00,                   // movsxd r12, dword [rbp]
    0x4c, 0x8d, 0x6c, 0x9d, 0x10,             // lea r13, [rbp + rbx*4 + 0x10]
    // 32-bit XOR zero-extension + NEG + NOT + CQO + CDQE
    0x33, 0xc0,                               // xor eax, eax
    0x48, 0x83, 0xc0, 0xf9,                   // add rax, -7
    0x48, 0x99,                               // cqo
    0x48, 0xf7, 0xd8,                         // neg rax
    0x48, 0xf7, 0xd0,                         // not rax
    0x9c, 0x41, 0x5e,                         // pushfq; pop r14
    // Loop summing 1..25 (tests backward branch inside cached block + lazy flags!)
    0x41, 0xc7, 0xc7, 0x00, 0x00, 0x00, 0x00, // mov r15d, 0
    0x48, 0xc7, 0xc1, 0x19, 0x00, 0x00, 0x00, // mov rcx, 25
    // loop top:
    0x49, 0x01, 0xcf,                         // add r15, rcx
    0x48, 0xff, 0xc9,                         // dec rcx
    0x75, 0xf8,                               // jnz -8
    0xf4,                                     // hlt
  ];

  const opt = makeHarness(Cpu, Memory);
  const ref = makeHarness(Cpu, Memory);
  opt.mem.ram.set(prog, 0x20000);
  ref.mem.ram.set(prog, 0x20000);
  opt.cpu.ripLo = 0x20000;
  ref.cpu.ripLo = 0x20000;

  let guard = 0;
  while (!ref.cpu.halted && guard++ < 500) ref.cpu.step();
  guard = 0;
  while (!opt.cpu.halted && guard++ < 500) {
    if (opt.cpu.runBurst) opt.cpu.runBurst(64, 0);
    else opt.cpu.step();
  }

  assert.equal(opt.cpu.halted, true);
  assert.equal(ref.cpu.halted, true);
  assert.equal(opt.cpu.instructionsExecuted, ref.cpu.instructionsExecuted, 'Exact instruction count must match step() reference');
  assert.equal(opt.cpu.getRipHex(), ref.cpu.getRipHex(), 'Final RIP must match step() reference');
  if (opt.cpu._materializeFlags) opt.cpu._materializeFlags();
  assert.equal(opt.cpu.rflags, ref.cpu.rflags, 'Final RFLAGS must match step() reference');
  for (let r = 0; r < 16; r++) {
    assert.equal(opt.cpu.getRegBigInt(r), ref.cpu.getRegBigInt(r), `GPR ${r} mismatch vs step() reference`);
  }
  assert.equal(opt.cpu.getRegBigInt(15), 325n, 'Sum 1..25 should equal 325');
});

function installIdtHandler(mem, cpu, vector, handlerAddr) {
  const idtBase = 0x18000;
  cpu.idtrBaseLo = idtBase;
  cpu.idtrBaseHi = 0;
  cpu.idtrLimit = 0xfff;
  const off = idtBase + vector * 16;
  mem.view.setUint16(off + 0, handlerAddr & 0xffff, true);
  mem.view.setUint16(off + 2, 0x08, true); // CS
  mem.view.setUint8(off + 4, 0);           // IST
  mem.view.setUint8(off + 5, 0x8e);        // Present | 64-bit interrupt gate
  mem.view.setUint16(off + 6, (handlerAddr >>> 16) & 0xffff, true);
  mem.view.setUint32(off + 8, 0, true);
  mem.view.setUint32(off + 12, 0, true);
}

test('TF single-step, mid-block #PF, external PIC IRQ, and reset cache invalidation inside runBurst', () => {
  // 1. TF single-stepping must execute strictly 1 instruction per burst even over cached fused CMP+Jcc!
  {
    const { mem, cpu } = makeHarness(Cpu, Memory);
    // Warm the block cache first without TF:
    // 0x24000: mov rax, 5 (7B); cmp rax, 5 (4B); je +4 (2B); mov rbx, 99 (7B); hlt (1B)
    const prog = [
      0x48, 0xc7, 0xc0, 0x05, 0x00, 0x00, 0x00,
      0x48, 0x83, 0xf8, 0x05,
      0x74, 0x07,
      0x48, 0xc7, 0xc3, 0x63, 0x00, 0x00, 0x00,
      0xf4,
    ];
    mem.ram.set(prog, 0x24000);
    cpu.ripLo = 0x24000;
    cpu.runBurst(20, 0);
    assert.equal(cpu.halted, true);
    assert.equal(cpu.getRegBigInt(3), 0n);

    // Now set TF (bit 8 = 0x100) and re-run from 0x24000 with maxSteps=64; each burst must stop after 1 instruction!
    cpu.halted = false;
    cpu.ripLo = 0x24000;
    cpu.setRegBigInt(0, 0n);
    cpu.rflags |= 0x100;
    const d1 = cpu.runBurst(64, 0);
    assert.equal(d1, 1, 'TF must execute only 1 instruction (mov rax, 5)');
    assert.equal(cpu.ripLo, 0x24007);
    const d2 = cpu.runBurst(64, 0);
    assert.equal(d2, 1, 'TF must break fused CMP+Jcc and execute only CMP');
    assert.equal(cpu.ripLo, 0x2400b);
    const d3 = cpu.runBurst(64, 0);
    assert.equal(d3, 1, 'TF must execute Jcc alone');
    assert.equal(cpu.ripLo, 0x24014);
  }

  // 2. #PF fault mid-cached-block must save exact faulting RIP, CR2, and materialized RFLAGS
  {
    const { mem, cpu } = makeHarness(Cpu, Memory);
    installIdtHandler(mem, cpu, 14, 0x26000);
    // Handler at 0x26000: pop r8 (errorCode); pop r9 (faultRip); pop r10 (CS); pop r11 (RFLAGS); hlt
    mem.ram.set([0x41, 0x58, 0x41, 0x59, 0x41, 0x5a, 0x41, 0x5b, 0xf4], 0x26000);
    // Code at 0x25000:
    //   mov rax, 0x50000000 (unmapped!) -> 48 c7 c0 00 00 00 50 (7B)
    //   xor rbx, rbx (sets ZF=1 lazily!) -> 48 31 db (3B)
    //   mov rcx, [rax] (FAULTS at 0x2500a!) -> 48 8b 08 (3B)
    //   hlt -> f4
    mem.ram.set([
      0x48, 0xc7, 0xc0, 0x00, 0x00, 0x00, 0x50,
      0x48, 0x31, 0xdb,
      0x48, 0x8b, 0x08,
      0xf4,
    ], 0x25000);
    cpu.ripLo = 0x25000;
    cpu.runBurst(64, 0); // hits #PF and enters handler
    cpu.runBurst(64, 0); // runs handler to hlt
    assert.equal(cpu.halted, true);
    assert.equal(cpu.getRegBigInt(9), 0x2500an, '#PF must report exact faulting RIP inside cached block');
    assert.equal(cpu.cr2Lo >>> 0, 0x50000000, '#PF must set CR2 to faulting linear address');
    assert.equal((Number(cpu.getRegBigInt(11)) & 0x40) !== 0, true, '#PF must materialize lazy ZF=1 before pushing RFLAGS');
  }

  // 3. External PIC IRQ mid-burst + reset invalidation
  {
    const { mem, pic, cpu } = makeHarness(Cpu, Memory);
    // Map PIC master base to vector 0x20, unmask IRQ0
    pic.ioWrite8(0x20, 0x11);
    pic.ioWrite8(0x21, 0x20);
    pic.ioWrite8(0x21, 0x04);
    pic.ioWrite8(0x21, 0x01);
    pic.ioWrite8(0x21, 0xfe);
    installIdtHandler(mem, cpu, 0x20, 0x27000);
    // IRQ0 handler: mov r12, 0x42; iretq
    mem.ram.set([0x49, 0xc7, 0xc4, 0x42, 0x00, 0x00, 0x00, 0x48, 0xcf], 0x27000);
    // Guest starts with IF=0 and IRQ0 pending: nop; sti; hlt; mov r13, 0x99; hlt
    cpu.rflags = 0x002;
    mem.ram.set([0x90, 0xfb, 0xf4, 0x49, 0xc7, 0xc5, 0x99, 0x00, 0x00, 0x00, 0xf4], 0x27100);
    cpu.ripLo = 0x27100;
    pic.raiseIrq(0);
    cpu.runBurst(20, 0);
    assert.equal(cpu.getRegBigInt(12), 0x42n, 'PIC IRQ0 must wake HLT after STI shadow inside runBurst');
    assert.equal(cpu.getRegBigInt(13), 0x99n, 'IRETQ must resume guest code after HLT');
    assert.equal(cpu.instructionsExecuted, 7, 'Exact instruction count across STI shadow + HLT + IRQ + IRETQ');

    // Reset cache invalidation: overwrite cached code directly in RAM bypassing write notifier, then flush cache
    mem.ram.set([0x48, 0xc7, 0xc0, 0x11, 0x00, 0x00, 0x00, 0xf4], 0x28000);
    cpu.halted = false;
    cpu.ripLo = 0x28000;
    cpu.runBurst(10, 0);
    assert.equal(cpu.getRegBigInt(0), 0x11n);
    // Simulate snapshot restore: raw RAM load + cache flush
    mem.ram[0x28003] = 0x77;
    cpu.decodeCache.flush();
    cpu.halted = false;
    cpu.ripLo = 0x28000;
    cpu.runBurst(10, 0);
    assert.equal(cpu.getRegBigInt(0), 0x77n, 'DecodeCache.flush() on reset must drop all stale blocks');
  }
});

test('Randomized differential fuzz: optimized Cpu matches single-instruction step() interpreter across 200 seeded programs and burst sizes', () => {
  let seed = 0x5eedcafe;
  const rand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return seed >>> 0;
  };
  const pick = (arr) => arr[rand() % arr.length];
  // Safe register pool avoiding RSP (4) and RBP (5) so stack ops stay valid
  const regs = [0, 1, 2, 3, 6, 7, 8, 9, 10, 11];
  const aluOps = [0x01, 0x09, 0x11, 0x19, 0x21, 0x29, 0x31, 0x39]; // ADD,OR,ADC,SBB,AND,SUB,XOR,CMP
  const burstSizes = [1, 2, 3, 7, 64];

  for (let trial = 0; trial < 200; trial++) {
    const opt = makeHarness(Cpu, Memory);
    const ref = makeHarness(Cpu, Memory);
    const base = 0x20000;
    const dataBase = 0x30000;

    // Seed initial GPRs & data page identically
    for (const r of regs) {
      const lo = rand() | 0;
      const hi = pick([0, -1, 0x7fffffff, -0x80000000, rand() | 0]);
      opt.cpu.gprLo[r] = lo; opt.cpu.gprHi[r] = hi;
      ref.cpu.gprLo[r] = lo; ref.cpu.gprHi[r] = hi;
    }
    opt.cpu.setRegBigInt(5, BigInt(dataBase));
    ref.cpu.setRegBigInt(5, BigInt(dataBase));
    for (let i = 0; i < 128; i++) {
      const b = rand() & 0xff;
      opt.mem.ram[dataBase + i] = b;
      ref.mem.ram[dataBase + i] = b;
    }

    const code = [];
    const emit = (...bytes) => code.push(...bytes);
    const emitRex = (w, r, b) => emit(0x40 | (w ? 8 : 0) | ((r >> 3) << 2) | (b >> 3));

    // Generate 16 random instructions including fused CMP/TEST+Jcc, dead/live INC/DEC, shifts, IMUL, BT, mem ops
    for (let k = 0; k < 16; k++) {
      const choice = rand() % 11;
      const d = pick(regs);
      const s = pick(regs);
      if (choice === 0) {
        // 64-bit ALU r64, r64
        emitRex(1, s, d);
        emit(pick(aluOps), 0xc0 | ((s & 7) << 3) | (d & 7));
      } else if (choice === 1) {
        // 64-bit ALU r64, imm8
        const sub = rand() % 8;
        emitRex(1, 0, d);
        emit(0x83, 0xc0 | (sub << 3) | (d & 7), rand() & 0xff);
      } else if (choice === 2) {
        // 32-bit ALU r32, r32
        emitRex(0, s, d);
        emit(pick(aluOps), 0xc0 | ((s & 7) << 3) | (d & 7));
      } else if (choice === 3) {
        // INC/DEC r64 (exercises dead-flags optimization AND live-CF preservation!)
        emitRex(1, 0, d);
        emit(0xff, 0xc0 | ((rand() & 1) << 3) | (d & 7));
      } else if (choice === 4) {
        // Fused CMP r64, r64 + Jcc +3 (skips 3-byte NOT r64 if taken) for ALL 16 cc!
        const cc = rand() & 15;
        emitRex(1, s, d);
        emit(0x39, 0xc0 | ((s & 7) << 3) | (d & 7));
        emit(0x70 | cc, 0x03);
        emitRex(1, 0, d);
        emit(0xf7, 0xd0 | (d & 7)); // NOT r64 (3 bytes)
      } else if (choice === 5) {
        // Fused TEST r64, r64 + Jcc +3
        const cc = rand() & 15;
        emitRex(1, s, d);
        emit(0x85, 0xc0 | ((s & 7) << 3) | (d & 7));
        emit(0x70 | cc, 0x03);
        emitRex(1, 0, d);
        emit(0xf7, 0xd0 | (d & 7));
      } else if (choice === 6) {
        // Shift SHL/SHR/SAR r64, imm8 across edge counts including 0, 1, 31, 32, 33, 63
        const sub = pick([4, 5, 7]);
        const cnt = pick([0, 1, 2, 7, 31, 32, 33, 63]);
        emitRex(1, 0, d);
        emit(0xc1, 0xc0 | (sub << 3) | (d & 7), cnt);
      } else if (choice === 7) {
        // IMUL r64, r64 or 1-op IMUL
        if (rand() & 1) {
          emitRex(1, d, s);
          emit(0x0f, 0xaf, 0xc0 | ((d & 7) << 3) | (s & 7));
        } else {
          emitRex(1, 0, s);
          emit(0xf7, 0xe8 | (s & 7));
        }
      } else if (choice === 8) {
        // BT/BTS/BTR/BTC r64, imm8
        const sub = pick([4, 5, 6, 7]);
        emitRex(1, 0, d);
        emit(0x0f, 0xba, 0xc0 | (sub << 3) | (d & 7), rand() & 63);
      } else if (choice === 9) {
        // Memory store + load via [RBP + off] (8/32/64-bit + MOVSX/MOVZX)
        const off = (rand() & 7) * 8;
        emitRex(1, s, 5);
        emit(0x89, 0x45 | ((s & 7) << 3), off); // mov [rbp+off], s
        emitRex(1, d, 5);
        emit(0x0f, pick([0xb6, 0xbe]), 0x45 | ((d & 7) << 3), off); // movzx/movsx d, byte [rbp+off]
      } else {
        // PUSH s; POP d
        if (s >= 8) emit(0x41);
        emit(0x50 | (s & 7));
        if (d >= 8) emit(0x41);
        emit(0x58 | (d & 7));
      }
    }
    emit(0xf4); // HLT

    opt.mem.ram.set(code, base);
    ref.mem.ram.set(code, base);
    opt.cpu.ripLo = base;
    ref.cpu.ripLo = base;

    const bSize = burstSizes[trial % burstSizes.length];
    let g = 0;
    while (!ref.cpu.halted && g++ < 200) ref.cpu.step();
    g = 0;
    while (!opt.cpu.halted && g++ < 200) opt.cpu.runBurst(bSize, 0);

    assert.equal(opt.cpu.halted, true, `trial ${trial} (burst=${bSize}) did not halt`);
    assert.equal(opt.cpu.instructionsExecuted, ref.cpu.instructionsExecuted, `trial ${trial} instr count mismatch`);
    assert.equal(opt.cpu.getRipHex(), ref.cpu.getRipHex(), `trial ${trial} RIP mismatch`);
    opt.cpu._materializeFlags();
    // Compare all architectural status flags (CF, PF, AF, ZF, SF, OF; note IMUL leaves SF/ZF/AF/PF undefined,
    // so if last op wasn't IMUL all match; our ref & opt match identically on all bits including IMUL!)
    assert.equal(opt.cpu.rflags, ref.cpu.rflags, `trial ${trial} (burst=${bSize}) RFLAGS mismatch: opt=0x${opt.cpu.rflags.toString(16)} ref=0x${ref.cpu.rflags.toString(16)}`);
    for (let r = 0; r < 16; r++) {
      assert.equal(opt.cpu.getRegBigInt(r), ref.cpu.getRegBigInt(r), `trial ${trial} (burst=${bSize}) GPR ${r} mismatch`);
    }
  }
});

test('Regression: 64-bit SHR/SAR by exactly 32 sets CF from bit 31 in both step() and runBurst()', () => {
  for (const mode of ['step', 'burst']) {
    const { mem, cpu } = makeHarness(Cpu, Memory);
    // RAX = 0x00000000_80000000 (bit 31 = 1, bit 63 = 0)
    // RBX = 0x80000000_00000000 (bit 31 = 0, bit 63 = 1)
    cpu.setRegBigInt(0, 0x0000000080000000n);
    cpu.setRegBigInt(3, 0x8000000000000000n);
    // shr rax, 32 (CF must be 1); pushfq; pop r8
    // sar rbx, 32 (CF must be 0, rbx = 0xffffffff80000000); pushfq; pop r9; hlt
    mem.ram.set([
      0x48, 0xc1, 0xe8, 0x20, 0x9c, 0x41, 0x58,
      0x48, 0xc1, 0xfb, 0x20, 0x9c, 0x41, 0x59,
      0xf4,
    ], 0x20000);
    cpu.ripLo = 0x20000;
    if (mode === 'step') { while (!cpu.halted) cpu.step(); }
    else { cpu.runBurst(20, 0); }
    assert.equal(cpu.getRegBigInt(0), 0n);
    assert.equal(Number(cpu.getRegBigInt(8)) & 1, 1, `${mode}: SHR by 32 must set CF from bit 31`);
    assert.equal(cpu.getRegBigInt(3), 0xffffffff80000000n);
    assert.equal(Number(cpu.getRegBigInt(9)) & 1, 0, `${mode}: SAR by 32 must set CF from bit 31 (not bit 63)`);
  }
});
