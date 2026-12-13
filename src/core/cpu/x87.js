/**
 * Clean-room x87 Floating-Point Unit (Float64 backing).
 *
 * Implements 8-register x87 stack (ST0..ST7), TOP pointer, FCW (including
 * rounding modes), FSW (C0-C3, TOP, exception flags), FTW (2-bit tag per
 * physical register), and 80-bit extended-precision load/store conversion.
 *
 * Precision note: Internal computations use IEEE-754 binary64 (53-bit
 * significand) rather than 80-bit extended precision (64-bit significand).
 * Limitations and any observed effects are documented in REPORT.md.
 *
 * Reference: Intel 64 and IA-32 SDM Vol. 1 Ch. 8 & Vol. 2A-2C x87 instructions.
 */

const _f64Buf = new ArrayBuffer(8);
const _f64View = new DataView(_f64Buf);

export const FSW_IE = 0x0001;
export const FSW_DE = 0x0002;
export const FSW_ZE = 0x0004;
export const FSW_OE = 0x0008;
export const FSW_UE = 0x0010;
export const FSW_PE = 0x0020;
export const FSW_SF = 0x0040;
export const FSW_ES = 0x0080;
export const FSW_C0 = 0x0100;
export const FSW_C1 = 0x0200;
export const FSW_C2 = 0x0400;
export const FSW_C3 = 0x4000;

/**
 * Decode an 80-bit x87 extended-precision float (mantissa64: BigInt, expSign16: number)
 * into a JavaScript Float64 number.
 */
export function decodeFloat80(mantissa64, expSign16) {
  const sign = (expSign16 & 0x8000) ? -1 : 1;
  const exp = expSign16 & 0x7fff;
  if (exp === 0) {
    if (mantissa64 === 0n) return sign < 0 ? -0.0 : 0.0;
    // Subnormal: value = sign * mantissa * 2^(-16382 - 63) -> underflows Float64 to +/-0
    return sign < 0 ? -0.0 : 0.0;
  }
  if (exp === 0x7fff) {
    // Bit 63 is explicit integer bit; bits 62..0 are fraction
    const frac = mantissa64 & 0x7fffffffffffffffn;
    if (frac === 0n) return sign < 0 ? -Infinity : Infinity;
    return NaN;
  }
  const unbiased = exp - 16383;
  // Convert 64-bit unsigned mantissa to normalized [1, 2) via Number(mantissa64) * 2^-63
  const val = Number(mantissa64) * Math.pow(2, unbiased - 63);
  return sign < 0 ? -val : val;
}

/**
 * Encode a JavaScript Float64 into 10-byte x87 80-bit extended-precision
 * returned as { lo: u32, mid: u32, hi16: u16 }.
 */
export function encodeFloat80(val) {
  _f64View.setFloat64(0, val, true);
  const lo32 = _f64View.getUint32(0, true);
  const hi32 = _f64View.getUint32(4, true);
  const signBit = (hi32 >>> 31) ? 0x8000 : 0;
  const exp11 = (hi32 >>> 20) & 0x7ff;
  const fracHi20 = hi32 & 0x000fffff;

  if (exp11 === 0) {
    if (fracHi20 === 0 && lo32 === 0) {
      return { lo: 0, mid: 0, hi16: signBit };
    }
    // Float64 subnormal -> normalize into 80-bit normal
    let mant = (BigInt(fracHi20) << 32n) | BigInt(lo32);
    let exp80 = 16383 - 1022;
    while ((mant & (1n << 52n)) === 0n) {
      mant <<= 1n;
      exp80--;
    }
    const m64 = mant << 11n;
    return {
      lo: Number(m64 & 0xffffffffn),
      mid: Number((m64 >> 32n) & 0xffffffffn),
      hi16: signBit | (exp80 & 0x7fff),
    };
  }

  if (exp11 === 0x7ff) {
    if (fracHi20 === 0 && lo32 === 0) {
      // Infinity: explicit integer bit 63 = 1, fraction = 0
      return { lo: 0, mid: 0x80000000, hi16: signBit | 0x7fff };
    }
    // Quiet NaN
    return { lo: 0, mid: 0xc0000000, hi16: signBit | 0x7fff };
  }

  // Normal Float64: 1.frac52 * 2^(exp11 - 1023)
  const exp80 = (exp11 - 1023) + 16383;
  const mant53 = (1n << 52n) | (BigInt(fracHi20) << 32n) | BigInt(lo32);
  const m64 = mant53 << 11n;
  return {
    lo: Number(m64 & 0xffffffffn),
    mid: Number((m64 >> 32n) & 0xffffffffn),
    hi16: signBit | (exp80 & 0x7fff),
  };
}

