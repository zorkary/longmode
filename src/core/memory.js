/**
 * Physical RAM, MMIO routing, 4-level x86-64 page walker, and direct-mapped TLB.
 *
 * Features:
 * - 512 MiB physical RAM backed by a single ArrayBuffer/Uint8Array/DataView
 * - Authentic 4-level IA-32e paging (PML4 -> PDPT -> PD -> PT) supporting
 *   4 KiB, 2 MiB (PS=1 in PD), and 1 GiB (PS=1 in PDPT) pages, including
 *   non-identity aliases such as TempleOS's uncached 0x100_00000000 mapping
 * - Fast direct-mapped software TLB (4096 entries, allocation-free lookup)
 * - MMIO routing for VGA planar aperture (0xA0000-0xAFFFF), Local APIC
 *   (0xFEE00000-0xFEE00FFF), and IOAPIC (0xFEC00000-0xFEC00FFF)
 * - Per-4KiB-page self-modifying code write notification for safe decoded-op
 *   cache invalidation (required for HolyC runtime compilation)
 *
 * Reference: Intel 64 and IA-32 SDM Vol. 3A Ch. 4 (Paging).
 */

import { LAPIC_BASE, IOAPIC_BASE } from './devices/apic.js';
import { HPET_BASE } from './devices/hpet.js';

export const DEFAULT_RAM_SIZE = 512 * 1024 * 1024; // 512 MiB
export const PAGE_SIZE = 4096;
const TLB_SIZE = 4096;
const TLB_MASK = TLB_SIZE - 1;

const TLB_PRESENT = 1;
const TLB_WRITABLE = 2;
const TLB_FAST_RAM = 4;

// Detect little-endian host once (x86-64 / arm64) to allow direct Int32Array RAM fast paths
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint32Array([0x01020304]).buffer)[0] === 4;

export class PageFaultError extends Error {
  constructor(vAddrBigInt, errorCode, message) {
    super(message || `#PF at 0x${vAddrBigInt.toString(16)} err=0x${errorCode.toString(16)}`);
    this.name = 'PageFaultError';
    this.vector = 14;
    this.cr2 = vAddrBigInt;
    this.errorCode = errorCode;
  }
}

export class Memory {
  constructor({ ramSize = DEFAULT_RAM_SIZE, vga = null, lapic = null, ioapic = null, hpet = null, accelerator = null } = {}) {
    this.ramSize = ramSize;
    this.ensurePage = null;
    this.accelerator = accelerator;
    const shared = accelerator?.allocate(ramSize);
    this.wasmLayout = shared?.layout ?? null;
    this.wasmMemory = shared?.memory ?? null;
    const buf = this.wasmMemory?.buffer ?? new ArrayBuffer(ramSize);
    const table = (Type, key, count) => shared
      ? new Type(buf, shared.layout[key], count)
      : new Type(count);
    this.ramBuffer = buf;
    this.ram = new Uint8Array(buf, 0, ramSize);
    this.ram32 = IS_LITTLE_ENDIAN && (ramSize & 3) === 0 ? new Int32Array(buf, 0, ramSize >>> 2) : null;
    this.view = new DataView(buf, 0, ramSize);
    this.vga = vga;
    this.lapic = lapic;
    this.ioapic = ioapic;
    this.hpet = hpet;
    this.virtualTimeNs = 0;

    // Paging control state (mirrored from CPU CR0/CR3/CR4/EFER)
    this.cr3 = 0;
    this.pagingEnabled = true;

    // Direct-mapped software TLB (JS arrays + interleaved 16-byte fast-RAM TLB in WebAssembly.Memory)
    this.tlbTagLo = new Int32Array(TLB_SIZE);
    this.tlbTagHi = new Int32Array(TLB_SIZE);
    this.tlbPhysLo = new Uint32Array(TLB_SIZE);
    this.tlbPhysHi = new Uint32Array(TLB_SIZE);
    this.tlbFlags = new Uint8Array(TLB_SIZE);
    this.tlbFastI32 = table(Int32Array, 'offTlbFast', TLB_SIZE * 4);
    this.tlbTagLo.fill(-1);
    for (let i = 0; i < TLB_SIZE; i++) {
      this.tlbFastI32[i << 2] = 1; // bit 0 set -> cannot match any 4 KiB-aligned vAddr & ~4095
      this.tlbFastI32[(i << 2) | 1] = 0;
    }

    // Per-4KiB physical page & 64-byte cache-line SMC tracking (shared with WebAssembly.Memory)
    const numPages = Math.ceil(ramSize / PAGE_SIZE);
    this.codePages = table(Uint8Array, 'offCodePages', numPages);
    this.pageEpoch = table(Uint32Array, 'offPageEpoch', numPages);
    this.codeLines = table(Uint8Array, 'offCodeLines', numPages * 8 + 4);
    this.pageEpoch.fill(1);
    this.mapEpoch = 1;
    this.smcHit = 0;
    this.onCodePageWrite = null;
    this.onMapChange = null;

    // Verified contiguous identity-mapped fast-RAM range above 0x200000 (0 if unverified or demand-paged)
    this.identityRangeI32 = table(Int32Array, 'offIdentityRange', 2);
    this.identityEnd = 0;
    this.ptPages = new Set();

    // Counters
    this.tlbMisses = 0;
    this.codeInvalidations = 0;
  }

