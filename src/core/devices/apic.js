/**
 * Minimal Local APIC (0xFEE00000) and IOAPIC (0xFEC00000) MMIO devices.
 *
 * Confirmed via QEMU inspection of TempleOS V5.03 (1 vCPU):
 * - IOAPIC has all 24 pins masked; legacy 8259A PIC delivers IRQ0, IRQ1, IRQ12.
 * - Local APIC is enabled (SPIV=0x1FF) with LVT0=ExtINT, LVT1=NMI, timer masked.
 * - TempleOS reads/writes LAPIC MMIO registers (ID, EOI, SPIV, LVTs, ICR).
 *
 * Reference: Intel 64 and IA-32 SDM Vol. 3A Ch. 10 (APIC).
 */

export const LAPIC_BASE = 0xfee00000;
export const IOAPIC_BASE = 0xfec00000;

export class LocalApic {
  constructor() {
    this.regs = new Uint32Array(0x400); // 4 KiB / 4
    this.apicBaseMsr = 0xfee00900n; // BSP=1, Global Enable=1, Base=0xFEE00000
    this.reset();
  }

  reset() {
    this.regs.fill(0);
    this.regs[0x020 >>> 2] = 0x00000000; // APIC ID = 0
    this.regs[0x030 >>> 2] = 0x00050014; // Version 0x14, 6 LVT entries
    this.regs[0x080 >>> 2] = 0x00000000; // TPR
    this.regs[0x0e0 >>> 2] = 0xffffffff; // DFR
    this.regs[0x0f0 >>> 2] = 0x000001ff; // SPIV: enabled, spurious vec 0xFF
    this.regs[0x320 >>> 2] = 0x00010000; // LVT Timer: masked
    this.regs[0x330 >>> 2] = 0x00010000; // LVT Thermal: masked
    this.regs[0x340 >>> 2] = 0x00010000; // LVT Perf: masked
    this.regs[0x350 >>> 2] = 0x00008700; // LVT0: ExtINT
    this.regs[0x360 >>> 2] = 0x00008400; // LVT1: NMI
    this.regs[0x370 >>> 2] = 0x00010097; // LVT Error: masked, vec 0x97
  }

  read32(offset) {
    const off = offset & 0xffc;
    if (off === 0x0b0) return 0; // EOI is write-only
    return this.regs[off >>> 2] >>> 0;
  }

  write32(offset, val) {
    const off = offset & 0xffc;
    const v = val >>> 0;
    if (off === 0x0b0) {
      // EOI write: acknowledge local APIC interrupt
      return;
    }
    if (off === 0x300) {
      // ICR low: clear delivery status bit 12 immediately (1-CPU guest, no APs)
      this.regs[off >>> 2] = v & ~0x1000;
      return;
    }
    if (off === 0x280) {
      // ESR: clear on write
      this.regs[off >>> 2] = 0;
      return;
    }
    this.regs[off >>> 2] = v;
  }

  saveState() {
    return {
      apicBaseMsr: this.apicBaseMsr.toString(16),
      spiv: this.regs[0x0f0 >>> 2],
      tpr: this.regs[0x080 >>> 2],
      lvt0: this.regs[0x350 >>> 2],
      lvt1: this.regs[0x360 >>> 2],
      lvtErr: this.regs[0x370 >>> 2],
      lvtTimer: this.regs[0x320 >>> 2],
    };
  }

  loadState(state) {
    this.reset();
    if (!state) return;
    if (state.apicBaseMsr) this.apicBaseMsr = BigInt('0x' + state.apicBaseMsr);
    if (state.spiv !== undefined) this.regs[0x0f0 >>> 2] = state.spiv >>> 0;
    if (state.tpr !== undefined) this.regs[0x080 >>> 2] = state.tpr >>> 0;
    if (state.lvt0 !== undefined) this.regs[0x350 >>> 2] = state.lvt0 >>> 0;
    if (state.lvt1 !== undefined) this.regs[0x360 >>> 2] = state.lvt1 >>> 0;
    if (state.lvtErr !== undefined) this.regs[0x370 >>> 2] = state.lvtErr >>> 0;
    if (state.lvtTimer !== undefined) this.regs[0x320 >>> 2] = state.lvtTimer >>> 0;
  }
}

export class IoApic {
  constructor() {
    this.regSel = 0;
    this.id = 0;
    this.redtbl = new Uint32Array(48); // 24 x 64-bit entries
    this.reset();
  }

  reset() {
    this.regSel = 0;
    this.id = 0;
    this.redtbl.fill(0);
    for (let i = 0; i < 24; i++) {
      this.redtbl[i * 2] = 0x00010000; // masked
    }
  }

  read32(offset) {
    const off = offset & 0xffc;
    if (off === 0x00) return this.regSel;
    if (off === 0x10) {
      if (this.regSel === 0x00) return (this.id & 0xf) << 24;
      if (this.regSel === 0x01) return 0x00170020; // 24 entries, version 0x20
      if (this.regSel === 0x02) return 0;
      if (this.regSel >= 0x10 && this.regSel < 0x40) {
        return this.redtbl[this.regSel - 0x10] >>> 0;
      }
    }
    return 0;
  }

  write32(offset, val) {
    const off = offset & 0xffc;
    if (off === 0x00) {
      this.regSel = val & 0xff;
    } else if (off === 0x10) {
      if (this.regSel === 0x00) {
        this.id = (val >>> 24) & 0xf;
      } else if (this.regSel >= 0x10 && this.regSel < 0x40) {
        this.redtbl[this.regSel - 0x10] = val >>> 0;
      }
    }
  }
}