export class X87Fpu {
  constructor(sharedBuf = null, sharedOffset = 0) {
    this.regs = sharedBuf ? new Float64Array(sharedBuf, sharedOffset, 8) : new Float64Array(8);
    this.fcw = 0x037f;
    this.fsw = 0x0000;
    this.ftw = 0xffff; // all 8 physical slots empty (11b each)
    this.fop = 0x0000;
    this.fip = 0n;
    this.fdp = 0n;
  }

  reset() {
    this.regs.fill(0);
    this.fcw = 0x037f;
    this.fsw = 0x0000;
    this.ftw = 0xffff;
    this.fop = 0x0000;
    this.fip = 0n;
    this.fdp = 0n;
  }

  get top() {
    return (this.fsw >>> 11) & 7;
  }

  set top(v) {
    this.fsw = (this.fsw & ~0x3800) | ((v & 7) << 11);
  }

  physIndex(stIdx) {
    return (((this.fsw >>> 11) + stIdx) & 7);
  }

  getTag(phys) {
    return (this.ftw >>> ((phys & 7) * 2)) & 3;
  }

  setTag(phys, tag) {
    const shift = (phys & 7) * 2;
    this.ftw = (this.ftw & ~(3 << shift)) | ((tag & 3) << shift);
  }

  _tagForValue(val) {
    if (val === 0) return 1; // zero
    if (!Number.isFinite(val)) return 2; // NaN / Infinity
    return 0; // valid normal
  }

  st(i) {
    return this.regs[((this.fsw >>> 11) + i) & 7];
  }

  setSt(i, val) {
    const phys = ((this.fsw >>> 11) + i) & 7;
    this.regs[phys] = val;
    const tag = val === 0 ? 1 : (Number.isFinite(val) ? 0 : 2);
    const shift = phys << 1;
    this.ftw = (this.ftw & ~(3 << shift)) | (tag << shift);
  }

  push(val) {
    const newTop = ((this.fsw >>> 11) - 1) & 7;
    this.fsw = (this.fsw & ~0x3800) | (newTop << 11);
    const shift = newTop << 1;
    if (((this.ftw >>> shift) & 3) !== 3) {
      // Stack overflow
      this.fsw |= FSW_IE | FSW_SF | FSW_C1;
      this.regs[newTop] = NaN;
      this.ftw = (this.ftw & ~(3 << shift)) | (2 << shift);
      return;
    }
    this.regs[newTop] = val;
    const tag = val === 0 ? 1 : (Number.isFinite(val) ? 0 : 2);
    this.ftw = (this.ftw & ~(3 << shift)) | (tag << shift);
  }

  pop() {
    const t = (this.fsw >>> 11) & 7;
    const val = this.regs[t];
    this.ftw |= (3 << (t << 1)); // empty (11b)
    this.fsw = (this.fsw & ~0x3800) | (((t + 1) & 7) << 11);
    return val;
  }

  free(stIdx) {
    this.setTag(this.physIndex(stIdx), 3);
  }

  /**
   * Round Float64 to integer according to FCW rounding control (bits 10..11).
   * 0 = round to nearest even, 1 = floor (-inf), 2 = ceil (+inf), 3 = trunc (toward 0)
   */
  roundToInt(val) {
    if (!Number.isFinite(val)) return val;
    const rc = (this.fcw >>> 10) & 3;
    if (rc === 0) {
      // Round to nearest, ties to even (IEEE 754)
      const fl = Math.floor(val);
      const diff = val - fl;
      if (diff > 0.5) return fl + 1;
      if (diff < 0.5) return fl;
      // Tie: choose even integer
      return (fl % 2 === 0) ? fl : fl + 1;
    }
    if (rc === 1) return Math.floor(val);
    if (rc === 2) return Math.ceil(val);
    return Math.trunc(val);
  }

