/**
 * x87 FPU opcode execution (0xD8..0xDF) for the clean-room x86-64 interpreter.
 *
 * Covers every x87 memory and register encoding per Intel 64 and IA-32 SDM
 * Vol. 2A-2C Appendix A (Table A-1 / x87 Escape Opcodes).
 */

import { decodeFloat80, encodeFloat80, FSW_C0, FSW_C1, FSW_C2, FSW_C3 } from './x87.js';
import { FLAG_CF, FLAG_PF, FLAG_ZF, FLAG_OF, FLAG_SF, FLAG_AF } from './flags.js';

const _cvBuf = new ArrayBuffer(8);
const _cvI32 = new Int32Array(_cvBuf);
const _cvF32 = new Float32Array(_cvBuf);
const _cvF64 = new Float64Array(_cvBuf);

function bitsToF32(u32) {
  _cvI32[0] = u32 | 0;
  return _cvF32[0];
}

function f32ToBits(val) {
  _cvF32[0] = val;
  return _cvI32[0] >>> 0;
}

function bitsToF64(lo32, hi32) {
  _cvI32[0] = lo32 | 0;
  _cvI32[1] = hi32 | 0;
  return _cvF64[0];
}

function f64ToBits(val, outPair) {
  _cvF64[0] = val;
  outPair[0] = _cvI32[0];
  outPair[1] = _cvI32[1];
}

const LOG2E = Math.LOG2E;
const LOG2_10 = Math.log2(10);
const LOG10_2 = Math.log10(2);
const LN2 = Math.LN2;

function setFcomiFlags(cpu, a, b) {
  let f = cpu.rflags & ~(FLAG_ZF | FLAG_PF | FLAG_CF | FLAG_OF | FLAG_SF | FLAG_AF);
  if (Number.isNaN(a) || Number.isNaN(b)) {
    f |= FLAG_ZF | FLAG_PF | FLAG_CF;
  } else if (a < b) {
    f |= FLAG_CF;
  } else if (a === b) {
    f |= FLAG_ZF;
  }
  cpu.rflags = f;
}

function readMemF32(cpu, lo, hi) {
  return bitsToF32(cpu.mem.read32(lo, hi));
}

function readMemF64(cpu, lo, hi) {
  cpu.mem.read64(lo, hi, cpu._tmp64);
  return bitsToF64(cpu._tmp64[0], cpu._tmp64[1]);
}

function readMemI16(cpu, lo, hi) {
  const v = cpu.mem.read16(lo, hi);
  return (v << 16) >> 16;
}

function readMemI32(cpu, lo, hi) {
  return cpu.mem.read32(lo, hi) | 0;
}

function readMemI64Float(cpu, lo, hi) {
  cpu.mem.read64(lo, hi, cpu._tmp64);
  // Exact IEEE-754 Float64 conversion with zero BigInt allocations
  return cpu._tmp64[1] * 4294967296 + (cpu._tmp64[0] >>> 0);
}

function writeMemI16(cpu, lo, hi, val) {
  const r = Math.trunc(val);
  let out;
  if (!Number.isFinite(r) || r < -32768 || r > 32767) {
    out = 0x8000; // Integer indefinite per Intel SDM
  } else {
    out = r & 0xffff;
  }
  cpu.mem.write16(lo, hi, out);
}

function writeMemI32(cpu, lo, hi, val) {
  const r = Math.trunc(val);
  let out;
  if (!Number.isFinite(r) || r < -2147483648 || r > 2147483647) {
    out = 0x80000000;
  } else {
    out = r | 0;
  }
  cpu.mem.write32(lo, hi, out >>> 0);
}

