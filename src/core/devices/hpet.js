/**
 * Minimal Intel IA-PC HPET (High Precision Event Timer) MMIO at 0xFED00000.
 *
 * Confirmed via QEMU inspection of TempleOS V5.03:
 * - TempleOS calibrates its TSC against HPET Main Counter (0xFED000F0) at
 *   100 MHz (10 ns / tick = 10,000,000 fs period = 0x00989680).
 * - TempleOS reads 0xFED000F0 continuously in TimeCal() and timing loops.
 *
 * Reference: IA-PC HPET Specification Rev 1.0a (Intel).
 */

export const HPET_BASE = 0xfed00000;
export const HPET_PERIOD_FS = 10_000_000; // 10 ns per tick = 100 MHz

export class HpetDevice {
  constructor() {
    this.baseCounter = 0n;
    this.config = 0x00000001n; // ENABLE_CNF = 1
    this.intStatus = 0n;
  }

  reset(baseCounter = 0n) {
    this.baseCounter = BigInt(baseCounter);
    this.config = 0x00000001n;
    this.intStatus = 0n;
  }

  currentCounter(virtualTimeNs) {
    if ((this.config & 1n) === 0n) return this.baseCounter;
    return this.baseCounter + BigInt(Math.floor(virtualTimeNs / 10));
  }

  read32(offset, virtualTimeNs = 0) {
    const off = offset & 0x3fc;
    switch (off) {
      case 0x000: // GCAP_ID low: REV_ID=1, NUM_TIM_CAP=2 (3 timers), COUNT_SIZE_CAP=1 (64-bit), LEG_RT_CAP=1, VENDOR=0x8086
        return 0x8086a201 >>> 0;
      case 0x004: // GCAP_ID high: COUNTER_CLK_PERIOD in femtoseconds (10,000,000 fs = 100 MHz)
        return HPET_PERIOD_FS >>> 0;
      case 0x010:
        return Number(this.config & 0xffffffffn) >>> 0;
      case 0x014:
        return Number((this.config >> 32n) & 0xffffffffn) >>> 0;
      case 0x020:
        return Number(this.intStatus & 0xffffffffn) >>> 0;
      case 0x024:
        return 0;
      case 0x0f0: {
        const c = this.currentCounter(virtualTimeNs);
        return Number(c & 0xffffffffn) >>> 0;
      }
      case 0x0f4: {
        const c = this.currentCounter(virtualTimeNs);
        return Number((c >> 32n) & 0xffffffffn) >>> 0;
      }
      default:
        return 0;
    }
  }

  write32(offset, val, virtualTimeNs = 0) {
    const off = offset & 0x3fc;
    const v = BigInt(val >>> 0);
    if (off === 0x010) {
      // Freeze/resume counter cleanly if ENABLE_CNF changes
      const wasEnabled = (this.config & 1n) !== 0n;
      const willEnable = (v & 1n) !== 0n;
      if (wasEnabled && !willEnable) {
        this.baseCounter = this.currentCounter(virtualTimeNs);
      }
      this.config = (this.config & ~0xffffffffn) | v;
    } else if (off === 0x0f0) {
      this.baseCounter = (this.baseCounter & ~0xffffffffn) | v;
    } else if (off === 0x0f4) {
      this.baseCounter = (this.baseCounter & 0xffffffffn) | (v << 32n);
    }
  }

  saveState() {
    return {
      baseCounter: this.baseCounter.toString(10),
      config: this.config.toString(16),
    };
  }

  loadState(state) {
    this.reset(state?.baseCounter ? BigInt(state.baseCounter) : 0n);
    if (state?.config) this.config = BigInt('0x' + state.config);
  }
}