  /**
   * Compare a and b, setting FSW C3, C2, C0 per Intel SDM.
   */
  compareToFsw(a, b) {
    this.fsw &= ~(FSW_C0 | FSW_C2 | FSW_C3);
    if (Number.isNaN(a) || Number.isNaN(b)) {
      this.fsw |= FSW_C0 | FSW_C2 | FSW_C3;
    } else if (a < b) {
      this.fsw |= FSW_C0;
    } else if (a === b) {
      this.fsw |= FSW_C3;
    }
  }

  /**
   * Compare a and b, returning { zf, pf, cf } for FCOMI/FUCOMI.
   */
  compareToFlags(a, b) {
    if (Number.isNaN(a) || Number.isNaN(b)) {
      return { zf: 1, pf: 1, cf: 1 };
    }
    if (a < b) return { zf: 0, pf: 0, cf: 1 };
    if (a === b) return { zf: 1, pf: 0, cf: 0 };
    return { zf: 0, pf: 0, cf: 0 };
  }

  /**
   * FXAM: inspect ST(0) and set C3, C2, C1, C0.
   */
  examineSt0() {
    const phys = this.physIndex(0);
    const val = this.regs[phys];
    this.fsw &= ~(FSW_C0 | FSW_C1 | FSW_C2 | FSW_C3);
    // C1 = sign bit (works for -0.0 too via 1/val < 0)
    if (val < 0 || Object.is(val, -0)) {
      this.fsw |= FSW_C1;
    }
    if (this.getTag(phys) === 3) {
      // Empty: C3=1, C2=0, C0=1
      this.fsw |= FSW_C3 | FSW_C0;
      return;
    }
    if (Number.isNaN(val)) {
      // NaN: C3=0, C2=0, C0=1
      this.fsw |= FSW_C0;
    } else if (!Number.isFinite(val)) {
      // Infinity: C3=0, C2=1, C0=1
      this.fsw |= FSW_C2 | FSW_C0;
    } else if (val === 0) {
      // Zero: C3=1, C2=0, C0=0
      this.fsw |= FSW_C3;
    } else {
      // Normal finite: C3=0, C2=1, C0=0
      this.fsw |= FSW_C2;
    }
  }

  /**
   * Convert compact FXSAVE 8-bit FTW (1=non-empty, 0=empty) to 16-bit x87 FTW.
   */
  loadAbridgedFtw(abridged) {
    let full = 0;
    for (let i = 0; i < 8; i++) {
      const nonEmpty = (abridged >>> i) & 1;
      const tag = nonEmpty ? this._tagForValue(this.regs[i]) : 3;
      full |= (tag << (i * 2));
    }
    this.ftw = full;
  }

  getAbridgedFtw() {
    let ab = 0;
    for (let i = 0; i < 8; i++) {
      if (this.getTag(i) !== 3) ab |= (1 << i);
    }
    return ab;
  }

  /**
   * Load from captured QEMU snapshot state:
   * { fcw, fsw, ftw, fop, st: [{ mantissaHex, expHex }, ...] } (ST0..ST7 order or physical order)
   */
  loadState(state) {
    this.reset();
    if (!state) return;
    this.fcw = state.fcw & 0xffff;
    this.fsw = state.fsw & 0xffff;
    this.fop = (state.fop ?? 0) & 0xffff;
    if (Array.isArray(state.st)) {
      // QEMU info registers prints FPR0..FPR7 in ST(0)..ST(7) order relative to TOP
      const top = this.top;
      for (let i = 0; i < Math.min(8, state.st.length); i++) {
        const entry = state.st[i];
        const phys = state.physicalOrder ? i : ((top + i) & 7);
        if (typeof entry === 'number') {
          this.regs[phys] = entry;
        } else if (entry && entry.mantissaHex !== undefined) {
          this.regs[phys] = decodeFloat80(BigInt('0x' + entry.mantissaHex), entry.exp);
        }
      }
    }
    if (typeof state.abridgedFtw === 'number') {
      this.loadAbridgedFtw(state.abridgedFtw);
    } else if (typeof state.ftw === 'number') {
      // QEMU info registers prints FTW as 8-bit abridged tag (0x00 = all empty) or 16-bit full tag
      if (state.ftwIsAbridged) {
        this.loadAbridgedFtw(state.ftw & 0xff);
      } else {
        this.ftw = state.ftw & 0xffff;
      }
    }
  }
}