  clearRam() {
    this.ram.fill(0);
    this.codePages.fill(0);
    this.codeLines.fill(0);
    this.pageEpoch.fill(1);
    this.smcHit = 0;
    this._clearIdentityWindow();
    this.flushTlb();
  }

  _clearIdentityWindow() {
    this.identityEnd = 0;
    this.identityRangeI32[0] = 0;
    this.identityRangeI32[1] = 0;
    this.ptPages.clear();
  }

  /**
   * Walk the guest's actual CR3 page tables to prove whether [0x200000 .. identityEnd)
   * is contiguous, present, writable, identity-mapped fast RAM.
   * Marks all walked page-table pages in codeLines/ptPages so any guest PTE/PDE write
   * immediately revokes the window. Always 0 when demand-paged (ensurePage != null).
   */
  recomputeIdentityWindow() {
    this._clearIdentityWindow();
    if (this.ensurePage || this.ramSize <= 0x200010) return 0;

    if (!this.pagingEnabled) {
      this.identityEnd = this.ramSize;
      const range = (this.identityEnd - 0x200010) >>> 0;
      this.identityRangeI32[0] = range | 0;
      this.identityRangeI32[1] = 0;
      return this.identityEnd;
    }

    if (this.cr3 < 0 || this.cr3 + 4096 > this.ramSize) return 0;
    const pml4Base = (this.cr3 & ~0xfff) >>> 0;
    if (pml4Base + 4096 > this.ramSize) return 0;
    const pml4e = this.physReadU64Parts(pml4Base);
    if ((pml4e.lo & 3) !== 3 || (pml4e.hi & 0x000fffff) !== 0) return 0;
    this.ptPages.add(pml4Base >>> 12);

    const pdptBase = (pml4e.lo & ~0xfff) >>> 0;
    if (pdptBase + 4096 > this.ramSize) return 0;
    const pdpte = this.physReadU64Parts(pdptBase);
    if ((pdpte.lo & 3) !== 3 || (pdpte.hi & 0x000fffff) !== 0) return 0;
    this.ptPages.add(pdptBase >>> 12);

    let verifiedEnd = 0x200000;
    if (pdpte.lo & 0x80) {
      // 1 GiB page covering [0 .. 1 GiB)
      if ((pdpte.lo & 0xc0000000) === 0 && (pdpte.hi & 0x000fffff) === 0) {
        verifiedEnd = Math.min(this.ramSize, 0x40000000);
      }
    } else {
      const pdBase = (pdpte.lo & ~0xfff) >>> 0;
      if (pdBase + 4096 > this.ramSize) return 0;
      this.ptPages.add(pdBase >>> 12);
      const maxPd = Math.min(512, this.ramSize >>> 21);
      for (let pdIdx = 1; pdIdx < maxPd; pdIdx++) {
        const pde = this.physReadU64Parts(pdBase + pdIdx * 8);
        // Require Present(1), Writable(2), 2MiB PageSize(0x80), hi==0, and exact identity physical base
        if ((pde.lo & 0x83) !== 0x83 || (pde.hi & 0x000fffff) !== 0) break;
        if (((pde.lo & 0xffe00000) >>> 0) !== ((pdIdx * 0x200000) >>> 0)) break;
        verifiedEnd = (pdIdx + 1) * 0x200000;
      }
    }

    if (verifiedEnd <= 0x200010) {
      this.ptPages.clear();
      return 0;
    }

    // Protect all walked page-table pages via codeLines so any write to a page table revokes identityEnd immediately!
    for (const p of this.ptPages) {
      this.markCodePage(p << 12);
    }
    this.identityEnd = Math.min(verifiedEnd, this.ramSize);
    const range = (this.identityEnd - 0x200010) >>> 0;
    this.identityRangeI32[0] = range | 0;
    this.identityRangeI32[1] = 0;
    return this.identityEnd;
  }

