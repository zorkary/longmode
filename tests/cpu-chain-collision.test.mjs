import test from 'node:test';
import assert from 'node:assert/strict';
import { Memory } from '../src/core/memory.js';
import { Cpu } from '../src/core/cpu/cpu.js';
import { DualPic } from '../src/core/devices/pic.js';
import { MAX_POOL_OPS, MAX_BLOCK_OPS } from '../src/core/cpu/decode-cache.js';

function makeEnv({ ramSize = 2 << 20, unmapVPage = -1 } = {}) {
  const mem = new Memory({ ramSize });
  const pic = new DualPic();
  const cpu = new Cpu({ memory: mem, pic });
  for (const a of [0x10000, 0x11000, 0x12000]) mem.view.setUint32(a, a + 0x1000 + 3, true);
  for (let p = 0; p < 512; p++) {
    if (p === unmapVPage) continue;
    mem.view.setUint32(0x13000 + 8 * p, (p << 12) | 3, true);
  }
  cpu.cr3Lo = mem.cr3 = 0x10000;
  mem.pagingEnabled = true;
  mem.flushTlb();
  cpu.cr0 = 0x80050033;
  cpu.cr4 = 0x620;
  cpu.efer = 0xd01;
  cpu.rflags = 0x202;
  cpu.gprLo[4] = 0x1e000; // RSP
  return { mem, pic, cpu };
}

function findCollidingAddr(cpu, startAddr, minAddr, maxAddr) {
  const targetSlot = cpu.decodeCache.hashSlot(startAddr, 0);
  for (let addr = minAddr; addr < maxAddr; addr++) {
    if (addr !== startAddr && cpu.decodeCache.hashSlot(addr, 0) === targetSlot) {
      return addr;
    }
  }
  throw new Error(`No colliding address found for 0x${startAddr.toString(16)}`);
}

function writeRel32(mem, from, opcodeBytes, to) {
  for (let i = 0; i < opcodeBytes.length; i++) mem.ram[from + i] = opcodeBytes[i];
  const nextRip = from + opcodeBytes.length + 4;
  mem.view.setInt32(from + opcodeBytes.length, to - nextRip, true);
}

function runSteps(cpu, count, fast) {
  if (!fast) {
    let done = 0;
    while (done < count && !cpu.halted) {
      if (!cpu.step()) break;
      done++;
    }
    return done;
  }
  let rem = count;
  let total = 0;
  while (rem > 0 && !cpu.halted) {
    const d = cpu.runBurst(rem);
    if (d === 0) break;
    rem -= d;
    total += d;
  }
  return total;
}

function assertParity(ref, fast, label) {
  ref.cpu._materializeFlags();
  fast.cpu._materializeFlags();
  assert.equal(fast.cpu.ripLo, ref.cpu.ripLo, `${label}: ripLo`);
  assert.equal(fast.cpu.ripHi, ref.cpu.ripHi, `${label}: ripHi`);
  assert.equal(fast.cpu.rflags, ref.cpu.rflags, `${label}: rflags`);
  assert.equal(fast.cpu.instructionsExecuted, ref.cpu.instructionsExecuted, `${label}: instructionsExecuted`);
  assert.equal(fast.cpu.halted, ref.cpu.halted, `${label}: halted`);
  for (let i = 0; i < 16; i++) {
    assert.equal(fast.cpu.gprLo[i], ref.cpu.gprLo[i], `${label}: gprLo[${i}]`);
    assert.equal(fast.cpu.gprHi[i], ref.cpu.gprHi[i], `${label}: gprHi[${i}]`);
  }
}

test('DecodeCache same-slot JMP collision and non-collision control match step() across budgets and flags', () => {
  const probe = makeEnv();
  const a = 0x20000;
  const bCollide = findCollidingAddr(probe.cpu, a, a + 16, 0x1f0000);
  const c = 0x100;
  const d = 0x200;

  for (const offset of [0, 1]) {
    const b = bCollide + offset;
    for (const budget of [1, 2, 3, 4, 8]) {
      const ref = makeEnv();
      const fast = makeEnv();
      for (const env of [ref, fast]) {
        // Seed flags via `cmp rax, rbx` at a-3? Put `add rax, 1` before jump? Keep exact 3-jump chain for budget=3 parity too!
        writeRel32(env.mem, a, [0xe9], b);
        writeRel32(env.mem, b, [0xe9], c);
        writeRel32(env.mem, c, [0xe9], d);
        env.mem.ram[d] = 0xf4; // HLT
        env.cpu.ripLo = a;
        env.cpu.rflags = 0x247; // CF=1, PF=1, ZF=1, IF=1
      }
      runSteps(ref.cpu, budget, false);
      runSteps(fast.cpu, budget, true);
      assertParity(ref, fast, `jmp offset=${offset} budget=${budget}`);
      if (budget === 3) {
        assert.equal(fast.cpu.ripLo, d);
      } else if (budget >= 4) {
        assert.equal(fast.cpu.halted, true);
        assert.equal(fast.cpu.ripLo, d + 1);
      }
    }
  }
});

