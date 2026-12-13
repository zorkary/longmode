/**
 * Clean-room pure-JavaScript x86-64 Long-Mode Interpreter.
 *
 * Architecture:
 * - Zero WebAssembly, zero eval/new Function/JIT, zero third-party deps.
 * - 16 x 64-bit GPRs stored as allocation-free paired Int32Arrays (gprLo, gprHi).
 * - Full prefix/REX/ModR/M/SIB/displacement/RIP-relative decoding.
 * - Accurate FS/GS overrides, IA32_FS_BASE / IA32_GS_BASE MSRs, x87 FPU,
 *   FXSAVE/FXRSTOR, 64-bit IDT interrupt/exception delivery, IRETQ, HLT,
 *   STI interrupt shadow, and rich crash diagnostics with 64-entry RIP trace.
 *
 * References:
 * - Intel 64 and IA-32 Software Developer's Manuals (Vol. 1, 2A-2D, 3A-3C)
 * - AMD64 Architecture Programmer's Manual (Vol. 1-3)
 */

import {
  FLAG_CF, FLAG_PF, FLAG_AF, FLAG_ZF, FLAG_SF, FLAG_TF, FLAG_IF,
  FLAG_DF, FLAG_OF, FLAG_NT, FLAG_RF, ARITH_FLAGS_MASK,
  PARITY_TABLE, evalCondition,
  setLogicFlags32, setLogicFlags64,
  setAddFlags32, setAddFlags64,
  setSubFlags32, setSubFlags64,
  setIncFlags32, setIncFlags64,
  setDecFlags32, setDecFlags64,
} from './flags.js';
import { X87Fpu, decodeFloat80, encodeFloat80 } from './x87.js';
import { execX87 } from './x87-exec.js';
import { PageFaultError } from '../memory.js';
import {
  mul64Unsigned, mul64Signed, div64Unsigned, div64Signed,
  bsf64, bsr64, bsf32, bsr32,
} from './math64.js';
import {
  DecodeCache, OP_STRIDE,
  OP_FALLBACK, OP_MOV_R64_R64, OP_MOV_R32_R32, OP_MOV_R64_IMM32, OP_MOV_R64_IMM64,
  OP_MOV_R32_IMM32, OP_MOV_R8_IMM8, OP_MOV_R64_M64, OP_MOV_M64_R64, OP_MOV_R32_M32,
  OP_MOV_M32_R32, OP_MOV_R16_M16, OP_MOV_M16_R16, OP_MOV_R8_M8, OP_MOV_M8_R8,
  OP_MOVZX_R64_M8, OP_MOVZX_R64_M16, OP_MOVZX_R64_R8, OP_MOVZX_R64_R16,
  OP_MOVSXD_R64_R32, OP_MOVSXD_R64_M32, OP_MOVSX_R64_M8, OP_MOVSX_R64_M16,
  OP_LEA_R64, OP_ALU64_RR, OP_ALU64_RI, OP_ALU64_RM, OP_ALU64_MR,
  OP_ALU32_RR, OP_ALU32_RI, OP_INC_R64, OP_DEC_R64, OP_TEST64_RR, OP_TEST32_RR,
  OP_TEST8_MI, OP_TEST8_RI, OP_SHIFT64_RI, OP_SHIFT32_RI, OP_BT64_RI,
  OP_IMUL64_RR, OP_IMUL64_RRI, OP_PUSH_R64, OP_POP_R64, OP_JMP_REL, OP_JCC_REL,
  OP_CALL_REL, OP_RET, OP_RET_IMM16, OP_LODSQ, OP_CMOVCC64_RR, OP_SETCC_R8,
  OP_MOV_M64_IMM32, OP_MOV_M32_IMM32, OP_MOV_M8_IMM8, OP_ALU64_MI, OP_MOV_R8_R8,
  OP_NEG_R64, OP_NOT_R64, OP_CDQE, OP_CQO, OP_NOP,
  OP_LEAVE, OP_PUSH_M64, OP_JMP_R64, OP_MOVSX_R64_R8, OP_MOVSX_R64_R16,
  OP_IMUL64_1OP, OP_IDIV64_1OP, OP_BT_M_IMM, OP_BT32_RI, OP_XLATB,
  OP_TEST8_RR, OP_TEST32_RI, OP_INC_M64, OP_DEC_M64, OP_X87,
  OP_CMP64_RR_JCC, OP_CMP64_RI_JCC, OP_TEST64_RR_JCC,
  OP_RDTSC, OP_ALU32_MI, OP_ALU8_RI, OP_ALU8_MI, OP_PUSH_IMM,
  OP_LODSB, OP_STOSB, OP_STOSD, OP_LODSD,
  OP_POP_M64, OP_CALL_M64, OP_SHIFT64_RCL, OP_CLD, OP_STD,
  BLOCK_TABLE_MASK,
  EA_BASE_DISP, EA_BASE_IDX_DISP, EA_IDX_DISP, EA_DISP_ONLY, EA_RIP_REL,
  SEG_FS, SEG_GS,
} from './decode-cache.js';
import { WasmStateBridge, EXIT_BUDGET, EXIT_RIP, EXIT_SLOW_OP, EXIT_INDIRECT } from '../../wasm/wasm-state.js';
import { createWasmInterpreter } from '../../wasm/wasm-interp.js';
import { WasmRegionJit } from '../../wasm/wasm-jit.js';

// Lazy RFLAGS op tags (0 = materialized directly in this.rflags)
const LF_NONE    = 0;
const LF_ADD64   = 1;
const LF_SUB64   = 2;
const LF_LOGIC64 = 3;
const LF_INC64   = 4;
const LF_DEC64   = 5;
const LF_ADD32   = 6;
const LF_SUB32   = 7;
const LF_LOGIC32 = 8;
const LF_INC32   = 9;
const LF_DEC32   = 10;
const LF_LOGIC8  = 11;

const GPR_NAMES = [
  'RAX', 'RCX', 'RDX', 'RBX', 'RSP', 'RBP', 'RSI', 'RDI',
  'R8', 'R9', 'R10', 'R11', 'R12', 'R13', 'R14', 'R15',
];

const TRACE_SIZE = 64;
const IRQ_TRACE_SIZE = 32;
const MASK64 = 0xffffffffffffffffn;

function hex64(lo, hi) {
  return (
    (hi >>> 0).toString(16).padStart(8, '0') +
    (lo >>> 0).toString(16).padStart(8, '0')
  );
}

function parseHex64(hexStr) {
  const s = hexStr.replace(/^0x/i, '').padStart(16, '0');
  const hi = parseInt(s.slice(0, 8), 16) | 0;
  const lo = parseInt(s.slice(8, 16), 16) | 0;
  return { lo, hi };
}

export class CpuDiagnosticError extends Error {
  constructor(message, diagnostic) {
    super(message);
    this.name = 'CpuDiagnosticError';
    this.diagnostic = diagnostic;
  }
}

export class Cpu {
  constructor({ memory, ioBus, pic, lapic = null, wasmMode = 'off' }) {
    this.mem = memory;
    this.io = ioBus;
    this.pic = pic;
    this.lapic = lapic;
    this.wasmMode = wasmMode;
    this.wasmBridge = memory?.wasmMemory ? new WasmStateBridge(memory) : null;
    this.wasmInterp = null;
    this.wasmJit = null;
    this.wasmStats = {
      interpCalls: 0,
      interpInstr: 0,
      jitCalls: 0,
      jitInstr: 0,
      slowExits: 0,
      missExits: 0,
    };

    // 16 x 64-bit GPRs (allocation-free paired 32-bit halves)
    this.gprLo = new Int32Array(16);
    this.gprHi = new Int32Array(16);

    // Instruction pointer & flags
    this.ripLo = 0;
    this.ripHi = 0;
    this.rflags = 0x202;
    this.cpl = 0;
    this.halted = false;
    this.interruptShadow = false;

    // Segment selectors (ES=0, CS=1, SS=2, DS=3, FS=4, GS=5)
    this.segSel = new Uint16Array(6);
    this.fsBaseLo = 0;
    this.fsBaseHi = 0;
    this.gsBaseLo = 0;
    this.gsBaseHi = 0;
    this.kernelGsBaseLo = 0;
    this.kernelGsBaseHi = 0;

    // Descriptor tables & task state
    this.gdtrBaseLo = 0;
    this.gdtrBaseHi = 0;
    this.gdtrLimit = 0;
    this.idtrBaseLo = 0;
    this.idtrBaseHi = 0;
    this.idtrLimit = 0;
    this.trSel = 0;
    this.trBaseLo = 0;
    this.trBaseHi = 0;
    this.trLimit = 0;
    this.ldtrSel = 0;

    // Control, debug, and model-specific registers
    this.cr0 = 0x80000031;
    this.cr2Lo = 0;
    this.cr2Hi = 0;
    this.cr3Lo = 0;
    this.cr3Hi = 0;
    this.cr4 = 0x000000b0;
    this.efer = 0x00000500;
    this.dr = new BigUint64Array(8);
    this.patMsr = 0x0007040600070406n;
    this.mxcsr = 0x1f80;

    // x87 FPU (shares Float64Array regs with WebAssembly.Memory when present)
    this.x87 = new X87Fpu(memory?.wasmMemory?.buffer || null, memory?.wasmLayout?.offX87Regs || 0);

    // Virtual time & counters (1 GHz nominal TSC matching QEMU TCG virtual clock)
    this.virtualTimeNs = 0;
    this.tscOffset = 12_000_000_000n; // ~12s uptime at snapshot
    this.tscFreqHz = 1_000_000_000;
    this.instructionsExecuted = 0;
    this.repIterations = 0;
    this.interruptsDelivered = 0;
    this.fsBaseSwitches = 0;
    this.seenFsBases = new Set();

    // Diagnostics: circular RIP trace & recent interrupts
    this.traceLo = new Int32Array(TRACE_SIZE);
    this.traceHi = new Int32Array(TRACE_SIZE);
    this.traceIdx = 0;
    this.irqTrace = [];

    // Scratch buffers (allocation-free hot path)
    this._tmp64 = new Int32Array(2);
    this._tmp64b = new Int32Array(2);
    this._mulOut = new Int32Array(4);
    this._ea = new Int32Array(2);
    this._eaTmp = new Int32Array(2);
    this._eaTmp2 = new Int32Array(2);
    this._m = { modrm: 0, mod: 0, reg: 0, rm: 0, isMem: false };

    // Bounded data-only decoded basic-block cache (shared with WebAssembly.Memory)
    this.decodeCache = new DecodeCache(this.mem);
    if (this.wasmMode === 'jit' && this.wasmBridge) {
      this.wasmJit = new WasmRegionJit(this.mem, this.decodeCache);
    }
    this.mem.onCodePageWrite = (physPage) => {
      this.decodeCache.bumpChainGen();
      if (this.wasmJit) this.wasmJit.invalidateCodePage(physPage);
    };
    this.mem.onMapChange = () => {
      this.decodeCache.bumpChainGen();
      if (this.wasmJit) this.wasmJit.invalidateMap();
    };
    this._burstFaultRipLo = 0;
    this._burstFaultRipHi = 0;
    this._burstExecuted = 0;

    // Lazy RFLAGS state (exact bit-for-bit materialization on demand)
    this._lfOp = LF_NONE;
    this._lfALo = 0;
    this._lfAHi = 0;
    this._lfBLo = 0;
    this._lfBHi = 0;
    this._lfResLo = 0;
    this._lfResHi = 0;
    this._lfCin = 0;

    // Fast 4 KiB physical page cache for instruction fetch
    this._icVirtLo = -1;
    this._icVirtHi = 0;
    this._icPhysBase = 0;

    // Current instruction fetch state (primitive fields; formatted only on diagnostic)
    this._curRipLo = 0;
    this._curRipHi = 0;
    this._lastOp = 0;
    this._lastOp2 = -1;
    this._lastRex = 0;
    this._lastP66 = false;
    this._lastP67 = false;
    this._lastRep = 0;
    this._lastSeg = 0;
    this._lastLock = false;
  }

  /**
   * Load full architectural CPU state from parsed snapshot header.cpu.
   */
  loadState(s) {
    const order = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15'];
    for (let i = 0; i < 16; i++) {
      const p = parseHex64(s.gpr[order[i]]);
      this.gprLo[i] = p.lo;
      this.gprHi[i] = p.hi;
    }

    const rip = parseHex64(s.rip);
    this.ripLo = rip.lo;
    this.ripHi = rip.hi;
    this.rflags = (s.rflags | 0x2) & 0x3fffff;
    this.cpl = s.cpl ?? 0;
    this.halted = Boolean(s.halted);
    this.interruptShadow = false;

    this.segSel[0] = s.segments.es.sel;
    this.segSel[1] = s.segments.cs.sel;
    this.segSel[2] = s.segments.ss.sel;
    this.segSel[3] = s.segments.ds.sel;
    this.segSel[4] = s.segments.fs.sel;
    this.segSel[5] = s.segments.gs.sel;

    const fsb = parseHex64(s.msrs?.fsBase ?? s.segments.fs.base);
    this.fsBaseLo = fsb.lo;
    this.fsBaseHi = fsb.hi;
    const gsb = parseHex64(s.msrs?.gsBase ?? s.segments.gs.base);
    this.gsBaseLo = gsb.lo;
    this.gsBaseHi = gsb.hi;
    const kgsb = parseHex64(s.msrs?.kernelGsBase ?? '0');
    this.kernelGsBaseLo = kgsb.lo;
    this.kernelGsBaseHi = kgsb.hi;

    const gdtr = parseHex64(s.gdt.base);
    this.gdtrBaseLo = gdtr.lo;
    this.gdtrBaseHi = gdtr.hi;
    this.gdtrLimit = s.gdt.limit & 0xffff;

    const idtr = parseHex64(s.idt.base);
    this.idtrBaseLo = idtr.lo;
    this.idtrBaseHi = idtr.hi;
    this.idtrLimit = s.idt.limit & 0xffff;

    this.trSel = s.segments.tr.sel;
    const trb = parseHex64(s.segments.tr.base);
    this.trBaseLo = trb.lo;
    this.trBaseHi = trb.hi;
    this.trLimit = s.segments.tr.limit >>> 0;
    this.ldtrSel = s.segments.ldt?.sel ?? 0;

    this.cr0 = s.cr0 >>> 0;
    const cr2 = parseHex64(s.cr2 ?? '0');
    this.cr2Lo = cr2.lo;
    this.cr2Hi = cr2.hi;
    const cr3 = parseHex64(s.cr3);
    this.cr3Lo = cr3.lo;
    this.cr3Hi = cr3.hi;
    this.cr4 = s.cr4 >>> 0;
    this.efer = s.efer >>> 0;

    this.mem.cr3 = this.cr3Lo >>> 0;
    this.mem.pagingEnabled = (this.cr0 & 0x80000000) !== 0;
    this.mem.flushTlb();
    this._icVirtLo = -1;
    this._lfOp = LF_NONE;
    this.decodeCache.flush();
    if (this.wasmJit) this.wasmJit.flushAll();

    this.mxcsr = s.x87?.mxcsr ?? 0x1f80;
    this.x87.loadState(s.x87);

    this.instructionsExecuted = 0;
    this.repIterations = 0;
    this.interruptsDelivered = 0;
    this.fsBaseSwitches = 0;
    this.seenFsBases.clear();
    this.seenFsBases.add(hex64(this.fsBaseLo, this.fsBaseHi));
    this.traceLo.fill(0);
    this.traceHi.fill(0);
    this.traceIdx = 0;
    this.irqTrace.length = 0;
  }

  getRipHex() {
    return '0x' + hex64(this.ripLo, this.ripHi);
  }

  getRegBigInt(idx) {
    return (BigInt(this.gprHi[idx] >>> 0) << 32n) | BigInt(this.gprLo[idx] >>> 0);
  }

  setRegBigInt(idx, val) {
    const u = BigInt.asUintN(64, val);
    this.gprLo[idx] = Number(u & 0xffffffffn) | 0;
    this.gprHi[idx] = Number((u >> 32n) & 0xffffffffn) | 0;
  }

  getReg8(idx, hasRex) {
    if (!hasRex && idx >= 4 && idx <= 7) {
      return (this.gprLo[idx - 4] >>> 8) & 0xff;
    }
    return this.gprLo[idx] & 0xff;
  }

  setReg8(idx, val, hasRex) {
    const v = val & 0xff;
    if (!hasRex && idx >= 4 && idx <= 7) {
      const r = idx - 4;
      this.gprLo[r] = (this.gprLo[r] & ~0xff00) | (v << 8);
    } else {
      this.gprLo[idx] = (this.gprLo[idx] & ~0xff) | v;
    }
  }

  getReg16(idx) {
    return this.gprLo[idx] & 0xffff;
  }

  setReg16(idx, val) {
    this.gprLo[idx] = (this.gprLo[idx] & ~0xffff) | (val & 0xffff);
  }

  getReg32(idx) {
    return this.gprLo[idx] >>> 0;
  }

  setReg32(idx, val) {
    // Architectural x86-64 rule: 32-bit register writes always zero-extend to 64 bits
    this.gprLo[idx] = val | 0;
    this.gprHi[idx] = 0;
  }

  // ---- Instruction stream fetch helpers (mutates this._fLo / this._fHi) ----

  _fetchU8() {
    const fLo = this._fLo;
    const fHi = this._fHi;
    const vPage = fLo >>> 12;
    let b;
    if (vPage === this._icVirtLo && fHi === this._icVirtHi) {
      b = this.mem.ram[this._icPhysBase | (fLo & 0xfff)];
    } else {
      const phys = this.mem.translateFast(fLo, fHi, false);
      if (phys >= 0) {
        this._icVirtLo = vPage;
        this._icVirtHi = fHi;
        this._icPhysBase = (phys & ~0xfff) >>> 0;
        b = this.mem.ram[phys];
      } else {
        b = this.mem.read8(fLo, fHi);
      }
    }
    const nLo = (fLo + 1) | 0;
    if (nLo === 0) this._fHi = (fHi + 1) | 0;
    this._fLo = nLo;
    return b;
  }

  _fetchI8() {
    return (this._fetchU8() << 24) >> 24;
  }

  _fetchU16() {
    const fLo = this._fLo;
    const fHi = this._fHi;
    const off = fLo & 0xfff;
    let v;
    if (off <= 4094 && (fLo >>> 12) === this._icVirtLo && fHi === this._icVirtHi) {
      v = this.mem.view.getUint16(this._icPhysBase | off, true);
    } else {
      v = this.mem.read16(fLo, fHi);
    }
    const prev = fLo >>> 0;
    const nLo = (fLo + 2) | 0;
    if ((nLo >>> 0) < prev) this._fHi = (fHi + 1) | 0;
    this._fLo = nLo;
    return v;
  }

  _fetchI16() {
    return (this._fetchU16() << 16) >> 16;
  }

  _fetchU32() {
    const fLo = this._fLo;
    const fHi = this._fHi;
    const off = fLo & 0xfff;
    let v;
    if (off <= 4092 && (fLo >>> 12) === this._icVirtLo && fHi === this._icVirtHi) {
      v = this.mem.view.getUint32(this._icPhysBase | off, true);
    } else {
      v = this.mem.read32(fLo, fHi);
    }
    const prev = fLo >>> 0;
    const nLo = (fLo + 4) | 0;
    if ((nLo >>> 0) < prev) this._fHi = (fHi + 1) | 0;
    this._fLo = nLo;
    return v;
  }

  _fetchI32() {
    return this._fetchU32() | 0;
  }

  _add64(aLo, aHi, bLo, bHi, outPair) {
    const sLo = (aLo + bLo) | 0;
    const carry = (sLo >>> 0) < (aLo >>> 0) ? 1 : 0;
    outPair[0] = sLo;
    outPair[1] = (aHi + bHi + carry) | 0;
  }

  _addI32To64(aLo, aHi, disp32, outPair) {
    const dHi = disp32 < 0 ? -1 : 0;
    const sLo = (aLo + disp32) | 0;
    const carry = (sLo >>> 0) < (aLo >>> 0) ? 1 : 0;
    outPair[0] = sLo;
    outPair[1] = (aHi + dHi + carry) | 0;
  }

  _push64(valLo, valHi) {
    const oldLo = this.gprLo[4];
    const newLo = (oldLo - 8) | 0;
    const borrow = (oldLo >>> 0) < 8 ? 1 : 0;
    const newHi = (this.gprHi[4] - borrow) | 0;
    this.gprLo[4] = newLo;
    this.gprHi[4] = newHi;
    this.mem.write64(newLo, newHi, valLo, valHi);
  }

  _pop64(outPair) {
    const lo = this.gprLo[4];
    const hi = this.gprHi[4];
    this.mem.read64(lo, hi, outPair);
    const nLo = (lo + 8) | 0;
    const carry = (nLo >>> 0) < (lo >>> 0) ? 1 : 0;
    this.gprLo[4] = nLo;
    this.gprHi[4] = (hi + carry) | 0;
  }

  _push16(val) {
    const oldLo = this.gprLo[4];
    const newLo = (oldLo - 2) | 0;
    const borrow = (oldLo >>> 0) < 2 ? 1 : 0;
    const newHi = (this.gprHi[4] - borrow) | 0;
    this.gprLo[4] = newLo;
    this.gprHi[4] = newHi;
    this.mem.write16(newLo, newHi, val & 0xffff);
  }

  _pop16() {
    const lo = this.gprLo[4];
    const hi = this.gprHi[4];
    const v = this.mem.read16(lo, hi);
    const nLo = (lo + 2) | 0;
    const carry = (nLo >>> 0) < (lo >>> 0) ? 1 : 0;
    this.gprLo[4] = nLo;
    this.gprHi[4] = (hi + carry) | 0;
    return v;
  }

  /**
   * Decode ModR/M + optional SIB + displacement into this._ea[0..1].
   * `immBytes` is added to RIP for RIP-relative [rip + disp32] calculations.
   * Returns { mod, reg, rm, isMem }.
   */
  _decodeModRm(rexR, rexX, rexB, segOverride, addr32, immBytes = 0) {
    const modrm = this._fetchU8();
    const mod = (modrm >>> 6) & 3;
    const reg = ((modrm >>> 3) & 7) | (rexR ? 8 : 0);
    const rmLow = modrm & 7;
    const rm = rmLow | (rexB ? 8 : 0);

    if (mod === 3) {
      const m = this._m;
      m.modrm = modrm; m.mod = 3; m.reg = reg; m.rm = rm; m.isMem = false;
      return m;
    }

    let eaLo = 0;
    let eaHi = 0;

    if (rmLow === 4) {
      // SIB byte present
      const sib = this._fetchU8();
      const scaleShift = (sib >>> 6) & 3;
      const idxLow = (sib >>> 3) & 7;
      const idxReg = idxLow | (rexX ? 8 : 0);
      const baseLow = sib & 7;
      const baseReg = baseLow | (rexB ? 8 : 0);

      let hasBase = true;
      if (mod === 0 && baseLow === 5) {
        hasBase = false;
      }

      if (hasBase) {
        eaLo = this.gprLo[baseReg];
        eaHi = addr32 ? 0 : this.gprHi[baseReg];
      }

      // Index = 4 (RSP, i.e., idxReg === 4 with rexX === 0) means no index
      if (idxReg !== 4) {
        let iLo = this.gprLo[idxReg];
        let iHi = addr32 ? 0 : this.gprHi[idxReg];
        if (scaleShift > 0) {
          iHi = (iHi << scaleShift) | (iLo >>> (32 - scaleShift));
          iLo = (iLo << scaleShift) | 0;
        }
        const sLo = (eaLo + iLo) | 0;
        const c = (sLo >>> 0) < (eaLo >>> 0) ? 1 : 0;
        eaLo = sLo;
        eaHi = (eaHi + iHi + c) | 0;
      }

      if (!hasBase) {
        const disp = this._fetchI32();
        const dHi = disp < 0 ? -1 : 0;
        const sLo = (eaLo + disp) | 0;
        const c = (sLo >>> 0) < (eaLo >>> 0) ? 1 : 0;
        eaLo = sLo;
        eaHi = (eaHi + dHi + c) | 0;
      } else if (mod === 1) {
        const disp = this._fetchI8();
        const dHi = disp < 0 ? -1 : 0;
        const sLo = (eaLo + disp) | 0;
        const c = (sLo >>> 0) < (eaLo >>> 0) ? 1 : 0;
        eaLo = sLo;
        eaHi = (eaHi + dHi + c) | 0;
      } else if (mod === 2) {
        const disp = this._fetchI32();
        const dHi = disp < 0 ? -1 : 0;
        const sLo = (eaLo + disp) | 0;
        const c = (sLo >>> 0) < (eaLo >>> 0) ? 1 : 0;
        eaLo = sLo;
        eaHi = (eaHi + dHi + c) | 0;
      }
    } else if (mod === 0 && rmLow === 5) {
      // RIP-relative addressing: nextRIP (including any following immediate) + disp32
      const disp = this._fetchI32();
      let baseLo = (this._fLo + immBytes) | 0;
      let baseHi = (baseLo >>> 0) < (this._fLo >>> 0) ? ((this._fHi + 1) | 0) : this._fHi;
      const dHi = disp < 0 ? -1 : 0;
      const sLo = (baseLo + disp) | 0;
      const c = (sLo >>> 0) < (baseLo >>> 0) ? 1 : 0;
      eaLo = sLo;
      eaHi = (baseHi + dHi + c) | 0;
    } else {
      eaLo = this.gprLo[rm];
      eaHi = addr32 ? 0 : this.gprHi[rm];
      if (mod === 1) {
        const disp = this._fetchI8();
        const dHi = disp < 0 ? -1 : 0;
        const sLo = (eaLo + disp) | 0;
        const c = (sLo >>> 0) < (eaLo >>> 0) ? 1 : 0;
        eaLo = sLo;
        eaHi = (eaHi + dHi + c) | 0;
      } else if (mod === 2) {
        const disp = this._fetchI32();
        const dHi = disp < 0 ? -1 : 0;
        const sLo = (eaLo + disp) | 0;
        const c = (sLo >>> 0) < (eaLo >>> 0) ? 1 : 0;
        eaLo = sLo;
        eaHi = (eaHi + dHi + c) | 0;
      }
    }

    if (addr32) {
      eaHi = 0;
    }

    // Apply FS (0x64) or GS (0x65) segment base override
    if (segOverride === 0x64) {
      const sLo = (eaLo + this.fsBaseLo) | 0;
      const c = (sLo >>> 0) < (eaLo >>> 0) ? 1 : 0;
      eaLo = sLo;
      eaHi = (eaHi + this.fsBaseHi + c) | 0;
    } else if (segOverride === 0x65) {
      const sLo = (eaLo + this.gsBaseLo) | 0;
      const c = (sLo >>> 0) < (eaLo >>> 0) ? 1 : 0;
      eaLo = sLo;
      eaHi = (eaHi + this.gsBaseHi + c) | 0;
    }

    this._ea[0] = eaLo;
    this._ea[1] = eaHi;
    const m = this._m;
    m.modrm = modrm; m.mod = mod; m.reg = reg; m.rm = rm; m.isMem = true;
    return m;
  }

  _readRm32(m, size, hasRex) {
    if (!m.isMem) {
      if (size === 1) return this.getReg8(m.rm, hasRex);
      if (size === 2) return this.getReg16(m.rm);
      return this.getReg32(m.rm);
    }
    if (size === 1) return this.mem.read8(this._ea[0], this._ea[1]);
    if (size === 2) return this.mem.read16(this._ea[0], this._ea[1]);
    return this.mem.read32(this._ea[0], this._ea[1]);
  }

  _writeRm32(m, size, val, hasRex) {
    if (!m.isMem) {
      if (size === 1) this.setReg8(m.rm, val, hasRex);
      else if (size === 2) this.setReg16(m.rm, val);
      else this.setReg32(m.rm, val);
      return;
    }
    if (size === 1) this.mem.write8(this._ea[0], this._ea[1], val);
    else if (size === 2) this.mem.write16(this._ea[0], this._ea[1], val);
    else this.mem.write32(this._ea[0], this._ea[1], val);
  }

  _readRm64(m, outPair) {
    if (!m.isMem) {
      outPair[0] = this.gprLo[m.rm];
      outPair[1] = this.gprHi[m.rm];
    } else {
      this.mem.read64(this._ea[0], this._ea[1], outPair);
    }
  }

  _writeRm64(m, valLo, valHi) {
    if (!m.isMem) {
      this.gprLo[m.rm] = valLo | 0;
      this.gprHi[m.rm] = valHi | 0;
    } else {
      this.mem.write64(this._ea[0], this._ea[1], valLo, valHi);
    }
  }

  // ---- ALU operation helpers ----

  _execAlu32(aluOp, a, b, size) {
    let res;
    switch (aluOp) {
      case 0: // ADD
        res = (a + b) | 0;
        this.rflags = setAddFlags32(this.rflags, a, b, 0, res, size);
        return res;
      case 1: // OR
        res = a | b;
        this.rflags = setLogicFlags32(this.rflags, res, size);
        return res;
      case 2: { // ADC
        const cin = (this.rflags & FLAG_CF) ? 1 : 0;
        res = (a + b + cin) | 0;
        this.rflags = setAddFlags32(this.rflags, a, b, cin, res, size);
        return res;
      }
      case 3: { // SBB
        const bin = (this.rflags & FLAG_CF) ? 1 : 0;
        res = (a - b - bin) | 0;
        this.rflags = setSubFlags32(this.rflags, a, b, bin, res, size);
        return res;
      }
      case 4: // AND
        res = a & b;
        this.rflags = setLogicFlags32(this.rflags, res, size);
        return res;
      case 5: // SUB
        res = (a - b) | 0;
        this.rflags = setSubFlags32(this.rflags, a, b, 0, res, size);
        return res;
      case 6: // XOR
        res = a ^ b;
        this.rflags = setLogicFlags32(this.rflags, res, size);
        return res;
      case 7: // CMP (does not write back; caller skips write)
        res = (a - b) | 0;
        this.rflags = setSubFlags32(this.rflags, a, b, 0, res, size);
        return a;
      default:
        return a;
    }
  }

  _execAlu64(aluOp, aLo, aHi, bLo, bHi, outPair) {
    let rLo, rHi;
    switch (aluOp) {
      case 0: { // ADD
        rLo = (aLo + bLo) | 0;
        const c = (rLo >>> 0) < (aLo >>> 0) ? 1 : 0;
        rHi = (aHi + bHi + c) | 0;
        this.rflags = setAddFlags64(this.rflags, aLo, aHi, bLo, bHi, 0, rLo, rHi);
        break;
      }
      case 1: // OR
        rLo = aLo | bLo;
        rHi = aHi | bHi;
        this.rflags = setLogicFlags64(this.rflags, rLo, rHi);
        break;
      case 2: { // ADC
        const cin = (this.rflags & FLAG_CF) ? 1 : 0;
        const sumLo = (aLo >>> 0) + (bLo >>> 0) + cin;
        rLo = sumLo | 0;
        const c = sumLo > 0xffffffff ? 1 : 0;
        rHi = (aHi + bHi + c) | 0;
        this.rflags = setAddFlags64(this.rflags, aLo, aHi, bLo, bHi, cin, rLo, rHi);
        break;
      }
      case 3: { // SBB
        const bin = (this.rflags & FLAG_CF) ? 1 : 0;
        const uaLo = aLo >>> 0;
        const ubLo = bLo >>> 0;
        const bMid = uaLo < (ubLo + bin) ? 1 : 0;
        rLo = (aLo - bLo - bin) | 0;
        rHi = (aHi - bHi - bMid) | 0;
        this.rflags = setSubFlags64(this.rflags, aLo, aHi, bLo, bHi, bin, rLo, rHi);
        break;
      }
      case 4: // AND
        rLo = aLo & bLo;
        rHi = aHi & bHi;
        this.rflags = setLogicFlags64(this.rflags, rLo, rHi);
        break;
      case 5: { // SUB
        const bMid = (aLo >>> 0) < (bLo >>> 0) ? 1 : 0;
        rLo = (aLo - bLo) | 0;
        rHi = (aHi - bHi - bMid) | 0;
        this.rflags = setSubFlags64(this.rflags, aLo, aHi, bLo, bHi, 0, rLo, rHi);
        break;
      }
      case 6: // XOR
        rLo = aLo ^ bLo;
        rHi = aHi ^ bHi;
        this.rflags = setLogicFlags64(this.rflags, rLo, rHi);
        break;
      case 7: { // CMP
        const bMid = (aLo >>> 0) < (bLo >>> 0) ? 1 : 0;
        rLo = (aLo - bLo) | 0;
        rHi = (aHi - bHi - bMid) | 0;
        this.rflags = setSubFlags64(this.rflags, aLo, aHi, bLo, bHi, 0, rLo, rHi);
        outPair[0] = aLo;
        outPair[1] = aHi;
        return;
      }
    }
    outPair[0] = rLo;
    outPair[1] = rHi;
  }

  // ---- Shift / Rotate helpers (exact Intel SDM semantics) ----

  _execShift(shiftOp, valBig, rawCount, bits) {
    const mask = bits === 64 ? 0x3f : 0x1f;
    const count = rawCount & mask;
    if (count === 0) return valBig;

    const widthMask = (1n << BigInt(bits)) - 1n;
    const signBit = 1n << BigInt(bits - 1);
    const v = valBig & widthMask;
    let res = v;
    let cf = (this.rflags & FLAG_CF) ? 1 : 0;
    let of = (this.rflags & FLAG_OF) ? 1 : 0;

    switch (shiftOp) {
      case 0: { // ROL
        const r = count % bits;
        res = r === 0 ? v : (((v << BigInt(r)) | (v >> BigInt(bits - r))) & widthMask);
        cf = Number(res & 1n);
        if (count === 1) of = Number((res >> BigInt(bits - 1)) & 1n) ^ cf;
        this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (cf ? FLAG_CF : 0) | (of ? FLAG_OF : 0);
        return res;
      }
      case 1: { // ROR
        const r = count % bits;
        res = r === 0 ? v : (((v >> BigInt(r)) | (v << BigInt(bits - r))) & widthMask);
        cf = Number((res >> BigInt(bits - 1)) & 1n);
        if (count === 1) of = cf ^ Number((res >> BigInt(bits - 2)) & 1n);
        this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (cf ? FLAG_CF : 0) | (of ? FLAG_OF : 0);
        return res;
      }
      case 2: { // RCL (bits + 1 ring with CF)
        const r = count % (bits + 1);
        let cur = v;
        let curCf = BigInt(cf);
        for (let i = 0; i < r; i++) {
          const msb = (cur >> BigInt(bits - 1)) & 1n;
          cur = ((cur << 1n) | curCf) & widthMask;
          curCf = msb;
        }
        res = cur;
        cf = Number(curCf);
        if (count === 1) of = Number((res >> BigInt(bits - 1)) & 1n) ^ cf;
        this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (cf ? FLAG_CF : 0) | (of ? FLAG_OF : 0);
        return res;
      }
      case 3: { // RCR (bits + 1 ring with CF)
        const r = count % (bits + 1);
        let cur = v;
        let curCf = BigInt(cf);
        if (count === 1) of = Number((cur >> BigInt(bits - 1)) & 1n) ^ cf;
        for (let i = 0; i < r; i++) {
          const lsb = cur & 1n;
          cur = (cur >> 1n) | (curCf << BigInt(bits - 1));
          curCf = lsb;
        }
        res = cur & widthMask;
        cf = Number(curCf);
        this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (cf ? FLAG_CF : 0) | (of ? FLAG_OF : 0);
        return res;
      }
      case 4: // SHL / SAL
      case 6: {
        if (count <= bits) {
          cf = Number((v >> BigInt(bits - count)) & 1n);
          res = (v << BigInt(count)) & widthMask;
        } else {
          cf = 0;
          res = 0n;
        }
        const msb = Number((res >> BigInt(bits - 1)) & 1n);
        of = count === 1 ? (msb ^ cf) : 0;
        break;
      }
      case 5: { // SHR
        if (count <= bits) {
          cf = Number((v >> BigInt(count - 1)) & 1n);
          res = (v >> BigInt(count)) & widthMask;
        } else {
          cf = 0;
          res = 0n;
        }
        of = count === 1 ? Number((v >> BigInt(bits - 1)) & 1n) : 0;
        break;
      }
      case 7: { // SAR
        const signed = (v & signBit) ? (v - (1n << BigInt(bits))) : v;
        if (count < bits) {
          cf = Number((signed >> BigInt(count - 1)) & 1n);
          res = (signed >> BigInt(count)) & widthMask;
        } else {
          cf = (v & signBit) ? 1 : 0;
          res = cf ? widthMask : 0n;
        }
        of = 0;
        break;
      }
    }

    let f = this.rflags & ~ARITH_FLAGS_MASK;
    if (cf) f |= FLAG_CF;
    if (of) f |= FLAG_OF;
    if (res === 0n) f |= FLAG_ZF;
    if (res & signBit) f |= FLAG_SF;
    f |= PARITY_TABLE[Number(res & 0xffn)];
    this.rflags = f;
    return res;
  }