  flushTlb() {
    this.tlbTagLo.fill(-1);
    const tf = this.tlbFastI32;
    for (let i = 0; i < TLB_SIZE; i++) {
      tf[i << 2] = 1;
      tf[(i << 2) | 1] = 0;
    }
    this.mapEpoch = ((this.mapEpoch + 1) >>> 0) || 1;
    this.recomputeIdentityWindow();
    if (this.onMapChange) this.onMapChange();
  }

  invalidatePage(vLo, vHi) {
    const vPageLo = vLo >>> 12;
    const idx = ((Math.imul(vHi, 31) ^ vPageLo) & TLB_MASK);
    if (this.tlbTagLo[idx] === vPageLo && this.tlbTagHi[idx] === vHi) {
      this.tlbTagLo[idx] = -1;
      this.tlbFastI32[idx << 2] = 1;
      this.tlbFastI32[(idx << 2) | 1] = 0;
    }
    this.mapEpoch = ((this.mapEpoch + 1) >>> 0) || 1;
    this.recomputeIdentityWindow();
    if (this.onMapChange) this.onMapChange();
  }

  markCodePage(physAddr) {
    const page = physAddr >>> 12;
    if (page < this.codePages.length) {
      this.codePages[page] = 1;
      const base = page << 3;
      const cl = this.codeLines;
      cl[base] = 0xff; cl[base + 1] = 0xff; cl[base + 2] = 0xff; cl[base + 3] = 0xff;
      cl[base + 4] = 0xff; cl[base + 5] = 0xff; cl[base + 6] = 0xff; cl[base + 7] = 0xff;
    }
  }

  markCodeRange(physStart, len) {
    if (len <= 0) return;
    const startP = physStart >>> 0;
    const page = startP >>> 12;
    if (page >= this.codePages.length) return;
    this.codePages[page] = 1;
    const endP = Math.min((page << 12) + 4095, (startP + len - 1) >>> 0);
    const l0 = startP >>> 6;
    const l1 = endP >>> 6;
    const cl = this.codeLines;
    for (let l = l0; l <= l1; l++) {
      cl[l >>> 3] |= (1 << (l & 7));
    }
  }

  _notifyWrite(physAddr, size = 1) {
    const page = physAddr >>> 12;
    if (page < this.codePages.length && this.codePages[page] !== 0) {
      const l0 = physAddr >>> 6;
      const l1 = (physAddr + size - 1) >>> 6;
      const cl = this.codeLines;
      if ((cl[l0 >>> 3] & (1 << (l0 & 7))) === 0 && (l1 === l0 || (cl[l1 >>> 3] & (1 << (l1 & 7))) === 0)) {
        return;
      }
      if (this.ptPages.has(page)) {
        this._clearIdentityWindow();
      }
      this.codePages[page] = 0;
      const base = page << 3;
      cl[base] = 0; cl[base + 1] = 0; cl[base + 2] = 0; cl[base + 3] = 0;
      cl[base + 4] = 0; cl[base + 5] = 0; cl[base + 6] = 0; cl[base + 7] = 0;
      this.pageEpoch[page] = ((this.pageEpoch[page] + 1) >>> 0) || 1;
      this.smcHit = 1;
      this.codeInvalidations++;
      if (this.onCodePageWrite) {
        this.onCodePageWrite(page);
      }
    }
  }

  /**
   * Read 64-bit physical RAM qword as { lo, hi } (unsigned 32-bit halves).
   */
  physReadU64Parts(physAddr) {
    if (physAddr < 0 || physAddr + 8 > this.ramSize) {
      return { lo: 0, hi: 0 };
    }
    if (this.ensurePage) {
      this.ensurePage(physAddr >>> 12);
      if ((physAddr & 4095) > 4088) this.ensurePage((physAddr + 7) >>> 12);
    }
    return {
      lo: this.view.getUint32(physAddr, true),
      hi: this.view.getUint32(physAddr + 4, true),
    };
  }

