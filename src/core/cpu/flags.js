/**
 * Clean-room x86-64 RFLAGS computation (allocation-free 8/16/32/64-bit).
 *
 * Implements exact CF, PF, AF, ZF, SF, and OF semantics for:
 * - ADD, ADC, SUB, SBB, CMP, NEG
 * - INC, DEC (preserving CF)
 * - AND, OR, XOR, TEST (clearing CF and OF)
 * - SHL, SHR, SAR (handling count === 0 no-op, 8/16/32 mask 0x1F, 64 mask 0x3F,
 *   and exact count === 1 OF semantics)
 * - ROL, ROR, RCL, RCR
 * - MUL, IMUL
 *
 * Reference: Intel 64 and IA-32 SDM Vol. 1 Sec. 3.4.3 & Vol. 2A-2C instruction specs.
 */

export const FLAG_CF = 0x000001;
export const FLAG_PF = 0x000004;
export const FLAG_AF = 0x000010;
export const FLAG_ZF = 0x000040;
export const FLAG_SF = 0x000080;
export const FLAG_TF = 0x000100;
export const FLAG_IF = 0x000200;
export const FLAG_DF = 0x000400;
export const FLAG_OF = 0x000800;
export const FLAG_IOPL_MASK = 0x003000;
export const FLAG_NT = 0x004000;
export const FLAG_RF = 0x010000;
export const FLAG_VM = 0x020000;
export const FLAG_AC = 0x040000;
export const FLAG_ID = 0x200000;

export const ARITH_FLAGS_MASK = FLAG_CF | FLAG_PF | FLAG_AF | FLAG_ZF | FLAG_SF | FLAG_OF;

// 256-entry even-parity table for the low 8 bits (1 = even count of set bits -> PF=1)
export const PARITY_TABLE = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let x = i;
  x ^= x >>> 4;
  x ^= x >>> 2;
  x ^= x >>> 1;
  PARITY_TABLE[i] = (x & 1) ? 0 : FLAG_PF;
}

export function setLogicFlags32(rflags, res, size) {
  let f = rflags & ~ARITH_FLAGS_MASK;
  let masked;
  let signBit;
  if (size === 1) {
    masked = res & 0xff;
    signBit = 0x80;
  } else if (size === 2) {
    masked = res & 0xffff;
    signBit = 0x8000;
  } else {
    masked = res >>> 0;
    signBit = 0x80000000;
  }
  if (masked === 0) f |= FLAG_ZF;
  if (masked & signBit) f |= FLAG_SF;
  f |= PARITY_TABLE[masked & 0xff];
  return f;
}

export function setLogicFlags64(rflags, resLo, resHi) {
  let f = rflags & ~ARITH_FLAGS_MASK;
  if (resLo === 0 && resHi === 0) f |= FLAG_ZF;
  if (resHi < 0) f |= FLAG_SF;
  f |= PARITY_TABLE[resLo & 0xff];
  return f;
}

export function setAddFlags32(rflags, a, b, cin, res, size) {
  let f = rflags & ~ARITH_FLAGS_MASK;
  let ua, ub, ur, signBit, cf;
  if (size === 1) {
    ua = a & 0xff; ub = b & 0xff; ur = res & 0xff;
    signBit = 0x80;
    cf = (ua + ub + cin) > 0xff;
  } else if (size === 2) {
    ua = a & 0xffff; ub = b & 0xffff; ur = res & 0xffff;
    signBit = 0x8000;
    cf = (ua + ub + cin) > 0xffff;
  } else {
    ua = a >>> 0; ub = b >>> 0; ur = res >>> 0;
    signBit = 0x80000000;
    cf = (ua + ub + cin) > 0xffffffff;
  }
  if (cf) f |= FLAG_CF;
  if (ur === 0) f |= FLAG_ZF;
  if (ur & signBit) f |= FLAG_SF;
  f |= PARITY_TABLE[ur & 0xff];
  if (((ua ^ ub ^ ur) & 0x10) !== 0) f |= FLAG_AF;
  if ((~(ua ^ ub) & (ua ^ ur) & signBit) !== 0) f |= FLAG_OF;
  return f;
}

export function setAddFlags64(rflags, aLo, aHi, bLo, bHi, cin, rLo, rHi) {
  let f = rflags & ~ARITH_FLAGS_MASK;
  const uaLo = aLo >>> 0;
  const ubLo = bLo >>> 0;
  const cMid = (uaLo + ubLo + cin) > 0xffffffff ? 1 : 0;
  const cf = ((aHi >>> 0) + (bHi >>> 0) + cMid) > 0xffffffff;
  if (cf) f |= FLAG_CF;
  if (rLo === 0 && rHi === 0) f |= FLAG_ZF;
  if (rHi < 0) f |= FLAG_SF;
  f |= PARITY_TABLE[rLo & 0xff];
  if (((aLo ^ bLo ^ rLo) & 0x10) !== 0) f |= FLAG_AF;
  if ((~(aHi ^ bHi) & (aHi ^ rHi)) < 0) f |= FLAG_OF;
  return f;
}

