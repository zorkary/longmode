import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VgaDevice, VGA_WIDTH, VGA_HEIGHT } from '../src/core/devices/vga.js';
import { encodeSnapshot } from '../src/core/snapshot.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workerModuleUrl = pathToFileURL(path.resolve(__dirname, '../src/worker/emulator-worker.js')).href;

test('VgaDevice invalidates cache and advances frameVersion on actual visible register changes, ignoring unrelated/no-op writes', () => {
  const v = new VgaDevice();
  const out = new Uint8ClampedArray(VGA_WIDTH * VGA_HEIGHT * 4);

  // Paint pixel (0,0) blue (plane 0 bit 7 = 1) and pixel (8,0) green (plane 1 bit 7 = 1 at offset 1)
  v.ioWrite8(0x3c4, 2); v.ioWrite8(0x3c5, 1); v.memWrite8(0, 0x80);
  v.ioWrite8(0x3c4, 2); v.ioWrite8(0x3c5, 2); v.memWrite8(1, 0x80);
  v.renderRgba(out);
  assert.deepEqual([out[0], out[1], out[2]], [0, 0, 170], 'pixel (0,0) starts blue');
  assert.deepEqual([out[8 * 4], out[8 * 4 + 1], out[8 * 4 + 2]], [0, 170, 0], 'pixel (8,0) starts green');

  // 1. Attribute Color Plane Enable (0x3C0 idx 0x12): disabling plane 0 must dirty & bump frameVersion
  const vBeforePlane = v.frameVersion;
  v.ioRead8(0x3da); // reset flip-flop to index mode
  v.ioWrite8(0x3c0, 0x32); // PAS | 0x12
  v.ioWrite8(0x3c0, 0x0e); // disable plane 0
  assert.notEqual(v.frameVersion, vBeforePlane, 'plane-enable change must advance frameVersion');
  assert.equal(v.dirty, true);
  v.renderRgba(out);
  assert.deepEqual([out[0], out[1], out[2]], [0, 0, 0], 'pixel (0,0) becomes black with plane 0 disabled');
  assert.deepEqual([out[8 * 4], out[8 * 4 + 1], out[8 * 4 + 2]], [0, 170, 0], 'pixel (8,0) green unaffected');

  // No-op write to plane enable (same low 4 bits 0x0e, upper bits 0xf0) must NOT invalidate
  const vNoopPlane = v.frameVersion;
  v.ioRead8(0x3da);
  v.ioWrite8(0x3c0, 0x32);
  v.ioWrite8(0x3c0, 0xfe);
  assert.equal(v.frameVersion, vNoopPlane, 'unchanged low 4 plane-enable bits must not bump frameVersion');
  assert.equal(v.dirty, false);

  // Re-enable all 4 planes -> pixel (0,0) returns to blue
  v.ioRead8(0x3da);
  v.ioWrite8(0x3c0, 0x32);
  v.ioWrite8(0x3c0, 0x0f);
  assert.notEqual(v.frameVersion, vNoopPlane);
  v.renderRgba(out);
  assert.deepEqual([out[0], out[1], out[2]], [0, 0, 170], 'pixel (0,0) restored to blue');

  // 2. CRTC Start Address Low (0x3D4 idx 0x0D = 1): shifts offset 1 (green) to pixel (0,0)
  const vBeforeStart = v.frameVersion;
  v.ioWrite8(0x3d4, 0x0d);
  v.ioWrite8(0x3d5, 0x01);
  assert.notEqual(v.frameVersion, vBeforeStart, 'CRTC start-address change must advance frameVersion');
  assert.equal(v.dirty, true);
  v.renderRgba(out);
  assert.deepEqual([out[0], out[1], out[2]], [0, 170, 0], 'pixel (0,0) now reads offset 1 (green)');

  // Unrelated CRTC register (0x0E cursor high) and identical start address write must NOT bump frameVersion
  const vBeforeUnrelated = v.frameVersion;
  v.ioWrite8(0x3d4, 0x0e); v.ioWrite8(0x3d5, 0x55);
  v.ioWrite8(0x3d4, 0x0d); v.ioWrite8(0x3d5, 0x01); // same value
  assert.equal(v.frameVersion, vBeforeUnrelated, 'unrelated/no-op CRTC writes must not bump frameVersion');
  assert.equal(v.dirty, false);

  // 3. CRTC Stride/Offset (0x3D4 idx 0x13): changing from 0x28 (80 B) to 0x50 (160 B) must bump frameVersion
  v.ioWrite8(0x3d4, 0x0d); v.ioWrite8(0x3d5, 0x00); // back to startAddr 0
  v.ioWrite8(0x3c4, 2); v.ioWrite8(0x3c5, 4); v.memWrite8(160, 0x80); // red at byte 160 (row 2 under stride 80, row 1 under stride 160)
  v.renderRgba(out);
  const row1Px0 = VGA_WIDTH * 4;
  assert.deepEqual([out[row1Px0], out[row1Px0 + 1], out[row1Px0 + 2]], [0, 0, 0], 'row 1 px 0 black at stride 80');
  const vBeforeStride = v.frameVersion;
  v.ioWrite8(0x3d4, 0x13); v.ioWrite8(0x3d5, 0x50); // stride = 160 bytes
  assert.notEqual(v.frameVersion, vBeforeStride, 'CRTC stride change must advance frameVersion');
  v.renderRgba(out);
  assert.deepEqual([out[row1Px0], out[row1Px0 + 1], out[row1Px0 + 2]], [170, 0, 0], 'row 1 px 0 reads offset 160 (red) at stride 160');

  // 4. Unmapped DAC register write must NOT spuriously bump frameVersion; mapped DAC write MUST
  const vBeforeDac = v.frameVersion;
  v.ioWrite8(0x3c8, 200);
  v.ioWrite8(0x3c9, 63); v.ioWrite8(0x3c9, 63); v.ioWrite8(0x3c9, 63);
  assert.equal(v.frameVersion, vBeforeDac, 'unmapped DAC entry write must not bump frameVersion');
  assert.equal(v.dirty, false);

  v.ioWrite8(0x3c8, 1); // mapped by attr[1] = 1
  v.ioWrite8(0x3c9, 63); v.ioWrite8(0x3c9, 0); v.ioWrite8(0x3c9, 0); // remap color 1 -> bright red
  assert.notEqual(v.frameVersion, vBeforeDac, 'mapped DAC entry change must bump frameVersion');
  v.renderRgba(out);
  assert.deepEqual([out[0], out[1], out[2]], [255, 0, 0], 'pixel (0,0) reflects updated DAC color');
});