  /**
   * Walk 4-level IA-32e page tables from CR3 for virtual address (vLo, vHi).
   * Populates TLB slot `idx` and returns flags, or throws PageFaultError.
   */
  _walkAndFillTlb(vLo, vHi, idx, isWrite) {
    this.tlbMisses++;
    const vPageLo = vLo >>> 12;

    if (!this.pagingEnabled) {
      if (this.ensurePage && vHi === 0 && (vLo >>> 0) < this.ramSize) this.ensurePage(vPageLo);
      const fastRam = (vHi === 0 && (vLo >>> 0) < this.ramSize && !((vLo >>> 0) >= 0xa0000 && (vLo >>> 0) < 0xc0000));
      this.tlbTagLo[idx] = vPageLo;
      this.tlbTagHi[idx] = vHi;
      const pLo = (vLo & ~0xfff) >>> 0;
      this.tlbPhysLo[idx] = pLo;
      this.tlbPhysHi[idx] = vHi >>> 0;
      const fl = TLB_PRESENT | TLB_WRITABLE | (fastRam ? TLB_FAST_RAM : 0);
      this.tlbFlags[idx] = fl;
      const s = idx << 2;
      if (fastRam) {
        this.tlbFastI32[s] = pLo | 0;
        this.tlbFastI32[s + 1] = vHi | 0;
        this.tlbFastI32[s + 2] = pLo | 0;
      } else {
        this.tlbFastI32[s] = 1;
        this.tlbFastI32[s + 1] = 0;
      }
      return fl;
    }

    // Check canonical 48-bit address (bits 63..47 must all match bit 47)
    const sign47 = (vHi >> 15) & 1;
    const upper16 = (vHi >>> 16) & 0xffff;
    if ((sign47 === 0 && upper16 !== 0) || (sign47 === 1 && upper16 !== 0xffff)) {
      const vBig = (BigInt(vHi >>> 0) << 32n) | BigInt(vLo >>> 0);
      throw new PageFaultError(vBig, isWrite ? 2 : 0, `Non-canonical address 0x${vBig.toString(16)}`);
    }

    const pml4Idx = (vHi >>> 7) & 0x1ff;
    const pdptIdx = ((vHi & 0x7f) << 2) | (vLo >>> 30);
    const pdIdx = (vLo >>> 21) & 0x1ff;
    const ptIdx = (vLo >>> 12) & 0x1ff;

    const pml4Base = this.cr3 & ~0xfff;
    const pml4e = this.physReadU64Parts(pml4Base + pml4Idx * 8);
    if ((pml4e.lo & 1) === 0) {
      const vBig = (BigInt(vHi >>> 0) << 32n) | BigInt(vLo >>> 0);
      throw new PageFaultError(vBig, isWrite ? 2 : 0);
    }

    const pdptBase = pml4e.lo & ~0xfff;
    const pdpte = this.physReadU64Parts(pdptBase + pdptIdx * 8);
    if ((pdpte.lo & 1) === 0) {
      const vBig = (BigInt(vHi >>> 0) << 32n) | BigInt(vLo >>> 0);
      throw new PageFaultError(vBig, isWrite ? 2 : 0);
    }

    let physPageLo;
    let physPageHi;
    let writable = (pml4e.lo & 2) && (pdpte.lo & 2);

    if (pdpte.lo & 0x80) {
      // 1 GiB page
      physPageLo = ((pdpte.lo & 0xc0000000) | (vLo & 0x3ffff000)) >>> 0;
      physPageHi = pdpte.hi & 0x000fffff;
    } else {
      const pdBase = pdpte.lo & ~0xfff;
      const pde = this.physReadU64Parts(pdBase + pdIdx * 8);
      if ((pde.lo & 1) === 0) {
        const vBig = (BigInt(vHi >>> 0) << 32n) | BigInt(vLo >>> 0);
        throw new PageFaultError(vBig, isWrite ? 2 : 0);
      }
      writable = writable && ((pde.lo & 2) !== 0);

      if (pde.lo & 0x80) {
        // 2 MiB large page (TempleOS default!)
        physPageLo = ((pde.lo & 0xffe00000) | (vLo & 0x001ff000)) >>> 0;
        physPageHi = pde.hi & 0x000fffff;
      } else {
        const ptBase = pde.lo & ~0xfff;
        const pte = this.physReadU64Parts(ptBase + ptIdx * 8);
        if ((pte.lo & 1) === 0) {
          const vBig = (BigInt(vHi >>> 0) << 32n) | BigInt(vLo >>> 0);
          throw new PageFaultError(vBig, isWrite ? 2 : 0);
        }
        writable = writable && ((pte.lo & 2) !== 0);
        physPageLo = (pte.lo & ~0xfff) >>> 0;
        physPageHi = pte.hi & 0x000fffff;
      }
    }

    if (this.ensurePage && physPageHi === 0 && physPageLo < this.ramSize) this.ensurePage(physPageLo >>> 12);
    const inVga = (physPageHi === 0 && physPageLo >= 0xa0000 && physPageLo < 0xb0000);
    const fastRam = (physPageHi === 0 && physPageLo < this.ramSize && !inVga);
    const fl = TLB_PRESENT | (writable ? TLB_WRITABLE : 0) | (fastRam ? TLB_FAST_RAM : 0);

    this.tlbTagLo[idx] = vPageLo;
    this.tlbTagHi[idx] = vHi;
    this.tlbPhysLo[idx] = physPageLo;
    this.tlbPhysHi[idx] = physPageHi;
    this.tlbFlags[idx] = fl;
    const s = idx << 2;
    if (fastRam) {
      this.tlbFastI32[s] = (vLo & ~0xfff) | 0;
      this.tlbFastI32[s + 1] = vHi | 0;
      this.tlbFastI32[s + 2] = physPageLo | 0;
    } else {
      this.tlbFastI32[s] = 1;
      this.tlbFastI32[s + 1] = 0;
    }
    return fl;
  }

