/**
 * Minimal PCI Configuration Space (Mechanism #1: 0xCF8 address, 0xCFC data).
 *
 * Exposes the minimal legacy i440FX + PIIX3 ISA/IDE + Std VGA topology so
 * guest PCI scans (such as TempleOS PCIRep or ATA probe) see the exact
 * expected legacy hardware and return 0xFFFFFFFF for absent slots.
 *
 * Reference: PCI Local Bus Specification Rev 2.2 & OSDev PCI documentation.
 */

function makeConfigSpace(vendorId, deviceId, classRev, headerType, bar0 = 0, bar4 = 0) {
  const cfg = new Uint8Array(256);
  const dv = new DataView(cfg.buffer);
  dv.setUint16(0x00, vendorId, true);
  dv.setUint16(0x02, deviceId, true);
  dv.setUint16(0x04, 0x0007, true); // I/O + Mem + BusMaster enabled
  dv.setUint32(0x08, classRev, true);
  cfg[0x0e] = headerType;
  if (bar0) dv.setUint32(0x10, bar0, true);
  if (bar4) dv.setUint32(0x20, bar4, true);
  return cfg;
}

export class PciBus {
  constructor() {
    this.configAddr = 0;
    this.devices = new Map();
    // 00:00.0 i440FX Host Bridge (8086:1237)
    this.devices.set(0x0000, makeConfigSpace(0x8086, 0x1237, 0x06000002, 0x00));
    // 00:01.0 PIIX3 ISA Bridge (8086:7000, multifunction)
    this.devices.set(0x0008, makeConfigSpace(0x8086, 0x7000, 0x06010000, 0x80));
    // 00:01.1 PIIX3 IDE Controller (8086:7010, class 01:01:80 legacy IDE)
    this.devices.set(0x0009, makeConfigSpace(0x8086, 0x7010, 0x01018000, 0x00, 0, 0xc001));
    // 00:02.0 Standard VGA (1234:1111, class 03:00:00)
    this.devices.set(0x0010, makeConfigSpace(0x1234, 0x1111, 0x03000002, 0x00, 0xfd000008));
  }

  _currentDevice() {
    if ((this.configAddr & 0x80000000) === 0) return null;
    const bus = (this.configAddr >>> 16) & 0xff;
    if (bus !== 0) return null;
    const devFn = (this.configAddr >>> 8) & 0xff;
    return this.devices.get(devFn) || null;
  }

  ioRead(port, width) {
    if (port === 0xcf8) return this.configAddr >>> 0;
    if (port >= 0xcfc && port <= 0xcff) {
      const cfg = this._currentDevice();
      const offset = (this.configAddr & 0xfc) + (port - 0xcfc);
      if (!cfg || offset + width > 256) {
        return width === 1 ? 0xff : (width === 2 ? 0xffff : 0xffffffff);
      }
      const dv = new DataView(cfg.buffer);
      if (width === 1) return cfg[offset];
      if (width === 2) return dv.getUint16(offset, true);
      return dv.getUint32(offset, true);
    }
    return 0xffffffff;
  }

  ioWrite(port, width, val) {
    if (port === 0xcf8 && width === 4) {
      this.configAddr = val >>> 0;
    }
    // Config data writes (0xCFC..0xCFF) are ignored for read-only BAR probing in this prototype
  }
}
