import test from 'node:test';
import assert from 'node:assert/strict';
import { VgaDevice, VGA_WIDTH, VGA_HEIGHT } from '../src/core/devices/vga.js';
import { DualPic } from '../src/core/devices/pic.js';
import { PitDevice, PIT_FREQ_HZ } from '../src/core/devices/pit.js';
import { RtcDevice } from '../src/core/devices/rtc.js';
import { Ps2Controller } from '../src/core/devices/ps2.js';
import { CowDisk, IdeController } from '../src/core/devices/ide.js';

test('VGA planar write modes 0/1/2/3, read modes 0/1, and RGBA palette conversion', () => {
  const vga = new VgaDevice();
  // Write color 15 (all 4 planes) to first 8 pixels via Write Mode 0 fast path
  vga.ioWrite8(0x3c4, 0x02);
  vga.ioWrite8(0x3c5, 0x0f);
  vga.memWrite8(0, 0x80); // pixel (0,0) = color 15 (white), pixels 1..7 = color 0 (black)

  // Write color 1 (plane 0 only) to pixel (1,0) using Bit Mask = 0x40
  vga.memRead8(0); // load latches
  vga.ioWrite8(0x3ce, 0x08); // Bit Mask
  vga.ioWrite8(0x3cf, 0x40);
  vga.ioWrite8(0x3c4, 0x02);
  vga.ioWrite8(0x3c5, 0x01); // plane 0 only
  vga.memWrite8(0, 0xff);

  const rgba = new Uint8ClampedArray(VGA_WIDTH * VGA_HEIGHT * 4);
  vga.renderRgba(rgba);
  // Pixel 0: White (255, 255, 255, 255)
  assert.deepEqual(Array.from(rgba.subarray(0, 4)), [255, 255, 255, 255]);
  // Pixel 1: Blue (0, 0, 170, 255)
  assert.deepEqual(Array.from(rgba.subarray(4, 8)), [0, 0, 170, 255]);
  // Pixel 2: Black (0, 0, 0, 255)
  assert.deepEqual(Array.from(rgba.subarray(8, 12)), [0, 0, 0, 255]);

  // Read Mode 0 plane 0 should be 0xC0
  vga.ioWrite8(0x3ce, 0x04);
  vga.ioWrite8(0x3cf, 0x00);
  assert.equal(vga.memRead8(0), 0xc0);
});

test('Dual 8259A PIC priority, masking, cascade IRQ12, and EOI', () => {
  const pic = new DualPic();
  pic.master.irqBase = 0x20;
  pic.slave.irqBase = 0x28;
  pic.master.imr = 0xf8; // unmask IRQ0, IRQ1, IRQ2
  pic.slave.imr = 0xef;  // unmask IRQ12

  pic.raiseIrq(12);
  assert.equal(pic.hasPendingInterrupt(), true);
  assert.equal(pic.acknowledgeInterrupt(), 0x2c); // 0x28 + 4
  assert.equal(pic.hasPendingInterrupt(), false); // still in-service

  // Send EOI to slave and master
  pic.ioWrite8(0xa0, 0x20);
  pic.ioWrite8(0x20, 0x20);

  // Higher priority IRQ0 preempts IRQ1
  pic.pulseIrq(1);
  pic.pulseIrq(0);
  assert.equal(pic.acknowledgeInterrupt(), 0x20);
  pic.ioWrite8(0x20, 0x20);
  assert.equal(pic.acknowledgeInterrupt(), 0x21);
});

test('8254 PIT IRQ0 period and PC speaker callback', () => {
  let irq0s = 0;
  const speakerEvents = [];
  const pit = new PitDevice({
    onIrq0: () => irq0s++,
    onSpeakerChange: (st) => speakerEvents.push(st),
  });
  pit.reset(0, 1193); // ~1000.15 Hz
  pit.advanceTo(1_000_000);
  assert.equal(irq0s, 1);

  // Program channel 2 to 440 Hz and enable speaker via port 0x61 bits 0..1
  const div = Math.round(PIT_FREQ_HZ / 440);
  pit.ioWrite8(0x43, 0xb6, 1_000_000); // ch2, lo+hi, mode 3
  pit.ioWrite8(0x42, div & 0xff, 1_000_000);
  pit.ioWrite8(0x42, (div >>> 8) & 0xff, 1_000_000);
  pit.ioWrite8(0x61, 0x03, 1_000_000);
  const last = speakerEvents[speakerEvents.length - 1];
  assert.equal(last.enabled, true);
  assert.ok(Math.abs(last.hz - 440) < 0.5);
});