  /**
   * Translate virtual address (vLo, vHi) to physical address (returns low 32-bit phys if physHi===0, else -1).
   */
  translateFast(vLo, vHi, isWrite = false) {
    const vPageLo = vLo >>> 12;
    const idx = ((Math.imul(vHi, 31) ^ vPageLo) & TLB_MASK);
    let fl;
    if (this.tlbTagLo[idx] === vPageLo && this.tlbTagHi[idx] === vHi) {
      fl = this.tlbFlags[idx];
    } else {
      fl = this._walkAndFillTlb(vLo, vHi, idx, isWrite);
    }
    if (fl & TLB_FAST_RAM) {
      return (this.tlbPhysLo[idx] | (vLo & 0xfff)) >>> 0;
    }
    return -1;
  }

  /**
   * Physical read/write slow path (MMIO + VGA aperture + out-of-range RAM).
   */
  physRead8(physLo, physHi) {
    if (physHi !== 0) return 0xff;
    const p = physLo >>> 0;
    if (this.ensurePage && p < this.ramSize) this.ensurePage(p >>> 12);
    if (p >= 0xa0000 && p < 0xb0000) {
      return this.vga ? this.vga.memRead8(p - 0xa0000) : 0xff;
    }
    if (p >= 0xb0000 && p < 0xc0000) {
      return this.ram[p]; // text/bios buffer fallback
    }
    if (p < this.ramSize) return this.ram[p];
    if (p >= LAPIC_BASE && p < LAPIC_BASE + 0x1000 && this.lapic) {
      const v32 = this.lapic.read32(p - LAPIC_BASE);
      return (v32 >>> ((p & 3) * 8)) & 0xff;
    }
    if (p >= IOAPIC_BASE && p < IOAPIC_BASE + 0x1000 && this.ioapic) {
      const v32 = this.ioapic.read32(p - IOAPIC_BASE);
      return (v32 >>> ((p & 3) * 8)) & 0xff;
    }
    if (p >= HPET_BASE && p < HPET_BASE + 0x400 && this.hpet) {
      const v32 = this.hpet.read32(p - HPET_BASE, this.virtualTimeNs);
      return (v32 >>> ((p & 3) * 8)) & 0xff;
    }
    return 0xff;
  }

  physWrite8(physLo, physHi, val) {
    if (physHi !== 0) return;
    const p = physLo >>> 0;
    if (this.ensurePage && p < this.ramSize) this.ensurePage(p >>> 12);
    const v = val & 0xff;
    if (p >= 0xa0000 && p < 0xb0000) {
      if (this.vga) this.vga.memWrite8(p - 0xa0000, v);
      return;
    }
    if (p < this.ramSize) {
      this.ram[p] = v;
      this._notifyWrite(p);
      return;
    }
    if (p >= LAPIC_BASE && p < LAPIC_BASE + 0x1000 && this.lapic) {
      this.lapic.write32(p - LAPIC_BASE, v);
      return;
    }
    if (p >= IOAPIC_BASE && p < IOAPIC_BASE + 0x1000 && this.ioapic) {
      this.ioapic.write32(p - IOAPIC_BASE, v);
      return;
    }
    if (p >= HPET_BASE && p < HPET_BASE + 0x400 && this.hpet) {
      this.hpet.write32(p - HPET_BASE, v, this.virtualTimeNs);
    }
  }