  // ---- Interrupt & Exception Delivery (64-bit Long Mode IDT) ----

  deliverInterrupt(vector, { hasErrorCode = false, errorCode = 0, isHardware = false } = {}) {
    const v = vector & 0xff;
    const gateOff = v * 16;
    if (gateOff + 15 > this.idtrLimit) {
      throw this.makeUnsupportedError(`IDT limit exceeded for vector 0x${v.toString(16)}`);
    }

    const gAddr = this._eaTmp;
    this._addI32To64(this.idtrBaseLo, this.idtrBaseHi, gateOff, gAddr);
    this.mem.read64(gAddr[0], gAddr[1], this._tmp64);
    const gAddr2 = this._eaTmp2;
    this._addI32To64(gAddr[0], gAddr[1], 8, gAddr2);
    this.mem.read64(gAddr2[0], gAddr2[1], this._tmp64b);

    const lowLo = this._tmp64[0] >>> 0;
    const lowHi = this._tmp64[1] >>> 0;
    const highLo = this._tmp64b[0] >>> 0;

    const targetLo = ((lowLo & 0xffff) | (lowHi & 0xffff0000)) | 0;
    const targetHi = highLo | 0;
    const selector = (lowLo >>> 16) & 0xffff;
    const ist = lowHi & 7;
    const typeAttr = (lowHi >>> 8) & 0xff;
    if ((typeAttr & 0x80) === 0) {
      throw this.makeUnsupportedError(`IDT gate 0x${v.toString(16)} not present (attr=0x${typeAttr.toString(16)})`);
    }
    const gateType = typeAttr & 0x0f;

    const oldRspLo = this.gprLo[4];
    const oldRspHi = this.gprHi[4];
    const oldSs = this.segSel[2];
    const oldCs = this.segSel[1];
    const oldRflags = this.rflags;
    const oldRipLo = this.ripLo;
    const oldRipHi = this.ripHi;

    if (ist > 0 && this.trLimit >= 0x24 + ist * 8 + 7) {
      const istAddr = this._eaTmp;
      this._addI32To64(this.trBaseLo, this.trBaseHi, 0x24 + ist * 8, istAddr);
      this.mem.read64(istAddr[0], istAddr[1], this._tmp64);
      this.gprLo[4] = this._tmp64[0];
      this.gprHi[4] = this._tmp64[1];
    }

    // 64-bit mode always aligns RSP to 16-byte boundary before pushing interrupt frame
    this.gprLo[4] &= ~0x0f;

    this._push64(oldSs, 0);
    this._push64(oldRspLo, oldRspHi);
    this._push64(oldRflags, 0);
    this._push64(oldCs, 0);
    this._push64(oldRipLo, oldRipHi);
    if (hasErrorCode) {
      this._push64(errorCode | 0, 0);
    }

    this.ripLo = targetLo;
    this.ripHi = targetHi;
    this.segSel[1] = selector;
    this.rflags &= ~(FLAG_TF | FLAG_NT | FLAG_RF);
    if (gateType === 0x0e) {
      // 64-bit Interrupt Gate clears IF
      this.rflags &= ~FLAG_IF;
    }
    this.halted = false;
    this.interruptShadow = false;
    this.interruptsDelivered++;

    if (this.irqTrace.length >= IRQ_TRACE_SIZE) this.irqTrace.shift();
    this.irqTrace.push({
      vector: v,
      isHardware,
      fromRip: '0x' + hex64(oldRipLo, oldRipHi),
      toRip: '0x' + hex64(targetLo, targetHi),
      instr: this.instructionsExecuted,
    });
  }

  /**
   * Check and deliver a pending hardware interrupt from the 8259A PIC if IF=1.
   * Returns true if an interrupt was delivered.
   */
  checkPendingInterrupt() {
    if ((this.rflags & FLAG_IF) === 0) return false;
    if (this.interruptShadow) return false;
    if (!this.pic.hasPendingInterrupt()) return false;
    const vec = this.pic.acknowledgeInterrupt();
    if (vec < 0) return false;
    this.deliverInterrupt(vec, { isHardware: true });
    return true;
  }

  // ---- Diagnostics ----

  buildDiagnostic(reason, extra = {}) {
    const gprs = {};
    for (let i = 0; i < 16; i++) {
      gprs[GPR_NAMES[i]] = '0x' + hex64(this.gprLo[i], this.gprHi[i]);
    }
    const nextBytes = this.mem.peekBytes(this._curRipLo, this._curRipHi, 16)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(' ');

    const recentRips = [];
    for (let i = 0; i < TRACE_SIZE; i++) {
      const slot = (this.traceIdx + i) & (TRACE_SIZE - 1);
      if (this.traceLo[slot] !== 0 || this.traceHi[slot] !== 0) {
        recentRips.push('0x' + hex64(this.traceLo[slot], this.traceHi[slot]));
      }
    }

    return {
      reason,
      rip: '0x' + hex64(this._curRipLo, this._curRipHi),
      instructionsExecuted: this.instructionsExecuted,
      repIterations: this.repIterations,
      virtualTimeNs: this.virtualTimeNs,
      next16Bytes: nextBytes,
      decoded: {
        op: '0x' + this._lastOp.toString(16),
        ...(this._lastOp2 >= 0 ? { op2: '0x' + this._lastOp2.toString(16) } : {}),
        rex: '0x' + this._lastRex.toString(16),
        p66: this._lastP66,
        p67: this._lastP67,
        rep: this._lastRep,
        segOverride: this._lastSeg,
        lock: this._lastLock,
      },
      gprs,
      rflags: '0x' + (this.rflags >>> 0).toString(16).padStart(8, '0'),
      cr0: '0x' + (this.cr0 >>> 0).toString(16),
      cr2: '0x' + hex64(this.cr2Lo, this.cr2Hi),
      cr3: '0x' + hex64(this.cr3Lo, this.cr3Hi),
      cr4: '0x' + (this.cr4 >>> 0).toString(16),
      efer: '0x' + (this.efer >>> 0).toString(16),
      fsBase: '0x' + hex64(this.fsBaseLo, this.fsBaseHi),
      gsBase: '0x' + hex64(this.gsBaseLo, this.gsBaseHi),
      recentIrqs: this.irqTrace.slice(-10),
      recentRips: recentRips.slice(-32),
      ...extra,
    };
  }

  makeUnsupportedError(reason, extra = {}) {
    const diag = this.buildDiagnostic(reason, extra);
    return new CpuDiagnosticError(
      `${reason} at RIP=${diag.rip} (instr=${diag.instructionsExecuted}, bytes=[${diag.next16Bytes}])`,
      diag,
    );
  }

  // ---- Lazy RFLAGS Materialization & Fast Condition Evaluation ----

  _syncCarryFromLazy() {
    const op = this._lfOp;
    if (op === LF_NONE || op === LF_INC64 || op === LF_DEC64 || op === LF_INC32 || op === LF_DEC32) return;
    let cf = 0;
    if (op === LF_ADD64) {
      const aLo = this._lfALo >>> 0;
      const bLo = this._lfBLo >>> 0;
      const cLo = (aLo + bLo + this._lfCin) > 0xffffffff ? 1 : 0;
      cf = ((this._lfAHi >>> 0) + (this._lfBHi >>> 0) + cLo) > 0xffffffff ? FLAG_CF : 0;
    } else if (op === LF_SUB64) {
      const aLo = this._lfALo >>> 0;
      const bLo = this._lfBLo >>> 0;
      const b0 = aLo < (bLo + this._lfCin) ? 1 : 0;
      cf = (this._lfAHi >>> 0) < ((this._lfBHi >>> 0) + b0) ? FLAG_CF : 0;
    } else if (op === LF_ADD32) {
      cf = ((this._lfALo >>> 0) + (this._lfBLo >>> 0) + this._lfCin) > 0xffffffff ? FLAG_CF : 0;
    } else if (op === LF_SUB32) {
      cf = (this._lfALo >>> 0) < ((this._lfBLo >>> 0) + this._lfCin) ? FLAG_CF : 0;
    }
    this.rflags = (this.rflags & ~FLAG_CF) | cf;
  }

  _materializeFlags() {
    const op = this._lfOp;
    if (op === LF_NONE) return;
    this._lfOp = LF_NONE;
    switch (op) {
      case LF_ADD64:
        this.rflags = setAddFlags64(this.rflags, this._lfALo, this._lfAHi, this._lfBLo, this._lfBHi, this._lfCin, this._lfResLo, this._lfResHi);
        return;
      case LF_SUB64:
        this.rflags = setSubFlags64(this.rflags, this._lfALo, this._lfAHi, this._lfBLo, this._lfBHi, this._lfCin, this._lfResLo, this._lfResHi);
        return;
      case LF_LOGIC64:
        this.rflags = setLogicFlags64(this.rflags, this._lfResLo, this._lfResHi);
        return;
      case LF_INC64:
        this.rflags = setIncFlags64(this.rflags, this._lfALo, this._lfAHi, this._lfResLo, this._lfResHi);
        return;
      case LF_DEC64:
        this.rflags = setDecFlags64(this.rflags, this._lfALo, this._lfAHi, this._lfResLo, this._lfResHi);
        return;
      case LF_ADD32:
        this.rflags = setAddFlags32(this.rflags, this._lfALo, this._lfBLo, this._lfCin, this._lfResLo, 4);
        return;
      case LF_SUB32:
        this.rflags = setSubFlags32(this.rflags, this._lfALo, this._lfBLo, this._lfCin, this._lfResLo, 4);
        return;
      case LF_LOGIC32:
        this.rflags = setLogicFlags32(this.rflags, this._lfResLo, 4);
        return;
      case LF_INC32:
        this.rflags = setIncFlags32(this.rflags, this._lfALo, this._lfResLo, 4);
        return;
      case LF_DEC32:
        this.rflags = setDecFlags32(this.rflags, this._lfALo, this._lfResLo, 4);
        return;
      case LF_LOGIC8:
        this.rflags = setLogicFlags32(this.rflags, this._lfResLo, 1);
        return;
    }
  }

  _evalCondLazy(cc) {
    const op = this._lfOp;
    if (op === LF_NONE) return evalCondition(this.rflags, cc);

    // Zero / Non-zero (JE / JNE)
    if (cc === 4) {
      if (op <= LF_DEC64) return (this._lfResLo | this._lfResHi) === 0;
      if (op === LF_LOGIC8) return (this._lfResLo & 0xff) === 0;
      return this._lfResLo === 0;
    }
    if (cc === 5) {
      if (op <= LF_DEC64) return (this._lfResLo | this._lfResHi) !== 0;
      if (op === LF_LOGIC8) return (this._lfResLo & 0xff) !== 0;
      return this._lfResLo !== 0;
    }

    // Sign (JS / JNS)
    if (cc === 8 || cc === 9) {
      const sf = op <= LF_DEC64 ? (this._lfResHi < 0) : (op === LF_LOGIC8 ? ((this._lfResLo & 0x80) !== 0) : (this._lfResLo < 0));
      return cc === 8 ? sf : !sf;
    }

    // Direct 64-bit CMP / SUB (cin === 0) signed & unsigned comparisons without materializing EFLAGS
    if (op === LF_SUB64 && this._lfCin === 0) {
      const aHi = this._lfAHi, bHi = this._lfBHi;
      const aLoU = this._lfALo >>> 0, bLoU = this._lfBLo >>> 0;
      switch (cc) {
        case 2: return (aHi >>> 0) < (bHi >>> 0) || (aHi === bHi && aLoU < bLoU);   // JB
        case 3: return !((aHi >>> 0) < (bHi >>> 0) || (aHi === bHi && aLoU < bLoU)); // JAE
        case 6: return (aHi >>> 0) < (bHi >>> 0) || (aHi === bHi && aLoU <= bLoU);  // JBE
        case 7: return !((aHi >>> 0) < (bHi >>> 0) || (aHi === bHi && aLoU <= bLoU));// JA
        case 12: return aHi < bHi || (aHi === bHi && aLoU < bLoU);   // JL
        case 13: return !(aHi < bHi || (aHi === bHi && aLoU < bLoU));// JGE
        case 14: return aHi < bHi || (aHi === bHi && aLoU <= bLoU);  // JLE
        case 15: return !(aHi < bHi || (aHi === bHi && aLoU <= bLoU));// JG
      }
    }

    // Direct 32-bit CMP / SUB (cin === 0)
    if (op === LF_SUB32 && this._lfCin === 0) {
      const a = this._lfALo, b = this._lfBLo;
      switch (cc) {
        case 2: return (a >>> 0) < (b >>> 0);
        case 3: return (a >>> 0) >= (b >>> 0);
        case 6: return (a >>> 0) <= (b >>> 0);
        case 7: return (a >>> 0) > (b >>> 0);
        case 12: return a < b;
        case 13: return a >= b;
        case 14: return a <= b;
        case 15: return a > b;
      }
    }

    // Logic ops clear OF=0, CF=0
    if (op === LF_LOGIC64 || op === LF_LOGIC32 || op === LF_LOGIC8) {
      const sf = op === LF_LOGIC64 ? (this._lfResHi < 0) : (op === LF_LOGIC8 ? ((this._lfResLo & 0x80) !== 0) : (this._lfResLo < 0));
      const zf = op === LF_LOGIC64 ? ((this._lfResLo | this._lfResHi) === 0) : (op === LF_LOGIC8 ? ((this._lfResLo & 0xff) === 0) : (this._lfResLo === 0));
      switch (cc) {
        case 0: return false; // JO
        case 1: return true;  // JNO
        case 2: return false; // JB
        case 3: return true;  // JAE
        case 6: return zf;    // JBE
        case 7: return !zf;   // JA
        case 12: return sf;   // JL
        case 13: return !sf;  // JGE
        case 14: return sf || zf; // JLE
        case 15: return !sf && !zf; // JG
      }
    }

    this._materializeFlags();
    return evalCondition(this.rflags, cc);
  }

  // ---- Main Single-Instruction Execution Step ----

  step() {
    if (this._lfOp !== LF_NONE) this._materializeFlags();
    if (this.halted) {
      if (!this.checkPendingInterrupt()) {
        return false; // still halted
      }
    } else if (this.interruptShadow) {
      this.interruptShadow = false;
    } else if ((this.rflags & FLAG_IF) && this.pic.irqPending) {
      this.checkPendingInterrupt();
    }

    const startRipLo = this.ripLo;
    const startRipHi = this.ripHi;
    this._curRipLo = startRipLo;
    this._curRipHi = startRipHi;
    this._fLo = startRipLo;
    this._fHi = startRipHi;

    // Record RIP in circular trace buffer
    this.traceLo[this.traceIdx] = startRipLo;
    this.traceHi[this.traceIdx] = startRipHi;
    this.traceIdx = (this.traceIdx + 1) & (TRACE_SIZE - 1);

    try {
      this._execOne();
      this.instructionsExecuted++;
      return true;
    } catch (err) {
      if (err instanceof PageFaultError) {
        // Restore RIP to faulting instruction and deliver #PF (vector 14)
        this.ripLo = startRipLo;
        this.ripHi = startRipHi;
        this.cr2Lo = Number(err.cr2 & 0xffffffffn) | 0;
        this.cr2Hi = Number((err.cr2 >> 32n) & 0xffffffffn) | 0;
        this.deliverInterrupt(14, { hasErrorCode: true, errorCode: err.errorCode });
        return true;
      }
      if (err instanceof CpuDiagnosticError) throw err;
      throw this.makeUnsupportedError(err.message || String(err), {
        causeName: err.name,
        port: err.port,
        width: err.width,
        dir: err.dir,
      });
    }
  }

  /**
   * Compute 64-bit effective address from packed static descriptor into this._ea[0..1].
   * Never caches live register values; always reads current gprLo/gprHi fresh.
   */
  _calcEaCached(packed, disp, nextRipLo, curRipHi) {
    const mode = (packed >>> 20) & 7;
    let eaLo = 0;
    let eaHi = 0;
    if (mode === EA_BASE_DISP) {
      const b = (packed >>> 8) & 15;
      eaLo = this.gprLo[b];
      eaHi = this.gprHi[b];
      if (disp !== 0) {
        const sLo = (eaLo + disp) | 0;
        eaHi = (eaHi + (disp < 0 ? -1 : 0) + ((sLo >>> 0) < (eaLo >>> 0) ? 1 : 0)) | 0;
        eaLo = sLo;
      }
    } else if (mode === EA_BASE_IDX_DISP) {
      const b = (packed >>> 8) & 15;
      const x = (packed >>> 12) & 15;
      const sc = (packed >>> 16) & 3;
      eaLo = this.gprLo[b];
      eaHi = this.gprHi[b];
      let iLo = this.gprLo[x];
      let iHi = this.gprHi[x];
      if (sc > 0) {
        iHi = (iHi << sc) | (iLo >>> (32 - sc));
        iLo = (iLo << sc) | 0;
      }
      let sLo = (eaLo + iLo) | 0;
      eaHi = (eaHi + iHi + ((sLo >>> 0) < (eaLo >>> 0) ? 1 : 0)) | 0;
      eaLo = sLo;
      if (disp !== 0) {
        sLo = (eaLo + disp) | 0;
        eaHi = (eaHi + (disp < 0 ? -1 : 0) + ((sLo >>> 0) < (eaLo >>> 0) ? 1 : 0)) | 0;
        eaLo = sLo;
      }
    } else if (mode === EA_RIP_REL) {
      const sLo = (nextRipLo + disp) | 0;
      eaHi = (curRipHi + (disp < 0 ? -1 : 0) + ((sLo >>> 0) < (nextRipLo >>> 0) ? 1 : 0)) | 0;
      eaLo = sLo;
    } else if (mode === EA_IDX_DISP) {
      const x = (packed >>> 12) & 15;
      const sc = (packed >>> 16) & 3;
      let iLo = this.gprLo[x];
      let iHi = this.gprHi[x];
      if (sc > 0) {
        iHi = (iHi << sc) | (iLo >>> (32 - sc));
        iLo = (iLo << sc) | 0;
      }
      const sLo = (iLo + disp) | 0;
      eaHi = (iHi + (disp < 0 ? -1 : 0) + ((sLo >>> 0) < (iLo >>> 0) ? 1 : 0)) | 0;
      eaLo = sLo;
    } else if (mode === EA_DISP_ONLY) {
      eaLo = disp;
      eaHi = disp < 0 ? -1 : 0;
    }

    const segOv = (packed >>> 18) & 3;
    if (segOv === SEG_FS) {
      const sLo = (eaLo + this.fsBaseLo) | 0;
      eaHi = (eaHi + this.fsBaseHi + ((sLo >>> 0) < (eaLo >>> 0) ? 1 : 0)) | 0;
      eaLo = sLo;
    } else if (segOv === SEG_GS) {
      const sLo = (eaLo + this.gsBaseLo) | 0;
      eaHi = (eaHi + this.gsBaseHi + ((sLo >>> 0) < (eaLo >>> 0) ? 1 : 0)) | 0;
      eaLo = sLo;
    }
    this._ea[0] = eaLo;
    this._ea[1] = eaHi;
  }

  /**
   * Execute up to `maxSteps` genuine guest instructions using the data-only
   * decoded basic-block cache, direct block chaining, and register-local lazy flags.
   * Outer wrapper keeps `try/catch` completely out of the hot TurboFan loop.
   */
  runBurst(maxSteps, vTimeStartNs = 0, nsPerInstr = 2) {
    if (maxSteps <= 1) {
      if (maxSteps <= 0) return 0;
      this.virtualTimeNs = vTimeStartNs;
      this.mem.virtualTimeNs = vTimeStartNs;
      return this.step() ? 1 : 0;
    }
    this._burstExecuted = 0;
    try {
      if (this.wasmMode === 'interp' && this.wasmBridge) {
        return this._runBurstWasmInterp(maxSteps, vTimeStartNs, nsPerInstr);
      }
      if (this.wasmMode === 'jit' && this.wasmBridge) {
        if (!this.wasmJit) {
          this.wasmJit = new WasmRegionJit(this.mem, this.decodeCache);
          this.decodeCache.onFlush = () => this.wasmJit.flushAll();
        }
        return this._runBurstWasmJit(maxSteps, vTimeStartNs, nsPerInstr);
      }
      return this._runBurstFast(maxSteps, vTimeStartNs, nsPerInstr);
    } catch (err) {
      const done = this._burstExecuted;
      if (err instanceof PageFaultError) {
        this.ripLo = this._burstFaultRipLo;
        this.ripHi = this._burstFaultRipHi;
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        this.cr2Lo = Number(err.cr2 & 0xffffffffn) | 0;
        this.cr2Hi = Number((err.cr2 >> 32n) & 0xffffffffn) | 0;
        this.instructionsExecuted += done;
        this.deliverInterrupt(14, { hasErrorCode: true, errorCode: err.errorCode });
        return done + 1;
      }
      if (err instanceof CpuDiagnosticError) {
        this.instructionsExecuted += done;
        throw err;
      }
      this.ripLo = this._burstFaultRipLo;
      this.ripHi = this._burstFaultRipHi;
      if (this._lfOp !== LF_NONE) this._materializeFlags();
      this.instructionsExecuted += done;
      throw this.makeUnsupportedError(err.message || String(err), {
        causeName: err.name,
        port: err.port,
        width: err.width,
        dir: err.dir,
      });
    }
  }

  /**
   * Secondary helper for less-frequent cached ops so `_runBurstFast` stays small
   * and monomorphic for V8 TurboFan register allocation.
   * Returns 1 if an SMC write occurred (caller must exit block), else 0.
   */
  _execRareCachedOp(kind, packed, disp, immLo, immHi, nextRipLo, curRipHi) {
    const gprLo = this.gprLo;
    const gprHi = this.gprHi;
    const mem = this.mem;
    const mulOut = this._mulOut;

    switch (kind) {
      case OP_NOP:
        return 0;
      case OP_MOV_R32_R32: {
        const dst = packed & 15;
        gprLo[dst] = gprLo[(packed >>> 4) & 15];
        gprHi[dst] = 0;
        return 0;
      }
      case OP_MOV_R64_IMM64: {
        const dst = packed & 15;
        gprLo[dst] = immLo;
        gprHi[dst] = immHi;
        return 0;
      }
      case OP_MOV_R8_IMM8:
        this.setReg8(packed & 15, immLo, ((packed >>> 23) & 1) !== 0);
        return 0;
      case OP_MOV_R8_R8: {
        const hasRex = ((packed >>> 23) & 1) !== 0;
        this.setReg8(packed & 15, this.getReg8((packed >>> 4) & 15, hasRex), hasRex);
        return 0;
      }
      case OP_MOV_R16_M16: {
        const dst = packed & 15;
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        gprLo[dst] = (gprLo[dst] & 0xffff0000) | (mem.read16(this._ea[0], this._ea[1]) & 0xffff);
        return 0;
      }
      case OP_MOV_M16_R16: {
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        mem.write16(this._ea[0], this._ea[1], gprLo[packed & 15] & 0xffff);
        return mem.smcHit;
      }
      case OP_MOV_R8_M8: {
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        this.setReg8(packed & 15, mem.read8(this._ea[0], this._ea[1]), ((packed >>> 23) & 1) !== 0);
        return 0;
      }
      case OP_MOV_M64_IMM32: {
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        mem.write64(this._ea[0], this._ea[1], immLo, immLo < 0 ? -1 : 0);
        return mem.smcHit;
      }
      case OP_MOV_M32_IMM32: {
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        mem.write32(this._ea[0], this._ea[1], immLo >>> 0);
        return mem.smcHit;
      }
      case OP_MOV_M8_IMM8: {
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        mem.write8(this._ea[0], this._ea[1], immLo & 0xff);
        return mem.smcHit;
      }
      case OP_MOVZX_R64_M16: {
        const dst = packed & 15;
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        gprLo[dst] = mem.read16(this._ea[0], this._ea[1]);
        gprHi[dst] = 0;
        return 0;
      }
      case OP_MOVZX_R64_R8: {
        const dst = packed & 15;
        gprLo[dst] = this.getReg8((packed >>> 4) & 15, ((packed >>> 23) & 1) !== 0);
        gprHi[dst] = 0;
        return 0;
      }
      case OP_MOVZX_R64_R16: {
        const dst = packed & 15;
        gprLo[dst] = gprLo[(packed >>> 4) & 15] & 0xffff;
        gprHi[dst] = 0;
        return 0;
      }
      case OP_MOVSXD_R64_R32: {
        const dst = packed & 15;
        const v = gprLo[(packed >>> 4) & 15];
        gprLo[dst] = v; gprHi[dst] = v < 0 ? -1 : 0;
        return 0;
      }
      case OP_MOVSX_R64_M8: {
        const dst = packed & 15;
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        const v = (mem.read8(this._ea[0], this._ea[1]) << 24) >> 24;
        gprLo[dst] = v; gprHi[dst] = v < 0 ? -1 : 0;
        return 0;
      }
      case OP_MOVSX_R64_M16: {
        const dst = packed & 15;
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        const v = (mem.read16(this._ea[0], this._ea[1]) << 16) >> 16;
        gprLo[dst] = v; gprHi[dst] = v < 0 ? -1 : 0;
        return 0;
      }
      case OP_TEST8_RI: {
        this._lfOp = LF_LOGIC8;
        this._lfResLo = this.getReg8(packed & 15, ((packed >>> 23) & 1) !== 0) & (immLo & 0xff);
        return 0;
      }
      case OP_TEST8_MI: {
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        this._lfOp = LF_LOGIC8;
        this._lfResLo = mem.read8(this._ea[0], this._ea[1]) & (immLo & 0xff);
        return 0;
      }
      case OP_SHIFT64_RCL:
      case OP_SHIFT64_RI: {
        const cnt = kind === OP_SHIFT64_RCL ? (gprLo[1] & 63) : immLo;
        if (cnt === 0) return 0;
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        const dst = packed & 15;
        const sub = (packed >>> 24) & 7;
        const lo = gprLo[dst], hi = gprHi[dst];
        let rLo, rHi, cf = 0, of = 0;
        if (sub === 4) {
          if (cnt < 32) { cf = (hi >>> (32 - cnt)) & 1; rHi = (hi << cnt) | (lo >>> (32 - cnt)); rLo = (lo << cnt) | 0; }
          else if (cnt === 32) { cf = lo & 1; rHi = lo; rLo = 0; }
          else { const s = cnt - 32; cf = (lo >>> (32 - s)) & 1; rHi = (lo << s) | 0; rLo = 0; }
          if (cnt === 1) of = ((rHi >>> 31) ^ cf) & 1;
          gprLo[dst] = rLo; gprHi[dst] = rHi;
          let f = this.rflags & ~ARITH_FLAGS_MASK;
          if (cf) f |= FLAG_CF;
          if (cnt === 1 && of) f |= FLAG_OF;
          if ((rLo | rHi) === 0) f |= FLAG_ZF;
          if (rHi < 0) f |= FLAG_SF;
          f |= PARITY_TABLE[rLo & 0xff];
          this.rflags = f;
        } else if (sub === 5) {
          if (cnt < 32) { cf = (lo >>> (cnt - 1)) & 1; rLo = (lo >>> cnt) | (hi << (32 - cnt)); rHi = hi >>> cnt; }
          else if (cnt === 32) { cf = (lo >>> 31) & 1; rLo = hi; rHi = 0; }
          else { const s = cnt - 32; cf = (hi >>> (s - 1)) & 1; rLo = hi >>> s; rHi = 0; }
          if (cnt === 1) of = (hi >>> 31) & 1;
          gprLo[dst] = rLo | 0; gprHi[dst] = rHi | 0;
          let f = this.rflags & ~ARITH_FLAGS_MASK;
          if (cf) f |= FLAG_CF;
          if (cnt === 1 && of) f |= FLAG_OF;
          if ((rLo | rHi) === 0) f |= FLAG_ZF;
          if ((rHi | 0) < 0) f |= FLAG_SF;
          f |= PARITY_TABLE[rLo & 0xff];
          this.rflags = f;
        } else if (sub === 7) {
          if (cnt < 32) { cf = (lo >>> (cnt - 1)) & 1; rLo = (lo >>> cnt) | (hi << (32 - cnt)); rHi = hi >> cnt; }
          else if (cnt === 32) { cf = (lo >>> 31) & 1; rLo = hi; rHi = hi >> 31; }
          else { const s = cnt - 32; cf = (hi >>> (s - 1)) & 1; rLo = hi >> s; rHi = hi >> 31; }
          gprLo[dst] = rLo | 0; gprHi[dst] = rHi | 0;
          let f = this.rflags & ~ARITH_FLAGS_MASK;
          if (cf) f |= FLAG_CF;
          if ((rLo | rHi) === 0) f |= FLAG_ZF;
          if ((rHi | 0) < 0) f |= FLAG_SF;
          f |= PARITY_TABLE[rLo & 0xff];
          this.rflags = f;
        } else if (sub === 0) {
          if (cnt < 32) { rHi = (hi << cnt) | (lo >>> (32 - cnt)); rLo = (lo << cnt) | (hi >>> (32 - cnt)); }
          else if (cnt === 32) { rHi = lo; rLo = hi; }
          else { const s = cnt - 32; rHi = (lo << s) | (hi >>> (32 - s)); rLo = (hi << s) | (lo >>> (32 - s)); }
          cf = rLo & 1; gprLo[dst] = rLo | 0; gprHi[dst] = rHi | 0;
          this.rflags = (this.rflags & ~FLAG_CF) | (cf ? FLAG_CF : 0);
          if (cnt === 1) this.rflags = (this.rflags & ~FLAG_OF) | ((((rHi >>> 31) ^ cf) & 1) ? FLAG_OF : 0);
        } else {
          if (cnt < 32) { rLo = (lo >>> cnt) | (hi << (32 - cnt)); rHi = (hi >>> cnt) | (lo << (32 - cnt)); }
          else if (cnt === 32) { rLo = hi; rHi = lo; }
          else { const s = cnt - 32; rLo = (hi >>> s) | (lo << (32 - s)); rHi = (lo >>> s) | (hi << (32 - s)); }
          cf = (rHi >>> 31) & 1; gprLo[dst] = rLo | 0; gprHi[dst] = rHi | 0;
          this.rflags = (this.rflags & ~FLAG_CF) | (cf ? FLAG_CF : 0);
          if (cnt === 1) this.rflags = (this.rflags & ~FLAG_OF) | ((cf ^ ((rHi >>> 30) & 1)) ? FLAG_OF : 0);
        }
        return 0;
      }
      case OP_SHIFT32_RI: {
        const cnt = immLo;
        if (cnt === 0) return 0;
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        const dst = packed & 15;
        const sub = (packed >>> 24) & 7;
        const v = gprLo[dst];
        let r = v, cf = 0, of = 0;
        if (sub === 4) { cf = (v >>> (32 - cnt)) & 1; r = (v << cnt) | 0; if (cnt === 1) of = ((r >>> 31) ^ cf) & 1; }
        else if (sub === 5) { cf = (v >>> (cnt - 1)) & 1; r = (v >>> cnt) | 0; if (cnt === 1) of = (v >>> 31) & 1; }
        else if (sub === 7) { cf = (v >>> (cnt - 1)) & 1; r = v >> cnt; }
        else if (sub === 0) { r = ((v << cnt) | (v >>> (32 - cnt))) | 0; cf = r & 1; if (cnt === 1) of = ((r >>> 31) ^ cf) & 1; }
        else { r = ((v >>> cnt) | (v << (32 - cnt))) | 0; cf = (r >>> 31) & 1; if (cnt === 1) of = (cf ^ ((r >>> 30) & 1)); }
        gprLo[dst] = r; gprHi[dst] = 0;
        if (sub === 0 || sub === 1) {
          this.rflags = (this.rflags & ~FLAG_CF) | (cf ? FLAG_CF : 0);
          if (cnt === 1) this.rflags = (this.rflags & ~FLAG_OF) | (of ? FLAG_OF : 0);
        } else {
          let f = this.rflags & ~ARITH_FLAGS_MASK;
          if (cf) f |= FLAG_CF;
          if (cnt === 1 && of) f |= FLAG_OF;
          if (r === 0) f |= FLAG_ZF;
          if (r < 0) f |= FLAG_SF;
          f |= PARITY_TABLE[r & 0xff];
          this.rflags = f;
        }
        return 0;
      }
      case OP_IMUL64_RR: {
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        const dst = packed & 15, src = (packed >>> 4) & 15;
        const ov = mul64Signed(gprLo[dst], gprHi[dst], gprLo[src], gprHi[src], mulOut);
        gprLo[dst] = mulOut[0]; gprHi[dst] = mulOut[1];
        this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (ov ? (FLAG_CF | FLAG_OF) : 0);
        return 0;
      }
      case OP_IMUL64_RRI: {
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        const dst = packed & 15, src = (packed >>> 4) & 15;
        const ov = mul64Signed(gprLo[src], gprHi[src], immLo, immLo < 0 ? -1 : 0, mulOut);
        gprLo[dst] = mulOut[0]; gprHi[dst] = mulOut[1];
        this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (ov ? (FLAG_CF | FLAG_OF) : 0);
        return 0;
      }
      case OP_NEG_R64: {
        const dst = packed & 15;
        const aLo = gprLo[dst], aHi = gprHi[dst];
        const rLo = (-aLo) | 0;
        const rHi = (-aHi - (aLo !== 0 ? 1 : 0)) | 0;
        gprLo[dst] = rLo; gprHi[dst] = rHi;
        this._lfOp = LF_SUB64; this._lfALo = 0; this._lfAHi = 0;
        this._lfBLo = aLo; this._lfBHi = aHi; this._lfResLo = rLo; this._lfResHi = rHi; this._lfCin = 0;
        return 0;
      }
      case OP_NOT_R64: {
        const dst = packed & 15;
        gprLo[dst] = ~gprLo[dst]; gprHi[dst] = ~gprHi[dst];
        return 0;
      }
      case OP_CDQE:
        gprHi[0] = gprLo[0] < 0 ? -1 : 0;
        return 0;
      case OP_CQO: {
        const s = gprHi[0] < 0 ? -1 : 0;
        gprLo[2] = s; gprHi[2] = s;
        return 0;
      }
      case OP_CMOVCC64_RR: {
        if (this._evalCondLazy((packed >>> 24) & 15)) {
          const dst = packed & 15, src = (packed >>> 4) & 15;
          gprLo[dst] = gprLo[src]; gprHi[dst] = gprHi[src];
        }
        return 0;
      }
      case OP_SETCC_R8: {
        this.setReg8(packed & 15, this._evalCondLazy((packed >>> 24) & 15) ? 1 : 0, ((packed >>> 23) & 1) !== 0);
        return 0;
      }
      case OP_IDIV64_1OP: {
        const src = packed & 15;
        if (div64Signed(gprLo[0], gprHi[0], gprLo[src], gprHi[src], gprLo[2], gprHi[2], mulOut) < 0) {
          this.ripLo = this._burstFaultRipLo;
          this.ripHi = this._burstFaultRipHi;
          if (this._lfOp !== LF_NONE) this._materializeFlags();
          this.deliverInterrupt(0, { isHardware: false });
          return 2; // signal fault/redirect
        }
        gprLo[0] = mulOut[0]; gprHi[0] = mulOut[1];
        gprLo[2] = mulOut[2]; gprHi[2] = mulOut[3];
        return 0;
      }
      case OP_INC_M64:
      case OP_DEC_M64: {
        if (this._lfOp !== LF_NONE) this._syncCarryFromLazy();
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        mem.read64(this._ea[0], this._ea[1], this._tmp64);
        const aLo = this._tmp64[0], aHi = this._tmp64[1];
        let rLo, rHi;
        if (kind === OP_INC_M64) {
          rLo = (aLo + 1) | 0; rHi = rLo === 0 ? ((aHi + 1) | 0) : aHi;
          this._lfOp = LF_INC64;
        } else {
          rLo = (aLo - 1) | 0; rHi = aLo === 0 ? ((aHi - 1) | 0) : aHi;
          this._lfOp = LF_DEC64;
        }
        this._lfALo = aLo; this._lfAHi = aHi; this._lfResLo = rLo; this._lfResHi = rHi;
        mem.write64(this._ea[0], this._ea[1], rLo, rHi);
        return mem.smcHit;
      }
      case OP_BT_M_IMM: {
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        const sub = (packed >>> 24) & 7;
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        const byteOff = immLo >>> 3;
        const mask = 1 << (immLo & 7);
        const aLo = (this._ea[0] + byteOff) | 0;
        const aHi = (this._ea[1] + ((aLo >>> 0) < (this._ea[0] >>> 0) ? 1 : 0)) | 0;
        let b = mem.read8(aLo, aHi);
        this.rflags = (this.rflags & ~FLAG_CF) | ((b & mask) !== 0 ? FLAG_CF : 0);
        if (sub !== 4) {
          if (sub === 5) b |= mask;
          else if (sub === 6) b &= ~mask;
          else if (sub === 7) b ^= mask;
          mem.write8(aLo, aHi, b);
          return mem.smcHit;
        }
        return 0;
      }
      case OP_BT32_RI: {
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        const dst = packed & 15, sub = (packed >>> 24) & 7;
        const mask = (1 << (immLo & 31)) >>> 0;
        let v = gprLo[dst] >>> 0;
        this.rflags = (this.rflags & ~FLAG_CF) | ((v & mask) !== 0 ? FLAG_CF : 0);
        if (sub !== 4) {
          if (sub === 5) v |= mask;
          else if (sub === 6) v &= ~mask;
          else if (sub === 7) v ^= mask;
          gprLo[dst] = v | 0;
          gprHi[dst] = 0;
        }
        return 0;
      }
      case OP_XLATB: {
        const al = gprLo[0] & 0xff;
        let eaLo = (gprLo[3] + al) | 0;
        let eaHi = (gprHi[3] + ((eaLo >>> 0) < (gprLo[3] >>> 0) ? 1 : 0)) | 0;
        const segOv = (packed >>> 18) & 3;
        if (segOv === SEG_FS) {
          const sLo = (eaLo + this.fsBaseLo) | 0;
          eaHi = (eaHi + this.fsBaseHi + ((sLo >>> 0) < (eaLo >>> 0) ? 1 : 0)) | 0;
          eaLo = sLo;
        } else if (segOv === SEG_GS) {
          const sLo = (eaLo + this.gsBaseLo) | 0;
          eaHi = (eaHi + this.gsBaseHi + ((sLo >>> 0) < (eaLo >>> 0) ? 1 : 0)) | 0;
          eaLo = sLo;
        }
        gprLo[0] = (gprLo[0] & ~0xff) | mem.read8(eaLo, eaHi);
        return 0;
      }
      case OP_ALU32_MI: {
        const sub = (packed >>> 24) & 7;
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        const a = mem.read32(this._ea[0], this._ea[1]) | 0;
        const b = immLo | 0;
        let r;
        if (sub === 0) { r = (a + b) | 0; this._lfOp = LF_ADD32; this._lfCin = 0; }
        else if (sub === 5 || sub === 7) { r = (a - b) | 0; this._lfOp = LF_SUB32; this._lfCin = 0; }
        else if (sub === 2) {
          if (this._lfOp !== LF_NONE) this._syncCarryFromLazy();
          const cin = this.rflags & FLAG_CF;
          r = (a + b + cin) | 0; this._lfOp = LF_ADD32; this._lfCin = cin;
        } else if (sub === 3) {
          if (this._lfOp !== LF_NONE) this._syncCarryFromLazy();
          const bin = this.rflags & FLAG_CF;
          r = (a - b - bin) | 0; this._lfOp = LF_SUB32; this._lfCin = bin;
        } else if (sub === 1) { r = a | b; this._lfOp = LF_LOGIC32; }
        else if (sub === 4) { r = a & b; this._lfOp = LF_LOGIC32; }
        else { r = a ^ b; this._lfOp = LF_LOGIC32; }
        this._lfALo = a; this._lfBLo = b; this._lfResLo = r;
        if (sub !== 7) {
          mem.write32(this._ea[0], this._ea[1], r >>> 0);
          return mem.smcHit;
        }
        return 0;
      }
      case OP_ALU8_RI: {
        const sub = (packed >>> 24) & 7;
        const dst = packed & 15;
        const hasRex = ((packed >>> 23) & 1) !== 0;
        const a = this.getReg8(dst, hasRex);
        const b = immLo & 0xff;
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        const r = this._execAlu32(sub, a, b, 1);
        if (sub !== 7) this.setReg8(dst, r, hasRex);
        return 0;
      }
      case OP_ALU8_MI: {
        const sub = (packed >>> 24) & 7;
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        const a = mem.read8(this._ea[0], this._ea[1]);
        const b = immLo & 0xff;
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        const r = this._execAlu32(sub, a, b, 1);
        if (sub !== 7) {
          mem.write8(this._ea[0], this._ea[1], r);
          return mem.smcHit;
        }
        return 0;
      }
      case OP_PUSH_IMM: {
        const oldLo = gprLo[4];
        const newLo = (oldLo - 8) | 0;
        const newHi = (gprHi[4] - ((oldLo >>> 0) < 8 ? 1 : 0)) | 0;
        gprLo[4] = newLo; gprHi[4] = newHi;
        mem.write64(newLo, newHi, immLo, immLo < 0 ? -1 : 0);
        return mem.smcHit;
      }
      case OP_LODSB: {
        const sLo = gprLo[6], sHi = gprHi[6];
        gprLo[0] = (gprLo[0] & ~0xff) | mem.read8(sLo, sHi);
        const st = (this.rflags & FLAG_DF) ? -1 : 1;
        const nLo = (sLo + st) | 0;
        gprHi[6] = (sHi + (st < 0 ? -1 : 0) + ((nLo >>> 0) < (sLo >>> 0) ? 1 : 0)) | 0;
        gprLo[6] = nLo;
        return 0;
      }
      case OP_STOSB: {
        const dLo = gprLo[7], dHi = gprHi[7];
        mem.write8(dLo, dHi, gprLo[0] & 0xff);
        const st = (this.rflags & FLAG_DF) ? -1 : 1;
        const nLo = (dLo + st) | 0;
        gprHi[7] = (dHi + (st < 0 ? -1 : 0) + ((nLo >>> 0) < (dLo >>> 0) ? 1 : 0)) | 0;
        gprLo[7] = nLo;
        return mem.smcHit;
      }
      case OP_STOSD: {
        const dLo = gprLo[7], dHi = gprHi[7];
        mem.write32(dLo, dHi, gprLo[0] >>> 0);
        const st = (this.rflags & FLAG_DF) ? -4 : 4;
        const nLo = (dLo + st) | 0;
        gprHi[7] = (dHi + (st < 0 ? -1 : 0) + ((nLo >>> 0) < (dLo >>> 0) ? 1 : 0)) | 0;
        gprLo[7] = nLo;
        return mem.smcHit;
      }
      case OP_LODSD: {
        const sLo = gprLo[6], sHi = gprHi[6];
        gprLo[0] = mem.read32(sLo, sHi) | 0;
        gprHi[0] = 0;
        const st = (this.rflags & FLAG_DF) ? -4 : 4;
        const nLo = (sLo + st) | 0;
        gprHi[6] = (sHi + (st < 0 ? -1 : 0) + ((nLo >>> 0) < (sLo >>> 0) ? 1 : 0)) | 0;
        gprLo[6] = nLo;
        return 0;
      }
      case OP_POP_M64: {
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        const eaLo = this._ea[0], eaHi = this._ea[1];
        const spLo = gprLo[4], spHi = gprHi[4];
        mem.read64(spLo, spHi, this._tmp64);
        mem.write64(eaLo, eaHi, this._tmp64[0], this._tmp64[1]);
        const nLo = (spLo + 8) | 0;
        gprLo[4] = nLo;
        gprHi[4] = (spHi + ((nLo >>> 0) < (spLo >>> 0) ? 1 : 0)) | 0;
        return mem.smcHit;
      }
      case OP_CALL_M64: {
        this._calcEaCached(packed, disp, nextRipLo, curRipHi);
        mem.read64(this._ea[0], this._ea[1], this._tmp64);
        const tLo = this._tmp64[0], tHi = this._tmp64[1];
        const spLo = gprLo[4], spHi = gprHi[4];
        const nSpLo = (spLo - 8) | 0;
        const nSpHi = (spHi - ((spLo >>> 0) < 8 ? 1 : 0)) | 0;
        const retHi = (nextRipLo >>> 0) < (this._burstFaultRipLo >>> 0) ? ((curRipHi + 1) | 0) : curRipHi;
        mem.write64(nSpLo, nSpHi, nextRipLo, retHi);
        gprLo[4] = nSpLo; gprHi[4] = nSpHi;
        this.ripLo = tLo; this.ripHi = tHi;
        if (mem.smcHit) mem.smcHit = 0;
        return 2; // already updated RIP
      }
      case OP_CLD:
        this.rflags &= ~FLAG_DF;
        return 0;
      case OP_STD:
        this.rflags |= FLAG_DF;
        return 0;
      default:
        return 0;
    }
  }