test('DecodeCache same-slot taken JCC, fall-through JCC, and CALL collisions match step() including RFLAGS', () => {
  const probe = makeEnv();
  const a = 0x20000;
  const bCollide = findCollidingAddr(probe.cpu, a, a + 32, 0x1f0000);
  const c = 0x24000;
  const d = 0x25000;

  // 1. Taken JCC (fused CMP r64, r64 + JE rel32) colliding with target slot + non-collision control
  for (const offset of [0, 1]) {
    const b = bCollide + offset;
    for (const budget of [1, 2, 3, 4, 5, 10]) {
      const ref = makeEnv();
      const fast = makeEnv();
      for (const env of [ref, fast]) {
        // At a: 48 39 c0 (cmp rax, rax -> ZF=1), 0f 84 rel32 (je b)
        env.mem.ram.set([0x48, 0x39, 0xc0], a);
        writeRel32(env.mem, a + 3, [0x0f, 0x84], b);
        // At b: 48 83 c0 07 (add rax, 7), e9 rel32 (jmp c)
        env.mem.ram.set([0x48, 0x83, 0xc0, 0x07], b);
        writeRel32(env.mem, b + 4, [0xe9], c);
        // At c: 48 83 c0 05 (add rax, 5), f4 (hlt)
        env.mem.ram.set([0x48, 0x83, 0xc0, 0x05, 0xf4], c);
        env.cpu.ripLo = a;
        env.cpu.gprLo[0] = 10;
      }
      runSteps(ref.cpu, budget, false);
      runSteps(fast.cpu, budget, true);
      assertParity(ref, fast, `jcc-taken offset=${offset} budget=${budget}`);
      if (budget >= 6) assert.equal(fast.cpu.gprLo[0], 22);
    }
  }

  // 2. Fall-through JCC colliding with source slot!
  // Find a canonical 48-bit 4 GiB boundary (0x0000_H_fffffffb -> 0x0000_(H+1)_00000000)
  // where a 5-byte non-taken JCC (`0f 85 rel32`, or `cmp` + 2-byte `jne`) at (startLo, H)
  // falls through to (0, H + 1) that hashes to the EXACT same DecodeCache slot!
  let fallH = -1;
  const fallStartLo = -5 | 0; // 0xfffffffb (3B `cmp rax, rax` + 2B `jne +0x20` = 5 bytes -> wraps cleanly to 0x00000000 in H+1)
  for (let h = 1; h < 0x7ff0; h++) {
    if (probe.cpu.decodeCache.hashSlot(fallStartLo, h) === probe.cpu.decodeCache.hashSlot(0, h + 1)) {
      fallH = h;
      break;
    }
  }
  assert.ok(fallH > 0, 'must find a canonical 48-bit same-slot fall-through pair');

  function map4k(mem, vLo, vHi, physPage, nextPtAlloc) {
    const pml4Idx = (vHi >>> 7) & 0x1ff;
    const pdptIdx = ((vHi & 0x7f) << 2) | (vLo >>> 30);
    const pdIdx = (vLo >>> 21) & 0x1ff;
    const ptIdx = (vLo >>> 12) & 0x1ff;
    const ensureTable = (base, idx) => {
      let entry = mem.view.getUint32(base + idx * 8, true);
      if ((entry & 1) === 0) {
        const tbl = nextPtAlloc.addr;
        nextPtAlloc.addr += 0x1000;
        mem.view.setUint32(base + idx * 8, tbl | 3, true);
        return tbl;
      }
      return entry & ~0xfff;
    };
    const pdpt = ensureTable(0x10000, pml4Idx);
    const pd = ensureTable(pdpt, pdptIdx);
    const pt = ensureTable(pd, pdIdx);
    mem.view.setUint32(pt + ptIdx * 8, (physPage << 12) | 3, true);
  }

  for (const hOffset of [0, 1]) {
    const h = fallH + hOffset;
    for (const budget of [1, 2, 3, 4, 6, 10]) {
      const ref = makeEnv();
      const fast = makeEnv();
      for (const env of [ref, fast]) {
        const alloc = { addr: 0x40000 };
        // Map (0xfffff000, h) -> phys page 0x50 (0x50000), and (0x00000000, h + 1) -> phys page 0x51 (0x51000)
        map4k(env.mem, 0xfffff000 | 0, h, 0x50, alloc);
        map4k(env.mem, 0, h + 1, 0x51, alloc);
        env.mem.flushTlb();
        // At (0xfffffffb, h) == phys 0x50ffb: cmp rax, rax (3B); jne +0x20 (2B, not taken -> falls through to (0, h+1)!)
        env.mem.ram.set([0x48, 0x39, 0xc0, 0x75, 0x20], 0x50ffb);
        // At (0x00000000, h + 1) == phys 0x51000 (SAME slot as (0xfffffffb, h) when hOffset === 0!):
        // add rax, 1; cmp rbx, rbx; jne +0x10 (falls through again!); add rax, 9; hlt
        env.mem.ram.set([0x48, 0x83, 0xc0, 0x01, 0x48, 0x39, 0xdb, 0x75, 0x10, 0x48, 0x83, 0xc0, 0x09, 0xf4], 0x51000);
        env.cpu.ripLo = fallStartLo;
        env.cpu.ripHi = h;
        env.cpu.gprLo[0] = 5;
      }
      runSteps(ref.cpu, budget, false);
      runSteps(fast.cpu, budget, true);
      assertParity(ref, fast, `jcc-fallthrough hOffset=${hOffset} budget=${budget}`);
      if (budget >= 7) {
        assert.equal(fast.cpu.gprLo[0], 15);
        assert.equal(fast.cpu.halted, true);
      }
    }
  }

  // 3. Same-slot CALL rel32 collision + RET + non-collision control
  for (const offset of [0, 1]) {
    const callee = bCollide + offset;
    for (const budget of [1, 2, 3, 4, 5, 10]) {
      const ref = makeEnv();
      const fast = makeEnv();
      for (const env of [ref, fast]) {
        // At a: call callee; add rax, 100; hlt
        writeRel32(env.mem, a, [0xe8], callee);
        env.mem.ram.set([0x48, 0x83, 0xc0, 0x64, 0xf4], a + 5);
        // At callee (same slot as a when offset===0): call d; add rax, 1; ret
        writeRel32(env.mem, callee, [0xe8], d);
        env.mem.ram.set([0x48, 0x83, 0xc0, 0x01, 0xc3], callee + 5);
        // At d: add rax, 42; ret
        env.mem.ram.set([0x48, 0x83, 0xc0, 0x2a, 0xc3], d);
        env.cpu.ripLo = a;
        env.cpu.gprLo[0] = 0;
      }
      runSteps(ref.cpu, budget, false);
      runSteps(fast.cpu, budget, true);
      assertParity(ref, fast, `call-collision offset=${offset} budget=${budget}`);
      if (budget >= 8) assert.equal(fast.cpu.gprLo[0], 143);
    }
  }
});

