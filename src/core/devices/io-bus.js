/**
 * Explicit x86 I/O Port Bus.
 *
 * Routes reads and writes to real emulated devices and stops loudly with a
 * structured diagnostic on any unrecognized port (never silently fabricates).
 */

export class UnsupportedIoPortError extends Error {
  constructor({ port, width, dir, value }) {
    const valStr = dir === 'out' ? ` val=0x${(value >>> 0).toString(16)}` : '';
    super(`Unsupported I/O port ${dir.toUpperCase()} port=0x${port.toString(16)} width=${width}${valStr}`);
    this.name = 'UnsupportedIoPortError';
    this.port = port;
    this.width = width;
    this.dir = dir;
    this.value = value;
  }
}

export class IoBus {
  constructor({ pic, pit, rtc, ps2, vga, ide, pci, bridge }) {
    this.pic = pic;
    this.pit = pit;
    this.rtc = rtc;
    this.ps2 = ps2;
    this.vga = vga;
    this.ide = ide;
    this.pci = pci;
    this.bridge = bridge;

    this.port80 = 0x00; // Legacy POST / I/O delay port
    this.port92 = 0x02; // System Control Port A (A20 enabled)
    this.ioReadCount = 0;
    this.ioWriteCount = 0;
  }

  read(port, width, virtualTimeNs = 0) {
    this.ioReadCount++;
    const p = port & 0xffff;

    // 8259A PIC
    if (p === 0x20 || p === 0x21 || p === 0xa0 || p === 0xa1 || p === 0x4d0 || p === 0x4d1) {
      return this.pic.ioRead8(p);
    }

    // 8254 PIT & Port 0x61 Speaker / System Control B
    if ((p >= 0x40 && p <= 0x43) || p === 0x61) {
      return this.pit.ioRead8(p, virtualTimeNs);
    }

    // i8042 PS/2 Keyboard & Mouse
    if (p === 0x60 || p === 0x64) {
      return this.ps2.ioRead8(p);
    }

    // MC146818 CMOS RTC
    if (p === 0x70 || p === 0x71) {
      return this.rtc.ioRead8(p, virtualTimeNs);
    }

    // Legacy I/O delay / POST scratch port 0x80
    if (p === 0x80) {
      return this.port80;
    }

    // Fast A20 gate port 0x92
    if (p === 0x92) {
      return this.port92;
    }

    // Custom 0xE9 two-way building bridge
    if (p === 0xe9) {
      return this.bridge.read8();
    }

    // Legacy ATA PIO IDE Primary & Secondary
    if (this.ide.handlesPort(p)) {
      return this.ide.ioRead(p, width);
    }

    // Standard VGA registers
    if (
      p === 0x3b4 || p === 0x3b5 || p === 0x3ba ||
      (p >= 0x3c0 && p <= 0x3cf) ||
      p === 0x3d4 || p === 0x3d5 || p === 0x3da
    ) {
      if (width === 1) return this.vga.ioRead8(p, virtualTimeNs);
      if (width === 2) {
        return this.vga.ioRead8(p, virtualTimeNs) | (this.vga.ioRead8(p + 1, virtualTimeNs) << 8);
      }
    }

    // Legacy PCI config space
    if (p === 0xcf8 || (p >= 0xcfc && p <= 0xcff)) {
      return this.pci.ioRead(p, width);
    }

    // Legacy COM1-COM4 / LPT1 absent hardware probes (if OS checks serial/parallel)
    if (
      (p >= 0x3f8 && p <= 0x3ff) ||
      (p >= 0x2f8 && p <= 0x2ff) ||
      (p >= 0x3e8 && p <= 0x3ef) ||
      (p >= 0x2e8 && p <= 0x2ef)
    ) {
      return 0xff;
    }

    throw new UnsupportedIoPortError({ port: p, width, dir: 'in', value: 0 });
  }

  write(port, width, val, virtualTimeNs = 0) {
    this.ioWriteCount++;
    const p = port & 0xffff;
    const v = val >>> 0;

    // 8259A PIC
    if (p === 0x20 || p === 0x21 || p === 0xa0 || p === 0xa1 || p === 0x4d0 || p === 0x4d1) {
      this.pic.ioWrite8(p, v & 0xff);
      return;
    }

    // 8254 PIT & Port 0x61 Speaker / System Control B
    if ((p >= 0x40 && p <= 0x43) || p === 0x61) {
      this.pit.ioWrite8(p, v & 0xff, virtualTimeNs);
      return;
    }

    // i8042 PS/2 Keyboard & Mouse
    if (p === 0x60 || p === 0x64) {
      this.ps2.ioWrite8(p, v & 0xff);
      return;
    }

    // MC146818 CMOS RTC
    if (p === 0x70 || p === 0x71) {
      this.rtc.ioWrite8(p, v & 0xff);
      return;
    }

    // Legacy I/O delay / POST scratch port 0x80
    if (p === 0x80) {
      this.port80 = v & 0xff;
      return;
    }

    // Fast A20 gate port 0x92
    if (p === 0x92) {
      this.port92 = (v & 0xfe) | 0x02;
      return;
    }

    // Custom 0xE9 two-way building bridge
    if (p === 0xe9) {
      this.bridge.write8(v & 0xff);
      return;
    }

    // Legacy ATA PIO IDE Primary & Secondary
    if (this.ide.handlesPort(p)) {
      this.ide.ioWrite(p, width, v);
      return;
    }

    // Standard VGA registers (support 8-bit and 16-bit index+data writes)
    if (
      p === 0x3b4 || p === 0x3b5 || p === 0x3ba ||
      (p >= 0x3c0 && p <= 0x3cf) ||
      p === 0x3d4 || p === 0x3d5 || p === 0x3da
    ) {
      if (width === 1) {
        this.vga.ioWrite8(p, v & 0xff);
        return;
      }
      if (width === 2) {
        this.vga.ioWrite8(p, v & 0xff);
        this.vga.ioWrite8(p + 1, (v >>> 8) & 0xff);
        return;
      }
    }

    // Legacy PCI config space
    if (p === 0xcf8 || (p >= 0xcfc && p <= 0xcff)) {
      this.pci.ioWrite(p, width, v);
      return;
    }

    throw new UnsupportedIoPortError({ port: p, width, dir: 'out', value: v });
  }
}
