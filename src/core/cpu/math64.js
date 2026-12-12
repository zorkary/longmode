/**
 * Exact, allocation-free paired-32-bit 64-bit arithmetic helpers.
 *
 * Eliminates hot BigInt allocations for 64-bit MUL, IMUL, DIV/IDIV fast paths,
 * ROL/ROR/SHL/SHR/SAR, and BSF/BSR while keeping 100% bit-exact x86-64
 * semantics (differential-tested against BigInt & v1 reference).
 */

const TWO32 = 4294967296;
const MASK64 = 0xffffffffffffffffn;
const MIN_I64 = -(1n << 63n);
const MAX_I64 = (1n << 63n) - 1n;

/**
 * Unsigned 64x64 -> 128-bit product.
 * Writes [resLo, resHi, highLo, highHi] (all Int32) into out4.
 * Returns true if upper 64 bits are non-zero (CF=OF=1).
 */
export function mul64Unsigned(aLo, aHi, bLo, bHi, out4) {
  const a0 = aLo & 0xffff;
  const a1 = aLo >>> 16;
  const a2 = aHi & 0xffff;
  const a3 = aHi >>> 16;

  const b0 = bLo & 0xffff;
  const b1 = bLo >>> 16;
  const b2 = bHi & 0xffff;
  const b3 = bHi >>> 16;

  let s = a0 * b0;
  const c0 = s & 0xffff;
  let carry = Math.floor(s / 65536);

  s = carry + a0 * b1 + a1 * b0;
  const c1 = s & 0xffff;
  carry = Math.floor(s / 65536);

  s = carry + a0 * b2 + a1 * b1 + a2 * b0;
  const c2 = s & 0xffff;
  carry = Math.floor(s / 65536);

  s = carry + a0 * b3 + a1 * b2 + a2 * b1 + a3 * b0;
  const c3 = s & 0xffff;
  carry = Math.floor(s / 65536);

  s = carry + a1 * b3 + a2 * b2 + a3 * b1;
  const c4 = s & 0xffff;
  carry = Math.floor(s / 65536);

  s = carry + a2 * b3 + a3 * b2;
  const c5 = s & 0xffff;
  carry = Math.floor(s / 65536);

  s = carry + a3 * b3;
  const c6 = s & 0xffff;
  const c7 = Math.floor(s / 65536) & 0xffff;

  const lo = (c0 | (c1 << 16)) | 0;
  const hi = (c2 | (c3 << 16)) | 0;
  const hLo = (c4 | (c5 << 16)) | 0;
  const hHi = (c6 | (c7 << 16)) | 0;

  out4[0] = lo;
  out4[1] = hi;
  out4[2] = hLo;
  out4[3] = hHi;
  return (hLo | hHi) !== 0;
}

/**
 * Signed 64x64 -> 128-bit product.
 * Writes [resLo, resHi, highLo, highHi] (all Int32) into out4.
 * Returns true if signed 128-bit product does not fit in signed 64-bit (CF=OF=1).
 */
export function mul64Signed(aLo, aHi, bLo, bHi, out4) {
  mul64Unsigned(aLo, aHi, bLo, bHi, out4);
  let hLo = out4[2];
  let hHi = out4[3];

  if (aHi < 0) {
    const borrow = (hLo >>> 0) < (bLo >>> 0) ? 1 : 0;
    hLo = (hLo - bLo) | 0;
    hHi = (hHi - bHi - borrow) | 0;
  }
  if (bHi < 0) {
    const borrow = (hLo >>> 0) < (aLo >>> 0) ? 1 : 0;
    hLo = (hLo - aLo) | 0;
    hHi = (hHi - aHi - borrow) | 0;
  }

  out4[2] = hLo;
  out4[3] = hHi;
  const signExt = out4[1] < 0 ? -1 : 0;
  return hLo !== signExt || hHi !== signExt;
}

/**
 * Unsigned 128 / 64 division: (rdx:rax) / d.
 * Returns 0 on success (writes [qLo, qHi, rLo, rHi] into out4),
 * or -1 on divide error (#DE: divisor 0 or quotient overflow > 2^64-1).
 */