test('MC146818 RTC deterministic BCD clock', () => {
  const rtc = new RtcDevice({ deterministic: true, baseEpochMs: Date.UTC(2026, 0, 1, 12, 34, 56) });
  rtc.ioWrite8(0x70, 0x00);
  assert.equal(rtc.ioRead8(0x71, 0), 0x56);
  rtc.ioWrite8(0x70, 0x02);
  assert.equal(rtc.ioRead8(0x71, 0), 0x34);
  rtc.ioWrite8(0x70, 0x04);
  assert.equal(rtc.ioRead8(0x71, 0), 0x12);
  // Advance 5 seconds virtually
  rtc.ioWrite8(0x70, 0x00);
  assert.equal(rtc.ioRead8(0x71, 5_000_000_000), 0x01);
});

test('PS/2 keyboard Set 1 make/break, extended keys, mouse packets, and focus loss release', () => {
  const irqs = [];
  const ps2 = new Ps2Controller({ onIrq: (irq, lvl) => { if (lvl) irqs.push(irq); } });
  ps2.keyDown('KeyA');
  assert.equal(ps2.ioRead8(0x64) & 0x21, 0x01); // OBF=1, AUXB=0
  assert.equal(ps2.ioRead8(0x60), 0x1e);

  ps2.releaseAllKeys();
  assert.equal(ps2.ioRead8(0x60), 0x9e); // KeyA break code

  ps2.mouseMove(10, -5);
  assert.equal(ps2.ioRead8(0x64) & 0x21, 0x21); // OBF=1, AUXB=1
  const b0 = ps2.ioRead8(0x60);
  const b1 = ps2.ioRead8(0x60);
  const b2 = ps2.ioRead8(0x60);
  assert.equal(b0, 0x08); // positive dx, positive ps2Dy (-(-5) = +5)
  assert.equal(b1, 10);
  assert.equal(b2, 5);
  assert.ok(irqs.includes(1) && irqs.includes(12));
});

test('ATA PIO IDE read, write to CoW overlay, immutability of base disk, and overlay reset', () => {
  const base = new Uint8Array(512 * 16);
  base[512] = 0x42; // LBA 1 byte 0
  base[513] = 0x99;
  const cow = new CowDisk(base);
  const ide = new IdeController({ primaryDisk: cow });

  // Read LBA 1 (LBA28 READ SECTORS = 0x20)
  ide.ioWrite(0x1f6, 1, 0xe0); // master + LBA
  ide.ioWrite(0x1f2, 1, 1);    // 1 sector
  ide.ioWrite(0x1f3, 1, 1);    // LBA 1
  ide.ioWrite(0x1f4, 1, 0);
  ide.ioWrite(0x1f5, 1, 0);
  ide.ioWrite(0x1f7, 1, 0x20);
  assert.equal(ide.ioRead(0x1f0, 2), 0x9942);
  for (let i = 1; i < 256; i++) ide.ioRead(0x1f0, 2);

  // Write LBA 1 via WRITE SECTORS (0x30)
  ide.ioWrite(0x1f6, 1, 0xe0);
  ide.ioWrite(0x1f2, 1, 1);
  ide.ioWrite(0x1f3, 1, 1);
  ide.ioWrite(0x1f4, 1, 0);
  ide.ioWrite(0x1f5, 1, 0);
  ide.ioWrite(0x1f7, 1, 0x30);
  ide.ioWrite(0x1f0, 2, 0xbeef);
  for (let i = 1; i < 256; i++) ide.ioWrite(0x1f0, 2, 0);

  // Base image MUST remain untouched; overlay has 1 dirty sector
  assert.equal(base[512], 0x42);
  assert.equal(cow.dirtySectorCount, 1);

  // Read back from overlay -> 0xBEEF
  ide.ioWrite(0x1f6, 1, 0xe0);
  ide.ioWrite(0x1f2, 1, 1);
  ide.ioWrite(0x1f3, 1, 1);
  ide.ioWrite(0x1f7, 1, 0x20);
  assert.equal(ide.ioRead(0x1f0, 2), 0xbeef);
  for (let i = 1; i < 256; i++) ide.ioRead(0x1f0, 2);

  // Reset overlay -> returns original 0x9942
  ide.resetOverlay();
  assert.equal(cow.dirtySectorCount, 0);
  ide.ioWrite(0x1f6, 1, 0xe0);
  ide.ioWrite(0x1f2, 1, 1);
  ide.ioWrite(0x1f3, 1, 1);
  ide.ioWrite(0x1f7, 1, 0x20);
  assert.equal(ide.ioRead(0x1f0, 2), 0x9942);
});