  _saveLazy(op, aLo, aHi, bLo, bHi, rLo, rHi, cin) {
    this._lfOp = op; this._lfALo = aLo; this._lfAHi = aHi;
    this._lfBLo = bLo; this._lfBHi = bHi; this._lfResLo = rLo;
    this._lfResHi = rHi; this._lfCin = cin;
  }

  _coldRead64(eaLo, eaHi, opRipLo, curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin) {
    this._burstFaultRipLo = opRipLo;
    this._burstFaultRipHi = curRipHi;
    this._burstExecuted = executed;
    this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
    this.mem.virtualTimeNs = this._burstVTimeStartNs + executed * this._burstNsPerInstr;
    this.mem.read64(eaLo, eaHi, this._tmp64);
    return this._tmp64[0];
  }

  _coldWrite64(eaLo, eaHi, vLo, vHi, opRipLo, curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin) {
    this._burstFaultRipLo = opRipLo;
    this._burstFaultRipHi = curRipHi;
    this._burstExecuted = executed;
    this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
    this.mem.virtualTimeNs = this._burstVTimeStartNs + executed * this._burstNsPerInstr;
    this.mem.write64(eaLo, eaHi, vLo, vHi);
    const hit = this.mem.smcHit;
    if (hit) this.mem.smcHit = 0;
    return hit;
  }

  _coldRead32(eaLo, eaHi, opRipLo, curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin) {
    this._burstFaultRipLo = opRipLo;
    this._burstFaultRipHi = curRipHi;
    this._burstExecuted = executed;
    this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
    this.mem.virtualTimeNs = this._burstVTimeStartNs + executed * this._burstNsPerInstr;
    return this.mem.read32(eaLo, eaHi) | 0;
  }

  _coldWrite32(eaLo, eaHi, val, opRipLo, curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin) {
    this._burstFaultRipLo = opRipLo;
    this._burstFaultRipHi = curRipHi;
    this._burstExecuted = executed;
    this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
    this.mem.virtualTimeNs = this._burstVTimeStartNs + executed * this._burstNsPerInstr;
    this.mem.write32(eaLo, eaHi, val >>> 0);
    const hit = this.mem.smcHit;
    if (hit) this.mem.smcHit = 0;
    return hit;
  }

  _coldRead8(eaLo, eaHi, opRipLo, curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin) {
    this._burstFaultRipLo = opRipLo;
    this._burstFaultRipHi = curRipHi;
    this._burstExecuted = executed;
    this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
    this.mem.virtualTimeNs = this._burstVTimeStartNs + executed * this._burstNsPerInstr;
    return this.mem.read8(eaLo, eaHi);
  }

  _coldWrite8(eaLo, eaHi, val, opRipLo, curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin) {
    this._burstFaultRipLo = opRipLo;
    this._burstFaultRipHi = curRipHi;
    this._burstExecuted = executed;
    this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
    this.mem.virtualTimeNs = this._burstVTimeStartNs + executed * this._burstNsPerInstr;
    this.mem.write8(eaLo, eaHi, val);
    const hit = this.mem.smcHit;
    if (hit) this.mem.smcHit = 0;
    return hit;
  }

  // Batch a counted forward scan of equal bytes in plain RAM. Entry is just
  // after a taken CMP byteReg, imm / JE. Repeated trips end at that same JE,
  // with the same register value and lazy CMP flags. No external side effects.
  // The ordinary dispatcher handles the mismatch, the bound and page changes.
  _scanEqualBytes(load, tail, budget) {
    const c = this.decodeCache;
    const ops = c.ops, l = c.bStartBase[load], t = c.bStartBase[tail];
    if (c.bCount[load] !== 3 || ops[l] !== OP_MOVZX_R64_M8 ||
        ops[l + 8] !== OP_INC_R64 || ops[l + 16] !== OP_CMP64_RI_JCC ||
        ((ops[l + 1] >>> 18) & 31) !== (EA_BASE_DISP << 2) || ops[l + 2] !== 0 ||
        c.bCount[tail] !== 3 || ops[t] !== OP_INC_R64 ||
        ops[t + 8] !== OP_INC_R64 || ops[t + 16] !== OP_JMP_REL) return 0;

    // Require a complete validated chain across all three blocks. Stale
    // links after an alias write, TLB invalidation or eviction cannot qualify.
    const head = c.bTakenSlot[tail];
    if (head < 0 || !c.bValid[head] || !c.bValid[load] || !c.bValid[tail] ||
        c.bTakenGen[tail] !== c.chainGen || c.bSlotVer[head] !== c.bTakenVer[tail] ||
        c.bFallSlot[head] !== load || c.bFallGen[head] !== c.chainGen || c.bSlotVer[load] !== c.bFallVer[head] ||
        c.bTakenSlot[load] !== tail || c.bTakenGen[load] !== c.chainGen || c.bSlotVer[tail] !== c.bTakenVer[load]) return 0;
    const h = c.bStartBase[head];
    if (c.bCount[head] !== 1 || ops[h] !== OP_CMP64_RR_JCC || ((ops[h + 1] >>> 24) & 15) !== 13) return 0;
    const byte = ops[l + 1] & 15, ptr = (ops[l + 1] >>> 8) & 15;
    const other = ops[t + 1] & 15, counter = ops[t + 9] & 15, limit = (ops[h + 1] >>> 4) & 15;
    if ((ops[h + 1] & 15) !== counter || (ops[l + 9] & 15) !== ptr || (ops[l + 17] & 15) !== byte ||
        byte === ptr || byte === other || byte === counter || byte === limit || ptr === other ||
        ptr === counter || ptr === limit || other === counter || other === limit || counter === limit) return 0;
    const lo = this.gprLo, hi = this.gprHi;
    if (hi[counter] !== 0 || hi[limit] !== 0) return 0;
    const a = lo[ptr], b = hi[ptr], page = a >>> 12;
    const idx = (Math.imul(b, 31) ^ page) & 4095;
    const mem = this.mem;
    if (mem.tlbTagLo[idx] !== page || mem.tlbTagHi[idx] !== b || !(mem.tlbFlags[idx] & 4)) return 0;
    const max = Math.min(Math.floor(budget / 9), (lo[limit] >>> 0) - (lo[counter] >>> 0) - 1,
                         4096 - (a & 4095), 0xffffffff - (lo[other] >>> 0), 0xffffffff - (a >>> 0));
    if (max <= 0) return 0;
    const off = (mem.tlbPhysLo[idx] | (a & 4095)) >>> 0;
    let n = 0;
    while (n < max && mem.ram[off + n] === lo[byte]) n++;
    lo[counter] += n;
    lo[other] += n;
    lo[ptr] += n;
    return n * 9;
  }

  // Complement to _scanEqualBytes: batch a counted forward copy of non-sentinel bytes in plain RAM.
  // Entry is on fallthrough (!taken) of CMP byteReg, imm / JE inside:
  //   loadSlot:   MOVZX rByte, [rSrc]; INC rSrc; CMP rByte, imm; JE skipSlot
  //   copySlot:   MOV [rDst], rByte8; INC rDst; JMP incCntSlot
  //   incCntSlot: INC rCnt; JMP headSlot
  //   headSlot:   CMP rCnt, rLim; JGE exit (fallthrough -> loadSlot)
  // Every batched iteration advances copySlot -> incCntSlot -> headSlot -> loadSlot (11 instr)
  // and stops before a sentinel, page boundary, counter limit, or code-page hazard.
  _copyNonSentinelBytes(load, copy, budget) {
    const c = this.decodeCache;
    const ops = c.ops, l = c.bStartBase[load], cp = c.bStartBase[copy];
    if (c.bCount[load] !== 3 || ops[l] !== OP_MOVZX_R64_M8 ||
        ops[l + 8] !== OP_INC_R64 || ops[l + 16] !== OP_CMP64_RI_JCC ||
        ((ops[l + 1] >>> 18) & 31) !== (EA_BASE_DISP << 2) || ops[l + 2] !== 0 ||
        c.bCount[copy] !== 3 || ops[cp] !== OP_MOV_M8_R8 ||
        ((ops[cp + 1] >>> 18) & 31) !== (EA_BASE_DISP << 2) || ops[cp + 2] !== 0 ||
        ops[cp + 8] !== OP_INC_R64 || ops[cp + 16] !== OP_JMP_REL) return 0;

    const gen = c.chainGen;
    const incSlot = c.bTakenSlot[copy];
    if (incSlot < 0 || !c.bValid[load] || !c.bValid[copy] || !c.bValid[incSlot] ||
        c.bFallSlot[load] !== copy || c.bFallGen[load] !== gen || c.bSlotVer[copy] !== c.bFallVer[load] ||
        c.bTakenGen[copy] !== gen || c.bSlotVer[incSlot] !== c.bTakenVer[copy]) return 0;

    const ib = c.bStartBase[incSlot];
    if (c.bCount[incSlot] !== 2 || ops[ib] !== OP_INC_R64 || ops[ib + 8] !== OP_JMP_REL) return 0;
    const head = c.bTakenSlot[incSlot];
    if (head < 0 || !c.bValid[head] ||
        c.bTakenGen[incSlot] !== gen || c.bSlotVer[head] !== c.bTakenVer[incSlot] ||
        c.bFallSlot[head] !== load || c.bFallGen[head] !== gen || c.bSlotVer[load] !== c.bFallVer[head]) return 0;

    const h = c.bStartBase[head];
    if (c.bCount[head] !== 1 || ops[h] !== OP_CMP64_RR_JCC || ((ops[h + 1] >>> 24) & 15) !== 13) return 0;

    const byteReg = ops[l + 1] & 15;
    const srcReg = (ops[l + 1] >>> 8) & 15;
    const dstReg = (ops[cp + 1] >>> 8) & 15;
    const cntReg = ops[ib + 1] & 15;
    const limReg = (ops[h + 1] >>> 4) & 15;
    // Reject AH/CH/DH/BH encoding (hasRex === 0 && src in 4..7)
    if (((ops[cp + 1] >>> 23) & 1) === 0 && byteReg >= 4 && byteReg <= 7) return 0;
    if ((ops[cp + 1] & 15) !== byteReg || (ops[l + 9] & 15) !== srcReg ||
        (ops[l + 17] & 15) !== byteReg || (ops[cp + 9] & 15) !== dstReg ||
        (ops[h + 1] & 15) !== cntReg) return 0;
    if (byteReg === srcReg || byteReg === dstReg || byteReg === cntReg || byteReg === limReg ||
        srcReg === dstReg || srcReg === cntReg || srcReg === limReg ||
        dstReg === cntReg || dstReg === limReg || cntReg === limReg) return 0;

    const sentinel = ops[l + 19];
    if (sentinel < 0 || sentinel > 255) return 0;

    const lo = this.gprLo, hi = this.gprHi;
    if (hi[cntReg] !== 0 || hi[limReg] !== 0 || lo[cntReg] < 0 || lo[limReg] <= 0) return 0;
    const remIter = lo[limReg] - lo[cntReg] - 1;
    if (remIter <= 0) return 0;

    const sLo = lo[srcReg], sHi = hi[srcReg], sPage = sLo >>> 12;
    const dLo = lo[dstReg], dHi = hi[dstReg], dPage = dLo >>> 12;
    const mem = this.mem;
    const sIdx = (Math.imul(sHi, 31) ^ sPage) & 4095;
    const dIdx = (Math.imul(dHi, 31) ^ dPage) & 4095;
    if (mem.tlbTagLo[sIdx] !== sPage || mem.tlbTagHi[sIdx] !== sHi || !(mem.tlbFlags[sIdx] & 4)) return 0;
    if (mem.tlbTagLo[dIdx] !== dPage || mem.tlbTagHi[dIdx] !== dHi || !(mem.tlbFlags[dIdx] & 4)) return 0;

    const dPhysPage = mem.tlbPhysLo[dIdx] >>> 12;
    if (mem.codePages[dPhysPage] !== 0) return 0;

    const max = Math.min(
      Math.floor(budget / 11),
      remIter,
      4096 - (sLo & 4095),
      4096 - (dLo & 4095),
      0xffffffff - (sLo >>> 0),
      0xffffffff - (dLo >>> 0),
    );
    if (max <= 0) return 0;

    const ram = mem.ram;
    const sOff = (mem.tlbPhysLo[sIdx] | (sLo & 4095)) >>> 0;
    const dOff = (mem.tlbPhysLo[dIdx] | (dLo & 4095)) >>> 0;
    // Bail out to scalar execution if source and destination byte ranges overlap
    if (sOff < dOff + max && dOff < sOff + max) return 0;
    let curB = lo[byteReg] & 0xff;
    let n = 0;
    while (n < max) {
      const nextB = ram[sOff + n];
      if (nextB === sentinel) break;
      ram[dOff + n] = curB;
      curB = nextB;
      n++;
    }
    if (n === 0) return 0;

    lo[byteReg] = curB;
    hi[byteReg] = 0;
    lo[srcReg] = (sLo + n) | 0;
    lo[dstReg] = (dLo + n) | 0;
    lo[cntReg] = (lo[cntReg] + n) | 0;
    return n * 11;
  }

  // Batch a counted forward skip of equal 64-bit qwords in plain RAM.
  // Entry is just after a taken CMP RAX, reg2 / JE in a LODSQ + MOV + CMP/JE loop.
  // Repeated trips end at that same JE entry with exact RAX/reg2 and equal CMP flags.
  _skipEqualQwords(cmpSlot, tailSlot, budget) {
    if ((this.rflags & FLAG_DF) !== 0) return 0;
    const mem = this.mem;
    const ram32 = mem.ram32;
    if (!ram32) return 0;
    const c = this.decodeCache;
    const ops = c.ops, cb = c.bStartBase[cmpSlot], tb = c.bStartBase[tailSlot];
    if (c.bCount[cmpSlot] !== 3 || ops[cb] !== OP_LODSQ ||
        ops[cb + 8] !== OP_MOV_R64_M64 || ((ops[cb + 9] >>> 18) & 31) !== (EA_BASE_DISP << 2) || ops[cb + 10] !== 0 ||
        ops[cb + 16] !== OP_CMP64_RR_JCC ||
        c.bCount[tailSlot] !== 7 || ops[tb] !== OP_ALU64_RI || ((ops[tb + 1] >>> 24) & 7) !== 0 || ops[tb + 3] !== 8 ||
        ops[tb + 8] !== OP_INC_R64 || ops[tb + 16] !== OP_INC_R64 || ops[tb + 24] !== OP_INC_R64 ||
        ops[tb + 32] !== OP_INC_R64 || ops[tb + 40] !== OP_DEC_R64 ||
        ops[tb + 48] !== OP_JCC_REL || ((ops[tb + 49] >>> 24) & 15) !== 5) return 0;

    if (!c.bValid[cmpSlot] || !c.bValid[tailSlot] ||
        c.bTakenSlot[cmpSlot] !== tailSlot || c.bTakenGen[cmpSlot] !== c.chainGen || c.bSlotVer[tailSlot] !== c.bTakenVer[cmpSlot] ||
        c.bTakenSlot[tailSlot] !== cmpSlot || c.bTakenGen[tailSlot] !== c.chainGen || c.bSlotVer[cmpSlot] !== c.bTakenVer[tailSlot]) return 0;

    const reg2 = ops[cb + 9] & 15, ptr2 = (ops[cb + 9] >>> 8) & 15;
    const cDst = ops[cb + 17] & 15, cSrc = (ops[cb + 17] >>> 4) & 15;
    if (!((cDst === 0 && cSrc === reg2) || (cDst === reg2 && cSrc === 0))) return 0;
    if ((ops[tb + 1] & 15) !== ptr2) return 0;
    const rA = ops[tb + 9] & 15, rB = ops[tb + 17] & 15, rC = ops[tb + 25] & 15, rD = ops[tb + 33] & 15;
    const cnt = ops[tb + 41] & 15;
    // Require all 9 registers {RAX(0), RSI(6), reg2, ptr2, rA, rB, rC, rD, cnt} to be mutually distinct.
    let mask = (1 << 0) | (1 << 6);
    const regs = [reg2, ptr2, rA, rB, rC, rD, cnt];
    for (let i = 0; i < 7; i++) {
      const bit = 1 << regs[i];
      if (mask & bit) return 0;
      mask |= bit;
    }

    const lo = this.gprLo, hi = this.gprHi;
    if (hi[cnt] !== 0 || (lo[cnt] >>> 0) <= 1) return 0;
    const sLo = lo[6], sHi = hi[6];
    const p2Lo = lo[ptr2], p2Hi = hi[ptr2];
    if ((sLo & 3) !== 0 || (p2Lo & 3) !== 0 || (p2Lo >>> 0) > 0xfffffff7) return 0;
    const p2NextLo = (p2Lo + 8) | 0;
    const sPage = sLo >>> 12, pPage = p2NextLo >>> 12;
    const sIdx = (Math.imul(sHi, 31) ^ sPage) & 4095;
    const pIdx = (Math.imul(p2Hi, 31) ^ pPage) & 4095;
    if (mem.tlbTagLo[sIdx] !== sPage || mem.tlbTagHi[sIdx] !== sHi || !(mem.tlbFlags[sIdx] & 4)) return 0;
    if (mem.tlbTagLo[pIdx] !== pPage || mem.tlbTagHi[pIdx] !== p2Hi || !(mem.tlbFlags[pIdx] & 4)) return 0;

    const max = Math.min(
      Math.floor(budget / 11),
      (lo[cnt] >>> 0) - 1,
      (4096 - (sLo & 4095)) >>> 3,
      (4096 - (p2NextLo & 4095)) >>> 3,
      (0xffffffff - (sLo >>> 0)) >>> 3,
      (0xffffffff - (p2NextLo >>> 0)) >>> 3,
      0xffffffff - (lo[rA] >>> 0),
      0xffffffff - (lo[rB] >>> 0),
      0xffffffff - (lo[rC] >>> 0),
      0xffffffff - (lo[rD] >>> 0),
    );
    if (max <= 0) return 0;

    let sI32 = ((mem.tlbPhysLo[sIdx] | (sLo & 4095)) >>> 2);
    let pI32 = ((mem.tlbPhysLo[pIdx] | (p2NextLo & 4095)) >>> 2);
    let n = 0, lastLo = 0, lastHi = 0;
    while (n < max) {
      const v0 = ram32[sI32], v1 = ram32[sI32 + 1];
      if (v0 !== ram32[pI32] || v1 !== ram32[pI32 + 1]) break;
      lastLo = v0; lastHi = v1;
      sI32 += 2; pI32 += 2;
      n++;
    }
    if (n === 0) return 0;
    const bytes = n * 8;
    lo[0] = lastLo; hi[0] = lastHi;
    lo[reg2] = lastLo; hi[reg2] = lastHi;
    lo[6] += bytes;
    lo[ptr2] += bytes;
    lo[rA] += n; lo[rB] += n; lo[rC] += n; lo[rD] += n;
    lo[cnt] -= n;
    return n * 11;
  }

  // Batch a counted forward skip of equal 64-bit qwords via LODSQ + CMP [ptr1], RAX + JE
  // -> ADD ptr1, 8 + ADD ptr2, 8 + DEC cnt + JNE (7 instr/iter).
  _skipEqualQwordsMem(cmpSlot, tailSlot, budget) {
    if ((this.rflags & FLAG_DF) !== 0) return 0;
    const mem = this.mem;
    const ram32 = mem.ram32;
    if (!ram32) return 0;
    const c = this.decodeCache;
    const ops = c.ops, cb = c.bStartBase[cmpSlot], tb = c.bStartBase[tailSlot];
    if (c.bCount[cmpSlot] !== 3 || ops[cb] !== OP_LODSQ ||
        ops[cb + 8] !== OP_ALU64_MR || ((ops[cb + 9] >>> 24) & 7) !== 7 ||
        ((ops[cb + 9] >>> 18) & 31) !== (EA_BASE_DISP << 2) || ops[cb + 10] !== 0 ||
        (ops[cb + 9] & 15) !== 0 || ops[cb + 16] !== OP_JCC_REL ||
        c.bCount[tailSlot] !== 4 ||
        ops[tb] !== OP_ALU64_RI || ((ops[tb + 1] >>> 24) & 7) !== 0 || ops[tb + 3] !== 8 ||
        ops[tb + 8] !== OP_ALU64_RI || ((ops[tb + 9] >>> 24) & 7) !== 0 || ops[tb + 11] !== 8 ||
        ops[tb + 16] !== OP_DEC_R64 ||
        ops[tb + 24] !== OP_JCC_REL || ((ops[tb + 25] >>> 24) & 15) !== 5) return 0;

    if (!c.bValid[cmpSlot] || !c.bValid[tailSlot] ||
        c.bTakenSlot[cmpSlot] !== tailSlot || c.bTakenGen[cmpSlot] !== c.chainGen || c.bSlotVer[tailSlot] !== c.bTakenVer[cmpSlot] ||
        c.bTakenSlot[tailSlot] !== cmpSlot || c.bTakenGen[tailSlot] !== c.chainGen || c.bSlotVer[cmpSlot] !== c.bTakenVer[tailSlot]) return 0;

    const ptr1 = (ops[cb + 9] >>> 8) & 15;
    const a1 = ops[tb + 1] & 15, a2 = ops[tb + 9] & 15;
    let ptr2;
    if (a1 === ptr1) ptr2 = a2;
    else if (a2 === ptr1) ptr2 = a1;
    else return 0;
    const cnt = ops[tb + 17] & 15;
    // All 5 registers {RAX(0), RSI(6), ptr1, ptr2, cnt} must be mutually distinct.
    if (ptr1 === 0 || ptr1 === 6 || ptr2 === 0 || ptr2 === 6 || cnt === 0 || cnt === 6 ||
        ptr1 === ptr2 || ptr1 === cnt || ptr2 === cnt) return 0;

    const lo = this.gprLo, hi = this.gprHi;
    if (hi[cnt] !== 0 || (lo[cnt] >>> 0) <= 1) return 0;
    const sLo = lo[6], sHi = hi[6];
    const p1Lo = lo[ptr1], p1Hi = hi[ptr1];
    if ((sLo & 3) !== 0 || (p1Lo & 3) !== 0 || (p1Lo >>> 0) > 0xfffffff7) return 0;
    const p1NextLo = (p1Lo + 8) | 0;
    const sPage = sLo >>> 12, pPage = p1NextLo >>> 12;
    const sIdx = (Math.imul(sHi, 31) ^ sPage) & 4095;
    const pIdx = (Math.imul(p1Hi, 31) ^ pPage) & 4095;
    if (mem.tlbTagLo[sIdx] !== sPage || mem.tlbTagHi[sIdx] !== sHi || !(mem.tlbFlags[sIdx] & 4)) return 0;
    if (mem.tlbTagLo[pIdx] !== pPage || mem.tlbTagHi[pIdx] !== p1Hi || !(mem.tlbFlags[pIdx] & 4)) return 0;

    const max = Math.min(
      Math.floor(budget / 7),
      (lo[cnt] >>> 0) - 1,
      (4096 - (sLo & 4095)) >>> 3,
      (4096 - (p1NextLo & 4095)) >>> 3,
      (0xffffffff - (sLo >>> 0)) >>> 3,
      (0xffffffff - (p1NextLo >>> 0)) >>> 3,
      (0xffffffff - (lo[ptr2] >>> 0)) >>> 3,
    );
    if (max <= 0) return 0;

    let sI32 = ((mem.tlbPhysLo[sIdx] | (sLo & 4095)) >>> 2);
    let pI32 = ((mem.tlbPhysLo[pIdx] | (p1NextLo & 4095)) >>> 2);
    let n = 0, lastLo = 0, lastHi = 0;
    while (n < max) {
      const v0 = ram32[sI32], v1 = ram32[sI32 + 1];
      if (v0 !== ram32[pI32] || v1 !== ram32[pI32 + 1]) break;
      lastLo = v0; lastHi = v1;
      sI32 += 2; pI32 += 2;
      n++;
    }
    if (n === 0) return 0;
    const bytes = n * 8;
    lo[0] = lastLo; hi[0] = lastHi;
    lo[6] += bytes;
    lo[ptr1] += bytes;
    lo[ptr2] += bytes;
    lo[cnt] -= n;
    return n * 7;
  }


  _linkTaken(curSlot, tLo, tHi, curGen) {
    const cache = this.decodeCache;
    const curVer = cache.bSlotVer[curSlot];
    let tSlot = cache.lookup(tLo, tHi, this.mem);
    if (tSlot < 0) tSlot = cache.decodeBlock(tLo, tHi, this.mem);
    if (
      tSlot >= 0 &&
      cache.chainGen === curGen &&
      cache.bValid[curSlot] !== 0 &&
      cache.bSlotVer[curSlot] === curVer &&
      cache.bValid[tSlot] !== 0
    ) {
      cache.bTakenSlot[curSlot] = tSlot;
      cache.bTakenVer[curSlot] = cache.bSlotVer[tSlot];
      cache.bTakenGen[curSlot] = curGen;
    }
    return tSlot;
  }