export function div64Unsigned(aLo, aHi, dLo, dHi, rdxLo, rdxHi, out4) {
  if ((dLo | dHi) === 0) return -1;

  // Fast exact Float64 path when upper 64 bits are 0 and both operands < 2^53
  if ((rdxLo | rdxHi) === 0 && (aHi >>> 0) < 0x00200000 && (dHi >>> 0) < 0x00200000) {
    const a = (aHi >>> 0) * TWO32 + (aLo >>> 0);
    const d = (dHi >>> 0) * TWO32 + (dLo >>> 0);
    const q = Math.floor(a / d);
    const r = a - q * d;
    out4[0] = q | 0;
    out4[1] = Math.floor(q / TWO32) | 0;
    out4[2] = r | 0;
    out4[3] = Math.floor(r / TWO32) | 0;
    return 0;
  }

  // Exact BigInt slow path for full 128-bit dividend or >= 53-bit operands
  const d = (BigInt(dHi >>> 0) << 32n) | BigInt(dLo >>> 0);
  const num =
    (BigInt(rdxHi >>> 0) << 96n) |
    (BigInt(rdxLo >>> 0) << 64n) |
    (BigInt(aHi >>> 0) << 32n) |
    BigInt(aLo >>> 0);
  const q = num / d;
  if (q > MASK64) return -1;
  const r = num % d;
  out4[0] = Number(q & 0xffffffffn) | 0;
  out4[1] = Number((q >> 32n) & 0xffffffffn) | 0;
  out4[2] = Number(r & 0xffffffffn) | 0;
  out4[3] = Number((r >> 32n) & 0xffffffffn) | 0;
  return 0;
}

/**
 * Signed 128 / 64 division: (rdx:rax) / d (truncating toward zero).
 * Returns 0 on success (writes [qLo, qHi, rLo, rHi] into out4),
 * or -1 on divide error (#DE: divisor 0 or quotient outside [-2^63, 2^63-1]).
 */
export function div64Signed(aLo, aHi, dLo, dHi, rdxLo, rdxHi, out4) {
  if ((dLo | dHi) === 0) return -1;

  // Fast exact Float64 path when rdx is pure sign-extension of rax and |a|, |d| < 2^52
  const aSign = aHi < 0 ? -1 : 0;
  if (
    rdxLo === aSign &&
    rdxHi === aSign &&
    aHi >= -0x00100000 && aHi < 0x00100000 &&
    dHi >= -0x00100000 && dHi < 0x00100000
  ) {
    const a = aHi * TWO32 + (aLo >>> 0);
    const d = dHi * TWO32 + (dLo >>> 0);
    const q = Math.trunc(a / d);
    const r = a - q * d;
    out4[0] = q | 0;
    out4[1] = Math.floor(q / TWO32) | 0;
    out4[2] = r | 0;
    out4[3] = Math.floor(r / TWO32) | 0;
    return 0;
  }

  // Exact BigInt slow path for full 128-bit signed dividend or extreme bounds
  const d = BigInt.asIntN(64, (BigInt(dHi >>> 0) << 32n) | BigInt(dLo >>> 0));
  const rawNum =
    (BigInt(rdxHi >>> 0) << 96n) |
    (BigInt(rdxLo >>> 0) << 64n) |
    (BigInt(aHi >>> 0) << 32n) |
    BigInt(aLo >>> 0);
  const num = BigInt.asIntN(128, rawNum);
  const q = num / d;
  if (q < MIN_I64 || q > MAX_I64) return -1;
  const r = num % d;
  const qu = BigInt.asUintN(64, q);
  const ru = BigInt.asUintN(64, r);
  out4[0] = Number(qu & 0xffffffffn) | 0;
  out4[1] = Number((qu >> 32n) & 0xffffffffn) | 0;
  out4[2] = Number(ru & 0xffffffffn) | 0;
  out4[3] = Number((ru >> 32n) & 0xffffffffn) | 0;
  return 0;
}

/**
 * Bit Scan Forward (BSF) on 64-bit value. Returns 0..63, or -1 if value is 0.
 */
export function bsf64(lo, hi) {
  if (lo !== 0) return 31 - Math.clz32(lo & -lo);
  if (hi !== 0) return 63 - Math.clz32(hi & -hi);
  return -1;
}

/**
 * Bit Scan Reverse (BSR) on 64-bit value. Returns 0..63, or -1 if value is 0.
 */
export function bsr64(lo, hi) {
  if (hi !== 0) return 63 - Math.clz32(hi);
  if (lo !== 0) return 31 - Math.clz32(lo);
  return -1;
}

/**
 * Bit Scan Forward / Reverse on 32-bit/16-bit value. Returns bit index or -1 if 0.
 */
export function bsf32(v) {
  const u = v | 0;
  return u === 0 ? -1 : (31 - Math.clz32(u & -u));
}

export function bsr32(v) {
  const u = v | 0;
  return u === 0 ? -1 : (31 - Math.clz32(u));
}
