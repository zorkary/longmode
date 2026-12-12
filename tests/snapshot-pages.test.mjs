import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { Memory } from '../src/core/memory.js';
import { Cpu } from '../src/core/cpu/cpu.js';
import { DualPic } from '../src/core/devices/pic.js';
import { TempleMachine } from '../src/core/machine.js';
import {
  encodeSnapshot, parseSnapshot, SNAPSHOT_VERSION, SNAPSHOT_PAGED_VERSION,
} from '../src/core/snapshot.js';
import { GROUP_BYTES, createPageReader, sharedPageReader } from '../src/core/snapshot-pages.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');

function minimalHeader(ramSize, extra = {}) {
  return {
    guest: 'test',
    ramSize,
    cpu: {
      gpr: Object.fromEntries('rax rcx rdx rbx rsp rbp rsi rdi r8 r9 r10 r11 r12 r13 r14 r15'.split(' ').map((k) => [k, '0'])),
      rip: '0000000000020000',
      rflags: 0x202,
      cr0: 0x80050033,
      cr2: '0',
      cr3: '0000000000010000',
      cr4: 0x620,
      efer: 0xd01,
      segments: {
        es: { sel: 0x10 }, cs: { sel: 0x08 }, ss: { sel: 0x10 },
        ds: { sel: 0x10 }, fs: { sel: 0x10, base: '0' }, gs: { sel: 0x10, base: '0' },
        tr: { sel: 0x18, base: '0', limit: 0x67 },
      },
      gdt: { base: '0', limit: 0x3f },
      idt: { base: '0', limit: 0xfff },
    },
    ...extra,
  };
}

test('TOSNAP v2 paged format rejects v1-only readers, duplicate/overlapping mappings, and missing page reader', async () => {
  const ramSize = 4 * GROUP_BYTES; // 512 KiB = 128 pages (4 groups of 32 pages)
  const hotPage = new Uint8Array(4096).fill(0xaa);
  const coldGroup0 = new Uint8Array(GROUP_BYTES);
  coldGroup0.fill(0x55, 2 * 4096, 3 * 4096); // page 2 is cold

  const validCold = [{ index: 0, mask: (1 << 2) >>> 0, hash: sha(coldGroup0) }];
  const { bytes, header } = await encodeSnapshot(
    minimalHeader(ramSize, { coldGroups: validCold }),
    hotPage,
    new Uint32Array([1, 0]), // page 1 is hot
  );

  // Binary format version MUST be 2 so older v1-only readers reject incomplete RAM loudly!
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(4, true), SNAPSHOT_PAGED_VERSION);
  assert.equal(header.formatVersion, SNAPSHOT_PAGED_VERSION);

  const parsed = await parseSnapshot(bytes, { verifyHash: true });
  assert.equal(parsed.header.formatVersion, SNAPSHOT_PAGED_VERSION);

  // Tampering binary version back to 1 with coldGroups present MUST fail loudly
  const downgraded = new Uint8Array(bytes);
  const dView = new DataView(downgraded.buffer);
  dView.setUint32(4, SNAPSHOT_VERSION, true);
  await assert.rejects(() => parseSnapshot(downgraded), /Header version mismatch|v1|coldGroups/i);

  // Overlapping hot page 1 and cold mask bit 1 MUST be rejected at encode time
  await assert.rejects(
    () => encodeSnapshot(
      minimalHeader(ramSize, { coldGroups: [{ index: 0, mask: (1 << 1) | (1 << 2), hash: sha(coldGroup0) }] }),
      hotPage,
      new Uint32Array([1, 0]),
    ),
    /overlaps hot snapshot page/i,
  );

  // Duplicate hot page mappings MUST be rejected
  await assert.rejects(
    () => encodeSnapshot(minimalHeader(ramSize), hotPage, new Uint32Array([1, 0, 1, 0])),
    /Duplicate sparse page mapping/i,
  );

  // Duplicate cold group index MUST be rejected
  await assert.rejects(
    () => encodeSnapshot(
      minimalHeader(ramSize, { coldGroups: [validCold[0], validCold[0]] }),
      hotPage,
      new Uint32Array([1, 0]),
    ),
    /Invalid coldGroup/i,
  );

  // Out-of-range cold group index MUST be rejected
  await assert.rejects(
    () => encodeSnapshot(
      minimalHeader(ramSize, { coldGroups: [{ index: 4, mask: 1, hash: sha(coldGroup0) }] }),
      hotPage,
      new Uint32Array([1, 0]),
    ),
    /Invalid coldGroup/i,
  );

  // TempleMachine.init with v2 paged snapshot but no readSnapshotPage MUST fail loudly
  const vm = new TempleMachine();
  await assert.rejects(() => vm.init(bytes, null), /Missing snapshot page reader/i);
  vm.dispose();
});