  _linkFall(curSlot, fLo, fHi, curGen) {
    const cache = this.decodeCache;
    const curVer = cache.bSlotVer[curSlot];
    let fSlot = cache.lookup(fLo, fHi, this.mem);
    if (fSlot < 0) fSlot = cache.decodeBlock(fLo, fHi, this.mem);
    if (
      fSlot >= 0 &&
      cache.chainGen === curGen &&
      cache.bValid[curSlot] !== 0 &&
      cache.bSlotVer[curSlot] === curVer &&
      cache.bValid[fSlot] !== 0
    ) {
      cache.bFallSlot[curSlot] = fSlot;
      cache.bFallVer[curSlot] = cache.bSlotVer[fSlot];
      cache.bFallGen[curSlot] = curGen;
    }
    return fSlot;
  }

  _evalCondCold(cc, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin) {
    this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
    return this._evalCondLazy(cc);
  }

  _syncCfFromLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfCin) {
    let cf = 0;
    if (lfOp === LF_ADD64) {
      const tLo = (lfALo + lfBLo) | 0;
      const sLo = (tLo + lfCin) | 0;
      const cLo = ((tLo >>> 0) < (lfALo >>> 0) || (lfCin !== 0 && sLo === 0)) ? 1 : 0;
      const tHi = (lfAHi + lfBHi) | 0;
      const sHi = (tHi + cLo) | 0;
      cf = ((tHi >>> 0) < (lfAHi >>> 0) || (cLo !== 0 && sHi === 0)) ? FLAG_CF : 0;
    } else if (lfOp === LF_SUB64) {
      const b0 = ((lfALo >>> 0) < (lfBLo >>> 0) || (lfCin !== 0 && lfALo === lfBLo)) ? 1 : 0;
      cf = ((lfAHi >>> 0) < (lfBHi >>> 0) || (b0 !== 0 && lfAHi === lfBHi)) ? FLAG_CF : 0;
    } else if (lfOp === LF_ADD32) {
      const tLo = (lfALo + lfBLo) | 0;
      const sLo = (tLo + lfCin) | 0;
      cf = ((tLo >>> 0) < (lfALo >>> 0) || (lfCin !== 0 && sLo === 0)) ? FLAG_CF : 0;
    } else if (lfOp === LF_SUB32) {
      cf = ((lfALo >>> 0) < (lfBLo >>> 0) || (lfCin !== 0 && lfALo === lfBLo)) ? FLAG_CF : 0;
    }
    this.rflags = (this.rflags & ~FLAG_CF) | cf;
    return cf;
  }

  /**
   * Prototype 1: Batched WebAssembly decoded-block interpreter driver.
   * Executes bursts inside Wasm and handles misses/slow ops/interrupts cleanly in JS.
   */
  _runBurstWasmInterp(maxSteps, vTimeStartNs, nsPerInstr) {
    if (!this.wasmInterp) {
      this.wasmInterp = createWasmInterpreter(this.mem);
    }
    const bridge = this.wasmBridge;
    const interp = this.wasmInterp;
    const cache = this.decodeCache;
    const mem = this.mem;
    const pic = this.pic;
    let executed = 0;

    while (executed < maxSteps) {
      if (this.halted) {
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        if (!this.checkPendingInterrupt()) break;
      } else if (this.interruptShadow || (this.rflags & FLAG_TF)) {
        this.virtualTimeNs = vTimeStartNs + executed * nsPerInstr;
        mem.virtualTimeNs = this.virtualTimeNs;
        if (this.step()) { executed++; this.instructionsExecuted--; }
        this._burstExecuted = executed;
        if (this.rflags & FLAG_TF) break;
        continue;
      } else if ((this.rflags & FLAG_IF) && pic.irqPending) {
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        this.checkPendingInterrupt();
      }

      let slot = cache.lookup(this.ripLo, this.ripHi, mem);
      if (slot < 0) {
        slot = cache.decodeBlock(this.ripLo, this.ripHi, mem);
        if (slot < 0) {
          this.virtualTimeNs = vTimeStartNs + executed * nsPerInstr;
          mem.virtualTimeNs = this.virtualTimeNs;
          if (this.step()) { executed++; this.instructionsExecuted--; }
          this._burstExecuted = executed;
          continue;
        }
      }

      const rem = maxSteps - executed;
      bridge.pushFromCpu(this, vTimeStartNs + executed * nsPerInstr, nsPerInstr);
      this.wasmStats.interpCalls++;
      interp.run(slot, rem);
      const res = bridge.pullToCpu(this);
      executed += res.executed;
      this.wasmStats.interpInstr += res.executed;
      this._burstExecuted = executed;

      if (res.exitReason === EXIT_BUDGET || executed >= maxSteps) {
        break;
      }
      if (res.exitReason === EXIT_RIP) {
        this.wasmStats.missExits++;
        continue;
      }
      if (res.exitReason === EXIT_SLOW_OP) {
        this.wasmStats.slowExits++;
        // Execute the single unexecuted slow/faulting/MMIO/SMC/x87 instruction in JS!
        this.virtualTimeNs = vTimeStartNs + executed * nsPerInstr;
        mem.virtualTimeNs = this.virtualTimeNs;
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        this._burstFaultRipLo = this.ripLo;
        this._burstFaultRipHi = this.ripHi;
        this._curRipLo = this.ripLo;
        this._curRipHi = this.ripHi;
        this._fLo = this.ripLo;
        this._fHi = this.ripHi;
        this.traceLo[this.traceIdx] = this.ripLo;
        this.traceHi[this.traceIdx] = this.ripHi;
        this.traceIdx = (this.traceIdx + 1) & (TRACE_SIZE - 1);
        this._execOne();
        executed++;
        this._burstExecuted = executed;
        if (this.mem.smcHit) this.mem.smcHit = 0;
        if (this.halted || this.interruptShadow || (this.rflags & FLAG_TF)) continue;
      }
    }

    this.instructionsExecuted += executed;
    this.virtualTimeNs = vTimeStartNs + executed * nsPerInstr;
    mem.virtualTimeNs = this.virtualTimeNs;
    return executed;
  }

  /**
   * Prototype 2: Runtime x86-64 hot-region Wasm compiler driver.
   * Executes hot CFG regions in compiled Wasm (registers in i64 locals, inline x87),
   * using the batched Wasm interpreter for cold blocks and budget tails, and JS for
   * rare/MMIO/SMC/faulting instructions.
   */
  _runBurstWasmJit(maxSteps, vTimeStartNs, nsPerInstr) {
    if (!this.wasmInterp) {
      this.wasmInterp = createWasmInterpreter(this.mem);
    }
    const bridge = this.wasmBridge;
    const interp = this.wasmInterp;
    const jit = this.wasmJit;
    const cache = this.decodeCache;
    const mem = this.mem;
    const pic = this.pic;
    let executed = 0;

    while (executed < maxSteps) {
      if (this.halted) {
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        if (!this.checkPendingInterrupt()) break;
      } else if (this.interruptShadow || (this.rflags & FLAG_TF)) {
        this.virtualTimeNs = vTimeStartNs + executed * nsPerInstr;
        mem.virtualTimeNs = this.virtualTimeNs;
        if (this.step()) { executed++; this.instructionsExecuted--; }
        this._burstExecuted = executed;
        if (this.rflags & FLAG_TF) break;
        continue;
      } else if ((this.rflags & FLAG_IF) && pic.irqPending) {
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        this.checkPendingInterrupt();
      }

      const rem = maxSteps - executed;
      let res;
      // Fast path: check decoupled 32K Wasm JIT table directly by RIP (zero DecodeCache lookup!)
      let jSlot = rem >= 4 ? jit.lookupByRip(this.ripLo, this.ripHi) : -1;
      if (jSlot >= 0) {
        bridge.pushFromCpu(this, vTimeStartNs + executed * nsPerInstr, nsPerInstr);
        this.wasmStats.jitCalls++;
        jit.runChain(jSlot, rem);
        res = bridge.pullToCpu(this);
        executed += res.executed;
        this.wasmStats.jitInstr += res.executed;
        this._burstExecuted = executed;

        if (res.exitReason === EXIT_INDIRECT) {
          jit.recordIndirectTarget(res.exitSlot, this.ripLo, this.ripHi);
          continue;
        }
        if (res.exitReason === EXIT_BUDGET) {
          if (executed >= maxSteps) break;
          // Budget tail (< blockInstrs left): finish exact tail in Wasm interpreter!
          const tailRem = maxSteps - executed;
          let tailSlot = cache.lookup(this.ripLo, this.ripHi, mem);
          if (tailSlot < 0) tailSlot = cache.decodeBlock(this.ripLo, this.ripHi, mem);
          if (tailSlot >= 0) {
            bridge.pushFromCpu(this, vTimeStartNs + executed * nsPerInstr, nsPerInstr);
            this.wasmStats.interpCalls++;
            interp.run(tailSlot, tailRem);
            res = bridge.pullToCpu(this);
            executed += res.executed;
            this.wasmStats.interpInstr += res.executed;
            this._burstExecuted = executed;
            if (res.exitReason === EXIT_BUDGET || executed >= maxSteps) break;
            if (res.exitReason === EXIT_RIP) continue;
          } else {
            continue;
          }
        } else if (res.exitReason === EXIT_RIP) {
          this.wasmStats.missExits++;
          continue;
        }
      } else {
        // Cold / uncompiled RIP: look up or decode in DecodeCache, then compile or run interp slice
        let slot = cache.lookup(this.ripLo, this.ripHi, mem);
        if (slot < 0) {
          slot = cache.decodeBlock(this.ripLo, this.ripHi, mem);
          if (slot < 0) {
            this.virtualTimeNs = vTimeStartNs + executed * nsPerInstr;
            mem.virtualTimeNs = this.virtualTimeNs;
            if (this.step()) { executed++; this.instructionsExecuted--; }
            this._burstExecuted = executed;
            continue;
          }
        }
        if (rem >= 4) {
          const compiledJSlot = jit.maybeCompile(slot);
          if (compiledJSlot >= 0) {
            bridge.pushFromCpu(this, vTimeStartNs + executed * nsPerInstr, nsPerInstr);
            this.wasmStats.jitCalls++;
            jit.runChain(compiledJSlot, rem);
            res = bridge.pullToCpu(this);
            executed += res.executed;
            this.wasmStats.jitInstr += res.executed;
            this._burstExecuted = executed;
            if (res.exitReason === EXIT_INDIRECT) {
              jit.recordIndirectTarget(res.exitSlot, this.ripLo, this.ripHi);
              continue;
            }
            if (res.exitReason === EXIT_BUDGET) {
              if (executed >= maxSteps) break;
              const tailRem = maxSteps - executed;
              let tailSlot = cache.lookup(this.ripLo, this.ripHi, mem);
              if (tailSlot < 0) tailSlot = cache.decodeBlock(this.ripLo, this.ripHi, mem);
              if (tailSlot >= 0) {
                bridge.pushFromCpu(this, vTimeStartNs + executed * nsPerInstr, nsPerInstr);
                this.wasmStats.interpCalls++;
                interp.run(tailSlot, tailRem);
                res = bridge.pullToCpu(this);
                executed += res.executed;
                this.wasmStats.interpInstr += res.executed;
                this._burstExecuted = executed;
                if (res.exitReason === EXIT_BUDGET || executed >= maxSteps) break;
                if (res.exitReason === EXIT_RIP) continue;
              } else {
                continue;
              }
            } else if (res.exitReason === EXIT_RIP) {
              this.wasmStats.missExits++;
              continue;
            }
          }
        }
        if (!res) {
          // Re-validate slot in case compileRegion flushed DecodeCache mid-trace
          if (!cache.bValid[slot] || cache.bRipLo[slot] !== this.ripLo || cache.bRipHi[slot] !== this.ripHi) {
            continue;
          }
          const slice = Math.min(rem, 128);
          bridge.pushFromCpu(this, vTimeStartNs + executed * nsPerInstr, nsPerInstr);
          this.wasmStats.interpCalls++;
          interp.run(slot, slice);
          res = bridge.pullToCpu(this);
          executed += res.executed;
          this.wasmStats.interpInstr += res.executed;
          this._burstExecuted = executed;
          if (res.executed >= 48) {
            const w = res.executed >>> 4;
            cache.bHotCount[slot] += w;
            if (res.exitSlot >= 0 && res.exitSlot !== slot && cache.bRegion[res.exitSlot] === -1) {
              cache.bHotCount[res.exitSlot] += w;
            }
          }
          if (res.exitReason === EXIT_BUDGET) {
            if (executed >= maxSteps || slice === rem) break;
            continue;
          }
          if (res.exitReason === EXIT_RIP) {
            this.wasmStats.missExits++;
            continue;
          }
        }
      }

      if (res.exitReason === EXIT_SLOW_OP) {
        this.wasmStats.slowExits++;
        this.virtualTimeNs = vTimeStartNs + executed * nsPerInstr;
        mem.virtualTimeNs = this.virtualTimeNs;
        if (this._lfOp !== LF_NONE) this._materializeFlags();
        this._burstFaultRipLo = this.ripLo;
        this._burstFaultRipHi = this.ripHi;
        this._curRipLo = this.ripLo;
        this._curRipHi = this.ripHi;
        this._fLo = this.ripLo;
        this._fHi = this.ripHi;
        this.traceLo[this.traceIdx] = this.ripLo;
        this.traceHi[this.traceIdx] = this.ripHi;
        this.traceIdx = (this.traceIdx + 1) & (TRACE_SIZE - 1);
        this._execOne();
        executed++;
        this._burstExecuted = executed;
        if (this.mem.smcHit) this.mem.smcHit = 0;
        if (this.halted || this.interruptShadow || (this.rflags & FLAG_TF)) continue;
      }
    }

    this.instructionsExecuted += executed;
    this.virtualTimeNs = vTimeStartNs + executed * nsPerInstr;
    mem.virtualTimeNs = this.virtualTimeNs;
    return executed;
  }

  /**
   * Lean, zero-try/catch, ZERO-closure hot basic-block execution engine with
   * direct in-loop block chaining, fused CMP/TEST+Jcc macro-ops, inline TLB
   * fast paths, and register-allocated lazy flags.
   */
  _runBurstFast(maxSteps, vTimeStartNs, nsPerInstr) {
    this._burstVTimeStartNs = vTimeStartNs;
    this._burstNsPerInstr = nsPerInstr;
    const gprLo = this.gprLo;
    const gprHi = this.gprHi;
    const mem = this.mem;
    const ram = mem.ram;
    const ram32 = mem.ram32;
    const tlbTagLo = mem.tlbTagLo;
    const tlbTagHi = mem.tlbTagHi;
    const tlbPhysLo = mem.tlbPhysLo;
    const tlbFlags = mem.tlbFlags;
    const codePages = mem.codePages;
    const pageEpoch = mem.pageEpoch;
    const pic = this.pic;
    const cache = this.decodeCache;
    const ops = cache.ops;
    const bValid = cache.bValid;
    const bRipLo = cache.bRipLo;
    const bRipHi = cache.bRipHi;
    const bPhysP1 = cache.bPhysP1;
    const bEpoch1 = cache.bEpoch1;
    const bPhysP2 = cache.bPhysP2;
    const bEpoch2 = cache.bEpoch2;
    const bMapEpoch = cache.bMapEpoch;
    const bStartBase = cache.bStartBase;
    const bEndBase = cache.bEndBase;
    const bEndRipLo = cache.bEndRipLo;
    const bEndRipHi = cache.bEndRipHi;
    const bSlotVer = cache.bSlotVer;
    const bTakenSlot = cache.bTakenSlot;
    const bTakenVer = cache.bTakenVer;
    const bTakenGen = cache.bTakenGen;
    const bFallSlot = cache.bFallSlot;
    const bFallVer = cache.bFallVer;
    const bFallGen = cache.bFallGen;
    const tmp64 = this._tmp64;
    const mulOut = this._mulOut;

    let lfOp = this._lfOp;
    let lfALo = this._lfALo;
    let lfAHi = this._lfAHi;
    let lfBLo = this._lfBLo;
    let lfBHi = this._lfBHi;
    let lfResLo = this._lfResLo;
    let lfResHi = this._lfResHi;
    let lfCin = this._lfCin;

    let executed = 0;
    let curSlot = -1;
    let curRipHi = this.ripHi;

    outer: while (executed < maxSteps) {
      if (curSlot < 0) {
        if (this.halted) {
          this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
          if (lfOp !== LF_NONE) { this._materializeFlags(); lfOp = LF_NONE; }
          if (!this.checkPendingInterrupt()) break;
          curRipHi = this.ripHi;
        } else if (this.interruptShadow || (this.rflags & FLAG_TF)) {
          this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
          this.virtualTimeNs = vTimeStartNs + executed * nsPerInstr;
          mem.virtualTimeNs = this.virtualTimeNs;
          if (this.step()) { executed++; this.instructionsExecuted--; }
          this._burstExecuted = executed;
          lfOp = this._lfOp; lfALo = this._lfALo; lfAHi = this._lfAHi; lfBLo = this._lfBLo; lfBHi = this._lfBHi; lfResLo = this._lfResLo; lfResHi = this._lfResHi; lfCin = this._lfCin;
          curRipHi = this.ripHi;
          if (this.rflags & FLAG_TF) break;
          continue;
        } else if ((this.rflags & FLAG_IF) && pic.irqPending) {
          this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
          if (lfOp !== LF_NONE) { this._materializeFlags(); lfOp = LF_NONE; }
          this.checkPendingInterrupt();
          curRipHi = this.ripHi;
        }

        const startRipLo = this.ripLo;
        curRipHi = this.ripHi;
        curSlot = cache.lookup(startRipLo, curRipHi, mem);
        if (curSlot < 0) {
          curSlot = cache.decodeBlock(startRipLo, curRipHi, mem);
          if (curSlot < 0) {
            this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
            this.virtualTimeNs = vTimeStartNs + executed * nsPerInstr;
            mem.virtualTimeNs = this.virtualTimeNs;
            if (this.step()) { executed++; this.instructionsExecuted--; }
            this._burstExecuted = executed;
            lfOp = this._lfOp; lfALo = this._lfALo; lfAHi = this._lfAHi; lfBLo = this._lfBLo; lfBHi = this._lfBHi; lfResLo = this._lfResLo; lfResHi = this._lfResHi; lfCin = this._lfCin;
            continue;
          }
        }
      }

      let base = bStartBase[curSlot];
      let endBase = bEndBase[curSlot];

      inner: while (base < endBase && executed < maxSteps) {
        const kind = ops[base];

        if (kind === OP_FALLBACK) {
          const opRipLo = ops[base + 6];
          this.ripLo = opRipLo;
          this.ripHi = curRipHi;
          this._burstFaultRipLo = opRipLo;
          this._burstFaultRipHi = curRipHi;
          this._burstExecuted = executed;
          this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
          if (lfOp !== LF_NONE) { this._materializeFlags(); lfOp = LF_NONE; }
          this.virtualTimeNs = vTimeStartNs + executed * nsPerInstr;
          mem.virtualTimeNs = this.virtualTimeNs;
          this._curRipLo = opRipLo;
          this._curRipHi = curRipHi;
          this._fLo = opRipLo;
          this._fHi = curRipHi;
          this.traceLo[this.traceIdx] = opRipLo;
          this.traceHi[this.traceIdx] = curRipHi;
          this.traceIdx = (this.traceIdx + 1) & (TRACE_SIZE - 1);
          this._execOne();
          executed++;
          this._burstExecuted = executed;
          lfOp = this._lfOp;
          curRipHi = this.ripHi;
          curSlot = -1;
          break;
        }

        const packed = ops[base + 1];

        switch (kind) {
          case OP_MOV_R64_R64: {
            const dst = packed & 15, src = (packed >>> 4) & 15;
            gprLo[dst] = gprLo[src]; gprHi[dst] = gprHi[src];
            break;
          }
          case OP_MOV_R64_IMM32: {
            const dst = packed & 15, imm = ops[base + 3];
            gprLo[dst] = imm; gprHi[dst] = imm < 0 ? -1 : 0;
            break;
          }
          case OP_MOV_R64_IMM64: {
            const dst = packed & 15;
            gprLo[dst] = ops[base + 3]; gprHi[dst] = ops[base + 4];
            break;
          }
          case OP_MOV_R32_IMM32: {
            const dst = packed & 15;
            gprLo[dst] = ops[base + 3]; gprHi[dst] = 0;
            break;
          }
          case OP_MOV_R8_IMM8: {
            const dst = packed & 15, v = ops[base + 3] & 0xff;
            if (((packed >>> 23) & 1) === 0 && dst >= 4 && dst <= 7) {
              const r = dst - 4;
              gprLo[r] = (gprLo[r] & ~0xff00) | (v << 8);
            } else {
              gprLo[dst] = (gprLo[dst] & ~0xff) | v;
            }
            break;
          }
          case OP_MOVZX_R64_R8: {
            const dst = packed & 15, src = (packed >>> 4) & 15;
            gprLo[dst] = (((packed >>> 23) & 1) === 0 && src >= 4 && src <= 7)
              ? ((gprLo[src - 4] >>> 8) & 0xff) : (gprLo[src] & 0xff);
            gprHi[dst] = 0;
            break;
          }
          case OP_MOVSXD_R64_R32: {
            const dst = packed & 15, v = gprLo[(packed >>> 4) & 15];
            gprLo[dst] = v; gprHi[dst] = v < 0 ? -1 : 0;
            break;
          }
          case OP_MOVSX_R64_R8: {
            const dst = packed & 15, src = (packed >>> 4) & 15;
            const raw = (((packed >>> 23) & 1) === 0 && src >= 4 && src <= 7)
              ? ((gprLo[src - 4] >>> 8) & 0xff) : (gprLo[src] & 0xff);
            const v = (raw << 24) >> 24;
            gprLo[dst] = v; gprHi[dst] = v < 0 ? -1 : 0;
            break;
          }
          case OP_MOVSX_R64_R16: {
            const dst = packed & 15, v = (gprLo[(packed >>> 4) & 15] << 16) >> 16;
            gprLo[dst] = v; gprHi[dst] = v < 0 ? -1 : 0;
            break;
          }
          case OP_NOT_R64: {
            const dst = packed & 15;
            gprLo[dst] = ~gprLo[dst]; gprHi[dst] = ~gprHi[dst];
            break;
          }
          case OP_LEA_R64: {
            const dst = packed & 15;
            if (((packed >>> 20) & 7) === EA_BASE_DISP) {
              const b = (packed >>> 8) & 15, disp = ops[base + 2];
              const aLo = gprLo[b], aHi = gprHi[b];
              const sLo = (aLo + disp) | 0;
              gprLo[dst] = sLo;
              gprHi[dst] = (aHi + (disp < 0 ? -1 : 0) + ((sLo >>> 0) < (aLo >>> 0) ? 1 : 0)) | 0;
            } else {
              this._calcEaCached(packed, ops[base + 2], (ops[base + 6] + ops[base + 5]) | 0, curRipHi);
              gprLo[dst] = this._ea[0]; gprHi[dst] = this._ea[1];
            }
            break;
          }

          case OP_MOV_R64_M64: {
            const dst = packed & 15, disp = ops[base + 2];
            let eaLo, eaHi;
            if (((packed >>> 18) & 31) === (EA_BASE_DISP << 2)) {
              const b = (packed >>> 8) & 15;
              const bLo = gprLo[b], bHi = gprHi[b];
              eaLo = (bLo + disp) | 0;
              eaHi = disp === 0 ? bHi : ((bHi + (disp < 0 ? -1 : 0) + ((eaLo >>> 0) < (bLo >>> 0) ? 1 : 0)) | 0);
            } else {
              this._calcEaCached(packed, disp, (ops[base + 6] + ops[base + 5]) | 0, curRipHi);
              eaLo = this._ea[0]; eaHi = this._ea[1];
            }
            const off = eaLo & 0xfff;
            if (off <= 4088 && (off & 3) === 0) {
              const vp = eaLo >>> 12;
              const tIdx = (Math.imul(eaHi, 31) ^ vp) & 4095;
              if (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === eaHi && (tlbFlags[tIdx] & 4)) {
                const i32 = (tlbPhysLo[tIdx] | off) >>> 2;
                gprLo[dst] = ram32[i32]; gprHi[dst] = ram32[i32 + 1];
                break;
              }
            }
            gprLo[dst] = this._coldRead64(eaLo, eaHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
            gprHi[dst] = tmp64[1];
            break;
          }

          case OP_MOV_M64_R64: {
            const src = packed & 15, disp = ops[base + 2];
            let eaLo, eaHi;
            if (((packed >>> 18) & 31) === (EA_BASE_DISP << 2)) {
              const b = (packed >>> 8) & 15;
              const bLo = gprLo[b], bHi = gprHi[b];
              eaLo = (bLo + disp) | 0;
              eaHi = disp === 0 ? bHi : ((bHi + (disp < 0 ? -1 : 0) + ((eaLo >>> 0) < (bLo >>> 0) ? 1 : 0)) | 0);
            } else {
              this._calcEaCached(packed, disp, (ops[base + 6] + ops[base + 5]) | 0, curRipHi);
              eaLo = this._ea[0]; eaHi = this._ea[1];
            }
            const off = eaLo & 0xfff;
            let smc = 0;
            if (off <= 4088 && (off & 3) === 0) {
              const vp = eaLo >>> 12;
              const tIdx = (Math.imul(eaHi, 31) ^ vp) & 4095;
              if (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === eaHi && (tlbFlags[tIdx] & 4)) {
                const physLo = tlbPhysLo[tIdx] | off;
                const i32 = physLo >>> 2;
                ram32[i32] = gprLo[src]; ram32[i32 + 1] = gprHi[src];
                if (codePages[physLo >>> 12]) { mem._notifyWrite(physLo); mem.smcHit = 0; smc = 1; }
              } else {
                smc = this._coldWrite64(eaLo, eaHi, gprLo[src], gprHi[src], ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
              }
            } else {
              smc = this._coldWrite64(eaLo, eaHi, gprLo[src], gprHi[src], ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
            }
            if (smc) {
              const nLo = (ops[base + 6] + ops[base + 5]) | 0;
              this.ripLo = nLo;
              this.ripHi = (nLo >>> 0) < (ops[base + 6] >>> 0) ? ((curRipHi + 1) | 0) : curRipHi;
              executed++; curSlot = -1; break inner;
            }
            break;
          }

          case OP_MOVZX_R64_M8:
          case OP_MOVSX_R64_M8: {
            const dst = packed & 15, disp = ops[base + 2];
            let eaLo, eaHi;
            if (((packed >>> 18) & 31) === (EA_BASE_DISP << 2)) {
              const b = (packed >>> 8) & 15;
              const bLo = gprLo[b], bHi = gprHi[b];
              eaLo = (bLo + disp) | 0;
              eaHi = disp === 0 ? bHi : ((bHi + (disp < 0 ? -1 : 0) + ((eaLo >>> 0) < (bLo >>> 0) ? 1 : 0)) | 0);
            } else {
              this._calcEaCached(packed, disp, (ops[base + 6] + ops[base + 5]) | 0, curRipHi);
              eaLo = this._ea[0]; eaHi = this._ea[1];
            }
            const vp = eaLo >>> 12;
            const tIdx = (Math.imul(eaHi, 31) ^ vp) & 4095;
            const bv = (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === eaHi && (tlbFlags[tIdx] & 4))
              ? ram[tlbPhysLo[tIdx] | (eaLo & 0xfff)]
              : this._coldRead8(eaLo, eaHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
            if (kind === OP_MOVSX_R64_M8) {
              const sv = (bv << 24) >> 24;
              gprLo[dst] = sv; gprHi[dst] = sv < 0 ? -1 : 0;
            } else {
              gprLo[dst] = bv; gprHi[dst] = 0;
            }
            break;
          }

          case OP_MOV_M8_R8:
          case OP_MOV_M8_IMM8: {
            let val;
            if (kind === OP_MOV_M8_IMM8) {
              val = ops[base + 3] & 0xff;
            } else {
              const src = packed & 15;
              val = (((packed >>> 23) & 1) === 0 && src >= 4 && src <= 7)
                ? ((gprLo[src - 4] >>> 8) & 0xff) : (gprLo[src] & 0xff);
            }
            const disp = ops[base + 2];
            let eaLo, eaHi;
            if (((packed >>> 18) & 31) === (EA_BASE_DISP << 2)) {
              const b = (packed >>> 8) & 15;
              const bLo = gprLo[b], bHi = gprHi[b];
              eaLo = (bLo + disp) | 0;
              eaHi = disp === 0 ? bHi : ((bHi + (disp < 0 ? -1 : 0) + ((eaLo >>> 0) < (bLo >>> 0) ? 1 : 0)) | 0);
            } else {
              this._calcEaCached(packed, disp, (ops[base + 6] + ops[base + 5]) | 0, curRipHi);
              eaLo = this._ea[0]; eaHi = this._ea[1];
            }
            const vp = eaLo >>> 12;
            const tIdx = (Math.imul(eaHi, 31) ^ vp) & 4095;
            let smc = 0;
            if (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === eaHi && (tlbFlags[tIdx] & 4)) {
              const physLo = tlbPhysLo[tIdx] | (eaLo & 0xfff);
              ram[physLo] = val;
              if (codePages[physLo >>> 12]) { mem._notifyWrite(physLo); mem.smcHit = 0; smc = 1; }
            } else {
              smc = this._coldWrite8(eaLo, eaHi, val, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
            }
            if (smc) {
              const nLo = (ops[base + 6] + ops[base + 5]) | 0;
              this.ripLo = nLo;
              this.ripHi = (nLo >>> 0) < (ops[base + 6] >>> 0) ? ((curRipHi + 1) | 0) : curRipHi;
              executed++; curSlot = -1; break inner;
            }
            break;
          }

          case OP_MOV_R32_M32:
          case OP_MOVSXD_R64_M32: {
            const dst = packed & 15, disp = ops[base + 2];
            let eaLo, eaHi;
            if (((packed >>> 18) & 31) === (EA_BASE_DISP << 2)) {
              const b = (packed >>> 8) & 15;
              const bLo = gprLo[b], bHi = gprHi[b];
              eaLo = (bLo + disp) | 0;
              eaHi = disp === 0 ? bHi : ((bHi + (disp < 0 ? -1 : 0) + ((eaLo >>> 0) < (bLo >>> 0) ? 1 : 0)) | 0);
            } else {
              this._calcEaCached(packed, disp, (ops[base + 6] + ops[base + 5]) | 0, curRipHi);
              eaLo = this._ea[0]; eaHi = this._ea[1];
            }
            const off = eaLo & 0xfff;
            let v;
            if (off <= 4092) {
              const vp = eaLo >>> 12;
              const tIdx = (Math.imul(eaHi, 31) ^ vp) & 4095;
              if (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === eaHi && (tlbFlags[tIdx] & 4)) {
                const physLo = tlbPhysLo[tIdx] | off;
                v = (off & 3) === 0
                  ? ram32[physLo >>> 2]
                  : ((ram[physLo] | (ram[physLo + 1] << 8) | (ram[physLo + 2] << 16) | (ram[physLo + 3] << 24)) | 0);
              } else {
                v = this._coldRead32(eaLo, eaHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
              }
            } else {
              v = this._coldRead32(eaLo, eaHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
            }
            gprLo[dst] = v;
            gprHi[dst] = (kind === OP_MOVSXD_R64_M32 && v < 0) ? -1 : 0;
            break;
          }

          case OP_MOV_M32_R32: {
            const src = packed & 15, disp = ops[base + 2];
            const val = gprLo[src];
            let eaLo, eaHi;
            if (((packed >>> 18) & 31) === (EA_BASE_DISP << 2)) {
              const b = (packed >>> 8) & 15;
              const bLo = gprLo[b], bHi = gprHi[b];
              eaLo = (bLo + disp) | 0;
              eaHi = disp === 0 ? bHi : ((bHi + (disp < 0 ? -1 : 0) + ((eaLo >>> 0) < (bLo >>> 0) ? 1 : 0)) | 0);
            } else {
              this._calcEaCached(packed, disp, (ops[base + 6] + ops[base + 5]) | 0, curRipHi);
              eaLo = this._ea[0]; eaHi = this._ea[1];
            }
            const off = eaLo & 0xfff;
            let smc = 0;
            if (off <= 4092) {
              const vp = eaLo >>> 12;
              const tIdx = (Math.imul(eaHi, 31) ^ vp) & 4095;
              if (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === eaHi && (tlbFlags[tIdx] & 4)) {
                const physLo = tlbPhysLo[tIdx] | off;
                if ((off & 3) === 0) {
                  ram32[physLo >>> 2] = val;
                } else {
                  ram[physLo] = val & 0xff;
                  ram[physLo + 1] = (val >>> 8) & 0xff;
                  ram[physLo + 2] = (val >>> 16) & 0xff;
                  ram[physLo + 3] = (val >>> 24) & 0xff;
                }
                if (codePages[physLo >>> 12]) { mem._notifyWrite(physLo); mem.smcHit = 0; smc = 1; }
              } else {
                smc = this._coldWrite32(eaLo, eaHi, val, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
              }
            } else {
              smc = this._coldWrite32(eaLo, eaHi, val, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
            }
            if (smc) {
              const nLo = (ops[base + 6] + ops[base + 5]) | 0;
              this.ripLo = nLo;
              this.ripHi = (nLo >>> 0) < (ops[base + 6] >>> 0) ? ((curRipHi + 1) | 0) : curRipHi;
              executed++; curSlot = -1; break inner;
            }
            break;
          }

          case OP_INC_R64: {
            const dst = packed & 15;
            const aLo = gprLo[dst], aHi = gprHi[dst];
            const rLo = (aLo + 1) | 0;
            const rHi = rLo === 0 ? ((aHi + 1) | 0) : aHi;
            gprLo[dst] = rLo; gprHi[dst] = rHi;
            if ((packed & 0x10000000) === 0 || executed + 3 > maxSteps) {
              if (lfOp !== LF_NONE && lfOp !== LF_INC64 && lfOp !== LF_DEC64) {
                this._syncCfFromLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfCin);
              }
              lfOp = LF_INC64; lfALo = aLo; lfAHi = aHi; lfResLo = rLo; lfResHi = rHi;
            }
            break;
          }

          case OP_DEC_R64: {
            const dst = packed & 15;
            const aLo = gprLo[dst], aHi = gprHi[dst];
            const rLo = (aLo - 1) | 0;
            const rHi = aLo === 0 ? ((aHi - 1) | 0) : aHi;
            gprLo[dst] = rLo; gprHi[dst] = rHi;
            if ((packed & 0x10000000) === 0 || executed + 3 > maxSteps) {
              if (lfOp !== LF_NONE && lfOp !== LF_INC64 && lfOp !== LF_DEC64) {
                this._syncCfFromLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfCin);
              }
              lfOp = LF_DEC64; lfALo = aLo; lfAHi = aHi; lfResLo = rLo; lfResHi = rHi;
            }
            break;
          }

          case OP_ALU64_RR:
          case OP_ALU64_RI:
          case OP_ALU64_RM:
          case OP_ALU64_MR:
          case OP_ALU64_MI: {
            const sub = (packed >>> 24) & 7;
            const dst = packed & 15;
            let aLo, aHi, bLo, bHi, mEaLo = 0, mEaHi = 0;
            const isMemDst = (kind === OP_ALU64_MR || kind === OP_ALU64_MI);
            if (kind === OP_ALU64_RR) {
              const src = (packed >>> 4) & 15;
              aLo = gprLo[dst]; aHi = gprHi[dst];
              bLo = gprLo[src]; bHi = gprHi[src];
            } else if (kind === OP_ALU64_RI) {
              const imm = ops[base + 3];
              aLo = gprLo[dst]; aHi = gprHi[dst];
              bLo = imm; bHi = imm < 0 ? -1 : 0;
            } else {
              const disp = ops[base + 2];
              if (((packed >>> 18) & 31) === (EA_BASE_DISP << 2)) {
                const b = (packed >>> 8) & 15;
                const bRegLo = gprLo[b], bRegHi = gprHi[b];
                mEaLo = (bRegLo + disp) | 0;
                mEaHi = disp === 0 ? bRegHi : ((bRegHi + (disp < 0 ? -1 : 0) + ((mEaLo >>> 0) < (bRegLo >>> 0) ? 1 : 0)) | 0);
              } else {
                this._calcEaCached(packed, disp, (ops[base + 6] + ops[base + 5]) | 0, curRipHi);
                mEaLo = this._ea[0]; mEaHi = this._ea[1];
              }
              let mLo, mHi;
              const off = mEaLo & 0xfff;
              if (off <= 4088 && (off & 3) === 0) {
                const vp = mEaLo >>> 12;
                const tIdx = (Math.imul(mEaHi, 31) ^ vp) & 4095;
                if (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === mEaHi && (tlbFlags[tIdx] & 4)) {
                  const i32 = (tlbPhysLo[tIdx] | off) >>> 2;
                  mLo = ram32[i32]; mHi = ram32[i32 + 1];
                } else {
                  mLo = this._coldRead64(mEaLo, mEaHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
                  mHi = tmp64[1];
                }
              } else {
                mLo = this._coldRead64(mEaLo, mEaHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
                mHi = tmp64[1];
              }
              if (kind === OP_ALU64_RM) {
                aLo = gprLo[dst]; aHi = gprHi[dst]; bLo = mLo; bHi = mHi;
              } else if (kind === OP_ALU64_MR) {
                aLo = mLo; aHi = mHi; bLo = gprLo[dst]; bHi = gprHi[dst];
              } else {
                const imm = ops[base + 3];
                aLo = mLo; aHi = mHi; bLo = imm; bHi = imm < 0 ? -1 : 0;
              }
            }

            let rLo, rHi;
            if (sub === 0) {
              rLo = (aLo + bLo) | 0;
              rHi = (aHi + bHi + ((rLo >>> 0) < (aLo >>> 0) ? 1 : 0)) | 0;
              lfOp = LF_ADD64; lfCin = 0;
            } else if (sub === 5 || sub === 7) {
              const borrow = (aLo >>> 0) < (bLo >>> 0) ? 1 : 0;
              rLo = (aLo - bLo) | 0; rHi = (aHi - bHi - borrow) | 0;
              lfOp = LF_SUB64; lfCin = 0;
            } else if (sub === 2) {
              const cin = (lfOp === LF_NONE || lfOp === LF_INC64 || lfOp === LF_DEC64 || lfOp === LF_INC32 || lfOp === LF_DEC32)
                ? (this.rflags & FLAG_CF) : this._syncCfFromLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfCin);
              const tLo = (aLo + bLo) | 0;
              rLo = (tLo + cin) | 0;
              const cLo = ((tLo >>> 0) < (aLo >>> 0) || (cin !== 0 && rLo === 0)) ? 1 : 0;
              rHi = (aHi + bHi + cLo) | 0;
              lfOp = LF_ADD64; lfCin = cin;
            } else if (sub === 3) {
              const bin = (lfOp === LF_NONE || lfOp === LF_INC64 || lfOp === LF_DEC64 || lfOp === LF_INC32 || lfOp === LF_DEC32)
                ? (this.rflags & FLAG_CF) : this._syncCfFromLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfCin);
              const borrow = ((aLo >>> 0) < (bLo >>> 0) || (bin !== 0 && aLo === bLo)) ? 1 : 0;
              rLo = (aLo - bLo - bin) | 0; rHi = (aHi - bHi - borrow) | 0;
              lfOp = LF_SUB64; lfCin = bin;
            } else if (sub === 1) {
              rLo = aLo | bLo; rHi = aHi | bHi; lfOp = LF_LOGIC64;
            } else if (sub === 4) {
              rLo = aLo & bLo; rHi = aHi & bHi; lfOp = LF_LOGIC64;
            } else {
              rLo = aLo ^ bLo; rHi = aHi ^ bHi; lfOp = LF_LOGIC64;
            }
            lfALo = aLo; lfAHi = aHi; lfBLo = bLo; lfBHi = bHi; lfResLo = rLo; lfResHi = rHi;

            if (sub !== 7) {
              if (!isMemDst) {
                gprLo[dst] = rLo; gprHi[dst] = rHi;
              } else {
                const off = mEaLo & 0xfff;
                let smc = 0;
                if (off <= 4088 && (off & 3) === 0) {
                  const vp = mEaLo >>> 12;
                  const tIdx = (Math.imul(mEaHi, 31) ^ vp) & 4095;
                  if (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === mEaHi && (tlbFlags[tIdx] & 4)) {
                    const physLo = tlbPhysLo[tIdx] | off;
                    const i32 = physLo >>> 2;
                    ram32[i32] = rLo; ram32[i32 + 1] = rHi;
                    if (codePages[physLo >>> 12]) { mem._notifyWrite(physLo); mem.smcHit = 0; smc = 1; }
                  } else {
                    smc = this._coldWrite64(mEaLo, mEaHi, rLo, rHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
                  }
                } else {
                  smc = this._coldWrite64(mEaLo, mEaHi, rLo, rHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
                }
                if (smc) {
                  const nLo = (ops[base + 6] + ops[base + 5]) | 0;
                  this.ripLo = nLo;
                  this.ripHi = (nLo >>> 0) < (ops[base + 6] >>> 0) ? ((curRipHi + 1) | 0) : curRipHi;
                  executed++; curSlot = -1; break inner;
                }
              }
            }
            break;
          }

          case OP_ALU32_RR:
          case OP_ALU32_RI: {
            const sub = (packed >>> 24) & 7;
            const dst = packed & 15;
            const a = gprLo[dst];
            const b = kind === OP_ALU32_RR ? gprLo[(packed >>> 4) & 15] : ops[base + 3];
            let r;
            if (sub === 0) { r = (a + b) | 0; lfOp = LF_ADD32; lfCin = 0; }
            else if (sub === 5 || sub === 7) { r = (a - b) | 0; lfOp = LF_SUB32; lfCin = 0; }
            else if (sub === 2) {
              const cin = (lfOp === LF_NONE || lfOp === LF_INC64 || lfOp === LF_DEC64 || lfOp === LF_INC32 || lfOp === LF_DEC32)
                ? (this.rflags & FLAG_CF) : this._syncCfFromLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfCin);
              r = (a + b + cin) | 0; lfOp = LF_ADD32; lfCin = cin;
            } else if (sub === 3) {
              const bin = (lfOp === LF_NONE || lfOp === LF_INC64 || lfOp === LF_DEC64 || lfOp === LF_INC32 || lfOp === LF_DEC32)
                ? (this.rflags & FLAG_CF) : this._syncCfFromLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfCin);
              r = (a - b - bin) | 0; lfOp = LF_SUB32; lfCin = bin;
            } else if (sub === 1) { r = a | b; lfOp = LF_LOGIC32; }
            else if (sub === 4) { r = a & b; lfOp = LF_LOGIC32; }
            else { r = a ^ b; lfOp = LF_LOGIC32; }
            lfALo = a; lfBLo = b; lfResLo = r;
            if (sub !== 7) { gprLo[dst] = r; gprHi[dst] = 0; }
            break;
          }

          case OP_TEST64_RR: {
            const dst = packed & 15, src = (packed >>> 4) & 15;
            lfOp = LF_LOGIC64;
            lfResLo = gprLo[dst] & gprLo[src];
            lfResHi = gprHi[dst] & gprHi[src];
            break;
          }
          case OP_TEST32_RR: {
            lfOp = LF_LOGIC32;
            lfResLo = gprLo[packed & 15] & gprLo[(packed >>> 4) & 15];
            break;
          }
          case OP_TEST32_RI: {
            const imm = ops[base + 3];
            if ((packed >>> 24) & 1) {
              lfOp = LF_LOGIC64;
              lfResLo = gprLo[0] & imm;
              lfResHi = gprHi[0] & (imm < 0 ? -1 : 0);
            } else {
              lfOp = LF_LOGIC32;
              lfResLo = gprLo[0] & imm;
            }
            break;
          }
          case OP_TEST8_RR: {
            const dst = packed & 15, src = (packed >>> 4) & 15;
            const hasRex = ((packed >>> 23) & 1) !== 0;
            const a = (!hasRex && dst >= 4 && dst <= 7) ? ((gprLo[dst - 4] >>> 8) & 0xff) : (gprLo[dst] & 0xff);
            const b = (!hasRex && src >= 4 && src <= 7) ? ((gprLo[src - 4] >>> 8) & 0xff) : (gprLo[src] & 0xff);
            lfOp = LF_LOGIC8; lfResLo = a & b;
            break;
          }
          case OP_TEST8_RI: {
            const dst = packed & 15;
            const a = (((packed >>> 23) & 1) === 0 && dst >= 4 && dst <= 7)
              ? ((gprLo[dst - 4] >>> 8) & 0xff) : (gprLo[dst] & 0xff);
            lfOp = LF_LOGIC8; lfResLo = a & (ops[base + 3] & 0xff);
            break;
          }
          case OP_TEST8_MI: {
            const disp = ops[base + 2];
            let eaLo, eaHi;
            if (((packed >>> 18) & 31) === (EA_BASE_DISP << 2)) {
              const b = (packed >>> 8) & 15;
              const bLo = gprLo[b], bHi = gprHi[b];
              eaLo = (bLo + disp) | 0;
              eaHi = disp === 0 ? bHi : ((bHi + (disp < 0 ? -1 : 0) + ((eaLo >>> 0) < (bLo >>> 0) ? 1 : 0)) | 0);
            } else {
              this._calcEaCached(packed, disp, (ops[base + 6] + ops[base + 5]) | 0, curRipHi);
              eaLo = this._ea[0]; eaHi = this._ea[1];
            }
            const vp = eaLo >>> 12;
            const tIdx = (Math.imul(eaHi, 31) ^ vp) & 4095;
            const mv = (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === eaHi && (tlbFlags[tIdx] & 4))
              ? ram[tlbPhysLo[tIdx] | (eaLo & 0xfff)]
              : this._coldRead8(eaLo, eaHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
            lfOp = LF_LOGIC8; lfResLo = mv & (ops[base + 3] & 0xff);
            break;
          }

          case OP_SHIFT64_RI: {
            const cnt = ops[base + 3];
            if (cnt !== 0) {
              if (lfOp !== LF_NONE) {
                this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
                this._materializeFlags(); lfOp = LF_NONE;
              }
              const dst = packed & 15, sub = (packed >>> 24) & 7;
              const lo = gprLo[dst], hi = gprHi[dst];
              let rLo, rHi, cf = 0, of = 0;
              if (sub === 4) {
                if (cnt < 32) { cf = (hi >>> (32 - cnt)) & 1; rHi = (hi << cnt) | (lo >>> (32 - cnt)); rLo = (lo << cnt) | 0; }
                else if (cnt === 32) { cf = lo & 1; rHi = lo; rLo = 0; }
                else { const s = cnt - 32; cf = (lo >>> (32 - s)) & 1; rHi = (lo << s) | 0; rLo = 0; }
                if (cnt === 1) of = ((rHi >>> 31) ^ cf) & 1;
              } else if (sub === 5) {
                if (cnt < 32) { cf = (lo >>> (cnt - 1)) & 1; rLo = (lo >>> cnt) | (hi << (32 - cnt)); rHi = hi >>> cnt; }
                else if (cnt === 32) { cf = (lo >>> 31) & 1; rLo = hi; rHi = 0; }
                else { const s = cnt - 32; cf = (hi >>> (s - 1)) & 1; rLo = hi >>> s; rHi = 0; }
                if (cnt === 1) of = (hi >>> 31) & 1;
              } else if (sub === 7) {
                if (cnt < 32) { cf = (lo >>> (cnt - 1)) & 1; rLo = (lo >>> cnt) | (hi << (32 - cnt)); rHi = hi >> cnt; }
                else if (cnt === 32) { cf = (lo >>> 31) & 1; rLo = hi; rHi = hi >> 31; }
                else { const s = cnt - 32; cf = (hi >>> (s - 1)) & 1; rLo = hi >> s; rHi = hi >> 31; }
              } else {
                this._execRareCachedOp(kind, packed, 0, cnt, 0, (ops[base + 6] + ops[base + 5]) | 0, curRipHi);
                break;
              }
              rLo |= 0; rHi |= 0;
              gprLo[dst] = rLo; gprHi[dst] = rHi;
              let f = this.rflags & ~ARITH_FLAGS_MASK;
              if (cf) f |= FLAG_CF;
              if (cnt === 1 && of) f |= FLAG_OF;
              if ((rLo | rHi) === 0) f |= FLAG_ZF;
              if (rHi < 0) f |= FLAG_SF;
              this.rflags = f | PARITY_TABLE[rLo & 0xff];
            }
            break;
          }

          case OP_IMUL64_1OP:
          case OP_IMUL64_RR:
          case OP_IMUL64_RRI: {
            if (lfOp !== LF_NONE) {
              this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
              this._materializeFlags(); lfOp = LF_NONE;
            }
            const dst = packed & 15;
            let ov;
            if (kind === OP_IMUL64_1OP) {
              ov = mul64Signed(gprLo[0], gprHi[0], gprLo[dst], gprHi[dst], mulOut);
              gprLo[0] = mulOut[0]; gprHi[0] = mulOut[1];
              gprLo[2] = mulOut[2]; gprHi[2] = mulOut[3];
            } else if (kind === OP_IMUL64_RR) {
              const src = (packed >>> 4) & 15;
              ov = mul64Signed(gprLo[dst], gprHi[dst], gprLo[src], gprHi[src], mulOut);
              gprLo[dst] = mulOut[0]; gprHi[dst] = mulOut[1];
            } else {
              const src = (packed >>> 4) & 15, imm = ops[base + 3];
              ov = mul64Signed(gprLo[src], gprHi[src], imm, imm < 0 ? -1 : 0, mulOut);
              gprLo[dst] = mulOut[0]; gprHi[dst] = mulOut[1];
            }
            this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (ov ? (FLAG_CF | FLAG_OF) : 0);
            break;
          }

          case OP_BT64_RI: {
            if (lfOp !== LF_NONE) {
              this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
              this._materializeFlags(); lfOp = LF_NONE;
            }
            const dst = packed & 15, sub = (packed >>> 24) & 7, bit = ops[base + 3];
            let oldBit;
            if (bit < 32) {
              const mask = 1 << bit;
              oldBit = (gprLo[dst] & mask) !== 0;
              if (sub === 5) gprLo[dst] |= mask;
              else if (sub === 6) gprLo[dst] &= ~mask;
              else if (sub === 7) gprLo[dst] ^= mask;
            } else {
              const mask = 1 << (bit - 32);
              oldBit = (gprHi[dst] & mask) !== 0;
              if (sub === 5) gprHi[dst] |= mask;
              else if (sub === 6) gprHi[dst] &= ~mask;
              else if (sub === 7) gprHi[dst] ^= mask;
            }
            this.rflags = (this.rflags & ~FLAG_CF) | (oldBit ? FLAG_CF : 0);
            break;
          }

          case OP_RDTSC: {
            const vNs = vTimeStartNs + executed * nsPerInstr;
            const offBig = this.tscOffset;
            if (offBig >= 0n && offBig < 4_000_000_000_000_000n && vNs < 4_000_000_000_000_000) {
              const t = Number(offBig) + Math.floor(vNs);
              gprLo[0] = t | 0;
              gprHi[0] = 0;
              gprLo[2] = Math.floor(t / 4294967296) | 0;
              gprHi[2] = 0;
            } else {
              const tsc = offBig + BigInt(Math.floor(vNs));
              gprLo[0] = Number(tsc & 0xffffffffn) | 0;
              gprHi[0] = 0;
              gprLo[2] = Number((tsc >> 32n) & 0xffffffffn) | 0;
              gprHi[2] = 0;
            }
            break;
          }

          case OP_X87: {
            const isMem = (packed & 1) !== 0;
            if (ops[base + 7] !== 0 && lfOp !== LF_NONE) {
              this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
              this._materializeFlags(); lfOp = LF_NONE;
            }
            let eaLo = 0, eaHi = 0;
            if (isMem) {
              const disp = ops[base + 2];
              if (((packed >>> 18) & 31) === (EA_BASE_DISP << 2)) {
                const b = (packed >>> 8) & 15;
                const bLo = gprLo[b], bHi = gprHi[b];
                eaLo = (bLo + disp) | 0;
                eaHi = disp === 0 ? bHi : ((bHi + (disp < 0 ? -1 : 0) + ((eaLo >>> 0) < (bLo >>> 0) ? 1 : 0)) | 0);
              } else {
                this._calcEaCached(packed, disp, (ops[base + 6] + ops[base + 5]) | 0, curRipHi);
                eaLo = this._ea[0]; eaHi = this._ea[1];
              }
              this._burstFaultRipLo = ops[base + 6]; this._burstFaultRipHi = curRipHi; this._burstExecuted = executed;
            }
            execX87(this, ops[base + 4], ops[base + 3], eaLo, eaHi, isMem);
            if (mem.smcHit) {
              mem.smcHit = 0;
              const nLo = (ops[base + 6] + ops[base + 5]) | 0;
              this.ripLo = nLo;
              this.ripHi = (nLo >>> 0) < (ops[base + 6] >>> 0) ? ((curRipHi + 1) | 0) : curRipHi;
              executed++; curSlot = -1; break inner;
            }
            break;
          }

          case OP_LODSQ: {
            const sLo = gprLo[6], sHi = gprHi[6];
            const off = sLo & 0xfff;
            if (off <= 4088 && (off & 3) === 0) {
              const vp = sLo >>> 12;
              const tIdx = (Math.imul(sHi, 31) ^ vp) & 4095;
              if (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === sHi && (tlbFlags[tIdx] & 4)) {
                const i32 = (tlbPhysLo[tIdx] | off) >>> 2;
                gprLo[0] = ram32[i32]; gprHi[0] = ram32[i32 + 1];
              } else {
                gprLo[0] = this._coldRead64(sLo, sHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
                gprHi[0] = tmp64[1];
              }
            } else {
              gprLo[0] = this._coldRead64(sLo, sHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
              gprHi[0] = tmp64[1];
            }
            const st = (this.rflags & FLAG_DF) ? -8 : 8;
            const nLo = (sLo + st) | 0;
            gprHi[6] = (sHi + (st < 0 ? -1 : 0) + ((nLo >>> 0) < (sLo >>> 0) ? 1 : 0)) | 0;
            gprLo[6] = nLo;
            break;
          }

          case OP_PUSH_R64: {
            const src = packed & 15;
            const vLo = gprLo[src], vHi = gprHi[src];
            const oldLo = gprLo[4];
            const newLo = (oldLo - 8) | 0;
            const newHi = (gprHi[4] - ((oldLo >>> 0) < 8 ? 1 : 0)) | 0;
            const off = newLo & 0xfff;
            let smc = 0;
            if (off <= 4088 && (off & 3) === 0) {
              const vp = newLo >>> 12;
              const tIdx = (Math.imul(newHi, 31) ^ vp) & 4095;
              if (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === newHi && (tlbFlags[tIdx] & 4)) {
                const physLo = tlbPhysLo[tIdx] | off;
                gprLo[4] = newLo; gprHi[4] = newHi;
                const i32 = physLo >>> 2;
                ram32[i32] = vLo; ram32[i32 + 1] = vHi;
                if (codePages[physLo >>> 12]) { mem._notifyWrite(physLo); mem.smcHit = 0; smc = 1; }
              } else {
                gprLo[4] = newLo; gprHi[4] = newHi;
                smc = this._coldWrite64(newLo, newHi, vLo, vHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
              }
            } else {
              gprLo[4] = newLo; gprHi[4] = newHi;
              smc = this._coldWrite64(newLo, newHi, vLo, vHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
            }
            if (smc) {
              const nLo = (ops[base + 6] + ops[base + 5]) | 0;
              this.ripLo = nLo;
              this.ripHi = (nLo >>> 0) < (ops[base + 6] >>> 0) ? ((curRipHi + 1) | 0) : curRipHi;
              executed++; curSlot = -1; break inner;
            }
            break;
          }

          case OP_PUSH_M64: {
            this._calcEaCached(packed, ops[base + 2], (ops[base + 6] + ops[base + 5]) | 0, curRipHi);
            const vLo = this._coldRead64(this._ea[0], this._ea[1], ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
            const vHi = tmp64[1];
            const oldLo = gprLo[4];
            const newLo = (oldLo - 8) | 0;
            const newHi = (gprHi[4] - ((oldLo >>> 0) < 8 ? 1 : 0)) | 0;
            gprLo[4] = newLo; gprHi[4] = newHi;
            if (this._coldWrite64(newLo, newHi, vLo, vHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin)) {
              const nLo = (ops[base + 6] + ops[base + 5]) | 0;
              this.ripLo = nLo;
              this.ripHi = (nLo >>> 0) < (ops[base + 6] >>> 0) ? ((curRipHi + 1) | 0) : curRipHi;
              executed++; curSlot = -1; break inner;
            }
            break;
          }

          case OP_POP_R64:
          case OP_LEAVE: {
            const isLeave = (kind === OP_LEAVE);
            const dst = isLeave ? 5 : (packed & 15);
            const lo = gprLo[isLeave ? 5 : 4], hi = gprHi[isLeave ? 5 : 4];
            const off = lo & 0xfff;
            let vLo, vHi;
            if (off <= 4088 && (off & 3) === 0) {
              const vp = lo >>> 12;
              const tIdx = (Math.imul(hi, 31) ^ vp) & 4095;
              if (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === hi && (tlbFlags[tIdx] & 4)) {
                const i32 = (tlbPhysLo[tIdx] | off) >>> 2;
                vLo = ram32[i32]; vHi = ram32[i32 + 1];
              } else {
                vLo = this._coldRead64(lo, hi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
                vHi = tmp64[1];
              }
            } else {
              vLo = this._coldRead64(lo, hi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
              vHi = tmp64[1];
            }
            const nLo = (lo + 8) | 0;
            gprLo[4] = nLo; gprHi[4] = (hi + ((nLo >>> 0) < (lo >>> 0) ? 1 : 0)) | 0;
            gprLo[dst] = vLo; gprHi[dst] = vHi;
            break;
          }

          // ---- FUSED MACRO-OPS + JCC WITH ONE SHARED DIRECT-CHAINING TAIL ----

          case OP_CMP64_RR_JCC:
          case OP_CMP64_RI_JCC:
          case OP_TEST64_RR_JCC:
          case OP_JCC_REL: {
            const isFused = kind !== OP_JCC_REL;
            if (isFused) {
              if (executed + 2 > maxSteps) {
                this.ripLo = ops[base + 6]; this.ripHi = curRipHi;
                break outer;
              }
              const dst = packed & 15;
              if (kind === OP_TEST64_RR_JCC) {
                const src = (packed >>> 4) & 15;
                lfOp = LF_LOGIC64;
                lfResLo = gprLo[dst] & gprLo[src];
                lfResHi = gprHi[dst] & gprHi[src];
              } else {
                const aLo = gprLo[dst], aHi = gprHi[dst];
                let bLo, bHi;
                if (kind === OP_CMP64_RR_JCC) {
                  const src = (packed >>> 4) & 15;
                  bLo = gprLo[src]; bHi = gprHi[src];
                } else {
                  bLo = ops[base + 3]; bHi = bLo < 0 ? -1 : 0;
                }
                const borrow = (aLo >>> 0) < (bLo >>> 0) ? 1 : 0;
                lfOp = LF_SUB64; lfCin = 0;
                lfALo = aLo; lfAHi = aHi; lfBLo = bLo; lfBHi = bHi;
                lfResLo = (aLo - bLo) | 0; lfResHi = (aHi - bHi - borrow) | 0;
              }
            }

            const cc = (packed >>> 24) & 15;
            let taken;
            if (lfOp === LF_NONE) {
              taken = evalCondition(this.rflags, cc);
            } else if (cc === 4) {
              taken = lfOp <= LF_DEC64 ? ((lfResLo | lfResHi) === 0) : (lfOp === LF_LOGIC8 ? ((lfResLo & 0xff) === 0) : (lfResLo === 0));
            } else if (cc === 5) {
              taken = lfOp <= LF_DEC64 ? ((lfResLo | lfResHi) !== 0) : (lfOp === LF_LOGIC8 ? ((lfResLo & 0xff) !== 0) : (lfResLo !== 0));
            } else if (lfOp === LF_SUB64 && lfCin === 0) {
              if (cc === 12) taken = lfAHi < lfBHi || (lfAHi === lfBHi && (lfALo >>> 0) < (lfBLo >>> 0));
              else if (cc === 13) taken = !(lfAHi < lfBHi || (lfAHi === lfBHi && (lfALo >>> 0) < (lfBLo >>> 0)));
              else if (cc === 14) taken = lfAHi < lfBHi || (lfAHi === lfBHi && (lfALo >>> 0) <= (lfBLo >>> 0));
              else if (cc === 15) taken = !(lfAHi < lfBHi || (lfAHi === lfBHi && (lfALo >>> 0) <= (lfBLo >>> 0)));
              else if (cc === 2) taken = (lfAHi >>> 0) < (lfBHi >>> 0) || (lfAHi === lfBHi && (lfALo >>> 0) < (lfBLo >>> 0));
              else if (cc === 3) taken = !((lfAHi >>> 0) < (lfBHi >>> 0) || (lfAHi === lfBHi && (lfALo >>> 0) < (lfBLo >>> 0)));
              else if (cc === 6) taken = (lfAHi >>> 0) < (lfBHi >>> 0) || (lfAHi === lfBHi && (lfALo >>> 0) <= (lfBLo >>> 0));
              else if (cc === 7) taken = !((lfAHi >>> 0) < (lfBHi >>> 0) || (lfAHi === lfBHi && (lfALo >>> 0) <= (lfBLo >>> 0)));
              else { taken = this._evalCondCold(cc, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin); lfOp = this._lfOp; }
            } else if (lfOp === LF_LOGIC64) {
              const sf = lfResHi < 0;
              if (cc === 8 || cc === 12) taken = sf;
              else if (cc === 9 || cc === 13) taken = !sf;
              else if (cc === 14) taken = sf || ((lfResLo | lfResHi) === 0);
              else if (cc === 15) taken = !sf && ((lfResLo | lfResHi) !== 0);
              else { taken = this._evalCondCold(cc, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin); lfOp = this._lfOp; }
            } else {
              taken = this._evalCondCold(cc, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin); lfOp = this._lfOp;
            }

            executed += isFused ? 2 : 1;
            if (taken) {
              const tLo = ops[base + 2], tHi = ops[base + 4];
              if (executed < maxSteps) {
                const curGen = cache.chainGen;
                let tSlot = bTakenSlot[curSlot];
                let curOk = 1;
                if (tSlot < 0 || bTakenGen[curSlot] !== curGen || bSlotVer[tSlot] !== bTakenVer[curSlot]) {
                  const curVer = bSlotVer[curSlot];
                  tSlot = this._linkTaken(curSlot, tLo, tHi, curGen);
                  curOk = (cache.chainGen === curGen && bValid[curSlot] !== 0 && bSlotVer[curSlot] === curVer) ? 1 : 0;
                }
                if (tSlot >= 0) {
                  if (cc === 4 && curOk !== 0) {
                    const bKind = cache.bBatchKind[curSlot];
                    if (bKind !== 0) {
                      if (bKind === 1 && executed + 9 <= maxSteps) {
                        executed += this._scanEqualBytes(curSlot, tSlot, maxSteps - executed);
                        if (executed === maxSteps) {
                          this.ripLo = tLo; this.ripHi = tHi; curSlot = -1; break inner;
                        }
                      } else if (bKind === 2 && executed + 11 <= maxSteps) {
                        const skipped = this._skipEqualQwords(curSlot, tSlot, maxSteps - executed);
                        if (skipped > 0) {
                          executed += skipped;
                          lfOp = LF_SUB64; lfCin = 0;
                          lfALo = gprLo[0]; lfAHi = gprHi[0]; lfBLo = lfALo; lfBHi = lfAHi;
                          lfResLo = 0; lfResHi = 0;
                          if (executed === maxSteps) {
                            this.ripLo = tLo; this.ripHi = tHi; curSlot = -1; break inner;
                          }
                        }
                      } else if (bKind === 3 && executed + 7 <= maxSteps) {
                        const skipped = this._skipEqualQwordsMem(curSlot, tSlot, maxSteps - executed);
                        if (skipped > 0) {
                          executed += skipped;
                          lfOp = LF_SUB64; lfCin = 0;
                          lfALo = gprLo[0]; lfAHi = gprHi[0]; lfBLo = lfALo; lfBHi = lfAHi;
                          lfResLo = 0; lfResHi = 0;
                          if (executed === maxSteps) {
                            this.ripLo = tLo; this.ripHi = tHi; curSlot = -1; break inner;
                          }
                        }
                      }
                    }
                  }
                  curSlot = tSlot; curRipHi = tHi; base = bStartBase[tSlot]; endBase = bEndBase[tSlot];
                  continue inner;
                }
              }
              this.ripLo = tLo; this.ripHi = tHi; curSlot = -1; break inner;
            } else {
              const fLo = ops[base + 7], fHi = bEndRipHi[curSlot];
              if (executed < maxSteps) {
                const curGen = cache.chainGen;
                let fSlot = bFallSlot[curSlot];
                let curOk = 1;
                if (fSlot < 0 || bFallGen[curSlot] !== curGen || bSlotVer[fSlot] !== bFallVer[curSlot]) {
                  const curVer = bSlotVer[curSlot];
                  fSlot = this._linkFall(curSlot, fLo, fHi, curGen);
                  curOk = (cache.chainGen === curGen && bValid[curSlot] !== 0 && bSlotVer[curSlot] === curVer) ? 1 : 0;
                }
                if (fSlot >= 0) {
                  if (cc === 4 && curOk !== 0 && cache.bBatchKind[curSlot] === 1 && executed + 11 <= maxSteps) {
                    const skipped = this._copyNonSentinelBytes(curSlot, fSlot, maxSteps - executed);
                    if (skipped > 0) {
                      executed += skipped;
                      const bReg = ops[bStartBase[curSlot] + 1] & 15;
                      const cVal = gprLo[bReg];
                      const immVal = ops[base + 3];
                      lfOp = LF_SUB64; lfCin = 0;
                      lfALo = cVal; lfAHi = 0;
                      lfBLo = immVal; lfBHi = immVal < 0 ? -1 : 0;
                      lfResLo = (cVal - immVal) | 0;
                      lfResHi = ((cVal >>> 0) < (immVal >>> 0) ? -1 : 0) - lfBHi;
                      if (executed === maxSteps) {
                        this.ripLo = fLo; this.ripHi = fHi; curSlot = -1; break inner;
                      }
                    }
                  }
                  curSlot = fSlot; curRipHi = fHi; base = bStartBase[fSlot]; endBase = bEndBase[fSlot];
                  continue inner;
                }
              }
              this.ripLo = fLo; this.ripHi = fHi; curSlot = -1; break inner;
            }
          }

          case OP_JMP_REL: {
            const tLo = ops[base + 2], tHi = ops[base + 4];
            executed++;
            if (executed < maxSteps) {
              const curGen = cache.chainGen;
              let tSlot = bTakenSlot[curSlot];
              if (tSlot < 0 || bTakenGen[curSlot] !== curGen || bSlotVer[tSlot] !== bTakenVer[curSlot]) {
                tSlot = this._linkTaken(curSlot, tLo, tHi, curGen);
              }
              if (tSlot >= 0) {
                curSlot = tSlot; curRipHi = tHi; base = bStartBase[tSlot]; endBase = bEndBase[tSlot];
                continue inner;
              }
            }
            this.ripLo = tLo; this.ripHi = tHi; curSlot = -1; break inner;
          }

          case OP_JMP_R64: {
            const src = packed & 15;
            const tLo = gprLo[src], tHi = gprHi[src];
            executed++;
            if (executed < maxSteps) {
              let h = Math.imul(tLo ^ Math.imul(tHi, 0x9e3779b1), 0x45d9f3b);
              h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
              const idx = (h >>> 18) & BLOCK_TABLE_MASK;
              if (bValid[idx] !== 0 && bRipLo[idx] === tLo && bRipHi[idx] === tHi && bMapEpoch[idx] === mem.mapEpoch &&
                  pageEpoch[bPhysP1[idx]] === bEpoch1[idx] && (bPhysP2[idx] < 0 || pageEpoch[bPhysP2[idx]] === bEpoch2[idx])) {
                curSlot = idx; curRipHi = tHi; base = bStartBase[idx]; endBase = bEndBase[idx];
                continue inner;
              }
            }
            this.ripLo = tLo; this.ripHi = tHi; curSlot = -1; break inner;
          }

          case OP_CALL_REL: {
            const tLo = ops[base + 2], tHi = ops[base + 4];
            const retLo = ops[base + 7], retHi = bEndRipHi[curSlot];
            const oldLo = gprLo[4];
            const newLo = (oldLo - 8) | 0;
            const newHi = (gprHi[4] - ((oldLo >>> 0) < 8 ? 1 : 0)) | 0;
            const off = newLo & 0xfff;
            let smc = 0;
            if (off <= 4088 && (off & 3) === 0) {
              const vp = newLo >>> 12;
              const tIdx = (Math.imul(newHi, 31) ^ vp) & 4095;
              if (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === newHi && (tlbFlags[tIdx] & 4)) {
                const physLo = tlbPhysLo[tIdx] | off;
                gprLo[4] = newLo; gprHi[4] = newHi;
                const i32 = physLo >>> 2;
                ram32[i32] = retLo; ram32[i32 + 1] = retHi;
                if (codePages[physLo >>> 12]) { mem._notifyWrite(physLo); mem.smcHit = 0; smc = 1; }
              } else {
                gprLo[4] = newLo; gprHi[4] = newHi;
                smc = this._coldWrite64(newLo, newHi, retLo, retHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
              }
            } else {
              gprLo[4] = newLo; gprHi[4] = newHi;
              smc = this._coldWrite64(newLo, newHi, retLo, retHi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
            }
            executed++;
            if (!smc && executed < maxSteps) {
              const curGen = cache.chainGen;
              let tSlot = bTakenSlot[curSlot];
              if (tSlot < 0 || bTakenGen[curSlot] !== curGen || bSlotVer[tSlot] !== bTakenVer[curSlot]) {
                tSlot = this._linkTaken(curSlot, tLo, tHi, curGen);
              }
              if (tSlot >= 0) {
                curSlot = tSlot; curRipHi = tHi; base = bStartBase[tSlot]; endBase = bEndBase[tSlot];
                continue inner;
              }
            }
            this.ripLo = tLo; this.ripHi = tHi; curSlot = -1; break inner;
          }

          case OP_RET:
          case OP_RET_IMM16: {
            const lo = gprLo[4], hi = gprHi[4];
            const off = lo & 0xfff;
            let rLo, rHi;
            if (off <= 4088 && (off & 3) === 0) {
              const vp = lo >>> 12;
              const tIdx = (Math.imul(hi, 31) ^ vp) & 4095;
              if (tlbTagLo[tIdx] === vp && tlbTagHi[tIdx] === hi && (tlbFlags[tIdx] & 4)) {
                const i32 = (tlbPhysLo[tIdx] | off) >>> 2;
                rLo = ram32[i32]; rHi = ram32[i32 + 1];
              } else {
                rLo = this._coldRead64(lo, hi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
                rHi = tmp64[1];
              }
            } else {
              rLo = this._coldRead64(lo, hi, ops[base + 6], curRipHi, executed, lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
              rHi = tmp64[1];
            }
            const adj = kind === OP_RET_IMM16 ? (8 + ops[base + 3]) : 8;
            const nLo = (lo + adj) | 0;
            gprLo[4] = nLo; gprHi[4] = (hi + ((nLo >>> 0) < (lo >>> 0) ? 1 : 0)) | 0;
            executed++;
            if (executed < maxSteps) {
              let h = Math.imul(rLo ^ Math.imul(rHi, 0x9e3779b1), 0x45d9f3b);
              h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
              const idx = (h >>> 18) & BLOCK_TABLE_MASK;
              if (bValid[idx] !== 0 && bRipLo[idx] === rLo && bRipHi[idx] === rHi && bMapEpoch[idx] === mem.mapEpoch &&
                  pageEpoch[bPhysP1[idx]] === bEpoch1[idx] && (bPhysP2[idx] < 0 || pageEpoch[bPhysP2[idx]] === bEpoch2[idx])) {
                curSlot = idx; curRipHi = rHi; base = bStartBase[idx]; endBase = bEndBase[idx];
                continue inner;
              }
            }
            this.ripLo = rLo; this.ripHi = rHi; curSlot = -1; break inner;
          }

          default: {
            const opRipLo = ops[base + 6];
            const nLo = (opRipLo + ops[base + 5]) | 0;
            this._burstFaultRipLo = opRipLo; this._burstFaultRipHi = curRipHi; this._burstExecuted = executed;
            this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
            const rc = this._execRareCachedOp(kind, packed, ops[base + 2], ops[base + 3], ops[base + 4], nLo, curRipHi);
            lfOp = this._lfOp; lfALo = this._lfALo; lfAHi = this._lfAHi; lfBLo = this._lfBLo; lfBHi = this._lfBHi; lfResLo = this._lfResLo; lfResHi = this._lfResHi; lfCin = this._lfCin;
            if (rc !== 0) {
              if (rc === 1) {
                mem.smcHit = 0;
                this.ripLo = nLo;
                this.ripHi = (nLo >>> 0) < (opRipLo >>> 0) ? ((curRipHi + 1) | 0) : curRipHi;
              }
              executed++; curSlot = -1; break inner;
            }
            break;
          }
        }

        executed++;
        base += OP_STRIDE;
        if (base === endBase) {
          this.ripLo = bEndRipLo[curSlot];
          this.ripHi = bEndRipHi[curSlot];
          curSlot = -1;
          break;
        }
        if (executed >= maxSteps) {
          const prevBase = base - OP_STRIDE;
          const prevRipLo = ops[prevBase + 6];
          const nLo = (prevRipLo + ops[prevBase + 5]) | 0;
          this.ripLo = nLo;
          this.ripHi = (nLo >>> 0) < (prevRipLo >>> 0) ? ((curRipHi + 1) | 0) : curRipHi;
          curSlot = -1;
          break;
        }
      }
    }

    this._saveLazy(lfOp, lfALo, lfAHi, lfBLo, lfBHi, lfResLo, lfResHi, lfCin);
    this.instructionsExecuted += executed;
    this.virtualTimeNs = vTimeStartNs + executed * nsPerInstr;
    mem.virtualTimeNs = this.virtualTimeNs;
    return executed;
  }

  _execOne() {
    // 1. Decode legacy prefixes & REX prefix
    let p66 = false;
    let p67 = false;
    let rep = 0; // 0=none, 0xF2=REPNE, 0xF3=REP/REPE
    let lock = false;
    let segOverride = 0; // 0x64=FS, 0x65=GS
    let rex = 0;
    let hasRex = false;
    let op = 0;

    for (let i = 0; i < 15; i++) {
      const b = this._fetchU8();
      if (b === 0x66) { p66 = true; hasRex = false; rex = 0; continue; }
      if (b === 0x67) { p67 = true; hasRex = false; rex = 0; continue; }
      if (b === 0xf2 || b === 0xf3) { rep = b; hasRex = false; rex = 0; continue; }
      if (b === 0xf0) { lock = true; hasRex = false; rex = 0; continue; }
      if (b === 0x64 || b === 0x65) { segOverride = b; hasRex = false; rex = 0; continue; }
      if (b === 0x26 || b === 0x2e || b === 0x36 || b === 0x3e) { hasRex = false; rex = 0; continue; }
      if (b >= 0x40 && b <= 0x4f) { rex = b; hasRex = true; continue; }
      op = b;
      break;
    }

    const rexW = (rex & 8) !== 0;
    const rexR = (rex & 4) !== 0;
    const rexX = (rex & 2) !== 0;
    const rexB = (rex & 1) !== 0;
    const opSize = rexW ? 8 : (p66 ? 2 : 4);
    const stackSize = (!rexW && p66) ? 2 : 8;

    this._lastOp = op;
    this._lastOp2 = -1;
    this._lastRex = rex;
    this._lastP66 = p66;
    this._lastP67 = p67;
    this._lastRep = rep;
    this._lastSeg = segOverride;
    this._lastLock = lock;

    // 2. Dispatch primary 1-byte opcode map
    switch (op) {
      // ---- 0x00..0x3D: Standard ALU (ADD/OR/ADC/SBB/AND/SUB/XOR/CMP) ----
      case 0x00: case 0x08: case 0x10: case 0x18: case 0x20: case 0x28: case 0x30: case 0x38: {
        // ALU r/m8, r8
        const aluOp = (op >>> 3) & 7;
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const a = this._readRm32(m, 1, hasRex);
        const b = this.getReg8(m.reg, hasRex);
        const r = this._execAlu32(aluOp, a, b, 1);
        if (aluOp !== 7) this._writeRm32(m, 1, r, hasRex);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x01: case 0x09: case 0x11: case 0x19: case 0x21: case 0x29: case 0x31: case 0x39: {
        // ALU r/m16/32/64, r16/32/64
        const aluOp = (op >>> 3) & 7;
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        if (opSize === 8) {
          this._readRm64(m, this._tmp64);
          this._execAlu64(aluOp, this._tmp64[0], this._tmp64[1], this.gprLo[m.reg], this.gprHi[m.reg], this._tmp64b);
          if (aluOp !== 7) this._writeRm64(m, this._tmp64b[0], this._tmp64b[1]);
        } else {
          const a = this._readRm32(m, opSize, hasRex);
          const b = opSize === 2 ? this.getReg16(m.reg) : this.getReg32(m.reg);
          const r = this._execAlu32(aluOp, a, b, opSize);
          if (aluOp !== 7) this._writeRm32(m, opSize, r, hasRex);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x02: case 0x0a: case 0x12: case 0x1a: case 0x22: case 0x2a: case 0x32: case 0x3a: {
        // ALU r8, r/m8
        const aluOp = (op >>> 3) & 7;
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const a = this.getReg8(m.reg, hasRex);
        const b = this._readRm32(m, 1, hasRex);
        const r = this._execAlu32(aluOp, a, b, 1);
        if (aluOp !== 7) this.setReg8(m.reg, r, hasRex);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x03: case 0x0b: case 0x13: case 0x1b: case 0x23: case 0x2b: case 0x33: case 0x3b: {
        // ALU r16/32/64, r/m16/32/64
        const aluOp = (op >>> 3) & 7;
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        if (opSize === 8) {
          this._readRm64(m, this._tmp64);
          this._execAlu64(aluOp, this.gprLo[m.reg], this.gprHi[m.reg], this._tmp64[0], this._tmp64[1], this._tmp64b);
          if (aluOp !== 7) {
            this.gprLo[m.reg] = this._tmp64b[0];
            this.gprHi[m.reg] = this._tmp64b[1];
          }
        } else {
          const a = opSize === 2 ? this.getReg16(m.reg) : this.getReg32(m.reg);
          const b = this._readRm32(m, opSize, hasRex);
          const r = this._execAlu32(aluOp, a, b, opSize);
          if (aluOp !== 7) {
            if (opSize === 2) this.setReg16(m.reg, r);
            else this.setReg32(m.reg, r);
          }
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x04: case 0x0c: case 0x14: case 0x1c: case 0x24: case 0x2c: case 0x34: case 0x3c: {
        // ALU AL, imm8
        const aluOp = (op >>> 3) & 7;
        const imm = this._fetchU8();
        const r = this._execAlu32(aluOp, this.gprLo[0] & 0xff, imm, 1);
        if (aluOp !== 7) this.setReg8(0, r, false);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x05: case 0x0d: case 0x15: case 0x1d: case 0x25: case 0x2d: case 0x35: case 0x3d: {
        // ALU rAX, imm16/32 (sign-extended to 64 if REX.W)
        const aluOp = (op >>> 3) & 7;
        if (opSize === 8) {
          const imm = this._fetchI32();
          this._execAlu64(aluOp, this.gprLo[0], this.gprHi[0], imm, imm < 0 ? -1 : 0, this._tmp64b);
          if (aluOp !== 7) {
            this.gprLo[0] = this._tmp64b[0];
            this.gprHi[0] = this._tmp64b[1];
          }
        } else if (opSize === 2) {
          const imm = this._fetchU16();
          const r = this._execAlu32(aluOp, this.getReg16(0), imm, 2);
          if (aluOp !== 7) this.setReg16(0, r);
        } else {
          const imm = this._fetchU32();
          const r = this._execAlu32(aluOp, this.getReg32(0), imm, 4);
          if (aluOp !== 7) this.setReg32(0, r);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F: Two-byte opcode map ----
      case 0x0f:
        this._exec0F(rex, hasRex, rexW, rexR, rexX, rexB, p66, p67, rep, segOverride, opSize);
        return;

      // ---- 0x50..0x5F: PUSH / POP r64 (or r16 with 0x66) ----
      case 0x50: case 0x51: case 0x52: case 0x53: case 0x54: case 0x55: case 0x56: case 0x57: {
        const reg = (op & 7) | (rexB ? 8 : 0);
        if (stackSize === 2) this._push16(this.getReg16(reg));
        else this._push64(this.gprLo[reg], this.gprHi[reg]);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x58: case 0x59: case 0x5a: case 0x5b: case 0x5c: case 0x5d: case 0x5e: case 0x5f: {
        const reg = (op & 7) | (rexB ? 8 : 0);
        if (stackSize === 2) {
          this.setReg16(reg, this._pop16());
        } else {
          this._pop64(this._tmp64);
          this.gprLo[reg] = this._tmp64[0];
          this.gprHi[reg] = this._tmp64[1];
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x63: MOVSXD r64/32/16, r/m32 ----
      case 0x63: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const val = this._readRm32(m, 4, hasRex) | 0;
        if (opSize === 8) {
          this.gprLo[m.reg] = val;
          this.gprHi[m.reg] = val < 0 ? -1 : 0;
        } else if (opSize === 2) {
          this.setReg16(m.reg, val);
        } else {
          this.setReg32(m.reg, val);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x68 / 0x6A: PUSH imm32/16 / PUSH imm8 ----
      case 0x68: {
        if (stackSize === 2) {
          this._push16(this._fetchU16());
        } else {
          const imm = this._fetchI32();
          this._push64(imm, imm < 0 ? -1 : 0);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x6a: {
        const imm = this._fetchI8();
        if (stackSize === 2) this._push16(imm & 0xffff);
        else this._push64(imm, imm < 0 ? -1 : 0);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x69 / 0x6B: IMUL r, r/m, imm32 / imm8 ----
      case 0x69:
      case 0x6b: {
        const immLen = op === 0x6b ? 1 : (opSize === 2 ? 2 : 4);
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, immLen);
        let imm;
        if (op === 0x6b) imm = this._fetchI8();
        else if (opSize === 2) imm = this._fetchI16();
        else imm = this._fetchI32();

        let overflow;
        if (opSize === 8) {
          this._readRm64(m, this._tmp64);
          overflow = mul64Signed(this._tmp64[0], this._tmp64[1], imm, imm < 0 ? -1 : 0, this._mulOut);
          this.gprLo[m.reg] = this._mulOut[0];
          this.gprHi[m.reg] = this._mulOut[1];
        } else if (opSize === 2) {
          const src = (this._readRm32(m, 2, hasRex) << 16) >> 16;
          const prod = src * imm;
          overflow = ((prod << 16) >> 16) !== prod;
          this.setReg16(m.reg, prod & 0xffff);
        } else {
          const src = this._readRm32(m, 4, hasRex) | 0;
          const prod = src * imm; // exact in Float64 (max 2^62 < 2^53? Wait: 2^31*2^31 = 2^62 > 2^53! Use mul64Signed!)
          mul64Signed(src, src < 0 ? -1 : 0, imm, imm < 0 ? -1 : 0, this._mulOut);
          const lo = this._mulOut[0];
          overflow = this._mulOut[1] !== (lo < 0 ? -1 : 0);
          this.setReg32(m.reg, lo >>> 0);
        }
        this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (overflow ? (FLAG_CF | FLAG_OF) : 0);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x6C..0x6F: INS / OUTS (string I/O) ----
      case 0x6c: case 0x6d: case 0x6e: case 0x6f: {
        const isOut = op >= 0x6e;
        const width = (op & 1) === 0 ? 1 : (p66 ? 2 : 4);
        const port = this.gprLo[2] & 0xffff;
        const step = (this.rflags & FLAG_DF) ? -width : width;
        let count = 1;
        if (rep) {
          count = p67 ? (this.gprLo[1] >>> 0) : Number(this.getRegBigInt(1));
          if (count === 0) {
            this.ripLo = this._fLo; this.ripHi = this._fHi;
            return;
          }
        }
        const ptrIdx = isOut ? 6 : 7; // RSI for OUTS, RDI for INS
        for (let i = 0; i < count; i++) {
          const pLo = this.gprLo[ptrIdx];
          const pHi = p67 ? 0 : this.gprHi[ptrIdx];
          if (isOut) {
            let val;
            if (width === 1) val = this.mem.read8(pLo, pHi);
            else if (width === 2) val = this.mem.read16(pLo, pHi);
            else val = this.mem.read32(pLo, pHi);
            this.io.write(port, width, val, this.virtualTimeNs);
          } else {
            const val = this.io.read(port, width, this.virtualTimeNs);
            if (width === 1) this.mem.write8(pLo, pHi, val);
            else if (width === 2) this.mem.write16(pLo, pHi, val);
            else this.mem.write32(pLo, pHi, val);
          }
          if (p67) {
            this.setReg32(ptrIdx, (pLo + step) | 0);
          } else {
            this._addI32To64(pLo, pHi, step, this._tmp64);
            this.gprLo[ptrIdx] = this._tmp64[0];
            this.gprHi[ptrIdx] = this._tmp64[1];
          }
        }
        if (rep) {
          this.gprLo[1] = 0;
          this.gprHi[1] = 0;
          this.repIterations += count;
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x70..0x7F: Jcc rel8 ----
      case 0x70: case 0x71: case 0x72: case 0x73:
      case 0x74: case 0x75: case 0x76: case 0x77:
      case 0x78: case 0x79: case 0x7a: case 0x7b:
      case 0x7c: case 0x7d: case 0x7e: case 0x7f: {
        const rel = this._fetchI8();
        if (evalCondition(this.rflags, op & 0xf)) {
          this._addI32To64(this._fLo, this._fHi, rel, this._tmp64);
          this.ripLo = this._tmp64[0];
          this.ripHi = this._tmp64[1];
        } else {
          this.ripLo = this._fLo;
          this.ripHi = this._fHi;
        }
        return;
      }

      // ---- 0x80..0x83: Group 1 ALU r/m, imm ----
      case 0x80: case 0x82: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 1);
        const imm = this._fetchU8();
        const aluOp = m.reg & 7;
        const a = this._readRm32(m, 1, hasRex);
        const r = this._execAlu32(aluOp, a, imm, 1);
        if (aluOp !== 7) this._writeRm32(m, 1, r, hasRex);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x81: {
        const immLen = opSize === 2 ? 2 : 4;
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, immLen);
        const aluOp = m.reg & 7;
        if (opSize === 8) {
          const imm = this._fetchI32();
          this._readRm64(m, this._tmp64);
          this._execAlu64(aluOp, this._tmp64[0], this._tmp64[1], imm, imm < 0 ? -1 : 0, this._tmp64b);
          if (aluOp !== 7) this._writeRm64(m, this._tmp64b[0], this._tmp64b[1]);
        } else if (opSize === 2) {
          const imm = this._fetchU16();
          const r = this._execAlu32(aluOp, this._readRm32(m, 2, hasRex), imm, 2);
          if (aluOp !== 7) this._writeRm32(m, 2, r, hasRex);
        } else {
          const imm = this._fetchU32();
          const r = this._execAlu32(aluOp, this._readRm32(m, 4, hasRex), imm, 4);
          if (aluOp !== 7) this._writeRm32(m, 4, r, hasRex);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x83: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 1);
        const imm = this._fetchI8();
        const aluOp = m.reg & 7;
        if (opSize === 8) {
          this._readRm64(m, this._tmp64);
          this._execAlu64(aluOp, this._tmp64[0], this._tmp64[1], imm, imm < 0 ? -1 : 0, this._tmp64b);
          if (aluOp !== 7) this._writeRm64(m, this._tmp64b[0], this._tmp64b[1]);
        } else {
          const a = this._readRm32(m, opSize, hasRex);
          const r = this._execAlu32(aluOp, a, imm, opSize);
          if (aluOp !== 7) this._writeRm32(m, opSize, r, hasRex);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x84 / 0x85: TEST r/m, r ----
      case 0x84: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const r = this._readRm32(m, 1, hasRex) & this.getReg8(m.reg, hasRex);
        this.rflags = setLogicFlags32(this.rflags, r, 1);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x85: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        if (opSize === 8) {
          this._readRm64(m, this._tmp64);
          this.rflags = setLogicFlags64(
            this.rflags,
            this._tmp64[0] & this.gprLo[m.reg],
            this._tmp64[1] & this.gprHi[m.reg],
          );
        } else {
          const a = this._readRm32(m, opSize, hasRex);
          const b = opSize === 2 ? this.getReg16(m.reg) : this.getReg32(m.reg);
          this.rflags = setLogicFlags32(this.rflags, a & b, opSize);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x86 / 0x87: XCHG r/m, r ----
      case 0x86: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const a = this._readRm32(m, 1, hasRex);
        const b = this.getReg8(m.reg, hasRex);
        this._writeRm32(m, 1, b, hasRex);
        this.setReg8(m.reg, a, hasRex);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x87: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        if (opSize === 8) {
          this._readRm64(m, this._tmp64);
          const rLo = this.gprLo[m.reg];
          const rHi = this.gprHi[m.reg];
          this._writeRm64(m, rLo, rHi);
          this.gprLo[m.reg] = this._tmp64[0];
          this.gprHi[m.reg] = this._tmp64[1];
        } else {
          const a = this._readRm32(m, opSize, hasRex);
          const b = opSize === 2 ? this.getReg16(m.reg) : this.getReg32(m.reg);
          this._writeRm32(m, opSize, b, hasRex);
          if (opSize === 2) this.setReg16(m.reg, a);
          else this.setReg32(m.reg, a);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x88..0x8B: MOV r/m, r and MOV r, r/m ----
      case 0x88: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        this._writeRm32(m, 1, this.getReg8(m.reg, hasRex), hasRex);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x89: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        if (opSize === 8) this._writeRm64(m, this.gprLo[m.reg], this.gprHi[m.reg]);
        else this._writeRm32(m, opSize, opSize === 2 ? this.getReg16(m.reg) : this.getReg32(m.reg), hasRex);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x8a: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        this.setReg8(m.reg, this._readRm32(m, 1, hasRex), hasRex);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x8b: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        if (opSize === 8) {
          this._readRm64(m, this._tmp64);
          this.gprLo[m.reg] = this._tmp64[0];
          this.gprHi[m.reg] = this._tmp64[1];
        } else if (opSize === 2) {
          this.setReg16(m.reg, this._readRm32(m, 2, hasRex));
        } else {
          this.setReg32(m.reg, this._readRm32(m, 4, hasRex));
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x8C / 0x8E: MOV r/m, Sreg and MOV Sreg, r/m ----
      case 0x8c: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const sreg = (m.modrm >>> 3) & 7;
        const val = this.segSel[sreg % 6];
        if (m.isMem) this.mem.write16(this._ea[0], this._ea[1], val);
        else if (opSize === 8) { this.gprLo[m.rm] = val; this.gprHi[m.rm] = 0; }
        else if (opSize === 2) this.setReg16(m.rm, val);
        else this.setReg32(m.rm, val);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x8e: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const sreg = (m.modrm >>> 3) & 7;
        const val = m.isMem ? this.mem.read16(this._ea[0], this._ea[1]) : this.getReg16(m.rm);
        if (sreg < 6) this.segSel[sreg] = val;
        if (sreg === 2) this.interruptShadow = true; // MOV SS inhibits IRQs for 1 instr
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x8D: LEA r, m (ignores segment override!) ----
      case 0x8d: {
        const m = this._decodeModRm(rexR, rexX, rexB, 0, p67, 0);
        if (!m.isMem) throw this.makeUnsupportedError('LEA with register operand');
        if (opSize === 8) {
          this.gprLo[m.reg] = this._ea[0];
          this.gprHi[m.reg] = this._ea[1];
        } else if (opSize === 2) {
          this.setReg16(m.reg, this._ea[0]);
        } else {
          this.setReg32(m.reg, this._ea[0]);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x8F /0: POP r/m64 (or 16) ----
      case 0x8f: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        if ((m.reg & 7) !== 0) throw this.makeUnsupportedError(`Unsupported 0x8F /${m.reg & 7}`);
        if (stackSize === 2) {
          const v = this._pop16();
          this._writeRm32(m, 2, v, hasRex);
        } else {
          this._pop64(this._tmp64);
          this._writeRm64(m, this._tmp64[0], this._tmp64[1]);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x90..0x97: NOP / PAUSE / XCHG rAX, r ----
      case 0x90: case 0x91: case 0x92: case 0x93:
      case 0x94: case 0x95: case 0x96: case 0x97: {
        const reg = (op & 7) | (rexB ? 8 : 0);
        if (reg !== 0) {
          if (opSize === 8) {
            const tLo = this.gprLo[0], tHi = this.gprHi[0];
            this.gprLo[0] = this.gprLo[reg]; this.gprHi[0] = this.gprHi[reg];
            this.gprLo[reg] = tLo; this.gprHi[reg] = tHi;
          } else if (opSize === 2) {
            const t = this.getReg16(0);
            this.setReg16(0, this.getReg16(reg));
            this.setReg16(reg, t);
          } else {
            const t = this.getReg32(0);
            this.setReg32(0, this.getReg32(reg));
            this.setReg32(reg, t);
          }
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x98: CBW / CWDE / CDQE ----
      case 0x98: {
        if (opSize === 8) {
          const v = this.gprLo[0];
          this.gprHi[0] = v < 0 ? -1 : 0;
        } else if (opSize === 2) {
          const v = (this.gprLo[0] << 24) >> 24;
          this.setReg16(0, v);
        } else {
          const v = (this.gprLo[0] << 16) >> 16;
          this.setReg32(0, v);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x99: CWD / CDQ / CQO ----
      case 0x99: {
        if (opSize === 8) {
          const sign = this.gprHi[0] < 0 ? -1 : 0;
          this.gprLo[2] = sign;
          this.gprHi[2] = sign;
        } else if (opSize === 2) {
          this.setReg16(2, (this.gprLo[0] & 0x8000) ? 0xffff : 0x0000);
        } else {
          this.setReg32(2, this.gprLo[0] < 0 ? -1 : 0);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x9B: FWAIT / WAIT ----
      case 0x9b:
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;

      // ---- 0x9C / 0x9D: PUSHFQ / POPFQ ----
      case 0x9c: {
        const fl = (this.rflags & ~FLAG_RF) | 0x2;
        if (stackSize === 2) this._push16(fl & 0xffff);
        else this._push64(fl, 0);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x9d: {
        if (stackSize === 2) {
          const v = this._pop16();
          this.rflags = (this.rflags & ~0xffff) | (v & 0x7fd5) | 0x2;
        } else {
          this._pop64(this._tmp64);
          this.rflags = (this._tmp64[0] & 0x247fd5) | 0x2;
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x9E / 0x9F: SAHF / LAHF ----
      case 0x9e: {
        const ah = (this.gprLo[0] >>> 8) & 0xff;
        this.rflags = (this.rflags & ~0xd5) | (ah & 0xd5) | 0x2;
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x9f: {
        const ah = (this.rflags & 0xd5) | 0x02;
        this.gprLo[0] = (this.gprLo[0] & ~0xff00) | (ah << 8);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0xA0..0xA3: MOV AL/rAX, moffs and MOV moffs, AL/rAX ----
      case 0xa0: case 0xa1: case 0xa2: case 0xa3: {
        let mLo = this._fetchI32();
        let mHi = p67 ? 0 : this._fetchI32();
        if (segOverride === 0x64) {
          const s = (mLo + this.fsBaseLo) | 0;
          const c = (s >>> 0) < (mLo >>> 0) ? 1 : 0;
          mLo = s; mHi = (mHi + this.fsBaseHi + c) | 0;
        } else if (segOverride === 0x65) {
          const s = (mLo + this.gsBaseLo) | 0;
          const c = (s >>> 0) < (mLo >>> 0) ? 1 : 0;
          mLo = s; mHi = (mHi + this.gsBaseHi + c) | 0;
        }
        if (op === 0xa0) this.setReg8(0, this.mem.read8(mLo, mHi), false);
        else if (op === 0xa2) this.mem.write8(mLo, mHi, this.gprLo[0] & 0xff);
        else if (op === 0xa1) {
          if (opSize === 8) { this.mem.read64(mLo, mHi, this._tmp64); this.gprLo[0] = this._tmp64[0]; this.gprHi[0] = this._tmp64[1]; }
          else if (opSize === 2) this.setReg16(0, this.mem.read16(mLo, mHi));
          else this.setReg32(0, this.mem.read32(mLo, mHi));
        } else {
          if (opSize === 8) this.mem.write64(mLo, mHi, this.gprLo[0], this.gprHi[0]);
          else if (opSize === 2) this.mem.write16(mLo, mHi, this.getReg16(0));
          else this.mem.write32(mLo, mHi, this.getReg32(0));
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0xA4..0xAF: String ops (MOVS/CMPS/STOS/LODS/SCAS) + TEST AL/rAX, imm ----
      case 0xa4: case 0xa5: // MOVS
      case 0xa6: case 0xa7: // CMPS
      case 0xaa: case 0xab: // STOS
      case 0xac: case 0xad: // LODS
      case 0xae: case 0xaf: // SCAS
        this._execStringOp(op, opSize, p67, rep, segOverride);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;

      case 0xa8: { // TEST AL, imm8
        const imm = this._fetchU8();
        this.rflags = setLogicFlags32(this.rflags, (this.gprLo[0] & 0xff) & imm, 1);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0xa9: { // TEST rAX, imm16/32
        if (opSize === 8) {
          const imm = this._fetchI32();
          this.rflags = setLogicFlags64(this.rflags, this.gprLo[0] & imm, this.gprHi[0] & (imm < 0 ? -1 : 0));
        } else if (opSize === 2) {
          this.rflags = setLogicFlags32(this.rflags, this.getReg16(0) & this._fetchU16(), 2);
        } else {
          this.rflags = setLogicFlags32(this.rflags, this.getReg32(0) & this._fetchU32(), 4);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0xB0..0xB7: MOV r8, imm8 ----
      case 0xb0: case 0xb1: case 0xb2: case 0xb3:
      case 0xb4: case 0xb5: case 0xb6: case 0xb7: {
        const reg = (op & 7) | (rexB ? 8 : 0);
        this.setReg8(reg, this._fetchU8(), hasRex);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0xB8..0xBF: MOV r16/32/64, imm16/32/64 ----
      case 0xb8: case 0xb9: case 0xba: case 0xbb:
      case 0xbc: case 0xbd: case 0xbe: case 0xbf: {
        const reg = (op & 7) | (rexB ? 8 : 0);
        if (opSize === 8) {
          const lo = this._fetchI32();
          const hi = this._fetchI32();
          this.gprLo[reg] = lo;
          this.gprHi[reg] = hi;
        } else if (opSize === 2) {
          this.setReg16(reg, this._fetchU16());
        } else {
          this.setReg32(reg, this._fetchU32());
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0xC0/C1, 0xD0..0xD3: Group 2 Shifts & Rotates ----
      case 0xc0: case 0xd0: case 0xd2: {
        const immLen = op === 0xc0 ? 1 : 0;
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, immLen);
        const count = op === 0xc0 ? this._fetchU8() : (op === 0xd0 ? 1 : (this.gprLo[1] & 0xff));
        const val = BigInt(this._readRm32(m, 1, hasRex));
        const res = this._execShift(m.reg & 7, val, count, 8);
        this._writeRm32(m, 1, Number(res), hasRex);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0xc1: case 0xd1: case 0xd3: {
        const immLen = op === 0xc1 ? 1 : 0;
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, immLen);
        const count = op === 0xc1 ? this._fetchU8() : (op === 0xd1 ? 1 : (this.gprLo[1] & 0xff));
        const shiftOp = m.reg & 7;
        if (opSize === 8) {
          const c64 = count & 0x3f;
          if (c64 !== 0) {
            this._readRm64(m, this._tmp64);
            const lo = this._tmp64[0] | 0;
            const hi = this._tmp64[1] | 0;
            if (shiftOp === 4 || shiftOp === 6) { // SHL 64 fast path (allocation-free)
              let rLo, rHi, cf;
              if (c64 < 32) {
                cf = (hi >>> (32 - c64)) & 1;
                rHi = (hi << c64) | (lo >>> (32 - c64));
                rLo = lo << c64;
              } else {
                cf = (lo >>> (64 - c64)) & 1;
                rHi = lo << (c64 - 32);
                rLo = 0;
              }
              let f = this.rflags & ~ARITH_FLAGS_MASK;
              if (cf) f |= FLAG_CF;
              if (c64 === 1 && (((rHi >>> 31) ^ cf) !== 0)) f |= FLAG_OF;
              if (rLo === 0 && rHi === 0) f |= FLAG_ZF;
              if (rHi < 0) f |= FLAG_SF;
              f |= PARITY_TABLE[rLo & 0xff];
              this.rflags = f;
              this._writeRm64(m, rLo, rHi);
            } else if (shiftOp === 5) { // SHR 64 fast path
              let rLo, rHi, cf;
              if (c64 < 32) {
                cf = (lo >>> (c64 - 1)) & 1;
                rLo = (lo >>> c64) | (hi << (32 - c64));
                rHi = hi >>> c64;
              } else if (c64 === 32) {
                cf = (lo >>> 31) & 1;
                rLo = hi;
                rHi = 0;
              } else {
                cf = (hi >>> (c64 - 33)) & 1;
                rLo = hi >>> (c64 - 32);
                rHi = 0;
              }
              let f = this.rflags & ~ARITH_FLAGS_MASK;
              if (cf) f |= FLAG_CF;
              if (c64 === 1 && hi < 0) f |= FLAG_OF;
              if (rLo === 0 && rHi === 0) f |= FLAG_ZF;
              if (rHi < 0) f |= FLAG_SF;
              f |= PARITY_TABLE[rLo & 0xff];
              this.rflags = f;
              this._writeRm64(m, rLo, rHi);
            } else if (shiftOp === 7) { // SAR 64 fast path
              let rLo, rHi, cf;
              if (c64 < 32) {
                cf = (lo >>> (c64 - 1)) & 1;
                rLo = (lo >>> c64) | (hi << (32 - c64));
                rHi = hi >> c64;
              } else if (c64 === 32) {
                cf = (lo >>> 31) & 1;
                rLo = hi;
                rHi = hi < 0 ? -1 : 0;
              } else {
                cf = (hi >> (c64 - 33)) & 1;
                rLo = hi >> (c64 - 32);
                rHi = hi < 0 ? -1 : 0;
              }
              let f = this.rflags & ~ARITH_FLAGS_MASK;
              if (cf) f |= FLAG_CF;
              if (rLo === 0 && rHi === 0) f |= FLAG_ZF;
              if (rHi < 0) f |= FLAG_SF;
              f |= PARITY_TABLE[rLo & 0xff];
              this.rflags = f;
              this._writeRm64(m, rLo, rHi);
            } else if (shiftOp === 1) { // ROR 64 fast path (used heavily in TempleOS XLATB loop!)
              let rLo, rHi;
              if (c64 < 32) {
                rLo = (lo >>> c64) | (hi << (32 - c64));
                rHi = (hi >>> c64) | (lo << (32 - c64));
              } else if (c64 === 32) {
                rLo = hi;
                rHi = lo;
              } else {
                const s = c64 - 32;
                rLo = (hi >>> s) | (lo << (32 - s));
                rHi = (lo >>> s) | (hi << (32 - s));
              }
              const cf = (rHi >>> 31) & 1;
              let f = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (cf ? FLAG_CF : 0);
              if (c64 === 1 && ((cf ^ ((rHi >>> 30) & 1)) !== 0)) f |= FLAG_OF;
              this.rflags = f;
              this._writeRm64(m, rLo, rHi);
            } else {
              const val = (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
              const res = this._execShift(shiftOp, val, count, 64);
              this._writeRm64(m, Number(res & 0xffffffffn) | 0, Number((res >> 32n) & 0xffffffffn) | 0);
            }
          }
        } else if (opSize === 4 && (shiftOp === 4 || shiftOp === 6 || shiftOp === 5 || shiftOp === 7)) {
          const c32 = count & 0x1f;
          if (c32 !== 0) {
            const v = this._readRm32(m, 4, hasRex) | 0;
            let res, cf, of = 0;
            if (shiftOp === 4 || shiftOp === 6) {
              cf = (v >>> (32 - c32)) & 1;
              res = v << c32;
              if (c32 === 1) of = ((res >>> 31) ^ cf) & 1;
            } else if (shiftOp === 5) {
              cf = (v >>> (c32 - 1)) & 1;
              res = v >>> c32;
              if (c32 === 1) of = (v >>> 31) & 1;
            } else {
              cf = (v >> (c32 - 1)) & 1;
              res = v >> c32;
              of = 0;
            }
            let f = this.rflags & ~ARITH_FLAGS_MASK;
            if (cf) f |= FLAG_CF;
            if (of) f |= FLAG_OF;
            if (res === 0) f |= FLAG_ZF;
            if (res < 0) f |= FLAG_SF;
            f |= PARITY_TABLE[res & 0xff];
            this.rflags = f;
            this._writeRm32(m, 4, res, hasRex);
          }
        } else {
          const val = BigInt(this._readRm32(m, opSize, hasRex));
          const res = this._execShift(shiftOp, val, count, opSize * 8);
          this._writeRm32(m, opSize, Number(res), hasRex);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0xC2 / 0xC3: RET near ----
      case 0xc2: {
        const imm16 = this._fetchU16();
        this._pop64(this._tmp64);
        this._addI32To64(this.gprLo[4], this.gprHi[4], imm16, this._tmp64b);
        this.gprLo[4] = this._tmp64b[0];
        this.gprHi[4] = this._tmp64b[1];
        this.ripLo = this._tmp64[0];
        this.ripHi = this._tmp64[1];
        return;
      }
      case 0xc3: {
        this._pop64(this._tmp64);
        this.ripLo = this._tmp64[0];
        this.ripHi = this._tmp64[1];
        return;
      }

      // ---- 0xC6 / 0xC7: MOV r/m, imm ----
      case 0xc6: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 1);
        if ((m.reg & 7) !== 0) throw this.makeUnsupportedError(`Unsupported 0xC6 /${m.reg & 7}`);
        const imm = this._fetchU8();
        this._writeRm32(m, 1, imm, hasRex);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0xc7: {
        const immLen = opSize === 2 ? 2 : 4;
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, immLen);
        if ((m.reg & 7) !== 0) throw this.makeUnsupportedError(`Unsupported 0xC7 /${m.reg & 7}`);
        if (opSize === 8) {
          const imm = this._fetchI32();
          this._writeRm64(m, imm, imm < 0 ? -1 : 0);
        } else if (opSize === 2) {
          this._writeRm32(m, 2, this._fetchU16(), hasRex);
        } else {
          this._writeRm32(m, 4, this._fetchU32(), hasRex);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0xC8 / 0xC9: ENTER / LEAVE ----
      case 0xc8: {
        const allocSize = this._fetchU16();
        const nesting = this._fetchU8() & 0x1f;
        this._push64(this.gprLo[5], this.gprHi[5]);
        const frameLo = this.gprLo[4];
        const frameHi = this.gprHi[4];
        if (nesting > 0) {
          for (let i = 1; i < nesting; i++) {
            this._addI32To64(this.gprLo[5], this.gprHi[5], -8, this._tmp64);
            this.gprLo[5] = this._tmp64[0]; this.gprHi[5] = this._tmp64[1];
            this.mem.read64(this.gprLo[5], this.gprHi[5], this._tmp64b);
            this._push64(this._tmp64b[0], this._tmp64b[1]);
          }
          this._push64(frameLo, frameHi);
        }
        this.gprLo[5] = frameLo;
        this.gprHi[5] = frameHi;
        this._addI32To64(this.gprLo[4], this.gprHi[4], -allocSize, this._tmp64);
        this.gprLo[4] = this._tmp64[0];
        this.gprHi[4] = this._tmp64[1];
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0xc9: {
        this.gprLo[4] = this.gprLo[5];
        this.gprHi[4] = this.gprHi[5];
        this._pop64(this._tmp64);
        this.gprLo[5] = this._tmp64[0];
        this.gprHi[5] = this._tmp64[1];
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0xCC / 0xCD / 0xCF: INT3 / INT imm8 / IRETQ ----
      case 0xcc: {
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        this.deliverInterrupt(3, { isHardware: false });
        return;
      }
      case 0xcd: {
        const vec = this._fetchU8();
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        this.deliverInterrupt(vec, { isHardware: false });
        return;
      }
      case 0xcf: { // IRETQ
        this._pop64(this._tmp64);
        const newRipLo = this._tmp64[0];
        const newRipHi = this._tmp64[1];
        this._pop64(this._tmp64);
        const newCs = this._tmp64[0] & 0xffff;
        this._pop64(this._tmp64);
        const newRflags = (this._tmp64[0] & 0x247fd5) | 0x2;
        this._pop64(this._tmp64);
        const newRspLo = this._tmp64[0];
        const newRspHi = this._tmp64[1];
        this._pop64(this._tmp64);
        const newSs = this._tmp64[0] & 0xffff;

        this.ripLo = newRipLo;
        this.ripHi = newRipHi;
        this.segSel[1] = newCs;
        this.rflags = newRflags;
        this.gprLo[4] = newRspLo;
        this.gprHi[4] = newRspHi;
        this.segSel[2] = newSs;
        return;
      }

      // ---- 0xD7: XLAT / XLATB (AL = [RBX + ZeroExt(AL)]) ----
      case 0xd7: {
        const al = this.gprLo[0] & 0xff;
        let aLo = (this.gprLo[3] + al) | 0;
        let aHi = p67 ? 0 : (this.gprHi[3] + ((aLo >>> 0) < (this.gprLo[3] >>> 0) ? 1 : 0)) | 0;
        if (segOverride === 0x64) {
          const s = (aLo + this.fsBaseLo) | 0;
          const c = (s >>> 0) < (aLo >>> 0) ? 1 : 0;
          aLo = s; aHi = (aHi + this.fsBaseHi + c) | 0;
        } else if (segOverride === 0x65) {
          const s = (aLo + this.gsBaseLo) | 0;
          const c = (s >>> 0) < (aLo >>> 0) ? 1 : 0;
          aLo = s; aHi = (aHi + this.gsBaseHi + c) | 0;
        }
        this.setReg8(0, this.mem.read8(aLo, aHi), false);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0xD8..0xDF: x87 FPU Escape Opcodes ----
      case 0xd8: case 0xd9: case 0xda: case 0xdb:
      case 0xdc: case 0xdd: case 0xde: case 0xdf: {
        const m = this._decodeModRm(false, rexX, rexB, segOverride, p67, 0);
        execX87(this, op, m.modrm, this._ea[0], this._ea[1], m.isMem);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0xE0..0xE3: LOOPNE / LOOPE / LOOP / JRCXZ ----
      case 0xe0: case 0xe1: case 0xe2: case 0xe3: {
        const rel = this._fetchI8();
        let take = false;
        if (op === 0xe3) {
          take = p67 ? (this.gprLo[1] === 0) : (this.gprLo[1] === 0 && this.gprHi[1] === 0);
        } else {
          if (p67) {
            const c = (this.gprLo[1] - 1) | 0;
            this.setReg32(1, c);
            take = c !== 0;
          } else {
            const oldLo = this.gprLo[1];
            const nLo = (oldLo - 1) | 0;
            const nHi = oldLo === 0 ? ((this.gprHi[1] - 1) | 0) : this.gprHi[1];
            this.gprLo[1] = nLo;
            this.gprHi[1] = nHi;
            take = (nLo !== 0 || nHi !== 0);
          }
          if (op === 0xe0) take = take && ((this.rflags & FLAG_ZF) === 0);
          else if (op === 0xe1) take = take && ((this.rflags & FLAG_ZF) !== 0);
        }
        if (take) {
          this._addI32To64(this._fLo, this._fHi, rel, this._tmp64);
          this.ripLo = this._tmp64[0];
          this.ripHi = this._tmp64[1];
        } else {
          this.ripLo = this._fLo;
          this.ripHi = this._fHi;
        }
        return;
      }

      // ---- 0xE4..0xE7, 0xEC..0xEF: IN / OUT ----
      case 0xe4: case 0xe5: case 0xec: case 0xed: {
        const port = (op === 0xe4 || op === 0xe5) ? this._fetchU8() : (this.gprLo[2] & 0xffff);
        const width = (op & 1) === 0 ? 1 : (p66 ? 2 : 4);
        const val = this.io.read(port, width, this.virtualTimeNs);
        if (width === 1) this.setReg8(0, val, false);
        else if (width === 2) this.setReg16(0, val);
        else this.setReg32(0, val);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0xe6: case 0xe7: case 0xee: case 0xef: {
        const port = (op === 0xe6 || op === 0xe7) ? this._fetchU8() : (this.gprLo[2] & 0xffff);
        const width = (op & 1) === 0 ? 1 : (p66 ? 2 : 4);
        const val = width === 1 ? (this.gprLo[0] & 0xff) : (width === 2 ? this.getReg16(0) : this.getReg32(0));
        this.io.write(port, width, val, this.virtualTimeNs);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0xE8 / 0xE9 / 0xEB: CALL rel32, JMP rel32, JMP rel8 ----
      case 0xe8: {
        const rel = this._fetchI32();
        this._push64(this._fLo, this._fHi);
        this._addI32To64(this._fLo, this._fHi, rel, this._tmp64);
        this.ripLo = this._tmp64[0];
        this.ripHi = this._tmp64[1];
        return;
      }
      case 0xe9: {
        const rel = this._fetchI32();
        this._addI32To64(this._fLo, this._fHi, rel, this._tmp64);
        this.ripLo = this._tmp64[0];
        this.ripHi = this._tmp64[1];
        return;
      }
      case 0xeb: {
        const rel = this._fetchI8();
        this._addI32To64(this._fLo, this._fHi, rel, this._tmp64);
        this.ripLo = this._tmp64[0];
        this.ripHi = this._tmp64[1];
        return;
      }

      // ---- 0xF4..0xFD: HLT, CMC, CLC, STC, CLI, STI, CLD, STD ----
      case 0xf4: // HLT
        this.halted = true;
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      case 0xf5: // CMC
        this.rflags ^= FLAG_CF;
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      case 0xf8: // CLC
        this.rflags &= ~FLAG_CF;
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      case 0xf9: // STC
        this.rflags |= FLAG_CF;
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      case 0xfa: // CLI
        this.rflags &= ~FLAG_IF;
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      case 0xfb: // STI (inhibits external IRQ for 1 instruction if IF was 0)
        if ((this.rflags & FLAG_IF) === 0) {
          this.interruptShadow = true;
        }
        this.rflags |= FLAG_IF;
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      case 0xfc: // CLD
        this.rflags &= ~FLAG_DF;
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      case 0xfd: // STD
        this.rflags |= FLAG_DF;
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;

      // ---- 0xF6 / 0xF7: Group 3 (TEST/NOT/NEG/MUL/IMUL/DIV/IDIV) ----
      case 0xf6:
      case 0xf7:
        this._execGroup3(op, opSize, hasRex, rexR, rexX, rexB, segOverride, p67);
        return;

      // ---- 0xFE / 0xFF: Group 4 & Group 5 (INC/DEC/CALL/JMP/PUSH) ----
      case 0xfe: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const sub = m.reg & 7;
        const a = this._readRm32(m, 1, hasRex);
        if (sub === 0) {
          const r = (a + 1) & 0xff;
          this.rflags = setIncFlags32(this.rflags, a, r, 1);
          this._writeRm32(m, 1, r, hasRex);
        } else if (sub === 1) {
          const r = (a - 1) & 0xff;
          this.rflags = setDecFlags32(this.rflags, a, r, 1);
          this._writeRm32(m, 1, r, hasRex);
        } else {
          throw this.makeUnsupportedError(`Unsupported 0xFE /${sub}`);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0xff: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const sub = m.reg & 7;
        switch (sub) {
          case 0: // INC r/m
            if (opSize === 8) {
              this._readRm64(m, this._tmp64);
              const aLo = this._tmp64[0], aHi = this._tmp64[1];
              const rLo = (aLo + 1) | 0;
              const rHi = rLo === 0 ? ((aHi + 1) | 0) : aHi;
              this.rflags = setIncFlags64(this.rflags, aLo, aHi, rLo, rHi);
              this._writeRm64(m, rLo, rHi);
            } else {
              const a = this._readRm32(m, opSize, hasRex);
              const r = (a + 1) | 0;
              this.rflags = setIncFlags32(this.rflags, a, r, opSize);
              this._writeRm32(m, opSize, r, hasRex);
            }
            this.ripLo = this._fLo; this.ripHi = this._fHi;
            return;
          case 1: // DEC r/m
            if (opSize === 8) {
              this._readRm64(m, this._tmp64);
              const aLo = this._tmp64[0], aHi = this._tmp64[1];
              const rLo = (aLo - 1) | 0;
              const rHi = aLo === 0 ? ((aHi - 1) | 0) : aHi;
              this.rflags = setDecFlags64(this.rflags, aLo, aHi, rLo, rHi);
              this._writeRm64(m, rLo, rHi);
            } else {
              const a = this._readRm32(m, opSize, hasRex);
              const r = (a - 1) | 0;
              this.rflags = setDecFlags32(this.rflags, a, r, opSize);
              this._writeRm32(m, opSize, r, hasRex);
            }
            this.ripLo = this._fLo; this.ripHi = this._fHi;
            return;
          case 2: // CALL r/m64
            this._readRm64(m, this._tmp64);
            this._push64(this._fLo, this._fHi);
            this.ripLo = this._tmp64[0];
            this.ripHi = this._tmp64[1];
            return;
          case 4: // JMP r/m64
            this._readRm64(m, this._tmp64);
            this.ripLo = this._tmp64[0];
            this.ripHi = this._tmp64[1];
            return;
          case 6: // PUSH r/m64 (or 16)
            if (stackSize === 2) {
              this._push16(this._readRm32(m, 2, hasRex));
            } else {
              this._readRm64(m, this._tmp64);
              this._push64(this._tmp64[0], this._tmp64[1]);
            }
            this.ripLo = this._fLo; this.ripHi = this._fHi;
            return;
          default:
            throw this.makeUnsupportedError(`Unsupported 0xFF /${sub}`);
        }
      }

      default:
        throw this.makeUnsupportedError(`Unsupported opcode 0x${op.toString(16)}`);
    }
  }

  _execGroup3(op, opSize, hasRex, rexR, rexX, rexB, segOverride, p67) {
    // Peek ModR/M reg field to know whether TEST imm follows (for RIP-relative displacement)
    const peekModRm = this.mem.read8(this._fLo, this._fHi);
    const peekSub = (peekModRm >>> 3) & 7;
    const isByte = op === 0xf6;
    const size = isByte ? 1 : opSize;
    const immLen = (peekSub === 0 || peekSub === 1) ? (isByte ? 1 : (opSize === 2 ? 2 : 4)) : 0;
    const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, immLen);
    const sub = m.reg & 7;

    switch (sub) {
      case 0:
      case 1: { // TEST r/m, imm
        if (size === 8) {
          const imm = this._fetchI32();
          this._readRm64(m, this._tmp64);
          this.rflags = setLogicFlags64(this.rflags, this._tmp64[0] & imm, this._tmp64[1] & (imm < 0 ? -1 : 0));
        } else {
          const imm = size === 1 ? this._fetchU8() : (size === 2 ? this._fetchU16() : this._fetchU32());
          const a = this._readRm32(m, size, hasRex);
          this.rflags = setLogicFlags32(this.rflags, a & imm, size);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 2: { // NOT r/m (flags unaffected)
        if (size === 8) {
          this._readRm64(m, this._tmp64);
          this._writeRm64(m, ~this._tmp64[0], ~this._tmp64[1]);
        } else {
          this._writeRm32(m, size, ~this._readRm32(m, size, hasRex), hasRex);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 3: { // NEG r/m
        if (size === 8) {
          this._readRm64(m, this._tmp64);
          this._execAlu64(5, 0, 0, this._tmp64[0], this._tmp64[1], this._tmp64b);
          this._writeRm64(m, this._tmp64b[0], this._tmp64b[1]);
        } else {
          const a = this._readRm32(m, size, hasRex);
          const r = this._execAlu32(5, 0, a, size);
          this._writeRm32(m, size, r, hasRex);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 4: { // MUL r/m (unsigned)
        if (size === 1) {
          const a = this.gprLo[0] & 0xff;
          const b = this._readRm32(m, 1, hasRex) & 0xff;
          const prod = (a * b) & 0xffff;
          this.setReg16(0, prod);
          const hiNonZero = (prod >>> 8) !== 0;
          this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (hiNonZero ? (FLAG_CF | FLAG_OF) : 0);
        } else if (size === 2) {
          const prod = (this.getReg16(0) * this._readRm32(m, 2, hasRex)) >>> 0;
          this.setReg16(0, prod & 0xffff);
          this.setReg16(2, (prod >>> 16) & 0xffff);
          const hiNonZero = (prod >>> 16) !== 0;
          this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (hiNonZero ? (FLAG_CF | FLAG_OF) : 0);
        } else if (size === 4) {
          const b = this._readRm32(m, 4, hasRex);
          mul64Unsigned(this.gprLo[0], 0, b | 0, 0, this._mulOut);
          this.setReg32(0, this._mulOut[0] >>> 0);
          this.setReg32(2, this._mulOut[1] >>> 0);
          const hiNonZero = this._mulOut[1] !== 0;
          this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (hiNonZero ? (FLAG_CF | FLAG_OF) : 0);
        } else {
          this._readRm64(m, this._tmp64);
          const hiNonZero = mul64Unsigned(this.gprLo[0], this.gprHi[0], this._tmp64[0], this._tmp64[1], this._mulOut);
          this.gprLo[0] = this._mulOut[0]; this.gprHi[0] = this._mulOut[1];
          this.gprLo[2] = this._mulOut[2]; this.gprHi[2] = this._mulOut[3];
          this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (hiNonZero ? (FLAG_CF | FLAG_OF) : 0);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 5: { // IMUL r/m (signed)
        if (size === 1) {
          const a = (this.gprLo[0] << 24) >> 24;
          const b = (this._readRm32(m, 1, hasRex) << 24) >> 24;
          const prod = a * b;
          this.setReg16(0, prod & 0xffff);
          const ov = ((prod << 24) >> 24) !== prod;
          this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (ov ? (FLAG_CF | FLAG_OF) : 0);
        } else if (size === 2) {
          const a = (this.getReg16(0) << 16) >> 16;
          const b = (this._readRm32(m, 2, hasRex) << 16) >> 16;
          const prod = a * b;
          this.setReg16(0, prod & 0xffff);
          this.setReg16(2, (prod >>> 16) & 0xffff);
          const ov = ((prod << 16) >> 16) !== prod;
          this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (ov ? (FLAG_CF | FLAG_OF) : 0);
        } else if (size === 4) {
          const a = this.gprLo[0];
          const b = this._readRm32(m, 4, hasRex) | 0;
          mul64Signed(a, a < 0 ? -1 : 0, b, b < 0 ? -1 : 0, this._mulOut);
          this.setReg32(0, this._mulOut[0] >>> 0);
          this.setReg32(2, this._mulOut[1] >>> 0);
          const ov = this._mulOut[1] !== (this._mulOut[0] < 0 ? -1 : 0);
          this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (ov ? (FLAG_CF | FLAG_OF) : 0);
        } else {
          this._readRm64(m, this._tmp64);
          const ov = mul64Signed(this.gprLo[0], this.gprHi[0], this._tmp64[0], this._tmp64[1], this._mulOut);
          this.gprLo[0] = this._mulOut[0]; this.gprHi[0] = this._mulOut[1];
          this.gprLo[2] = this._mulOut[2]; this.gprHi[2] = this._mulOut[3];
          this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (ov ? (FLAG_CF | FLAG_OF) : 0);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 6: { // DIV r/m (unsigned)
        if (size === 1) {
          const d = this._readRm32(m, 1, hasRex) & 0xff;
          const num = this.getReg16(0);
          if (d === 0 || Math.floor(num / d) > 0xff) {
            this.deliverInterrupt(0, { isHardware: false });
            return;
          }
          const q = Math.floor(num / d) & 0xff;
          const r = (num % d) & 0xff;
          this.setReg16(0, q | (r << 8));
        } else if (size === 2) {
          const d = this._readRm32(m, 2, hasRex) & 0xffff;
          const num = ((this.getReg16(2) << 16) | this.getReg16(0)) >>> 0;
          if (d === 0 || Math.floor(num / d) > 0xffff) {
            this.deliverInterrupt(0, { isHardware: false });
            return;
          }
          this.setReg16(0, Math.floor(num / d));
          this.setReg16(2, num % d);
        } else if (size === 4) {
          const d = BigInt(this._readRm32(m, 4, hasRex));
          const num = (BigInt(this.getReg32(2)) << 32n) | BigInt(this.getReg32(0));
          if (d === 0n || (num / d) > 0xffffffffn) {
            this.deliverInterrupt(0, { isHardware: false });
            return;
          }
          this.setReg32(0, Number(num / d));
          this.setReg32(2, Number(num % d));
        } else {
          this._readRm64(m, this._tmp64);
          if (div64Unsigned(this.gprLo[0], this.gprHi[0], this._tmp64[0], this._tmp64[1], this.gprLo[2], this.gprHi[2], this._mulOut) < 0) {
            this.deliverInterrupt(0, { isHardware: false });
            return;
          }
          this.gprLo[0] = this._mulOut[0]; this.gprHi[0] = this._mulOut[1];
          this.gprLo[2] = this._mulOut[2]; this.gprHi[2] = this._mulOut[3];
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 7: { // IDIV r/m (signed)
        if (size === 1) {
          const d = (this._readRm32(m, 1, hasRex) << 24) >> 24;
          const num = (this.getReg16(0) << 16) >> 16;
          if (d === 0) { this.deliverInterrupt(0, { isHardware: false }); return; }
          const q = Math.trunc(num / d);
          if (q < -128 || q > 127) { this.deliverInterrupt(0, { isHardware: false }); return; }
          const r = num - q * d;
          this.setReg16(0, (q & 0xff) | ((r & 0xff) << 8));
        } else if (size === 2) {
          const d = (this._readRm32(m, 2, hasRex) << 16) >> 16;
          const num = (this.getReg16(2) << 16) | this.getReg16(0);
          if (d === 0) { this.deliverInterrupt(0, { isHardware: false }); return; }
          const q = Math.trunc(num / d);
          if (q < -32768 || q > 32767) { this.deliverInterrupt(0, { isHardware: false }); return; }
          const r = num - q * d;
          this.setReg16(0, q & 0xffff);
          this.setReg16(2, r & 0xffff);
        } else if (size === 4) {
          const d = BigInt(this._readRm32(m, 4, hasRex) | 0);
          const num = BigInt.asIntN(64, (BigInt(this.getReg32(2)) << 32n) | BigInt(this.getReg32(0)));
          if (d === 0n) { this.deliverInterrupt(0, { isHardware: false }); return; }
          const q = num / d;
          if (q < -2147483648n || q > 2147483647n) { this.deliverInterrupt(0, { isHardware: false }); return; }
          const r = num % d;
          this.setReg32(0, Number(BigInt.asUintN(32, q)));
          this.setReg32(2, Number(BigInt.asUintN(32, r)));
        } else {
          this._readRm64(m, this._tmp64);
          if (div64Signed(this.gprLo[0], this.gprHi[0], this._tmp64[0], this._tmp64[1], this.gprLo[2], this.gprHi[2], this._mulOut) < 0) {
            this.deliverInterrupt(0, { isHardware: false });
            return;
          }
          this.gprLo[0] = this._mulOut[0]; this.gprHi[0] = this._mulOut[1];
          this.gprLo[2] = this._mulOut[2]; this.gprHi[2] = this._mulOut[3];
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
    }
  }

  _execStringOp(op, opSize, p67, rep, segOverride) {
    const size = (op & 1) === 0 ? 1 : opSize;
    const step = (this.rflags & FLAG_DF) ? -size : size;
    const hasRep = rep !== 0;

    let count = 1;
    if (hasRep) {
      if (p67) {
        count = this.gprLo[1] >>> 0;
      } else {
        const hi = this.gprHi[1] >>> 0;
        if (hi !== 0) {
          throw this.makeUnsupportedError(`Unreasonably huge REP count RCX=0x${hex64(this.gprLo[1], this.gprHi[1])}`);
        }
        count = this.gprLo[1] >>> 0;
      }
      if (count === 0) return;
    }

    const srcBaseLo = segOverride === 0x64 ? this.fsBaseLo : (segOverride === 0x65 ? this.gsBaseLo : 0);
    const srcBaseHi = segOverride === 0x64 ? this.fsBaseHi : (segOverride === 0x65 ? this.gsBaseHi : 0);

    let rsiLo = this.gprLo[6], rsiHi = p67 ? 0 : this.gprHi[6];
    let rdiLo = this.gprLo[7], rdiHi = p67 ? 0 : this.gprHi[7];

    const kind = op & 0xfe;
    let done = 0;

    if (kind === 0xa4) { // MOVS
      // Fast page-chunked RAM copy when forward, non-segmented, and aligned/bulk
      if (hasRep && !p67 && !segOverride && step > 0 && count >= 4) {
        while (done < count) {
          const sPhys = this.mem.translateFast(rsiLo, rsiHi, false);
          const dPhys = this.mem.translateFast(rdiLo, rdiHi, true);
          if (sPhys < 0 || dPhys < 0) break;
          const sRem = 4096 - (rsiLo & 0xfff);
          const dRem = 4096 - (rdiLo & 0xfff);
          const maxBytes = Math.min((count - done) * size, sRem, dRem);
          const elems = Math.floor(maxBytes / size);
          if (elems <= 0) break;
          const bytes = elems * size;
          // Forward byte-by-byte semantics match copyWithin unless dPhys > sPhys && dPhys < sPhys + bytes
          if (dPhys > sPhys && dPhys < sPhys + bytes) break;
          this.mem.ram.copyWithin(dPhys, sPhys, sPhys + bytes);
          if (this.mem.codePages[dPhys >>> 12]) this.mem._notifyWrite(dPhys);
          done += elems;
          const ns = (rsiLo + bytes) | 0;
          rsiHi = (rsiHi + ((ns >>> 0) < (rsiLo >>> 0) ? 1 : 0)) | 0;
          rsiLo = ns;
          const nd = (rdiLo + bytes) | 0;
          rdiHi = (rdiHi + ((nd >>> 0) < (rdiLo >>> 0) ? 1 : 0)) | 0;
          rdiLo = nd;
        }
      }
      for (; done < count; done++) {
        let sLo = rsiLo, sHi = rsiHi;
        if (segOverride) {
          sLo = (rsiLo + srcBaseLo) | 0;
          sHi = (rsiHi + srcBaseHi + ((sLo >>> 0) < (rsiLo >>> 0) ? 1 : 0)) | 0;
        }
        if (size === 1) this.mem.write8(rdiLo, rdiHi, this.mem.read8(sLo, sHi));
        else if (size === 2) this.mem.write16(rdiLo, rdiHi, this.mem.read16(sLo, sHi));
        else if (size === 4) this.mem.write32(rdiLo, rdiHi, this.mem.read32(sLo, sHi));
        else {
          this.mem.read64(sLo, sHi, this._tmp64);
          this.mem.write64(rdiLo, rdiHi, this._tmp64[0], this._tmp64[1]);
        }
        if (p67) {
          rsiLo = (rsiLo + step) | 0;
          rdiLo = (rdiLo + step) | 0;
        } else {
          const ns = (rsiLo + step) | 0;
          rsiHi = (rsiHi + (step < 0 ? -1 : 0) + ((ns >>> 0) < (rsiLo >>> 0) ? 1 : 0)) | 0;
          rsiLo = ns;
          const nd = (rdiLo + step) | 0;
          rdiHi = (rdiHi + (step < 0 ? -1 : 0) + ((nd >>> 0) < (rdiLo >>> 0) ? 1 : 0)) | 0;
          rdiLo = nd;
        }
      }
      this.gprLo[6] = rsiLo; this.gprHi[6] = rsiHi;
      this.gprLo[7] = rdiLo; this.gprHi[7] = rdiHi;
    } else if (kind === 0xaa) { // STOS
      const aLo = this.gprLo[0];
      const aHi = this.gprHi[0];
      // Fast page-chunked RAM fill for REP STOSB and uniform-byte REP STOSQ/D (e.g. MemSet 0 / 0xFF)
      const b0 = aLo & 0xff;
      const uniformByte = size === 1 || (
        ((aLo === 0 && aHi === 0) || (aLo === -1 && aHi === -1) ||
         (((b0 | (b0 << 8) | (b0 << 16) | (b0 << 24)) | 0) === aLo && (size < 8 || aLo === aHi)))
      );
      if (hasRep && !p67 && step > 0 && count >= 4 && uniformByte) {
        while (done < count) {
          const dPhys = this.mem.translateFast(rdiLo, rdiHi, true);
          if (dPhys < 0) break;
          const dRem = 4096 - (rdiLo & 0xfff);
          const elems = Math.floor(Math.min((count - done) * size, dRem) / size);
          if (elems <= 0) break;
          const bytes = elems * size;
          this.mem.ram.fill(b0, dPhys, dPhys + bytes);
          if (this.mem.codePages[dPhys >>> 12]) this.mem._notifyWrite(dPhys);
          done += elems;
          const nd = (rdiLo + bytes) | 0;
          rdiHi = (rdiHi + ((nd >>> 0) < (rdiLo >>> 0) ? 1 : 0)) | 0;
          rdiLo = nd;
        }
      }
      for (; done < count; done++) {
        if (size === 1) this.mem.write8(rdiLo, rdiHi, aLo & 0xff);
        else if (size === 2) this.mem.write16(rdiLo, rdiHi, aLo & 0xffff);
        else if (size === 4) this.mem.write32(rdiLo, rdiHi, aLo >>> 0);
        else this.mem.write64(rdiLo, rdiHi, aLo, aHi);
        if (p67) {
          rdiLo = (rdiLo + step) | 0;
        } else {
          const nd = (rdiLo + step) | 0;
          rdiHi = (rdiHi + (step < 0 ? -1 : 0) + ((nd >>> 0) < (rdiLo >>> 0) ? 1 : 0)) | 0;
          rdiLo = nd;
        }
      }
      this.gprLo[7] = rdiLo; this.gprHi[7] = rdiHi;
    } else if (kind === 0xac) { // LODS
      for (; done < count; done++) {
        let sLo = rsiLo, sHi = rsiHi;
        if (segOverride) {
          sLo = (rsiLo + srcBaseLo) | 0;
          sHi = (rsiHi + srcBaseHi + ((sLo >>> 0) < (rsiLo >>> 0) ? 1 : 0)) | 0;
        }
        if (size === 1) this.setReg8(0, this.mem.read8(sLo, sHi), false);
        else if (size === 2) this.setReg16(0, this.mem.read16(sLo, sHi));
        else if (size === 4) this.setReg32(0, this.mem.read32(sLo, sHi));
        else {
          this.mem.read64(sLo, sHi, this._tmp64);
          this.gprLo[0] = this._tmp64[0];
          this.gprHi[0] = this._tmp64[1];
        }
        if (p67) {
          rsiLo = (rsiLo + step) | 0;
        } else {
          const ns = (rsiLo + step) | 0;
          rsiHi = (rsiHi + (step < 0 ? -1 : 0) + ((ns >>> 0) < (rsiLo >>> 0) ? 1 : 0)) | 0;
          rsiLo = ns;
        }
      }
      this.gprLo[6] = rsiLo; this.gprHi[6] = rsiHi;
    } else if (kind === 0xa6) { // CMPS
      for (; done < count; done++) {
        let sLo = rsiLo, sHi = rsiHi;
        if (segOverride) {
          sLo = (rsiLo + srcBaseLo) | 0;
          sHi = (rsiHi + srcBaseHi + ((sLo >>> 0) < (rsiLo >>> 0) ? 1 : 0)) | 0;
        }
        if (size === 8) {
          this.mem.read64(sLo, sHi, this._tmp64);
          this.mem.read64(rdiLo, rdiHi, this._tmp64b);
          this._execAlu64(7, this._tmp64[0], this._tmp64[1], this._tmp64b[0], this._tmp64b[1], this._eaTmp);
        } else {
          const a = size === 1 ? this.mem.read8(sLo, sHi) : (size === 2 ? this.mem.read16(sLo, sHi) : this.mem.read32(sLo, sHi));
          const b = size === 1 ? this.mem.read8(rdiLo, rdiHi) : (size === 2 ? this.mem.read16(rdiLo, rdiHi) : this.mem.read32(rdiLo, rdiHi));
          this._execAlu32(7, a, b, size);
        }
        if (p67) {
          rsiLo = (rsiLo + step) | 0;
          rdiLo = (rdiLo + step) | 0;
        } else {
          const ns = (rsiLo + step) | 0;
          rsiHi = (rsiHi + (step < 0 ? -1 : 0) + ((ns >>> 0) < (rsiLo >>> 0) ? 1 : 0)) | 0;
          rsiLo = ns;
          const nd = (rdiLo + step) | 0;
          rdiHi = (rdiHi + (step < 0 ? -1 : 0) + ((nd >>> 0) < (rdiLo >>> 0) ? 1 : 0)) | 0;
          rdiLo = nd;
        }
        if (rep === 0xf3 && (this.rflags & FLAG_ZF) === 0) { done++; break; }
        if (rep === 0xf2 && (this.rflags & FLAG_ZF) !== 0) { done++; break; }
      }
      this.gprLo[6] = rsiLo; this.gprHi[6] = rsiHi;
      this.gprLo[7] = rdiLo; this.gprHi[7] = rdiHi;
    } else if (kind === 0xae) { // SCAS
      const aLo = this.gprLo[0];
      const aHi = this.gprHi[0];
      for (; done < count; done++) {
        if (size === 8) {
          this.mem.read64(rdiLo, rdiHi, this._tmp64);
          this._execAlu64(7, aLo, aHi, this._tmp64[0], this._tmp64[1], this._eaTmp);
        } else {
          const a = size === 1 ? (aLo & 0xff) : (size === 2 ? (aLo & 0xffff) : (aLo >>> 0));
          const b = size === 1 ? this.mem.read8(rdiLo, rdiHi) : (size === 2 ? this.mem.read16(rdiLo, rdiHi) : this.mem.read32(rdiLo, rdiHi));
          this._execAlu32(7, a, b, size);
        }
        if (p67) {
          rdiLo = (rdiLo + step) | 0;
        } else {
          const nd = (rdiLo + step) | 0;
          rdiHi = (rdiHi + (step < 0 ? -1 : 0) + ((nd >>> 0) < (rdiLo >>> 0) ? 1 : 0)) | 0;
          rdiLo = nd;
        }
        if (rep === 0xf3 && (this.rflags & FLAG_ZF) === 0) { done++; break; }
        if (rep === 0xf2 && (this.rflags & FLAG_ZF) !== 0) { done++; break; }
      }
      this.gprLo[7] = rdiLo; this.gprHi[7] = rdiHi;
    }

    if (hasRep) {
      const rem = (count - done) >>> 0;
      this.gprLo[1] = rem | 0;
      this.gprHi[1] = 0;
      this.repIterations += done;
    }
  }

  // ---- Two-byte 0x0F opcode map ----

  _exec0F(rex, hasRex, rexW, rexR, rexX, rexB, p66, p67, rep, segOverride, opSize) {
    const op2 = this._fetchU8();
    this._lastOp2 = op2;

    switch (op2) {
      // ---- 0x0F 0x00: SLDT / STR / LLDT / LTR / VERR / VERW ----
      case 0x00: {
        const m = this._decodeModRm(false, rexX, rexB, segOverride, p67, 0);
        const sub = (m.modrm >>> 3) & 7;
        if (sub === 0) { // SLDT
          if (m.isMem) this.mem.write16(this._ea[0], this._ea[1], this.ldtrSel);
          else this.setReg16(m.rm, this.ldtrSel);
        } else if (sub === 1) { // STR
          if (m.isMem) this.mem.write16(this._ea[0], this._ea[1], this.trSel);
          else this.setReg16(m.rm, this.trSel);
        } else if (sub === 2) { // LLDT
          this.ldtrSel = m.isMem ? this.mem.read16(this._ea[0], this._ea[1]) : this.getReg16(m.rm);
        } else if (sub === 3) { // LTR
          this.trSel = m.isMem ? this.mem.read16(this._ea[0], this._ea[1]) : this.getReg16(m.rm);
          // Read 16-byte 64-bit TSS descriptor from GDT
          const gdtOff = this.trSel & 0xfff8;
          const a = this._eaTmp;
          this._addI32To64(this.gdtrBaseLo, this.gdtrBaseHi, gdtOff, a);
          this.mem.read64(a[0], a[1], this._tmp64);
          this._addI32To64(a[0], a[1], 8, this._eaTmp2);
          this.mem.read64(this._eaTmp2[0], this._eaTmp2[1], this._tmp64b);
          const lo = this._tmp64[0] >>> 0;
          const hi = this._tmp64[1] >>> 0;
          this.trBaseLo = (((lo >>> 16) & 0xffff) | ((hi & 0xff) << 16) | (hi & 0xff000000)) | 0;
          this.trBaseHi = this._tmp64b[0];
          this.trLimit = (lo & 0xffff) | (hi & 0x000f0000);
        } else {
          throw this.makeUnsupportedError(`Unsupported 0x0F 0x00 /${sub}`);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0x01: SGDT / SIDT / LGDT / LIDT / INVLPG / SWAPGS / RDTSCP ----
      case 0x01: {
        const m = this._decodeModRm(false, rexX, rexB, segOverride, p67, 0);
        if (m.modrm === 0xf8) { // SWAPGS
          const tLo = this.gsBaseLo, tHi = this.gsBaseHi;
          this.gsBaseLo = this.kernelGsBaseLo; this.gsBaseHi = this.kernelGsBaseHi;
          this.kernelGsBaseLo = tLo; this.kernelGsBaseHi = tHi;
          this.ripLo = this._fLo; this.ripHi = this._fHi;
          return;
        }
        if (m.modrm === 0xf9) { // RDTSCP
          const tsc = this.tscOffset + BigInt(Math.floor(this.virtualTimeNs));
          this.setReg32(0, Number(tsc & 0xffffffffn));
          this.setReg32(2, Number((tsc >> 32n) & 0xffffffffn));
          this.setReg32(1, 0); // IA32_TSC_AUX = 0
          this.ripLo = this._fLo; this.ripHi = this._fHi;
          return;
        }
        const sub = (m.modrm >>> 3) & 7;
        const p2 = this._eaTmp;
        this._addI32To64(this._ea[0], this._ea[1], 2, p2);
        switch (sub) {
          case 0: // SGDT
            this.mem.write16(this._ea[0], this._ea[1], this.gdtrLimit);
            this.mem.write64(p2[0], p2[1], this.gdtrBaseLo, this.gdtrBaseHi);
            break;
          case 1: // SIDT
            this.mem.write16(this._ea[0], this._ea[1], this.idtrLimit);
            this.mem.write64(p2[0], p2[1], this.idtrBaseLo, this.idtrBaseHi);
            break;
          case 2: // LGDT
            this.gdtrLimit = this.mem.read16(this._ea[0], this._ea[1]);
            this.mem.read64(p2[0], p2[1], this._tmp64);
            this.gdtrBaseLo = this._tmp64[0];
            this.gdtrBaseHi = this._tmp64[1];
            break;
          case 3: // LIDT
            this.idtrLimit = this.mem.read16(this._ea[0], this._ea[1]);
            this.mem.read64(p2[0], p2[1], this._tmp64);
            this.idtrBaseLo = this._tmp64[0];
            this.idtrBaseHi = this._tmp64[1];
            break;
          case 7: // INVLPG
            this.mem.invalidatePage(this._ea[0], this._ea[1]);
            this._icVirtLo = -1;
            break;
          default:
            throw this.makeUnsupportedError(`Unsupported 0x0F 0x01 /${sub} modrm=0x${m.modrm.toString(16)}`);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0x06: CLTS ----
      case 0x06:
        this.cr0 &= ~0x08;
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;

      // ---- 0x0F 0x08 / 0x09: INVD / WBINVD ----
      case 0x08:
      case 0x09:
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;

      // ---- 0x0F 0x0B: UD2 ----
      case 0x0b:
        this.ripLo = this._curRipLo; this.ripHi = this._curRipHi;
        this.deliverInterrupt(6, { isHardware: false });
        return;

      // ---- 0x0F 0x18 / 0x0F 0x1F: PREFETCH / Multi-byte NOP ----
      case 0x18:
      case 0x1f: {
        this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0x20 / 0x22: MOV r64, CRn and MOV CRn, r64 ----
      case 0x20: {
        const modrm = this._fetchU8();
        const cr = ((modrm >>> 3) & 7) | (rexR ? 8 : 0);
        const rm = (modrm & 7) | (rexB ? 8 : 0);
        if (cr === 0) { this.gprLo[rm] = this.cr0 | 0; this.gprHi[rm] = 0; }
        else if (cr === 2) { this.gprLo[rm] = this.cr2Lo; this.gprHi[rm] = this.cr2Hi; }
        else if (cr === 3) { this.gprLo[rm] = this.cr3Lo; this.gprHi[rm] = this.cr3Hi; }
        else if (cr === 4) { this.gprLo[rm] = this.cr4 | 0; this.gprHi[rm] = 0; }
        else if (cr === 8) { this.gprLo[rm] = this.lapic ? ((this.lapic.read32(0x80) >>> 4) & 0xf) : 0; this.gprHi[rm] = 0; }
        else throw this.makeUnsupportedError(`Unsupported MOV from CR${cr}`);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x22: {
        const modrm = this._fetchU8();
        const cr = ((modrm >>> 3) & 7) | (rexR ? 8 : 0);
        const rm = (modrm & 7) | (rexB ? 8 : 0);
        if (cr === 0) {
          this.cr0 = this.gprLo[rm] >>> 0;
          this.mem.pagingEnabled = (this.cr0 & 0x80000000) !== 0;
          this.mem.flushTlb();
          this._icVirtLo = -1;
        } else if (cr === 2) {
          this.cr2Lo = this.gprLo[rm]; this.cr2Hi = this.gprHi[rm];
        } else if (cr === 3) {
          this.cr3Lo = this.gprLo[rm]; this.cr3Hi = this.gprHi[rm];
          this.mem.cr3 = this.cr3Lo >>> 0;
          this.mem.flushTlb();
          this._icVirtLo = -1;
        } else if (cr === 4) {
          this.cr4 = this.gprLo[rm] >>> 0;
          this.mem.flushTlb();
          this._icVirtLo = -1;
        } else if (cr === 8) {
          if (this.lapic) this.lapic.write32(0x80, (this.gprLo[rm] & 0xf) << 4);
        } else {
          throw this.makeUnsupportedError(`Unsupported MOV to CR${cr}`);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0x21 / 0x23: MOV r64, DRn and MOV DRn, r64 ----
      case 0x21: {
        const modrm = this._fetchU8();
        const drIdx = (modrm >>> 3) & 7;
        const rm = (modrm & 7) | (rexB ? 8 : 0);
        this.setRegBigInt(rm, this.dr[drIdx]);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x23: {
        const modrm = this._fetchU8();
        const drIdx = (modrm >>> 3) & 7;
        const rm = (modrm & 7) | (rexB ? 8 : 0);
        this.dr[drIdx] = this.getRegBigInt(rm);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0x30 / 0x32: WRMSR / RDMSR ----
      case 0x30: { // WRMSR (ECX = index, EDX:EAX = value)
        const msr = this.gprLo[1] >>> 0;
        const valLo = this.gprLo[0];
        const valHi = this.gprLo[2];
        switch (msr) {
          case 0xc0000100: // IA32_FS_BASE
            if (this.fsBaseLo !== valLo || this.fsBaseHi !== valHi) {
              this.fsBaseSwitches++;
              if (this.seenFsBases.size < 64) this.seenFsBases.add(hex64(valLo, valHi));
            }
            this.fsBaseLo = valLo; this.fsBaseHi = valHi; break;
          case 0xc0000101: // IA32_GS_BASE
            this.gsBaseLo = valLo; this.gsBaseHi = valHi; break;
          case 0xc0000102: // IA32_KERNEL_GS_BASE
            this.kernelGsBaseLo = valLo; this.kernelGsBaseHi = valHi; break;
          case 0xc0000080: // IA32_EFER
            this.efer = valLo >>> 0; break;
          case 0x0000001b: // IA32_APIC_BASE
            if (this.lapic) this.lapic.apicBaseMsr = (BigInt(valHi >>> 0) << 32n) | BigInt(valLo >>> 0);
            break;
          case 0x00000277: // IA32_PAT
            this.patMsr = (BigInt(valHi >>> 0) << 32n) | BigInt(valLo >>> 0);
            break;
          default:
            throw this.makeUnsupportedError(`Unsupported WRMSR 0x${msr.toString(16)}`);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0x32: { // RDMSR (ECX = index -> EDX:EAX)
        const msr = this.gprLo[1] >>> 0;
        switch (msr) {
          case 0xc0000100:
            this.setReg32(0, this.fsBaseLo); this.setReg32(2, this.fsBaseHi); break;
          case 0xc0000101:
            this.setReg32(0, this.gsBaseLo); this.setReg32(2, this.gsBaseHi); break;
          case 0xc0000102:
            this.setReg32(0, this.kernelGsBaseLo); this.setReg32(2, this.kernelGsBaseHi); break;
          case 0xc0000080:
            this.setReg32(0, this.efer); this.setReg32(2, 0); break;
          case 0x0000001b: {
            const v = this.lapic ? this.lapic.apicBaseMsr : 0xfee00900n;
            this.setReg32(0, Number(v & 0xffffffffn));
            this.setReg32(2, Number((v >> 32n) & 0xffffffffn));
            break;
          }
          case 0x00000010: { // IA32_TSC
            const tsc = this.tscOffset + BigInt(Math.floor(this.virtualTimeNs));
            this.setReg32(0, Number(tsc & 0xffffffffn));
            this.setReg32(2, Number((tsc >> 32n) & 0xffffffffn));
            break;
          }
          case 0x00000277:
            this.setReg32(0, Number(this.patMsr & 0xffffffffn));
            this.setReg32(2, Number((this.patMsr >> 32n) & 0xffffffffn));
            break;
          default:
            throw this.makeUnsupportedError(`Unsupported RDMSR 0x${msr.toString(16)}`);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0x31: RDTSC ----
      case 0x31: {
        // 1 tick per ns = 1.0 GHz virtual TSC (matches QEMU TCG default)
        const tsc = this.tscOffset + BigInt(Math.floor(this.virtualTimeNs));
        this.setReg32(0, Number(tsc & 0xffffffffn));
        this.setReg32(2, Number((tsc >> 32n) & 0xffffffffn));
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0x40..0x4F: CMOVcc r, r/m ----
      case 0x40: case 0x41: case 0x42: case 0x43:
      case 0x44: case 0x45: case 0x46: case 0x47:
      case 0x48: case 0x49: case 0x4a: case 0x4b:
      case 0x4c: case 0x4d: case 0x4e: case 0x4f: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        // Architectural note: 32-bit CMOVcc STILL zero-extends dst even when condition is false!
        if (evalCondition(this.rflags, op2 & 0xf)) {
          if (opSize === 8) {
            this._readRm64(m, this._tmp64);
            this.gprLo[m.reg] = this._tmp64[0];
            this.gprHi[m.reg] = this._tmp64[1];
          } else if (opSize === 2) {
            this.setReg16(m.reg, this._readRm32(m, 2, hasRex));
          } else {
            this.setReg32(m.reg, this._readRm32(m, 4, hasRex));
          }
        } else if (opSize === 4) {
          this.gprHi[m.reg] = 0;
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0x80..0x8F: Jcc rel32 ----
      case 0x80: case 0x81: case 0x82: case 0x83:
      case 0x84: case 0x85: case 0x86: case 0x87:
      case 0x88: case 0x89: case 0x8a: case 0x8b:
      case 0x8c: case 0x8d: case 0x8e: case 0x8f: {
        const rel = this._fetchI32();
        if (evalCondition(this.rflags, op2 & 0xf)) {
          this._addI32To64(this._fLo, this._fHi, rel, this._tmp64);
          this.ripLo = this._tmp64[0];
          this.ripHi = this._tmp64[1];
        } else {
          this.ripLo = this._fLo;
          this.ripHi = this._fHi;
        }
        return;
      }

      // ---- 0x0F 0x90..0x9F: SETcc r/m8 ----
      case 0x90: case 0x91: case 0x92: case 0x93:
      case 0x94: case 0x95: case 0x96: case 0x97:
      case 0x98: case 0x99: case 0x9a: case 0x9b:
      case 0x9c: case 0x9d: case 0x9e: case 0x9f: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        this._writeRm32(m, 1, evalCondition(this.rflags, op2 & 0xf) ? 1 : 0, hasRex);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0xA0 / 0xA1 / 0xA8 / 0xA9: PUSH/POP FS/GS ----
      case 0xa0: this._push64(this.segSel[4], 0); this.ripLo = this._fLo; this.ripHi = this._fHi; return;
      case 0xa1: this._pop64(this._tmp64); this.segSel[4] = this._tmp64[0] & 0xffff; this.ripLo = this._fLo; this.ripHi = this._fHi; return;
      case 0xa8: this._push64(this.segSel[5], 0); this.ripLo = this._fLo; this.ripHi = this._fHi; return;
      case 0xa9: this._pop64(this._tmp64); this.segSel[5] = this._tmp64[0] & 0xffff; this.ripLo = this._fLo; this.ripHi = this._fHi; return;

      // ---- 0x0F 0xA2: CPUID ----
      case 0xa2: {
        const leaf = this.gprLo[0] >>> 0;
        switch (leaf) {
          case 0x00000000:
            this.setReg32(0, 0x0000000d);
            // "AuthenticAMD" (matches qemu64 baseline)
            this.setReg32(3, 0x68747541); // Auth
            this.setReg32(2, 0x69746e65); // enti
            this.setReg32(1, 0x444d4163); // cAMD
            break;
          case 0x00000001:
            this.setReg32(0, 0x000606b1); // Family 6 baseline
            this.setReg32(3, 0x00010800); // 1 logical processor, CLFLUSH=64B, APIC ID=0
            this.setReg32(1, 0x80002001); // SSE3, CX16, hypervisor bit
            // FPU|VME|DE|PSE|TSC|MSR|PAE|MCE|CX8|APIC|SEP|MTRR|PGE|MCA|CMOV|PAT|PSE36|CLFSH|MMX|FXSR|SSE|SSE2
            this.setReg32(2, 0x078bfbfd);
            break;
          case 0x80000000:
            this.setReg32(0, 0x80000008);
            this.setReg32(3, 0x68747541);
            this.setReg32(2, 0x69746e65);
            this.setReg32(1, 0x444d4163);
            break;
          case 0x80000001:
            this.setReg32(0, 0x000606b1);
            this.setReg32(3, 0x00000000);
            this.setReg32(1, 0x00000001); // LAHF/SAHF
            this.setReg32(2, 0x20100800); // LM (bit 29) | NX (bit 20) | SYSCALL (bit 11)
            break;
          // "longmode clean-room x86-64 CPU", NUL-padded to 48 bytes.
          case 0x80000002:
            this.setReg32(0, 0x676e6f6c); // long
            this.setReg32(3, 0x65646f6d); // mode
            this.setReg32(1, 0x656c6320); //  cle
            this.setReg32(2, 0x722d6e61); // an-r
            break;
          case 0x80000003:
            this.setReg32(0, 0x206d6f6f); // oom
            this.setReg32(3, 0x2d363878); // x86-
            this.setReg32(1, 0x43203436); // 64 C
            this.setReg32(2, 0x00005550); // PU
            break;
          case 0x80000004:
            this.setReg32(0, 0); this.setReg32(3, 0); this.setReg32(1, 0); this.setReg32(2, 0);
            break;
          case 0x80000008:
            this.setReg32(0, 0x00003028); // 40-bit phys, 48-bit linear
            this.setReg32(3, 0); this.setReg32(1, 0); this.setReg32(2, 0);
            break;
          default:
            this.setReg32(0, 0); this.setReg32(3, 0); this.setReg32(1, 0); this.setReg32(2, 0);
            break;
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0xA3/AB/B3/BB & 0x0F 0xBA: BT / BTS / BTR / BTC ----
      case 0xa3: case 0xab: case 0xb3: case 0xbb: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const bitOp = (op2 === 0xa3) ? 4 : (op2 === 0xab ? 5 : (op2 === 0xb3 ? 6 : 7));
        let bLo, bHi;
        if (opSize === 8) { bLo = this.gprLo[m.reg]; bHi = this.gprHi[m.reg]; }
        else if (opSize === 2) { bLo = (this.getReg16(m.reg) << 16) >> 16; bHi = bLo < 0 ? -1 : 0; }
        else { bLo = this.gprLo[m.reg]; bHi = bLo < 0 ? -1 : 0; }
        this._execBitTest(m, bitOp, bLo, bHi, opSize, false);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0xba: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 1);
        const imm = this._fetchU8();
        const sub = m.reg & 7;
        if (sub < 4) throw this.makeUnsupportedError(`Unsupported 0x0F 0xBA /${sub}`);
        this._execBitTest(m, sub, imm, 0, opSize, true);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0xA4/A5/AC/AD: SHLD / SHRD ----
      case 0xa4: case 0xa5: case 0xac: case 0xad: {
        const isImm = (op2 === 0xa4 || op2 === 0xac);
        const isLeft = (op2 === 0xa4 || op2 === 0xa5);
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, isImm ? 1 : 0);
        const rawCnt = isImm ? this._fetchU8() : (this.gprLo[1] & 0xff);
        const bits = opSize * 8;
        const count = rawCnt & (bits === 64 ? 0x3f : 0x1f);
        if (count !== 0) {
          const widthMask = (1n << BigInt(bits)) - 1n;
          let dst, src;
          if (opSize === 8) {
            this._readRm64(m, this._tmp64);
            dst = (BigInt(this._tmp64[1] >>> 0) << 32n) | BigInt(this._tmp64[0] >>> 0);
            src = this.getRegBigInt(m.reg);
          } else {
            dst = BigInt(this._readRm32(m, opSize, hasRex));
            src = BigInt(opSize === 2 ? this.getReg16(m.reg) : this.getReg32(m.reg));
          }
          let res, cf, of = 0;
          const eff = count % bits;
          if (isLeft) {
            if (count <= bits) {
              cf = Number((dst >> BigInt(bits - count)) & 1n);
              res = (((dst << BigInt(count)) | (src >> BigInt(bits - count))) & widthMask);
            } else {
              cf = Number((src >> BigInt(2 * bits - count)) & 1n);
              res = ((src << BigInt(count - bits)) & widthMask);
            }
            if (count === 1) of = Number(((res ^ dst) >> BigInt(bits - 1)) & 1n);
          } else {
            if (count <= bits) {
              cf = Number((dst >> BigInt(count - 1)) & 1n);
              res = (((dst >> BigInt(count)) | (src << BigInt(bits - count))) & widthMask);
            } else {
              cf = Number((src >> BigInt(count - bits - 1)) & 1n);
              res = ((src >> BigInt(count - bits)) & widthMask);
            }
            if (count === 1) of = Number(((res ^ dst) >> BigInt(bits - 1)) & 1n);
          }
          if (opSize === 8) {
            this._writeRm64(m, Number(res & 0xffffffffn) | 0, Number((res >> 32n) & 0xffffffffn) | 0);
          } else {
            this._writeRm32(m, opSize, Number(res), hasRex);
          }
          let f = this.rflags & ~ARITH_FLAGS_MASK;
          if (cf) f |= FLAG_CF;
          if (of) f |= FLAG_OF;
          if (res === 0n) f |= FLAG_ZF;
          if (res & (1n << BigInt(bits - 1))) f |= FLAG_SF;
          f |= PARITY_TABLE[Number(res & 0xffn)];
          this.rflags = f;
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0xAE: FXSAVE / FXRSTOR / LDMXCSR / STMXCSR / LFENCE / MFENCE / SFENCE / CLFLUSH ----
      case 0xae: {
        const m = this._decodeModRm(false, rexX, rexB, segOverride, p67, 0);
        const sub = (m.modrm >>> 3) & 7;
        if (!m.isMem) {
          // LFENCE (0xE8), MFENCE (0xF0), SFENCE (0xF8) -> architectural barriers (no-op in single-threaded interpreter)
          this.ripLo = this._fLo; this.ripHi = this._fHi;
          return;
        }
        const eaLo = this._ea[0], eaHi = this._ea[1];
        const p = this._eaTmp;
        if (sub === 0) { // FXSAVE m512byte
          this.mem.write16(eaLo, eaHi, this.x87.fcw);
          this._addI32To64(eaLo, eaHi, 2, p); this.mem.write16(p[0], p[1], this.x87.fsw);
          this._addI32To64(eaLo, eaHi, 4, p); this.mem.write8(p[0], p[1], this.x87.getAbridgedFtw());
          this._addI32To64(eaLo, eaHi, 5, p); this.mem.write8(p[0], p[1], 0);
          this._addI32To64(eaLo, eaHi, 6, p); this.mem.write16(p[0], p[1], this.x87.fop);
          this._addI32To64(eaLo, eaHi, 24, p); this.mem.write32(p[0], p[1], this.mxcsr);
          this._addI32To64(eaLo, eaHi, 28, p); this.mem.write32(p[0], p[1], 0x0000ffff);
          for (let i = 0; i < 8; i++) {
            const enc = encodeFloat80(this.x87.st(i));
            this._addI32To64(eaLo, eaHi, 32 + i * 16, p);
            this.mem.write64(p[0], p[1], enc.lo | 0, enc.mid | 0);
            this._addI32To64(eaLo, eaHi, 32 + i * 16 + 8, p);
            this.mem.write16(p[0], p[1], enc.hi16);
          }
        } else if (sub === 1) { // FXRSTOR m512byte
          this.x87.fcw = this.mem.read16(eaLo, eaHi);
          this._addI32To64(eaLo, eaHi, 2, p); this.x87.fsw = this.mem.read16(p[0], p[1]);
          this._addI32To64(eaLo, eaHi, 4, p); const abFtw = this.mem.read8(p[0], p[1]);
          this._addI32To64(eaLo, eaHi, 6, p); this.x87.fop = this.mem.read16(p[0], p[1]);
          this._addI32To64(eaLo, eaHi, 24, p); this.mxcsr = this.mem.read32(p[0], p[1]);
          const top = this.x87.top;
          for (let i = 0; i < 8; i++) {
            this._addI32To64(eaLo, eaHi, 32 + i * 16, p);
            this.mem.read64(p[0], p[1], this._tmp64);
            this._addI32To64(eaLo, eaHi, 32 + i * 16 + 8, p);
            const exp16 = this.mem.read16(p[0], p[1]);
            const mant = (BigInt(this._tmp64[1] >>> 0) << 32n) | BigInt(this._tmp64[0] >>> 0);
            this.x87.regs[(top + i) & 7] = decodeFloat80(mant, exp16);
          }
          this.x87.loadAbridgedFtw(abFtw);
        } else if (sub === 2) { // LDMXCSR
          this.mxcsr = this.mem.read32(eaLo, eaHi);
        } else if (sub === 3) { // STMXCSR
          this.mem.write32(eaLo, eaHi, this.mxcsr);
        } else if (sub === 7) { // CLFLUSH (no-op)
          // no-op
        } else {
          throw this.makeUnsupportedError(`Unsupported 0x0F 0xAE /${sub}`);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0xAF: IMUL r, r/m ----
      case 0xaf: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        let ov;
        if (opSize === 8) {
          this._readRm64(m, this._tmp64);
          ov = mul64Signed(this.gprLo[m.reg], this.gprHi[m.reg], this._tmp64[0], this._tmp64[1], this._mulOut);
          this.gprLo[m.reg] = this._mulOut[0];
          this.gprHi[m.reg] = this._mulOut[1];
        } else if (opSize === 2) {
          const a = (this.getReg16(m.reg) << 16) >> 16;
          const b = (this._readRm32(m, 2, hasRex) << 16) >> 16;
          const prod = a * b;
          ov = ((prod << 16) >> 16) !== prod;
          this.setReg16(m.reg, prod & 0xffff);
        } else {
          const a = this.gprLo[m.reg];
          const b = this._readRm32(m, 4, hasRex) | 0;
          mul64Signed(a, a < 0 ? -1 : 0, b, b < 0 ? -1 : 0, this._mulOut);
          const lo = this._mulOut[0];
          ov = this._mulOut[1] !== (lo < 0 ? -1 : 0);
          this.setReg32(m.reg, lo >>> 0);
        }
        this.rflags = (this.rflags & ~(FLAG_CF | FLAG_OF)) | (ov ? (FLAG_CF | FLAG_OF) : 0);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0xB0 / 0xB1: CMPXCHG r/m, r ----
      case 0xb0: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const acc = this.gprLo[0] & 0xff;
        const dst = this._readRm32(m, 1, hasRex) & 0xff;
        this._execAlu32(7, acc, dst, 1);
        if (acc === dst) this._writeRm32(m, 1, this.getReg8(m.reg, hasRex), hasRex);
        else this.setReg8(0, dst, false);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0xb1: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        if (opSize === 8) {
          this._readRm64(m, this._tmp64);
          this._execAlu64(7, this.gprLo[0], this.gprHi[0], this._tmp64[0], this._tmp64[1], this._tmp64b);
          if (this.gprLo[0] === this._tmp64[0] && this.gprHi[0] === this._tmp64[1]) {
            this._writeRm64(m, this.gprLo[m.reg], this.gprHi[m.reg]);
          } else {
            this.gprLo[0] = this._tmp64[0];
            this.gprHi[0] = this._tmp64[1];
          }
        } else {
          const acc = opSize === 2 ? this.getReg16(0) : this.getReg32(0);
          const dst = this._readRm32(m, opSize, hasRex);
          this._execAlu32(7, acc, dst, opSize);
          if (acc === dst) {
            this._writeRm32(m, opSize, opSize === 2 ? this.getReg16(m.reg) : this.getReg32(m.reg), hasRex);
          } else if (opSize === 2) {
            this.setReg16(0, dst);
          } else {
            this.setReg32(0, dst);
          }
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0xB6 / 0xB7: MOVZX ----
      case 0xb6: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const v = this._readRm32(m, 1, hasRex) & 0xff;
        if (opSize === 2) this.setReg16(m.reg, v);
        else { this.gprLo[m.reg] = v; this.gprHi[m.reg] = 0; }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0xb7: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const v = this._readRm32(m, 2, hasRex) & 0xffff;
        if (opSize === 2) this.setReg16(m.reg, v);
        else { this.gprLo[m.reg] = v; this.gprHi[m.reg] = 0; }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0xBC / 0xBD: BSF / BSR ----
      case 0xbc:
      case 0xbd: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        let idx;
        if (opSize === 8) {
          this._readRm64(m, this._tmp64);
          idx = op2 === 0xbc ? bsf64(this._tmp64[0], this._tmp64[1]) : bsr64(this._tmp64[0], this._tmp64[1]);
        } else {
          const v = this._readRm32(m, opSize, hasRex);
          idx = op2 === 0xbc ? bsf32(v) : bsr32(v);
        }
        if (idx < 0) {
          this.rflags |= FLAG_ZF;
        } else {
          this.rflags &= ~FLAG_ZF;
          if (opSize === 8) { this.gprLo[m.reg] = idx; this.gprHi[m.reg] = 0; }
          else if (opSize === 2) this.setReg16(m.reg, idx);
          else this.setReg32(m.reg, idx);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0xBE / 0xBF: MOVSX ----
      case 0xbe: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const v = (this._readRm32(m, 1, hasRex) << 24) >> 24;
        if (opSize === 8) { this.gprLo[m.reg] = v; this.gprHi[m.reg] = v < 0 ? -1 : 0; }
        else if (opSize === 2) this.setReg16(m.reg, v);
        else this.setReg32(m.reg, v);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0xbf: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const v = (this._readRm32(m, 2, hasRex) << 16) >> 16;
        if (opSize === 8) { this.gprLo[m.reg] = v; this.gprHi[m.reg] = v < 0 ? -1 : 0; }
        else if (opSize === 2) this.setReg16(m.reg, v);
        else this.setReg32(m.reg, v);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0xC0 / 0xC1: XADD r/m, r ----
      case 0xc0: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        const dst = this._readRm32(m, 1, hasRex);
        const src = this.getReg8(m.reg, hasRex);
        const sum = this._execAlu32(0, dst, src, 1);
        this._writeRm32(m, 1, sum, hasRex);
        this.setReg8(m.reg, dst, hasRex);
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }
      case 0xc1: {
        const m = this._decodeModRm(rexR, rexX, rexB, segOverride, p67, 0);
        if (opSize === 8) {
          this._readRm64(m, this._tmp64);
          const dLo = this._tmp64[0], dHi = this._tmp64[1];
          this._execAlu64(0, dLo, dHi, this.gprLo[m.reg], this.gprHi[m.reg], this._tmp64b);
          this._writeRm64(m, this._tmp64b[0], this._tmp64b[1]);
          this.gprLo[m.reg] = dLo; this.gprHi[m.reg] = dHi;
        } else {
          const dst = this._readRm32(m, opSize, hasRex);
          const src = opSize === 2 ? this.getReg16(m.reg) : this.getReg32(m.reg);
          const sum = this._execAlu32(0, dst, src, opSize);
          this._writeRm32(m, opSize, sum, hasRex);
          if (opSize === 2) this.setReg16(m.reg, dst);
          else this.setReg32(m.reg, dst);
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0xC7 /1: CMPXCHG8B / CMPXCHG16B ----
      case 0xc7: {
        const m = this._decodeModRm(false, rexX, rexB, segOverride, p67, 0);
        const sub = (m.modrm >>> 3) & 7;
        if (sub !== 1 || !m.isMem) throw this.makeUnsupportedError(`Unsupported 0x0F 0xC7 /${sub}`);
        if (rexW) {
          // CMPXCHG16B: RDX:RAX vs [mem128], write RCX:RBX if equal
          this.mem.read64(this._ea[0], this._ea[1], this._tmp64);
          this._addI32To64(this._ea[0], this._ea[1], 8, this._eaTmp);
          this.mem.read64(this._eaTmp[0], this._eaTmp[1], this._tmp64b);
          if (
            this._tmp64[0] === this.gprLo[0] && this._tmp64[1] === this.gprHi[0] &&
            this._tmp64b[0] === this.gprLo[2] && this._tmp64b[1] === this.gprHi[2]
          ) {
            this.rflags |= FLAG_ZF;
            this.mem.write64(this._ea[0], this._ea[1], this.gprLo[3], this.gprHi[3]);
            this.mem.write64(this._eaTmp[0], this._eaTmp[1], this.gprLo[1], this.gprHi[1]);
          } else {
            this.rflags &= ~FLAG_ZF;
            this.gprLo[0] = this._tmp64[0]; this.gprHi[0] = this._tmp64[1];
            this.gprLo[2] = this._tmp64b[0]; this.gprHi[2] = this._tmp64b[1];
          }
        } else {
          // CMPXCHG8B: EDX:EAX vs [mem64], write ECX:EBX if equal
          this.mem.read64(this._ea[0], this._ea[1], this._tmp64);
          if (this._tmp64[0] === this.gprLo[0] && this._tmp64[1] === this.gprLo[2]) {
            this.rflags |= FLAG_ZF;
            this.mem.write64(this._ea[0], this._ea[1], this.gprLo[3], this.gprLo[1]);
          } else {
            this.rflags &= ~FLAG_ZF;
            this.setReg32(0, this._tmp64[0]);
            this.setReg32(2, this._tmp64[1]);
          }
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      // ---- 0x0F 0xC8..0xCF: BSWAP r32/r64 ----
      case 0xc8: case 0xc9: case 0xca: case 0xcb:
      case 0xcc: case 0xcd: case 0xce: case 0xcf: {
        const reg = (op2 & 7) | (rexB ? 8 : 0);
        const swap32 = (v) =>
          (((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | ((v >>> 24) & 0xff)) | 0;
        if (opSize === 8) {
          const lo = swap32(this.gprHi[reg]);
          const hi = swap32(this.gprLo[reg]);
          this.gprLo[reg] = lo;
          this.gprHi[reg] = hi;
        } else {
          this.setReg32(reg, swap32(this.gprLo[reg]));
        }
        this.ripLo = this._fLo; this.ripHi = this._fHi;
        return;
      }

      default:
        throw this.makeUnsupportedError(`Unsupported 0x0F opcode 0x0F 0x${op2.toString(16)}`);
    }
  }

  /**
   * BT (4), BTS (5), BTR (6), BTC (7) with exact Intel SDM signed memory bit-offset addressing.
   * Allocation-free paired 32-bit fast path; BigInt fallback only for >32-bit memory bit offsets.
   */
  _execBitTest(m, bitOp, bitLo, bitHi, opSize, isImm) {
    const maskBits = (opSize * 8) - 1;
    if (!m.isMem) {
      const bit = bitLo & maskBits;
      if (opSize === 8) {
        let oldBit;
        if (bit < 32) {
          const mask = 1 << bit;
          oldBit = (this.gprLo[m.rm] & mask) !== 0;
          if (bitOp === 5) this.gprLo[m.rm] |= mask;
          else if (bitOp === 6) this.gprLo[m.rm] &= ~mask;
          else if (bitOp === 7) this.gprLo[m.rm] ^= mask;
        } else {
          const mask = 1 << (bit - 32);
          oldBit = (this.gprHi[m.rm] & mask) !== 0;
          if (bitOp === 5) this.gprHi[m.rm] |= mask;
          else if (bitOp === 6) this.gprHi[m.rm] &= ~mask;
          else if (bitOp === 7) this.gprHi[m.rm] ^= mask;
        }
        this.rflags = (this.rflags & ~FLAG_CF) | (oldBit ? FLAG_CF : 0);
      } else {
        const mask = (1 << bit) >>> 0;
        let val = opSize === 2 ? this.getReg16(m.rm) : this.getReg32(m.rm);
        const oldBit = (val & mask) !== 0;
        this.rflags = (this.rflags & ~FLAG_CF) | (oldBit ? FLAG_CF : 0);
        if (bitOp === 5) val |= mask;
        else if (bitOp === 6) val &= ~mask;
        else if (bitOp === 7) val ^= mask;
        if (bitOp !== 4) {
          if (opSize === 2) this.setReg16(m.rm, val);
          else this.setReg32(m.rm, val);
        }
      }
      return;
    }

    // Memory operand
    let aLo, aHi, bitInByte;
    if (isImm) {
      const masked = bitLo & maskBits;
      const byteOff = masked >>> 3;
      bitInByte = masked & 7;
      const sLo = (this._ea[0] + byteOff) | 0;
      aHi = (this._ea[1] + ((sLo >>> 0) < (this._ea[0] >>> 0) ? 1 : 0)) | 0;
      aLo = sLo;
    } else if (bitHi === (bitLo < 0 ? -1 : 0)) {
      // Signed 32-bit bit offset fast path (arithmetic right shift = floor(bitLo / 8))
      const byteOff = bitLo >> 3;
      bitInByte = bitLo & 7;
      const sLo = (this._ea[0] + byteOff) | 0;
      aHi = (this._ea[1] + (byteOff < 0 ? -1 : 0) + ((sLo >>> 0) < (this._ea[0] >>> 0) ? 1 : 0)) | 0;
      aLo = sLo;
    } else {
      // Full 64-bit signed bit offset slow path
      const bitIdxBig = BigInt.asIntN(64, (BigInt(bitHi >>> 0) << 32n) | BigInt(bitLo >>> 0));
      const q = bitIdxBig >> 3n;
      bitInByte = Number(bitIdxBig - (q << 3n));
      const baseBig = (BigInt(this._ea[1] >>> 0) << 32n) | BigInt(this._ea[0] >>> 0);
      const addr = BigInt.asUintN(64, baseBig + q);
      aLo = Number(addr & 0xffffffffn) | 0;
      aHi = Number((addr >> 32n) & 0xffffffffn) | 0;
    }
    const mask = 1 << bitInByte;
    let b = this.mem.read8(aLo, aHi);
    const oldBit = (b & mask) !== 0;
    this.rflags = (this.rflags & ~FLAG_CF) | (oldBit ? FLAG_CF : 0);
    if (bitOp === 5) b |= mask;
    else if (bitOp === 6) b &= ~mask;
    else if (bitOp === 7) b ^= mask;
    if (bitOp !== 4) this.mem.write8(aLo, aHi, b);
  }
}