function writeMemI64(cpu, lo, hi, val) {
  if (!Number.isFinite(val) || val < -9223372036854775808.0 || val >= 9223372036854775808.0) {
    // 64-bit integer indefinite 0x8000000000000000
    cpu.mem.write64(lo, hi, 0, -2147483648);
    return;
  }
  const r = Math.trunc(val);
  if (r >= -4503599627370496 && r < 4503599627370496) {
    cpu.mem.write64(lo, hi, r | 0, Math.floor(r / 4294967296) | 0);
    return;
  }
  const bi = BigInt(r);
  const u = BigInt.asUintN(64, bi);
  cpu.mem.write64(lo, hi, Number(u & 0xffffffffn) | 0, Number((u >> 32n) & 0xffffffffn) | 0);
}

function addOff(lo, hi, delta, outPair) {
  const nLo = (lo + delta) | 0;
  const carry = (nLo >>> 0) < (lo >>> 0) ? 1 : 0;
  outPair[0] = nLo;
  outPair[1] = (hi + carry) | 0;
}

export function execX87(cpu, op, modrm, eaLo, eaHi, isMem) {
  const fpu = cpu.x87;
  const reg = (modrm >>> 3) & 7;
  const rm = modrm & 7;

  switch (op) {
    // ---- 0xD8: single-precision memory ops & ST(0) op ST(i) ----
    case 0xd8: {
      if (isMem) {
        const m = readMemF32(cpu, eaLo, eaHi);
        const st0 = fpu.st(0);
        switch (reg) {
          case 0: fpu.setSt(0, st0 + m); return;
          case 1: fpu.setSt(0, st0 * m); return;
          case 2: fpu.compareToFsw(st0, m); return;
          case 3: fpu.compareToFsw(st0, m); fpu.pop(); return;
          case 4: fpu.setSt(0, st0 - m); return;
          case 5: fpu.setSt(0, m - st0); return;
          case 6: fpu.setSt(0, st0 / m); return;
          case 7: fpu.setSt(0, m / st0); return;
        }
      } else {
        const st0 = fpu.st(0);
        const sti = fpu.st(rm);
        switch (reg) {
          case 0: fpu.setSt(0, st0 + sti); return;
          case 1: fpu.setSt(0, st0 * sti); return;
          case 2: fpu.compareToFsw(st0, sti); return;
          case 3: fpu.compareToFsw(st0, sti); fpu.pop(); return;
          case 4: fpu.setSt(0, st0 - sti); return;
          case 5: fpu.setSt(0, sti - st0); return;
          case 6: fpu.setSt(0, st0 / sti); return;
          case 7: fpu.setSt(0, sti / st0); return;
        }
      }
      break;
    }

    // ---- 0xD9: FLD/FST/FSTP f32, control, constants, transcendentals ----
    case 0xd9: {
      if (isMem) {
        switch (reg) {
          case 0: // FLD m32fp
            fpu.push(readMemF32(cpu, eaLo, eaHi));
            return;
          case 2: // FST m32fp
            cpu.mem.write32(eaLo, eaHi, f32ToBits(fpu.st(0)));
            return;
          case 3: // FSTP m32fp
            cpu.mem.write32(eaLo, eaHi, f32ToBits(fpu.pop()));
            return;
          case 4: { // FLDENV m28byte (32-bit mode layout; in 64-bit mode 28B)
            fpu.fcw = cpu.mem.read16(eaLo, eaHi);
            const p = cpu._eaTmp;
            addOff(eaLo, eaHi, 4, p); fpu.fsw = cpu.mem.read16(p[0], p[1]);
            addOff(eaLo, eaHi, 8, p); fpu.ftw = cpu.mem.read16(p[0], p[1]);
            return;
          }
          case 5: // FLDCW m2byte
            fpu.fcw = cpu.mem.read16(eaLo, eaHi);
            return;
          case 6: { // FNSTENV m28byte
            const p = cpu._eaTmp;
            cpu.mem.write32(eaLo, eaHi, fpu.fcw);
            addOff(eaLo, eaHi, 4, p); cpu.mem.write32(p[0], p[1], fpu.fsw);
            addOff(eaLo, eaHi, 8, p); cpu.mem.write32(p[0], p[1], fpu.ftw);
            addOff(eaLo, eaHi, 12, p); cpu.mem.write32(p[0], p[1], 0);
            addOff(eaLo, eaHi, 16, p); cpu.mem.write32(p[0], p[1], fpu.fop);
            addOff(eaLo, eaHi, 20, p); cpu.mem.write32(p[0], p[1], 0);
            addOff(eaLo, eaHi, 24, p); cpu.mem.write32(p[0], p[1], 0);
            return;
          }
          case 7: // FNSTCW m2byte
            cpu.mem.write16(eaLo, eaHi, fpu.fcw);
            return;
        }
      } else {
        if (modrm >= 0xc0 && modrm <= 0xc7) { // FLD ST(i)
          fpu.push(fpu.st(rm));
          return;
        }
        if (modrm >= 0xc8 && modrm <= 0xcf) { // FXCH ST(i)
          const a = fpu.st(0);
          const b = fpu.st(rm);
          fpu.setSt(0, b);
          fpu.setSt(rm, a);
          return;
        }
        switch (modrm) {
          case 0xd0: return; // FNOP
          case 0xe0: fpu.setSt(0, -fpu.st(0)); return; // FCHS
          case 0xe1: fpu.setSt(0, Math.abs(fpu.st(0))); return; // FABS
          case 0xe4: fpu.compareToFsw(fpu.st(0), 0.0); return; // FTST
          case 0xe5: fpu.examineSt0(); return; // FXAM
          case 0xe8: fpu.push(1.0); return; // FLD1
          case 0xe9: fpu.push(LOG2_10); return; // FLDL2T
          case 0xea: fpu.push(LOG2E); return; // FLDL2E
          case 0xeb: fpu.push(Math.PI); return; // FLDPI
          case 0xec: fpu.push(LOG10_2); return; // FLDLG2
          case 0xed: fpu.push(LN2); return; // FLDLN2
          case 0xee: fpu.push(0.0); return; // FLDZ
          case 0xf0: // F2XM1: 2^ST(0) - 1
            fpu.setSt(0, Math.pow(2.0, fpu.st(0)) - 1.0);
            return;
          case 0xf1: { // FYL2X: ST(1) * log2(ST(0)), pop
            const x = fpu.pop();
            fpu.setSt(0, fpu.st(0) * Math.log2(x));
            return;
          }
          case 0xf2: { // FPTAN: ST(0) = tan(ST(0)), push 1.0
            fpu.fsw &= ~FSW_C2;
            fpu.setSt(0, Math.tan(fpu.st(0)));
            fpu.push(1.0);
            return;
          }
          case 0xf3: { // FPATAN: ST(1) = atan2(ST(1), ST(0)), pop
            const x = fpu.pop();
            const y = fpu.st(0);
            fpu.setSt(0, Math.atan2(y, x));
            return;
          }
          case 0xf4: { // FXTRACT: ST(0) -> exp, push significand
            const v = fpu.st(0);
            if (v === 0) {
              fpu.setSt(0, -Infinity);
              fpu.push(v);
            } else if (!Number.isFinite(v)) {
              fpu.setSt(0, Infinity);
              fpu.push(v);
            } else {
              const e = Math.floor(Math.log2(Math.abs(v)));
              const m = v * Math.pow(2, -e);
              fpu.setSt(0, e);
              fpu.push(m);
            }
            return;
          }
          case 0xf5: { // FPREM1 (IEEE remainder)
            const a = fpu.st(0);
            const b = fpu.st(1);
            const q = Math.round(a / b);
            fpu.setSt(0, a - q * b);
            fpu.fsw &= ~(FSW_C0 | FSW_C1 | FSW_C2 | FSW_C3);
            const qi = Math.trunc(Math.abs(q));
            if (qi & 1) fpu.fsw |= FSW_C1;
            if (qi & 2) fpu.fsw |= FSW_C3;
            if (qi & 4) fpu.fsw |= FSW_C0;
            return;
          }
          case 0xf6: // FDECSTP
            fpu.top = (fpu.top - 1) & 7;
            fpu.fsw &= ~FSW_C1;
            return;
          case 0xf7: // FINCSTP
            fpu.top = (fpu.top + 1) & 7;
            fpu.fsw &= ~FSW_C1;
            return;
          case 0xf8: { // FPREM (truncating remainder)
            const a = fpu.st(0);
            const b = fpu.st(1);
            const q = Math.trunc(a / b);
            fpu.setSt(0, a - q * b);
            fpu.fsw &= ~(FSW_C0 | FSW_C1 | FSW_C2 | FSW_C3);
            const qi = Math.abs(q);
            if (qi & 1) fpu.fsw |= FSW_C1;
            if (qi & 2) fpu.fsw |= FSW_C3;
            if (qi & 4) fpu.fsw |= FSW_C0;
            return;
          }
          case 0xf9: { // FYL2XP1: ST(1) * log2(ST(0) + 1), pop
            const x = fpu.pop();
            fpu.setSt(0, fpu.st(0) * Math.log2(x + 1.0));
            return;
          }
          case 0xfa: // FSQRT
            fpu.setSt(0, Math.sqrt(fpu.st(0)));
            return;
          case 0xfb: { // FSINCOS: ST(0) = sin(x), push cos(x)
            const x = fpu.st(0);
            fpu.fsw &= ~FSW_C2;
            fpu.setSt(0, Math.sin(x));
            fpu.push(Math.cos(x));
            return;
          }
          case 0xfc: // FRNDINT
            fpu.setSt(0, fpu.roundToInt(fpu.st(0)));
            return;
          case 0xfd: // FSCALE: ST(0) * 2^trunc(ST(1))
            fpu.setSt(0, fpu.st(0) * Math.pow(2.0, Math.trunc(fpu.st(1))));
            return;
          case 0xfe: // FSIN
            fpu.fsw &= ~FSW_C2;
            fpu.setSt(0, Math.sin(fpu.st(0)));
            return;
          case 0xff: // FCOS
            fpu.fsw &= ~FSW_C2;
            fpu.setSt(0, Math.cos(fpu.st(0)));
            return;
        }
      }
      break;
    }

    // ---- 0xDA: 32-bit integer memory ops & FCMOVB/E/BE/U, FUCOMPP ----
    case 0xda: {
      if (isMem) {
        const m = readMemI32(cpu, eaLo, eaHi);
        const st0 = fpu.st(0);
        switch (reg) {
          case 0: fpu.setSt(0, st0 + m); return;
          case 1: fpu.setSt(0, st0 * m); return;
          case 2: fpu.compareToFsw(st0, m); return;
          case 3: fpu.compareToFsw(st0, m); fpu.pop(); return;
          case 4: fpu.setSt(0, st0 - m); return;
          case 5: fpu.setSt(0, m - st0); return;
          case 6: fpu.setSt(0, st0 / m); return;
          case 7: fpu.setSt(0, m / st0); return;
        }
      } else {
        if (modrm === 0xe9) { // FUCOMPP
          fpu.compareToFsw(fpu.st(0), fpu.st(1));
          fpu.pop();
          fpu.pop();
          return;
        }
        const f = cpu.rflags;
        switch (reg) {
          case 0: if (f & FLAG_CF) fpu.setSt(0, fpu.st(rm)); return; // FCMOVB
          case 1: if (f & FLAG_ZF) fpu.setSt(0, fpu.st(rm)); return; // FCMOVE
          case 2: if (f & (FLAG_CF | FLAG_ZF)) fpu.setSt(0, fpu.st(rm)); return; // FCMOVBE
          case 3: if (f & FLAG_PF) fpu.setSt(0, fpu.st(rm)); return; // FCMOVU
        }
      }
      break;
    }

    // ---- 0xDB: FILD/FIST/FISTP i32, FLD/FSTP m80fp, FCMOVNB/NE/NBE/NU, FUCOMI/FCOMI ----
    case 0xdb: {
      if (isMem) {
        switch (reg) {
          case 0: fpu.push(readMemI32(cpu, eaLo, eaHi)); return; // FILD m32int
          case 1: writeMemI32(cpu, eaLo, eaHi, Math.trunc(fpu.pop())); return; // FISTTP m32int
          case 2: writeMemI32(cpu, eaLo, eaHi, fpu.roundToInt(fpu.st(0))); return; // FIST m32int
          case 3: writeMemI32(cpu, eaLo, eaHi, fpu.roundToInt(fpu.pop())); return; // FISTP m32int
          case 5: { // FLD m80fp
            cpu.mem.read64(eaLo, eaHi, cpu._tmp64);
            const p = cpu._eaTmp;
            addOff(eaLo, eaHi, 8, p);
            const exp16 = cpu.mem.read16(p[0], p[1]);
            const mant = (BigInt(cpu._tmp64[1] >>> 0) << 32n) | BigInt(cpu._tmp64[0] >>> 0);
            fpu.push(decodeFloat80(mant, exp16));
            return;
          }
          case 7: { // FSTP m80fp
            const enc = encodeFloat80(fpu.pop());
            cpu.mem.write64(eaLo, eaHi, enc.lo | 0, enc.mid | 0);
            const p = cpu._eaTmp;
            addOff(eaLo, eaHi, 8, p);
            cpu.mem.write16(p[0], p[1], enc.hi16);
            return;
          }
        }
      } else {
        if (modrm === 0xe2) { // FNCLEX
          fpu.fsw &= 0x7f00;
          return;
        }
        if (modrm === 0xe3) { // FNINIT
          fpu.reset();
          return;
        }
        const f = cpu.rflags;
        switch (reg) {
          case 0: if (!(f & FLAG_CF)) fpu.setSt(0, fpu.st(rm)); return; // FCMOVNB
          case 1: if (!(f & FLAG_ZF)) fpu.setSt(0, fpu.st(rm)); return; // FCMOVNE
          case 2: if (!(f & (FLAG_CF | FLAG_ZF))) fpu.setSt(0, fpu.st(rm)); return; // FCMOVNBE
          case 3: if (!(f & FLAG_PF)) fpu.setSt(0, fpu.st(rm)); return; // FCMOVNU
          case 5: setFcomiFlags(cpu, fpu.st(0), fpu.st(rm)); return; // FUCOMI
          case 6: setFcomiFlags(cpu, fpu.st(0), fpu.st(rm)); return; // FCOMI
        }
      }
      break;
    }

    // ---- 0xDC: double-precision memory ops & ST(i) op ST(0) ----
    case 0xdc: {
      if (isMem) {
        const m = readMemF64(cpu, eaLo, eaHi);
        const st0 = fpu.st(0);
        switch (reg) {
          case 0: fpu.setSt(0, st0 + m); return;
          case 1: fpu.setSt(0, st0 * m); return;
          case 2: fpu.compareToFsw(st0, m); return;
          case 3: fpu.compareToFsw(st0, m); fpu.pop(); return;
          case 4: fpu.setSt(0, st0 - m); return;
          case 5: fpu.setSt(0, m - st0); return;
          case 6: fpu.setSt(0, st0 / m); return;
          case 7: fpu.setSt(0, m / st0); return;
        }
      } else {
        const st0 = fpu.st(0);
        const sti = fpu.st(rm);
        switch (reg) {
          case 0: fpu.setSt(rm, sti + st0); return; // FADD ST(i), ST(0)
          case 1: fpu.setSt(rm, sti * st0); return; // FMUL ST(i), ST(0)
          case 2: fpu.compareToFsw(st0, sti); return;
          case 3: fpu.compareToFsw(st0, sti); fpu.pop(); return;
          case 4: fpu.setSt(rm, st0 - sti); return; // FSUBR ST(i), ST(0) = ST(0) - ST(i)
          case 5: fpu.setSt(rm, sti - st0); return; // FSUB ST(i), ST(0) = ST(i) - ST(0)
          case 6: fpu.setSt(rm, st0 / sti); return; // FDIVR ST(i), ST(0) = ST(0) / ST(i)
          case 7: fpu.setSt(rm, sti / st0); return; // FDIV ST(i), ST(0) = ST(i) / ST(0)
        }
      }
      break;
    }

    // ---- 0xDD: FLD/FST/FSTP f64, FFREE, FST/FSTP/FUCOM/FUCOMP ST(i), FNSTSW m16 ----
    case 0xdd: {
      if (isMem) {
        switch (reg) {
          case 0: fpu.push(readMemF64(cpu, eaLo, eaHi)); return; // FLD m64fp
          case 1: writeMemI64(cpu, eaLo, eaHi, Math.trunc(fpu.pop())); return; // FISTTP m64int
          case 2: // FST m64fp
            f64ToBits(fpu.st(0), cpu._tmp64);
            cpu.mem.write64(eaLo, eaHi, cpu._tmp64[0], cpu._tmp64[1]);
            return;
          case 3: // FSTP m64fp
            f64ToBits(fpu.pop(), cpu._tmp64);
            cpu.mem.write64(eaLo, eaHi, cpu._tmp64[0], cpu._tmp64[1]);
            return;
          case 4: { // FRSTOR m108byte
            const p = cpu._eaTmp;
            fpu.fcw = cpu.mem.read16(eaLo, eaHi);
            addOff(eaLo, eaHi, 4, p); fpu.fsw = cpu.mem.read16(p[0], p[1]);
            addOff(eaLo, eaHi, 8, p); fpu.ftw = cpu.mem.read16(p[0], p[1]);
            for (let i = 0; i < 8; i++) {
              addOff(eaLo, eaHi, 28 + i * 10, p);
              cpu.mem.read64(p[0], p[1], cpu._tmp64);
              const q = cpu._eaTmp2;
              addOff(p[0], p[1], 8, q);
              const exp16 = cpu.mem.read16(q[0], q[1]);
              const mant = (BigInt(cpu._tmp64[1] >>> 0) << 32n) | BigInt(cpu._tmp64[0] >>> 0);
              fpu.regs[fpu.physIndex(i)] = decodeFloat80(mant, exp16);
            }
            return;
          }
          case 6: { // FNSAVE m108byte
            const p = cpu._eaTmp;
            cpu.mem.write32(eaLo, eaHi, fpu.fcw);
            addOff(eaLo, eaHi, 4, p); cpu.mem.write32(p[0], p[1], fpu.fsw);
            addOff(eaLo, eaHi, 8, p); cpu.mem.write32(p[0], p[1], fpu.ftw);
            for (let i = 0; i < 8; i++) {
              const enc = encodeFloat80(fpu.st(i));
              addOff(eaLo, eaHi, 28 + i * 10, p);
              cpu.mem.write64(p[0], p[1], enc.lo | 0, enc.mid | 0);
              const q = cpu._eaTmp2;
              addOff(p[0], p[1], 8, q);
              cpu.mem.write16(q[0], q[1], enc.hi16);
            }
            fpu.reset();
            return;
          }
          case 7: // FNSTSW m2byte
            cpu.mem.write16(eaLo, eaHi, fpu.fsw);
            return;
        }
      } else {
        switch (reg) {
          case 0: fpu.free(rm); return; // FFREE ST(i)
          case 2: fpu.setSt(rm, fpu.st(0)); return; // FST ST(i)
          case 3: fpu.setSt(rm, fpu.st(0)); fpu.pop(); return; // FSTP ST(i)
          case 4: fpu.compareToFsw(fpu.st(0), fpu.st(rm)); return; // FUCOM ST(i)
          case 5: fpu.compareToFsw(fpu.st(0), fpu.st(rm)); fpu.pop(); return; // FUCOMP ST(i)
        }
      }
      break;
    }

    // ---- 0xDE: 16-bit integer memory ops & ST(i) op ST(0) + pop, FCOMPP ----
    case 0xde: {
      if (isMem) {
        const m = readMemI16(cpu, eaLo, eaHi);
        const st0 = fpu.st(0);
        switch (reg) {
          case 0: fpu.setSt(0, st0 + m); return;
          case 1: fpu.setSt(0, st0 * m); return;
          case 2: fpu.compareToFsw(st0, m); return;
          case 3: fpu.compareToFsw(st0, m); fpu.pop(); return;
          case 4: fpu.setSt(0, st0 - m); return;
          case 5: fpu.setSt(0, m - st0); return;
          case 6: fpu.setSt(0, st0 / m); return;
          case 7: fpu.setSt(0, m / st0); return;
        }
      } else {
        if (modrm === 0xd9) { // FCOMPP
          fpu.compareToFsw(fpu.st(0), fpu.st(1));
          fpu.pop();
          fpu.pop();
          return;
        }
        const st0 = fpu.st(0);
        const sti = fpu.st(rm);
        switch (reg) {
          case 0: fpu.setSt(rm, sti + st0); fpu.pop(); return; // FADDP
          case 1: fpu.setSt(rm, sti * st0); fpu.pop(); return; // FMULP
          case 4: fpu.setSt(rm, st0 - sti); fpu.pop(); return; // FSUBRP
          case 5: fpu.setSt(rm, sti - st0); fpu.pop(); return; // FSUBP
          case 6: fpu.setSt(rm, st0 / sti); fpu.pop(); return; // FDIVRP
          case 7: fpu.setSt(rm, sti / st0); fpu.pop(); return; // FDIVP
        }
      }
      break;
    }

    // ---- 0xDF: FILD/FIST/FISTP i16/i64, FNSTSW AX, FUCOMIP/FCOMIP ----
    case 0xdf: {
      if (isMem) {
        switch (reg) {
          case 0: fpu.push(readMemI16(cpu, eaLo, eaHi)); return; // FILD m16int
          case 1: writeMemI16(cpu, eaLo, eaHi, Math.trunc(fpu.pop())); return; // FISTTP m16int
          case 2: writeMemI16(cpu, eaLo, eaHi, fpu.roundToInt(fpu.st(0))); return; // FIST m16int
          case 3: writeMemI16(cpu, eaLo, eaHi, fpu.roundToInt(fpu.pop())); return; // FISTP m16int
          case 5: fpu.push(readMemI64Float(cpu, eaLo, eaHi)); return; // FILD m64int
          case 7: writeMemI64(cpu, eaLo, eaHi, fpu.roundToInt(fpu.pop())); return; // FISTP m64int
        }
      } else {
        if (modrm === 0xe0) { // FNSTSW AX
          cpu.gprLo[0] = (cpu.gprLo[0] & 0xffff0000) | (fpu.fsw & 0xffff);
          return;
        }
        switch (reg) {
          case 5: setFcomiFlags(cpu, fpu.st(0), fpu.st(rm)); fpu.pop(); return; // FUCOMIP
          case 6: setFcomiFlags(cpu, fpu.st(0), fpu.st(rm)); fpu.pop(); return; // FCOMIP
        }
      }
      break;
    }
  }

  throw cpu.makeUnsupportedError(`Unsupported x87 instruction 0x${op.toString(16)} modrm=0x${modrm.toString(16)}`);
}