test('DecodeCache preserves real self-loop chaining, handles pool wrap mid-link, SMC invalidation, and unmapped budget boundaries', () => {
  // 1. Real self-loop (`a -> a`) must stay linked in bTakenSlot[slot] === slot and match step()
  const a = 0x20000;
  // Loop: 48 83 c0 03 (add rax, 3); 48 ff c9 (dec rcx); 75 f7 (jne -9 -> a); f4 (hlt)
  const selfLoop = new Uint8Array([0x48, 0x83, 0xc0, 0x03, 0x48, 0xff, 0xc9, 0x75, 0xf7, 0xf4]);
  for (const budget of [1, 2, 3, 4, 6, 9, 15, 40]) {
    const ref = makeEnv();
    const fast = makeEnv();
    for (const env of [ref, fast]) {
      env.mem.ram.set(selfLoop, a);
      env.cpu.ripLo = a;
      env.cpu.gprLo[0] = 0;
      env.cpu.gprLo[1] = 10; // 10 iterations
    }
    runSteps(ref.cpu, budget, false);
    runSteps(fast.cpu, budget, true);
    assertParity(ref, fast, `real-self-loop budget=${budget}`);
    if (budget >= 15) {
      const slot = fast.cpu.decodeCache.hashSlot(a, 0);
      assert.equal(fast.cpu.decodeCache.bTakenSlot[slot], slot, 'real self-loop must remain directly self-linked');
    }
  }

  // 2. DecodeCache pool wrap during target link + SMC invalidation
  const refW = makeEnv();
  const fastW = makeEnv();
  for (const env of [refW, fastW]) {
    // a: add rax, 1; jmp b;  b: add rax, 2; jmp c;  c: add rax, 4; hlt
    env.mem.ram.set([0x48, 0x83, 0xc0, 0x01], 0x20000);
    writeRel32(env.mem, 0x20004, [0xe9], 0x21000);
    env.mem.ram.set([0x48, 0x83, 0xc0, 0x02], 0x21000);
    writeRel32(env.mem, 0x21004, [0xe9], 0x22000);
    env.mem.ram.set([0x48, 0x83, 0xc0, 0x04, 0xf4], 0x22000);
    env.cpu.ripLo = 0x20000;
  }
  // Force poolTop right below wrap threshold so decoding block `a` succeeds, then linking `b` triggers flush()!
  fastW.cpu.decodeCache.poolTop = MAX_POOL_OPS - MAX_BLOCK_OPS - 1;
  const flushesBefore = fastW.cpu.decodeCache.flushes;
  runSteps(refW.cpu, 20, false);
  runSteps(fastW.cpu, 20, true);
  assertParity(refW, fastW, 'cache-pool-wrap');
  assert.ok(fastW.cpu.decodeCache.flushes > flushesBefore, 'expected cache pool wrap flush during link');

  // Now patch 0x22000 (`add rax, 4` -> `add rax, 40`) via SMC and re-run from 0x20000!
  for (const env of [refW, fastW]) {
    env.mem.write8(0x22003, 0, 40);
    env.cpu.halted = false;
    env.cpu.ripLo = 0x20000;
    env.cpu.gprLo[0] = 0;
  }
  runSteps(refW.cpu, 20, false);
  runSteps(fastW.cpu, 20, true);
  assertParity(refW, fastW, 'post-wrap-smc');
  assert.equal(fastW.cpu.gprLo[0], 43);

  // 3. Exact budget stop on jump to unmapped page must NOT fire premature #PF; next step delivers #PF
  const refPf = makeEnv({ unmapVPage: 0x30 }); // 0x30000 unmapped
  const fastPf = makeEnv({ unmapVPage: 0x30 });
  for (const env of [refPf, fastPf]) {
    writeRel32(env.mem, 0x20000, [0xe9], 0x30000);
    // Minimal IDT #PF handler at 0x20500 (HLT)
    const idt = 0x16000;
    const e = idt + 14 * 16;
    env.mem.view.setUint16(e + 0, 0x0500, true);
    env.mem.view.setUint16(e + 2, 0x08, true);
    env.mem.ram[e + 5] = 0x8e;
    env.mem.view.setUint16(e + 6, 0x0002, true);
    env.mem.ram[0x20500] = 0xf4;
    env.cpu.idtrBaseLo = idt;
    env.cpu.idtrLimit = 0xfff;
    env.cpu.ripLo = 0x20000;
  }
  // Stop after 1 instruction (the JMP itself): RIP must be 0x30000, NO #PF delivered yet!
  runSteps(refPf.cpu, 1, false);
  runSteps(fastPf.cpu, 1, true);
  assertParity(refPf, fastPf, 'jmp-to-unmapped budget=1');
  assert.equal(fastPf.cpu.ripLo, 0x30000);
  assert.equal(fastPf.cpu.cr2Lo, 0);

  // Now execute next instruction -> delivers #PF cleanly to 0x20500 with CR2=0x30000
  runSteps(refPf.cpu, 2, false);
  runSteps(fastPf.cpu, 2, true);
  assertParity(refPf, fastPf, 'jmp-to-unmapped #PF');
  assert.equal(fastPf.cpu.cr2Lo, 0x30000);
  assert.equal(fastPf.cpu.halted, true);
});