test('emulator-worker delivers updated RGBA frames after register-only VGA plane-enable and CRTC changes', async () => {
  // Build a tiny synthetic 64-bit guest that starts with pixel(0,0)=blue and pixel(8,0)=green already in VGA planes,
  // halts cleanly with IF=1 until IRQ1 wakes it:
  //  - 1st key ('KeyA') disables plane 0 via 0x3C0 (NO VGA memory writes!)
  //  - 2nd key ('KeyB') shifts CRTC start address low to 1 via 0x3D4/0x3D5 (NO VGA memory writes!)
  // Code at 0x20000 (with IRQ0/IRQ1 ISR at 0x20100: send PIC EOI `mov al, 0x20; out 0x20, al; iretq`):
  const code = [
    // wait1 (0x20000): hlt; in al, 0x64; test al, 1; jz wait1; in al, 0x60
    0xf4,                   // hlt
    0xe4, 0x64,             // in al, 0x64
    0xa8, 0x01,             // test al, 1
    0x74, 0xf9,             // jz -7 (-> hlt)
    0xe4, 0x60,             // in al, 0x60
    0x66, 0xba, 0xda, 0x03, // mov dx, 0x3da
    0xec,                   // in al, dx
    0x66, 0xba, 0xc0, 0x03, // mov dx, 0x3c0
    0xb0, 0x32,             // mov al, 0x32
    0xee,                   // out dx, al
    0xb0, 0x0e,             // mov al, 0x0e
    0xee,                   // out dx, al
    // wait2: hlt; in al, 0x64; test al, 1; jz wait2; in al, 0x60
    0xf4,                   // hlt
    0xe4, 0x64,             // in al, 0x64
    0xa8, 0x01,             // test al, 1
    0x74, 0xf9,             // jz -7 (-> hlt)
    0xe4, 0x60,             // in al, 0x60
    0x66, 0xba, 0xd4, 0x03, // mov dx, 0x3d4
    0xb0, 0x0d,             // mov al, 0x0d
    0xee,                   // out dx, al
    0x66, 0xba, 0xd5, 0x03, // mov dx, 0x3d5
    0xb0, 0x01,             // mov al, 0x01
    0xee,                   // out dx, al
    // done:
    0xf4,                   // hlt
    0xeb, 0xfd,             // jmp -3
  ];
  // Minimal ISR at 0x20100: push rax; mov al, 0x20; out 0x20, al; pop rax; iretq
  const isr = [0x50, 0xb0, 0x20, 0xe6, 0x20, 0x58, 0x48, 0xcf];

  const ramSize = 2 << 20;
  // Identity-map first 2 MiB using 4 KiB pages at 0x10000..0x13FFF; IDT at 0x14000
  const pml4 = new Uint8Array(4096); new DataView(pml4.buffer).setUint32(0, 0x11003, true);
  const pdpt = new Uint8Array(4096); new DataView(pdpt.buffer).setUint32(0, 0x12003, true);
  const pd   = new Uint8Array(4096); new DataView(pd.buffer).setUint32(0, 0x13003, true);
  const pt   = new Uint8Array(4096);
  const ptView = new DataView(pt.buffer);
  for (let p = 0; p < 512; p++) ptView.setUint32(p * 8, (p << 12) | 3, true);
  const idt = new Uint8Array(4096);
  const idtView = new DataView(idt.buffer);
  for (const vec of [0x20, 0x21]) {
    const off = vec * 16;
    idtView.setUint16(off + 0, 0x0100, true);
    idtView.setUint16(off + 2, 0x08, true);
    idt[off + 5] = 0x8e;
    idtView.setUint16(off + 6, 0x0002, true);
  }
  const codePage = new Uint8Array(4096);
  codePage.set(code, 0);
  codePage.set(isr, 0x100);

  const uniquePages = new Uint8Array(6 * 4096);
  uniquePages.set(pml4, 0);
  uniquePages.set(pdpt, 4096);
  uniquePages.set(pd, 2 * 4096);
  uniquePages.set(pt, 3 * 4096);
  uniquePages.set(idt, 4 * 4096);
  uniquePages.set(codePage, 5 * 4096);
  const mappings = new Uint32Array([0x10, 0, 0x11, 1, 0x12, 2, 0x13, 3, 0x14, 4, 0x20, 5]);

  // Pre-seed VGA planes: offset 0 plane 0 = 0x80 (blue), offset 1 plane 1 = 0x80 (green)
  const vgaSeed = new VgaDevice();
  vgaSeed.ioWrite8(0x3c4, 2); vgaSeed.ioWrite8(0x3c5, 1); vgaSeed.memWrite8(0, 0x80);
  vgaSeed.ioWrite8(0x3c4, 2); vgaSeed.ioWrite8(0x3c5, 2); vgaSeed.memWrite8(1, 0x80);

  const gpr = Object.fromEntries('rax rcx rdx rbx rsp rbp rsi rdi r8 r9 r10 r11 r12 r13 r14 r15'.split(' ').map((k) => [k, '0']));
  gpr.rsp = '000000000001e000';

  const { bytes: snapBytes } = await encodeSnapshot({
    guest: { os: 'VgaRegWorkerTest', version: '1' },
    ramSize,
    cpu: {
      gpr,
      rip: '0000000000020000',
      rflags: 0x202, // IF=1 so HLT wakes cleanly on IRQ0/IRQ1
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
      idt: { base: '0000000000014000', limit: 0xfff },
    },
    devices: {
      vga: vgaSeed.saveState(true),
      pic: { master: { irqBase: 0x20, imr: 0xfc }, slave: { irqBase: 0x28, imr: 0xff } },
    },
  }, uniquePages, mappings);

  const frames = [];
  const errors = [];
  const origSelf = globalThis.self;
  const mockSelf = {
    onmessage: null,
    postMessage(msg) {
      if (msg.type === 'frame') {
        const px = new Uint8ClampedArray(msg.buffer);
        frames.push({
          frameVersion: msg.frameVersion,
          vgaWrites: msg.vgaWrites,
          px0: [px[0], px[1], px[2]],
        });
        // Return buffer immediately to worker pool
        queueMicrotask(() => mockSelf.onmessage({ data: { type: 'returnFrameBuffer', buffer: msg.buffer } }));
      } else if (msg.type === 'error') {
        errors.push(msg);
      }
    },
  };
  globalThis.self = mockSelf;
  try {
    await import(`${workerModuleUrl}?vgaRegTest=${Date.now()}`);
    await mockSelf.onmessage({ data: { type: 'init', autoStart: true, snapshot: snapBytes } });

    const waitForFrame = async (predicate, timeoutMs = 3000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = frames.find(predicate);
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for worker frame; received=${JSON.stringify(frames)} errors=${JSON.stringify(errors)}`);
    };

    // Frame 0: initial blue pixel at (0,0)
    const f0 = await waitForFrame((f) => f.px0[2] === 170);
    assert.deepEqual(f0.px0, [0, 0, 170]);

    // Trigger plane-0 disable via register-only 0x3C0 write
    await mockSelf.onmessage({ data: { type: 'keyDown', code: 'KeyA' } });
    const f1 = await waitForFrame((f) => f.frameVersion > f0.frameVersion && f.px0[0] === 0 && f.px0[1] === 0 && f.px0[2] === 0);
    assert.equal(f1.vgaWrites, 0, 'frame update came from register-only plane-enable write (0 VRAM writes)');

    // Trigger CRTC start address shift to offset 1 (green) via register-only 0x3D4/0x3D5 write
    await mockSelf.onmessage({ data: { type: 'keyDown', code: 'KeyB' } });
    const f2 = await waitForFrame((f) => f.frameVersion > f1.frameVersion && f.px0[1] === 170);
    assert.deepEqual(f2.px0, [0, 170, 0]);
    assert.equal(f2.vgaWrites, 0, 'frame update came from register-only CRTC start-address write (0 VRAM writes)');
    assert.deepEqual(errors, []);
  } finally {
    await mockSelf.onmessage?.({ data: { type: 'dispose' } });
    globalThis.self = origSelf;
  }
});

test('emulator-worker skips redundant uploads on no-op 4-plane guest flushes while preserving guestFrameFlushes, first frame, and resets', async () => {
  // Synthetic guest that:
  //  1) Starts with pixel (0,0) blue in plane 0 (delivered on initial forced frame).
  //  2) Runs 4 repeated 4-plane flushes writing identical bytes (0x80 to plane 0, 0x00 to planes 1..3),
  //     then halts cleanly waiting for IRQ1.
  //  3) On KeyA, writes a REAL pixel change (plane 2 = 0x80 -> color 5 magenta) and flushes planes 0..3.
  const code = [
    // Loop ecx = 4 no-op 4-plane flushes:
    0xb9, 0x04, 0x00, 0x00, 0x00, // mov ecx, 4
    // loop_top (offset 5):
    0x66, 0xba, 0xc4, 0x03,       // mov dx, 0x3c4
    0xb0, 0x02, 0xee,             // mov al, 2; out dx, al
    0x66, 0xba, 0xc5, 0x03,       // mov dx, 0x3c5
    0xb0, 0x01, 0xee,             // plane 0: out 0x3c5, 1
    0xc6, 0x04, 0x25, 0x00, 0x00, 0x0a, 0x00, 0x80, // mov byte [0xa0000], 0x80 (identical!)
    0xb0, 0x02, 0xee,             // plane 1: out 0x3c5, 2
    0xc6, 0x04, 0x25, 0x00, 0x00, 0x0a, 0x00, 0x00, // mov byte [0xa0000], 0x00 (identical!)
    0xb0, 0x04, 0xee,             // plane 2: out 0x3c5, 4
    0xc6, 0x04, 0x25, 0x00, 0x00, 0x0a, 0x00, 0x00, // mov byte [0xa0000], 0x00 (identical!)
    0xb0, 0x08, 0xee,             // plane 3: out 0x3c5, 8 (completes flush!)
    0xc6, 0x04, 0x25, 0x00, 0x00, 0x0a, 0x00, 0x00, // mov byte [0xa0000], 0x00 (identical!)
    0xff, 0xc9,                   // dec ecx
    0x75, 0xc9,                   // jnz loop_top (-55 bytes)
    // Wait for KeyA via HLT + 0x64 poll:
    0xf4,                         // hlt
    0xe4, 0x64, 0xa8, 0x01, 0x74, 0xf9, // in al, 0x64; test al, 1; jz -7
    0xe4, 0x60,                   // in al, 0x60
    // Real pixel change on plane 2 (red + blue = magenta (170, 0, 170)) + full flush:
    0x66, 0xba, 0xc5, 0x03,
    0xb0, 0x04, 0xee,
    0xc6, 0x04, 0x25, 0x00, 0x00, 0x0a, 0x00, 0x80,
    0xb0, 0x01, 0xee, 0xb0, 0x02, 0xee, 0xb0, 0x04, 0xee, 0xb0, 0x08, 0xee,
    0xf4, 0xeb, 0xfd,             // hlt; jmp -3
  ];
  const isr = [0x50, 0xb0, 0x20, 0xe6, 0x20, 0x58, 0x48, 0xcf];

  const ramSize = 2 << 20;
  const pml4 = new Uint8Array(4096); new DataView(pml4.buffer).setUint32(0, 0x11003, true);
  const pdpt = new Uint8Array(4096); new DataView(pdpt.buffer).setUint32(0, 0x12003, true);
  const pd   = new Uint8Array(4096); new DataView(pd.buffer).setUint32(0, 0x13003, true);
  const pt   = new Uint8Array(4096);
  const ptView = new DataView(pt.buffer);
  for (let p = 0; p < 512; p++) ptView.setUint32(p * 8, (p << 12) | 3, true);
  const idt = new Uint8Array(4096);
  const idtView = new DataView(idt.buffer);
  for (const vec of [0x20, 0x21]) {
    const off = vec * 16;
    idtView.setUint16(off + 0, 0x0100, true);
    idtView.setUint16(off + 2, 0x08, true);
    idt[off + 5] = 0x8e;
    idtView.setUint16(off + 6, 0x0002, true);
  }
  const codePage = new Uint8Array(4096);
  codePage.set(code, 0);
  codePage.set(isr, 0x100);

  const uniquePages = new Uint8Array(6 * 4096);
  uniquePages.set(pml4, 0);
  uniquePages.set(pdpt, 4096);
  uniquePages.set(pd, 2 * 4096);
  uniquePages.set(pt, 3 * 4096);
  uniquePages.set(idt, 4 * 4096);
  uniquePages.set(codePage, 5 * 4096);
  const mappings = new Uint32Array([0x10, 0, 0x11, 1, 0x12, 2, 0x13, 3, 0x14, 4, 0x20, 5]);

  const vgaSeed = new VgaDevice();
  vgaSeed.ioWrite8(0x3c4, 2); vgaSeed.ioWrite8(0x3c5, 1); vgaSeed.memWrite8(0, 0x80);
  const gpr = Object.fromEntries('rax rcx rdx rbx rsp rbp rsi rdi r8 r9 r10 r11 r12 r13 r14 r15'.split(' ').map((k) => [k, '0']));
  gpr.rsp = '000000000001e000';

  const { bytes: snapBytes } = await encodeSnapshot({
    guest: { os: 'VgaNoopFlushTest', version: '1' },
    ramSize,
    cpu: {
      gpr, rip: '0000000000020000', rflags: 0x202,
      cr0: 0x80050033, cr2: '0', cr3: '0000000000010000', cr4: 0x620, efer: 0xd01,
      segments: {
        es: { sel: 0x10 }, cs: { sel: 0x08 }, ss: { sel: 0x10 },
        ds: { sel: 0x10 }, fs: { sel: 0x10, base: '0' }, gs: { sel: 0x10, base: '0' },
        tr: { sel: 0x18, base: '0', limit: 0x67 },
      },
      gdt: { base: '0', limit: 0x3f },
      idt: { base: '0000000000014000', limit: 0xfff },
    },
    devices: {
      vga: vgaSeed.saveState(true),
      pic: { master: { irqBase: 0x20, imr: 0xfc }, slave: { irqBase: 0x28, imr: 0xff } },
    },
  }, uniquePages, mappings);

  const frames = [];
  let latestStats = null;
  const origSelf = globalThis.self;
  const mockSelf = {
    onmessage: null,
    postMessage(msg) {
      if (msg.type === 'frame') {
        const px = new Uint8ClampedArray(msg.buffer);
        frames.push({ px0: [px[0], px[1], px[2]], vgaWrites: msg.vgaWrites });
        queueMicrotask(() => mockSelf.onmessage({ data: { type: 'returnFrameBuffer', buffer: msg.buffer } }));
      } else if (msg.type === 'stats') {
        latestStats = msg;
      }
    },
  };
  globalThis.self = mockSelf;
  try {
    await import(`${workerModuleUrl}?vgaNoopFlush=${Date.now()}`);
    await mockSelf.onmessage({ data: { type: 'init', autoStart: true, snapshot: snapBytes } });

    // Wait for stats tick (~550ms) so all 4 no-op guest flushes have completed
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && (!latestStats || latestStats.guestFrameFlushes < 4)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(latestStats && latestStats.guestFrameFlushes >= 4, 'guestFrameFlushes must still count all 4 no-op flushes');
    assert.equal(frames.length, 1, 'only the initial forced frame should be uploaded during 4 identical no-op flushes');
    assert.deepEqual(frames[0].px0, [0, 0, 170]);

    // Trigger real pixel change via KeyA -> must immediately upload magenta frame!
    await mockSelf.onmessage({ data: { type: 'keyDown', code: 'KeyA' } });
    const d2 = Date.now() + 2000;
    while (Date.now() < d2 && frames.length < 2) await new Promise((r) => setTimeout(r, 15));
    assert.equal(frames.length, 2, 'real pixel change must deliver updated frame');
    assert.deepEqual(frames[1].px0, [170, 0, 170]);

    // Forced reset must always deliver a fresh frame restoring blue!
    await mockSelf.onmessage({ data: { type: 'reset' } });
    assert.ok(frames.length >= 3, 'reset must deliver a forced frame');
    assert.deepEqual(frames.at(-1).px0, [0, 0, 170]);
  } finally {
    await mockSelf.onmessage?.({ data: { type: 'dispose' } });
    globalThis.self = origSelf;
  }
});