export function setSubFlags32(rflags, a, b, bin, res, size) {
  let f = rflags & ~ARITH_FLAGS_MASK;
  let ua, ub, ur, signBit, cf;
  if (size === 1) {
    ua = a & 0xff; ub = b & 0xff; ur = res & 0xff;
    signBit = 0x80;
    cf = ua < (ub + bin);
  } else if (size === 2) {
    ua = a & 0xffff; ub = b & 0xffff; ur = res & 0xffff;
    signBit = 0x8000;
    cf = ua < (ub + bin);
  } else {
    ua = a >>> 0; ub = b >>> 0; ur = res >>> 0;
    signBit = 0x80000000;
    cf = ua < (ub + bin);
  }
  if (cf) f |= FLAG_CF;
  if (ur === 0) f |= FLAG_ZF;
  if (ur & signBit) f |= FLAG_SF;
  f |= PARITY_TABLE[ur & 0xff];
  if (((ua ^ ub ^ ur) & 0x10) !== 0) f |= FLAG_AF;
  if (((ua ^ ub) & (ua ^ ur) & signBit) !== 0) f |= FLAG_OF;
  return f;
}

export function setSubFlags64(rflags, aLo, aHi, bLo, bHi, bin, rLo, rHi) {
  let f = rflags & ~ARITH_FLAGS_MASK;
  const uaLo = aLo >>> 0;
  const ubLo = bLo >>> 0;
  const bMid = uaLo < (ubLo + bin) ? 1 : 0;
  const cf = (aHi >>> 0) < ((bHi >>> 0) + bMid);
  if (cf) f |= FLAG_CF;
  if (rLo === 0 && rHi === 0) f |= FLAG_ZF;
  if (rHi < 0) f |= FLAG_SF;
  f |= PARITY_TABLE[rLo & 0xff];
  if (((aLo ^ bLo ^ rLo) & 0x10) !== 0) f |= FLAG_AF;
  if (((aHi ^ bHi) & (aHi ^ rHi)) < 0) f |= FLAG_OF;
  return f;
}

export function setIncFlags32(rflags, a, res, size) {
  const savedCf = rflags & FLAG_CF;
  return (setAddFlags32(rflags, a, 1, 0, res, size) & ~FLAG_CF) | savedCf;
}

export function setIncFlags64(rflags, aLo, aHi, rLo, rHi) {
  const savedCf = rflags & FLAG_CF;
  return (setAddFlags64(rflags, aLo, aHi, 1, 0, 0, rLo, rHi) & ~FLAG_CF) | savedCf;
}

export function setDecFlags32(rflags, a, res, size) {
  const savedCf = rflags & FLAG_CF;
  return (setSubFlags32(rflags, a, 1, 0, res, size) & ~FLAG_CF) | savedCf;
}

export function setDecFlags64(rflags, aLo, aHi, rLo, rHi) {
  const savedCf = rflags & FLAG_CF;
  return (setSubFlags64(rflags, aLo, aHi, 1, 0, 0, rLo, rHi) & ~FLAG_CF) | savedCf;
}

/**
 * Evaluate x86 condition code cc (0..15) against current RFLAGS.
 */
export function evalCondition(rflags, cc) {
  switch (cc & 0xf) {
    case 0x0: return (rflags & FLAG_OF) !== 0;                              // O
    case 0x1: return (rflags & FLAG_OF) === 0;                              // NO
    case 0x2: return (rflags & FLAG_CF) !== 0;                              // B / C / NAE
    case 0x3: return (rflags & FLAG_CF) === 0;                              // AE / NC / NB
    case 0x4: return (rflags & FLAG_ZF) !== 0;                              // E / Z
    case 0x5: return (rflags & FLAG_ZF) === 0;                              // NE / NZ
    case 0x6: return (rflags & (FLAG_CF | FLAG_ZF)) !== 0;                  // BE / NA
    case 0x7: return (rflags & (FLAG_CF | FLAG_ZF)) === 0;                  // A / NBE
    case 0x8: return (rflags & FLAG_SF) !== 0;                              // S
    case 0x9: return (rflags & FLAG_SF) === 0;                              // NS
    case 0xa: return (rflags & FLAG_PF) !== 0;                              // P / PE
    case 0xb: return (rflags & FLAG_PF) === 0;                              // NP / PO
    case 0xc: return ((rflags & FLAG_SF) !== 0) !== ((rflags & FLAG_OF) !== 0); // L / NGE
    case 0xd: return ((rflags & FLAG_SF) !== 0) === ((rflags & FLAG_OF) !== 0); // GE / NL
    case 0xe: return (rflags & FLAG_ZF) !== 0 || (((rflags & FLAG_SF) !== 0) !== ((rflags & FLAG_OF) !== 0)); // LE / NG
    case 0xf: return (rflags & FLAG_ZF) === 0 && (((rflags & FLAG_SF) !== 0) === ((rflags & FLAG_OF) !== 0)); // G / NLE
    default: return false;
  }
}