test('createPageReader loads cold pages on miss without overwriting hot, zero-initialized, or written pages (including aliases, page tables, boundaries, and code)', () => {
  const ramSize = 2 * 1024 * 1024;
  const mem = new Memory({ ramSize });

  // Group 1 covers physical pages 32..63 (0x20000..0x3FFFF)
  // Group 2 covers physical pages 64..95 (0x40000..0x5FFFF)
  // Layout inside Group 1:
  //   page 32 (0x20000): hot code page (already populated, NOT in cold mask)
  //   page 33 (0x21000): cold code page (in cold mask, contains `mov eax, 0x12345678; hlt`)
  //   page 34 (0x22000): initially zero page (NOT in cold mask, written by guest BEFORE group 1 miss!)
  //   page 35 (0x23000): cold page table (PT) loaded on page-table walk!
  //   page 63 (0x3F000): cold page at top of Group 1 (for cross-group boundary test with page 64!)
  // Layout inside Group 2:
  //   page 64 (0x40000): cold data page accessed via alias 0x40000000 AND via cross-page qword at 0x3FFFC!
  const g1 = new Uint8Array(GROUP_BYTES);
  // Put poison bytes on hot page 32 and zero page 34 inside g1 to prove mask protects them!
  g1.fill(0xee, 0 * 4096, 1 * 4096); // page 32 poison
  g1.fill(0xdd, 2 * 4096, 3 * 4096); // page 34 poison
  // Cold code on page 33 (offset 1*4096 in g1): b8 78 56 34 12 f4 (mov eax, 0x12345678; hlt)
  g1.set([0xb8, 0x78, 0x56, 0x34, 0x12, 0xf4], 1 * 4096);
  // Cold PT on page 35 (offset 3*4096 in g1): maps 0x40000000 -> phys 0x40000
  new DataView(g1.buffer).setUint32(3 * 4096, 0x40000 | 3, true);
  // Cold data at end of page 63 (offset 31*4096 + 4092): 0x11, 0x22, 0x33, 0x44
  g1.set([0x11, 0x22, 0x33, 0x44], 31 * 4096 + 4092);

  const g2 = new Uint8Array(GROUP_BYTES);
  // Cold data at start of page 64 (offset 0): 0x55, 0x66, 0x77, 0x88
  g2.set([0x55, 0x66, 0x77, 0x88], 0);

  // Set up hot page 32 and paging structures in pages 16..19 (group 0, hot)
  mem.ram.fill(0x90, 0x20000, 0x20008); // hot page 32 marker
  const PML4 = 0x10000, PDPT = 0x11000, PD0 = 0x12000, PT0 = 0x13000, PD1 = 0x14000;
  mem.view.setUint32(PML4, PDPT | 3, true);
  mem.view.setUint32(PDPT, PD0 | 3, true);
  mem.view.setUint32(PD0, PT0 | 3, true);
  for (let p = 0; p < 512; p++) mem.view.setUint32(PT0 + p * 8, (p << 12) | 3, true);
  // Alias at 0x40000000 uses COLD page table at phys 0x23000 (page 35 in Group 1)!
  mem.view.setUint32(PDPT + 8, PD1 | 3, true);
  mem.view.setUint32(PD1, 0x23000 | 3, true);

  mem.cr3 = PML4;
  mem.pagingEnabled = true;

  const groups = [
    { index: 1, mask: ((1 << 1) | (1 << 3) | (1 << 31)) >>> 0, hash: sha(g1) },
    { index: 2, mask: (1 << 0) >>> 0, hash: sha(g2) },
  ];
  const store = new Map([[1, g1], [2, g2]]);
  const loaded = [];
  mem.ensurePage = createPageReader(groups, mem.ram, (idx, digest) => {
    const b = store.get(idx);
    assert.equal(sha(b), digest);
    loaded.push(idx);
    return b;
  });
  mem.flushTlb();

  // Guest writes to initially-zero page 34 BEFORE Group 1 has ever been loaded!
  mem.write32(0x22000, 0, 0xcafebabe);
  assert.deepEqual(loaded, [], 'writing zero page not in cold mask must not trigger cold load');

  // Now read via non-identity alias 0x40000000:
  // 1) PT walk reads cold page 35 (loads Group 1!),
  // 2) TLB fill ensures physical page 64 (loads Group 2!)
  const aliasVal = mem.read32(0x40000000, 0);
  assert.equal(aliasVal, 0x88776655, 'alias read across cold PT + cold target page must return exact bytes');
  assert.deepEqual(loaded, [1, 2], 'both cold groups must load exactly once');

  // Verify hot page 32 and pre-written zero page 34 were NOT clobbered by Group 1 poison!
  assert.equal(mem.ram[0x20000], 0x90, 'hot page must never be overwritten by cold group load');
  assert.equal(mem.read32(0x22000, 0), 0xcafebabe, 'previously written zero page must never be overwritten');

  // Verify cross-page/cross-group 64-bit read spanning 0x3FFFC (Group 1 page 63) -> 0x40003 (Group 2 page 64)
  const pair = new Int32Array(2);
  mem.read64(0x3fffc, 0, pair);
  assert.equal(pair[0] >>> 0, 0x44332211);
  assert.equal(pair[1] >>> 0, 0x88776655);

  // Execute code fetched from cold page 33 (0x21000) via decodeBlock + runBurst!
  const cpu = new Cpu({ memory: mem, pic: new DualPic() });
  cpu.cr3Lo = PML4;
  cpu.ripLo = 0x21000;
  cpu.rflags = 0x202;
  cpu.runBurst(10);
  assert.equal(cpu.gprLo[0] >>> 0, 0x12345678);
  assert.equal(cpu.halted, true);
  assert.deepEqual(loaded, [1, 2], 'loaded cold groups must never be fetched twice');
});