  physRead32(physLo, physHi) {
    if (physHi !== 0) return 0xffffffff;
    const p = physLo >>> 0;
    if (this.ensurePage && p < this.ramSize) this.ensurePage(p >>> 12);
    if (p >= LAPIC_BASE && p < LAPIC_BASE + 0x1000 && this.lapic) {
      return this.lapic.read32(p - LAPIC_BASE);
    }
    if (p >= IOAPIC_BASE && p < IOAPIC_BASE + 0x1000 && this.ioapic) {
      return this.ioapic.read32(p - IOAPIC_BASE);
    }
    if (p >= HPET_BASE && p < HPET_BASE + 0x400 && this.hpet) {
      return this.hpet.read32(p - HPET_BASE, this.virtualTimeNs);
    }
    const b0 = this.physRead8(p, 0);
    const b1 = this.physRead8(p + 1, 0);
    const b2 = this.physRead8(p + 2, 0);
    const b3 = this.physRead8(p + 3, 0);
    return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  }

  physWrite32(physLo, physHi, val) {
    if (physHi !== 0) return;
    const p = physLo >>> 0;
    if (this.ensurePage && p < this.ramSize) this.ensurePage(p >>> 12);
    if (p >= 0xa0000 && p <= 0xafffc && this.vga) {
      this.vga.memWrite32(p - 0xa0000, val >>> 0);
      return;
    }
    if (p >= LAPIC_BASE && p < LAPIC_BASE + 0x1000 && this.lapic) {
      this.lapic.write32(p - LAPIC_BASE, val >>> 0);
      return;
    }
    if (p >= IOAPIC_BASE && p < IOAPIC_BASE + 0x1000 && this.ioapic) {
      this.ioapic.write32(p - IOAPIC_BASE, val >>> 0);
      return;
    }
    if (p >= HPET_BASE && p < HPET_BASE + 0x400 && this.hpet) {
      this.hpet.write32(p - HPET_BASE, val >>> 0, this.virtualTimeNs);
      return;
    }
    this.physWrite8(p, 0, val & 0xff);
    this.physWrite8(p + 1, 0, (val >>> 8) & 0xff);
    this.physWrite8(p + 2, 0, (val >>> 16) & 0xff);
    this.physWrite8(p + 3, 0, (val >>> 24) & 0xff);
  }

  // ---- Virtual Memory Reads ----

  read8(vLo, vHi) {
    const vPageLo = vLo >>> 12;
    const idx = ((Math.imul(vHi, 31) ^ vPageLo) & TLB_MASK);
    let fl;
    if (this.tlbTagLo[idx] === vPageLo && this.tlbTagHi[idx] === vHi) {
      fl = this.tlbFlags[idx];
    } else {
      fl = this._walkAndFillTlb(vLo, vHi, idx, false);
    }
    const off = vLo & 0xfff;
    const physLo = (this.tlbPhysLo[idx] | off) >>> 0;
    if (fl & TLB_FAST_RAM) return this.ram[physLo];
    return this.physRead8(physLo, this.tlbPhysHi[idx]);
  }

  read16(vLo, vHi) {
    const off = vLo & 0xfff;
    if (off <= 4094) {
      const vPageLo = vLo >>> 12;
      const idx = ((Math.imul(vHi, 31) ^ vPageLo) & TLB_MASK);
      let fl;
      if (this.tlbTagLo[idx] === vPageLo && this.tlbTagHi[idx] === vHi) {
        fl = this.tlbFlags[idx];
      } else {
        fl = this._walkAndFillTlb(vLo, vHi, idx, false);
      }
      const physLo = (this.tlbPhysLo[idx] | off) >>> 0;
      if (fl & TLB_FAST_RAM) return this.ram[physLo] | (this.ram[physLo + 1] << 8);
      const pHi = this.tlbPhysHi[idx];
      return this.physRead8(physLo, pHi) | (this.physRead8(physLo + 1, pHi) << 8);
    }
    const lo = this.read8(vLo, vHi);
    const nLo = (vLo + 1) | 0;
    const nHi = nLo === 0 ? ((vHi + 1) | 0) : vHi;
    return lo | (this.read8(nLo, nHi) << 8);
  }

  read32(vLo, vHi) {
    const off = vLo & 0xfff;
    if (off <= 4092) {
      const vPageLo = vLo >>> 12;
      const idx = ((Math.imul(vHi, 31) ^ vPageLo) & TLB_MASK);
      let fl;
      if (this.tlbTagLo[idx] === vPageLo && this.tlbTagHi[idx] === vHi) {
        fl = this.tlbFlags[idx];
      } else {
        fl = this._walkAndFillTlb(vLo, vHi, idx, false);
      }
      const physLo = (this.tlbPhysLo[idx] | off) >>> 0;
      if (fl & TLB_FAST_RAM) {
        if ((physLo & 3) === 0 && this.ram32) return this.ram32[physLo >>> 2] >>> 0;
        return this.view.getUint32(physLo, true);
      }
      return this.physRead32(physLo, this.tlbPhysHi[idx]);
    }
    const b0 = this.read8(vLo, vHi);
    const a1 = (vLo + 1) | 0; const h1 = (a1 >>> 0) < (vLo >>> 0) ? ((vHi + 1) | 0) : vHi;
    const b1 = this.read8(a1, h1);
    const a2 = (vLo + 2) | 0; const h2 = (a2 >>> 0) < (vLo >>> 0) ? ((vHi + 1) | 0) : vHi;
    const b2 = this.read8(a2, h2);
    const a3 = (vLo + 3) | 0; const h3 = (a3 >>> 0) < (vLo >>> 0) ? ((vHi + 1) | 0) : vHi;
    const b3 = this.read8(a3, h3);
    return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
  }

  // Writes result into outPair[0]=lo (i32), outPair[1]=hi (i32) to stay allocation-free
  read64(vLo, vHi, outPair) {
    const off = vLo & 0xfff;
    if (off <= 4088) {
      const vPageLo = vLo >>> 12;
      const idx = ((Math.imul(vHi, 31) ^ vPageLo) & TLB_MASK);
      let fl;
      if (this.tlbTagLo[idx] === vPageLo && this.tlbTagHi[idx] === vHi) {
        fl = this.tlbFlags[idx];
      } else {
        fl = this._walkAndFillTlb(vLo, vHi, idx, false);
      }
      const physLo = (this.tlbPhysLo[idx] | off) >>> 0;
      if (fl & TLB_FAST_RAM) {
        if ((physLo & 3) === 0 && this.ram32) {
          const i32 = physLo >>> 2;
          outPair[0] = this.ram32[i32];
          outPair[1] = this.ram32[i32 + 1];
          return;
        }
        outPair[0] = this.view.getInt32(physLo, true);
        outPair[1] = this.view.getInt32(physLo + 4, true);
        return;
      }
      const pHi = this.tlbPhysHi[idx];
      outPair[0] = this.physRead32(physLo, pHi) | 0;
      outPair[1] = this.physRead32(physLo + 4, pHi) | 0;
      return;
    }
    const lo = this.read32(vLo, vHi);
    const nLo = (vLo + 4) | 0;
    const nHi = (nLo >>> 0) < (vLo >>> 0) ? ((vHi + 1) | 0) : vHi;
    const hi = this.read32(nLo, nHi);
    outPair[0] = lo | 0;
    outPair[1] = hi | 0;
  }

  // ---- Virtual Memory Writes ----

  write8(vLo, vHi, val) {
    const vPageLo = vLo >>> 12;
    const idx = ((Math.imul(vHi, 31) ^ vPageLo) & TLB_MASK);
    let fl;
    if (this.tlbTagLo[idx] === vPageLo && this.tlbTagHi[idx] === vHi) {
      fl = this.tlbFlags[idx];
    } else {
      fl = this._walkAndFillTlb(vLo, vHi, idx, true);
    }
    const off = vLo & 0xfff;
    const physLo = (this.tlbPhysLo[idx] | off) >>> 0;
    if (fl & TLB_FAST_RAM) {
      this.ram[physLo] = val & 0xff;
      if (this.codePages[physLo >>> 12]) this._notifyWrite(physLo);
      return;
    }
    this.physWrite8(physLo, this.tlbPhysHi[idx], val & 0xff);
  }

  write16(vLo, vHi, val) {
    const off = vLo & 0xfff;
    if (off <= 4094) {
      const vPageLo = vLo >>> 12;
      const idx = ((Math.imul(vHi, 31) ^ vPageLo) & TLB_MASK);
      let fl;
      if (this.tlbTagLo[idx] === vPageLo && this.tlbTagHi[idx] === vHi) {
        fl = this.tlbFlags[idx];
      } else {
        fl = this._walkAndFillTlb(vLo, vHi, idx, true);
      }
      const physLo = (this.tlbPhysLo[idx] | off) >>> 0;
      if (fl & TLB_FAST_RAM) {
        this.ram[physLo] = val & 0xff;
        this.ram[physLo + 1] = (val >>> 8) & 0xff;
        if (this.codePages[physLo >>> 12]) this._notifyWrite(physLo, 2);
        return;
      }
      const pHi = this.tlbPhysHi[idx];
      this.physWrite8(physLo, pHi, val & 0xff);
      this.physWrite8(physLo + 1, pHi, (val >>> 8) & 0xff);
      return;
    }
    this.write8(vLo, vHi, val & 0xff);
    const nLo = (vLo + 1) | 0;
    const nHi = nLo === 0 ? ((vHi + 1) | 0) : vHi;
    this.write8(nLo, nHi, (val >>> 8) & 0xff);
  }