test('sharedPageReader handles verified delivery, timeout, abort/corrupt error state, and sticky closure', () => {
  const sab = new SharedArrayBuffer(GROUP_BYTES + 4);
  const state = new Int32Array(sab, 0, 1);
  const data = new Uint8Array(sab, 4);

  // 1. Success path: request synchronously stores verified bytes and state=1 before Atomics.wait returns
  const readerOk = sharedPageReader(sab, () => {
    data.fill(0x7a);
    Atomics.store(state, 0, 1);
  }, 50);
  const got = readerOk(3, 'a'.repeat(64));
  assert.equal(got.length, GROUP_BYTES);
  assert.equal(got[0], 0x7a);

  // 2. Timeout path: nobody notifies state -> throws loudly and marks channel closed
  const readerTimeout = sharedPageReader(sab, () => {}, 5);
  assert.throws(() => readerTimeout(4, 'b'.repeat(64)), /unavailable or corrupt/i);
  assert.throws(() => readerTimeout(4, 'b'.repeat(64)), /Page channel closed/i);

  // 3. Explicit abort/corrupt path: host stores -1
  const readerAbort = sharedPageReader(sab, () => {
    Atomics.store(state, 0, -1);
  }, 50);
  assert.throws(() => readerAbort(5, 'c'.repeat(64)), /unavailable or corrupt/i);
  assert.throws(() => readerAbort(5, 'c'.repeat(64)), /Page channel closed/i);

  // 4. Reject bad buffer sizes
  assert.throws(() => sharedPageReader(new SharedArrayBuffer(64), () => {}), /Page channel unavailable/i);
});