  write32(vLo, vHi, val) {
    const off = vLo & 0xfff;
    if (off <= 4092) {
      const vPageLo = vLo >>> 12;
      const idx = ((Math.imul(vHi, 31) ^ vPageLo) & TLB_MASK);
      let fl;
      if (this.tlbTagLo[idx] === vPageLo && this.tlbTagHi[idx] === vHi) {
        fl = this.tlbFlags[idx];
      } else {
        fl = this._walkAndFillTlb(vLo, vHi, idx, true);
      }
      const physLo = (this.tlbPhysLo[idx] | off) >>> 0;
      if (fl & TLB_FAST_RAM) {
        if ((physLo & 3) === 0 && this.ram32) this.ram32[physLo >>> 2] = val | 0;
        else this.view.setUint32(physLo, val >>> 0, true);
        if (this.codePages[physLo >>> 12]) this._notifyWrite(physLo, 4);
        return;
      }
      this.physWrite32(physLo, this.tlbPhysHi[idx], val >>> 0);
      return;
    }
    this.write8(vLo, vHi, val & 0xff);
    const a1 = (vLo + 1) | 0; const h1 = (a1 >>> 0) < (vLo >>> 0) ? ((vHi + 1) | 0) : vHi;
    this.write8(a1, h1, (val >>> 8) & 0xff);
    const a2 = (vLo + 2) | 0; const h2 = (a2 >>> 0) < (vLo >>> 0) ? ((vHi + 1) | 0) : vHi;
    this.write8(a2, h2, (val >>> 16) & 0xff);
    const a3 = (vLo + 3) | 0; const h3 = (a3 >>> 0) < (vLo >>> 0) ? ((vHi + 1) | 0) : vHi;
    this.write8(a3, h3, (val >>> 24) & 0xff);
  }

  write64(vLo, vHi, valLo, valHi) {
    const off = vLo & 0xfff;
    if (off <= 4088) {
      const vPageLo = vLo >>> 12;
      const idx = ((Math.imul(vHi, 31) ^ vPageLo) & TLB_MASK);
      let fl;
      if (this.tlbTagLo[idx] === vPageLo && this.tlbTagHi[idx] === vHi) {
        fl = this.tlbFlags[idx];
      } else {
        fl = this._walkAndFillTlb(vLo, vHi, idx, true);
      }
      const physLo = (this.tlbPhysLo[idx] | off) >>> 0;
      if (fl & TLB_FAST_RAM) {
        if ((physLo & 3) === 0 && this.ram32) {
          const i32 = physLo >>> 2;
          this.ram32[i32] = valLo | 0;
          this.ram32[i32 + 1] = valHi | 0;
        } else {
          this.view.setInt32(physLo, valLo | 0, true);
          this.view.setInt32(physLo + 4, valHi | 0, true);
        }
        if (this.codePages[physLo >>> 12]) this._notifyWrite(physLo, 8);
        return;
      }
      const pHi = this.tlbPhysHi[idx];
      this.physWrite32(physLo, pHi, valLo >>> 0);
      this.physWrite32(physLo + 4, pHi, valHi >>> 0);
      return;
    }
    this.write32(vLo, vHi, valLo >>> 0);
    const nLo = (vLo + 4) | 0;
    const nHi = (nLo >>> 0) < (vLo >>> 0) ? ((vHi + 1) | 0) : vHi;
    this.write32(nLo, nHi, valHi >>> 0);
  }

  /**
   * Non-faulting diagnostic byte reader (for crash dumps).
   */
  peekBytes(vLo, vHi, count) {
    const out = [];
    for (let i = 0; i < count; i++) {
      try {
        const aLo = (vLo + i) | 0;
        const aHi = (aLo >>> 0) < (vLo >>> 0) ? ((vHi + 1) | 0) : vHi;
        out.push(this.read8(aLo, aHi));
      } catch {
        break;
      }
    }
    return out;
  }
}
