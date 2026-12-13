/**
 * Prototype 2: Clean-room Runtime x86-64 Hot-Region to WebAssembly Compiler.
 *
 * Traces connected hot basic-block regions from DecodeCache (including static
 * branches, call/return sites, and observed indirect jump-table targets) and
 * emits a compact WebAssembly 1.0 MVP binary module where:
 * - All 16 x86-64 64-bit GPRs live in Wasm i64 locals (mapped to hardware regs).
 * - Fused CMP/TEST+Jcc and static branches compile to direct native i64
 *   comparisons and Wasm loop/br_table jumps with zero interpreter dispatch.
 * - Hot x87 FPU ops (FLD/FST/FSTP/FILD/FISTTP/FISTP/FADD/FMUL/FSUB/FDIV/FSQRT/
 *   FCHS/FABS/FXCH/FCOMI) execute directly as native Wasm f64 instructions.
 * - Per-block instruction accounting, inline TLB fast-RAM + codePages SMC
 *   guards, and pageEpoch/mapEpoch invalidation preserve exact architectural
 *   parity with pure-JS execution (zero game hacks, zero eval/new Function).
 */

import { ByteBuf, OP, VAL_I32, VAL_I64, VAL_F64, BLOCK_VOID, buildWasmModule } from './wasm-asm.js';
import {
  FLAG_CF, FLAG_PF, FLAG_AF, FLAG_ZF, FLAG_SF, FLAG_DF, FLAG_OF, ARITH_FLAGS_MASK,
  LF_NONE, LF_ADD64, LF_SUB64, LF_LOGIC64, LF_INC64, LF_DEC64,
  LF_ADD32, LF_SUB32, LF_LOGIC32, LF_LOGIC8,
  makeSyncCfFunc, makeMatFlagsFunc, makeEvalCondFunc, makeTlbFastFunc, makeMul64SignedHiFunc,
} from './wasm-flags.js';
import {
  EXIT_BUDGET, EXIT_RIP, EXIT_SLOW_OP, EXIT_INDIRECT,
} from './wasm-state.js';
import {
  OP_STRIDE, OP_FALLBACK,
  OP_MOV_R64_R64, OP_MOV_R32_R32, OP_MOV_R64_IMM32, OP_MOV_R64_IMM64,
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
} from '../core/cpu/decode-cache.js';

const HOT_THRESHOLD      = 96;
const MAX_REGIONS        = 2048;
const MAX_REGION_BLOCKS  = 24;
const MAX_REGION_OPS     = 220;
const MAX_REGION_PAGES   = 8;
const MAX_INDIRECT_PER_SLOT = 8;
const MAX_RECOMPILES     = 3;
const JIT_TABLE_SIZE     = 32768;
const JIT_SET_MASK       = 16383; // 16,384 sets x 2 ways = 32,768 slots

function ripKey(lo, hi) {
  return (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
}

// Local indices inside compiled region `run(entryIdx: i32, maxSteps: i32) -> i32`
const P_ENTRY    = 0;
const P_MAXSTEPS = 1;
const R_BASE     = 2;  // 2..17 = GPR 0..15 (i64)
const L_LFA      = 18; // i64
const L_LFB      = 19; // i64
const L_LFRES    = 20; // i64
const L_EA       = 21; // i64
const L_V1       = 22; // i64
const L_V2       = 23; // i64
const L_RES64    = 24; // i64
const L_EXITRIP  = 25; // i64
const L_FSBASE   = 26; // i64
const L_GSBASE   = 27; // i64
const L_TSCBASE  = 28; // i64
const L_NSPERINS = 29; // i64
// i32 locals: 30..43
const L_PC       = 30;
const L_EXEC     = 31;
const L_RFLAGS   = 32;
const L_LFOP     = 33;
const L_LFCIN    = 34;
const L_PHYS     = 35;
const L_EXITRSN  = 36;
const L_EXITSLOT = 37;
const L_TMP1     = 38;
const L_TMP2     = 39;
const L_X87FSW   = 40;
const L_X87FTW   = 41;
const L_X87FCW   = 42;
const L_TMP3     = 43;
// f64 locals: 44..45
const L_F1       = 44;
const L_F2       = 45;

const R = (idx) => R_BASE + (idx & 15);

/**
 * Helper: emit Wasm tag computation for Float64 in `valLocal` into `outTagLocal` (i32):
 *   0 = normal finite, 1 = zero, 2 = NaN / Infinity (matches X87Fpu._tagForValue).
 */
function emitX87Tag(b, valLocal, outTagLocal) {
  b.lget(valLocal); b.f64c(0.0); b.u8(OP.F64_EQ);
  b.if_(VAL_I32);
    b.i32c(1);
  b.else_();
    // finite iff (v - v) == 0.0 (false for NaN and +/-Infinity!)
    b.lget(valLocal); b.lget(valLocal); b.u8(OP.F64_SUB); b.f64c(0.0); b.u8(OP.F64_EQ);
    b.if_(VAL_I32); b.i32c(0); b.else_(); b.i32c(2); b.end();
  b.end();
  b.lset(outTagLocal);
}

/**
 * Check if a decoded OP_X87 instruction is natively supported inline by our Wasm compiler.
 */
function isInlineX87Supported(xOp, modrm, isMem) {
  const reg = (modrm >>> 3) & 7;
  if (isMem) {
    if (xOp === 0xdd && (reg === 0 || reg === 1 || reg === 2 || reg === 3)) return true; // FLD/FISTTP/FST/FSTP f64/i64
    if (xOp === 0xdf && (reg === 5 || reg === 7)) return true; // FILD/FISTP i64
    if (xOp === 0xdc && (reg === 0 || reg === 1 || reg === 4 || reg === 5 || reg === 6 || reg === 7)) return true; // FADD/FMUL/FSUB/FSUBR/FDIV/FDIVR m64fp
    if (xOp === 0xd9 && (reg === 0 || reg === 2 || reg === 3)) return true; // FLD/FST/FSTP m32fp
    return false;
  }
  if (xOp === 0xd9) {
    if (modrm >= 0xc0 && modrm <= 0xcf) return true; // FLD ST(i), FXCH ST(i)
    if (modrm === 0xd0 || modrm === 0xe0 || modrm === 0xe1 || modrm === 0xe8 || modrm === 0xee || modrm === 0xfa) return true; // FNOP/FCHS/FABS/FLD1/FLDZ/FSQRT
    return false;
  }
  if (xOp === 0xd8 && (reg === 0 || reg === 1 || reg === 4 || reg === 5 || reg === 6 || reg === 7)) return true;
  if (xOp === 0xdc && (reg === 0 || reg === 1 || reg === 4 || reg === 5 || reg === 6 || reg === 7)) return true;
  if (xOp === 0xde && (reg === 0 || reg === 1 || reg === 4 || reg === 5 || reg === 6 || reg === 7)) return true;
  if (xOp === 0xdd && (reg === 0 || reg === 2 || reg === 3)) return true; // FFREE / FST / FSTP ST(i)
  if ((xOp === 0xdb || xOp === 0xdf) && (reg === 5 || reg === 6)) return true; // FUCOMI/FCOMI/FUCOMIP/FCOMIP
  return false;
}

export class WasmRegionJit {
  constructor(mem, decodeCache) {
    this.mem = mem;
    this.cache = decodeCache;
    const buf = mem.wasmMemory.buffer;
    const L = mem.wasmLayout;
    this.regions = new Array(MAX_REGIONS).fill(null);
    this.nextRegionId = 0;
    // Independent 32,768-slot Wasm JIT table in shared WebAssembly.Memory (survives DecodeCache flushes!)
    this.jitRip64I32 = new Int32Array(buf, L.offJitRip64, JIT_TABLE_SIZE * 2);
    this.jitRegion   = new Int16Array(buf, L.offJitRegion, JIT_TABLE_SIZE).fill(-1);
    this.jitEntry    = new Int16Array(buf, L.offJitEntry, JIT_TABLE_SIZE).fill(-1);
    this.indirectTargets   = new Map(); // ripBig -> Set<targetRipBig>
    this.indirectRecompiles = new Map(); // rootRipBig -> count
    this.indirectSaturated  = new Set(); // ripBig (no more EXIT_INDIRECT traps!)
    this.indirectSites     = [];        // siteId -> { srcKey, rootRipBig, rid }
    this.rootRipToRid      = new Map(); // rootRipBig -> rid (prevents duplicate compiles on collision!)
    this.pageToRegions = new Map(); // physPage -> Set<regionId>
    this.table = new WebAssembly.Table({ initial: MAX_REGIONS, maximum: MAX_REGIONS, element: 'anyfunc' });
    this._initMasterRuntime();

    this.stats = {
      regionsCompiled: 0,
      regionsInvalidated: 0,
      regionsEvicted: 0,
      compileWallMs: 0,
      totalWasmBytes: 0,
      blocksInRegions: 0,
    };
  }

  hashJitSet(ripLo, ripHi) {
    let h = Math.imul(ripLo ^ Math.imul(ripHi, 0x9e3779b1), 0x45d9f3b);
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    return (h >>> 18) & JIT_SET_MASK;
  }

  _initMasterRuntime() {
    const L = this.mem.wasmLayout;
    const FN_MAT_FLAGS = 1;
    const TYPE_REGION_RUN = 6; // extraTypes[0] after 6 local funcs

    // Direct Wasm-to-Wasm region-chaining dispatcher over decoupled 32K jitTable:
    //   runChain(jSlot: i32, maxSteps: i32) -> i32 (totalExecuted)
    const b = new ByteBuf(768);
    // Params: 0=jSlot(i32), 1=maxSteps(i32)
    // Locals: i32: 2=totalExec, 3=rid, 4=entryIdx, 5=rsn, 6=lo, 7=hi, 8=h, 9=rem, 10=regExec, 11=ftw, 12=tag
    //         i64: 13=rip, 14=nsPer
    //         f64: 15=fval
    b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offNsPerInstr); b.lset(14);
    b.i32c(0); b.lset(2);

    b.block(); // $done
      b.loop(); // $next
        // rem = maxSteps - totalExec; if rem < 4 -> EXIT_BUDGET
        b.lget(1); b.lget(2); b.u8(OP.I32_SUB); b.ltee(9);
        b.i32c(4); b.u8(OP.I32_LT_S);
        b.if_();
          b.i32c(0); b.i32c(EXIT_BUDGET); b.memOp(OP.I32_STORE, 2, L.offExitReason);
          b.i32c(0); b.lget(0); b.memOp(OP.I32_STORE, 2, L.offExitSlot);
          b.br(2);
        b.end();

        // rid = i16_s[offJitRegion + jSlot * 2]; if rid < 0 -> EXIT_RIP
        b.lget(0); b.i32c(1); b.u8(OP.I32_SHL); b.memOp(OP.I32_LOAD16_S, 1, L.offJitRegion); b.ltee(3);
        b.i32c(0); b.u8(OP.I32_LT_S);
        b.if_();
          b.i32c(0); b.i32c(EXIT_RIP); b.memOp(OP.I32_STORE, 2, L.offExitReason);
          b.i32c(0); b.lget(0); b.memOp(OP.I32_STORE, 2, L.offExitSlot);
          b.br(2);
        b.end();

        // Verify jitRip64[jSlot] == state.rip
        b.lget(0); b.i32c(3); b.u8(OP.I32_SHL); b.memOp(OP.I64_LOAD, 3, L.offJitRip64);
        b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offRip);
        b.u8(OP.I64_NE);
        b.if_();
          b.i32c(0); b.i32c(EXIT_RIP); b.memOp(OP.I32_STORE, 2, L.offExitReason);
          b.i32c(0); b.lget(0); b.memOp(OP.I32_STORE, 2, L.offExitSlot);
          b.br(2);
        b.end();

        // entryIdx = i16_s[offJitEntry + jSlot * 2]
        b.lget(0); b.i32c(1); b.u8(OP.I32_SHL); b.memOp(OP.I32_LOAD16_S, 1, L.offJitEntry); b.lset(4);

        // Call compiled region directly via WebAssembly.Table!
        b.lget(4);
        b.lget(9);
        b.lget(3);
        b.callIndirect(TYPE_REGION_RUN);
        b.ltee(10); // regExec

        // totalExec += regExec
        b.lget(2); b.u8(OP.I32_ADD); b.lset(2);

        // Advance tscBase += regExec * nsPerInstr so chained RDTSC stays bit-exact!
        b.lget(10);
        b.if_();
          b.i32c(0);
          b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offTscBase);
          b.lget(10); b.u8(OP.I64_EXTEND_I32_U); b.lget(14); b.u8(OP.I64_MUL);
          b.u8(OP.I64_ADD);
          b.memOp(OP.I64_STORE, 3, L.offTscBase);
        b.end();

        // If exitReason == EXIT_RIP, hash new state.rip -> next jSlot and chain directly in Wasm!
        b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offExitReason); b.ltee(5);
        b.i32c(EXIT_RIP); b.u8(OP.I32_EQ);
        b.if_();
          b.lget(2); b.lget(1); b.u8(OP.I32_GE_S);
          b.if_();
            b.i32c(0); b.i32c(EXIT_BUDGET); b.memOp(OP.I32_STORE, 2, L.offExitReason);
            b.br(3);
          b.end();
          // Exact 2-way set-associative hashJitSet(ripLo, ripHi): check way 0, fallback to way 1
          b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offRip); b.ltee(13);
          b.u8(OP.I32_WRAP_I64); b.lset(6);
          b.lget(13); b.i64c32(32); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64); b.lset(7);
          b.lget(6);
          b.lget(7); b.i32c(0x9e3779b1 | 0); b.u8(OP.I32_MUL);
          b.u8(OP.I32_XOR);
          b.i32c(0x45d9f3b); b.u8(OP.I32_MUL); b.ltee(8);
          b.lget(8); b.i32c(16); b.u8(OP.I32_SHR_U); b.u8(OP.I32_XOR);
          b.i32c(0x85ebca6b | 0); b.u8(OP.I32_MUL);
          b.i32c(18); b.u8(OP.I32_SHR_U); b.i32c(JIT_SET_MASK); b.u8(OP.I32_AND);
          b.i32c(1); b.u8(OP.I32_SHL); b.ltee(0); // way 0 = setIdx << 1
          // If way 0 matches rip AND has rid >= 0, use way 0; else try way 1 (s0 | 1)
          b.i32c(3); b.u8(OP.I32_SHL); b.memOp(OP.I64_LOAD, 3, L.offJitRip64);
          b.lget(13); b.u8(OP.I64_NE);
          b.lget(0); b.i32c(1); b.u8(OP.I32_SHL); b.memOp(OP.I32_LOAD16_S, 1, L.offJitRegion);
          b.i32c(0); b.u8(OP.I32_LT_S);
          b.u8(OP.I32_OR);
          b.if_();
            b.lget(0); b.i32c(1); b.u8(OP.I32_OR); b.lset(0);
          b.end();
          b.br(1); // continue $next!
        b.end();

        b.br(1); // break $done
      b.end(); // loop $next
    b.end(); // block $done

    // Recompute exact 2-bit x87 FTW tags (0/1/2) ONCE on exit from runChain (when stack non-empty)!
    b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offX87Ftw); b.ltee(11);
    b.i32c(0xffff); b.u8(OP.I32_NE);
    b.if_();
      for (let xi = 0; xi < 8; xi++) {
        const sh = xi * 2;
        b.lget(11); if (sh > 0) { b.i32c(sh); b.u8(OP.I32_SHR_U); } b.i32c(3); b.u8(OP.I32_AND); b.i32c(3); b.u8(OP.I32_NE);
        b.if_();
          b.i32c(0); b.memOp(OP.F64_LOAD, 3, L.offX87Regs + xi * 8); b.lset(15);
          emitX87Tag(b, 15, 12);
          b.lget(11); b.i32c(~(3 << sh)); b.u8(OP.I32_AND);
          b.lget(12); if (sh > 0) { b.i32c(sh); b.u8(OP.I32_SHL); }
          b.u8(OP.I32_OR); b.lset(11);
        b.end();
      }
      b.i32c(0); b.lget(11); b.memOp(OP.I32_STORE, 2, L.offX87Ftw);
    b.end();

    b.i32c(0); b.lget(2); b.memOp(OP.I32_STORE, 2, L.offExecuted);
    b.lget(2);

    const masterBytes = buildWasmModule({
      memPagesMin: L.totalPages,
      memPagesMax: L.totalPages,
      tableImport: { module: 'env', name: 'tbl', min: MAX_REGIONS, max: MAX_REGIONS },
      extraTypes: [{ params: [VAL_I32, VAL_I32], results: [VAL_I32] }],
      funcs: [
        { ...makeSyncCfFunc(), exportName: 'syncCf' },
        { ...makeMatFlagsFunc(), exportName: 'matFlags' },
        { ...makeEvalCondFunc(FN_MAT_FLAGS), exportName: 'evalCond' },
        { ...makeTlbFastFunc(L), exportName: 'tlbFast' },
        { ...makeMul64SignedHiFunc(), exportName: 'mul64SignedHi' },
        {
          params: [VAL_I32, VAL_I32],
          results: [VAL_I32],
          locals: [
            { count: 11, type: VAL_I32 }, // locals 2..12
            { count: 2,  type: VAL_I64 }, // locals 13..14
            { count: 1,  type: VAL_F64 }, // local 15
          ],
          bodyBytes: b.toUint8Array(),
          exportName: 'runChain',
        },
      ],
    });
    const mod = new WebAssembly.Module(masterBytes);
    const inst = new WebAssembly.Instance(mod, { env: { mem: this.mem.wasmMemory, tbl: this.table } });
    this.masterExports = inst.exports;
    this._runChain = inst.exports.runChain;
  }

  runChain(jSlot, maxSteps) {
    return this._runChain(jSlot, maxSteps);
  }

  getStats() {
    let active = 0;
    for (let i = 0; i < this.regions.length; i++) if (this.regions[i]?.valid) active++;
    return {
      ...this.stats,
      activeRegions: active,
      compileWallMs: Number(this.stats.compileWallMs.toFixed(2)),
    };
  }

  flushAll() {
    for (let i = 0; i < this.regions.length; i++) {
      if (this.regions[i]) {
        this._detachRegion(i);
        this.regions[i] = null;
      }
    }
    this.pageToRegions.clear();
    this.jitRegion.fill(-1);
    this.jitEntry.fill(-1);
    this.cache.bRegion.fill(-1);
    this.indirectTargets.clear();
    this.indirectRecompiles.clear();
    this.indirectSaturated.clear();
    this.indirectSites.length = 0;
    this.rootRipToRid.clear();
    this.nextRegionId = 0;
  }

  invalidateCodePage(physPage) {
    const set = this.pageToRegions.get(physPage);
    if (!set) return;
    this.pageToRegions.delete(physPage);
    for (const rid of set) {
      if (this.regions[rid]?.valid) {
        this._detachRegion(rid);
        this.regions[rid] = null;
        this.stats.regionsInvalidated++;
      }
    }
  }

  invalidateMap() {
    if (this.stats.regionsCompiled === 0) return;
    for (let i = 0; i < this.regions.length; i++) {
      if (this.regions[i]?.valid) {
        this._detachRegion(i);
        this.regions[i] = null;
        this.stats.regionsInvalidated++;
      }
    }
    this.pageToRegions.clear();
  }

  _detachRegion(rid) {
    const reg = this.regions[rid];
    if (!reg) return;
    reg.valid = false;
    if (this.rootRipToRid.get(reg.rootRipBig) === rid) {
      this.rootRipToRid.delete(reg.rootRipBig);
    }
    for (let i = 0; i < reg.jitSlots.length; i++) {
      const s = reg.jitSlots[i];
      if (this.jitRegion[s] === rid) {
        this.jitRegion[s] = -1;
        this.jitEntry[s] = -1;
      }
    }
    for (const p of reg.pages) {
      const set = this.pageToRegions.get(p);
      if (set) {
        set.delete(rid);
        if (set.size === 0) this.pageToRegions.delete(p);
      }
    }
  }

  /**
   * Direct RIP lookup into decoupled 2-way 32K jitTable (zero DecodeCache lookup!).
   * Returns jSlot >= 0 on hit, or -1 on miss.
   */
  lookupByRip(ripLo, ripHi) {
    const s0 = this.hashJitSet(ripLo, ripHi) << 1;
    for (let w = 0; w < 2; w++) {
      const jSlot = s0 | w;
      const rid = this.jitRegion[jSlot];
      if (rid < 0) continue;
      if (this.jitRip64I32[jSlot << 1] === ripLo && this.jitRip64I32[(jSlot << 1) | 1] === ripHi) {
        const reg = this.regions[rid];
        if (!reg || !reg.valid) {
          this.jitRegion[jSlot] = -1;
          this.jitEntry[jSlot] = -1;
          continue;
        }
        reg.hits++;
        return jSlot;
      }
    }
    return -1;
  }

  _allocJitSlot(ripLo, ripHi, force) {
    const s0 = this.hashJitSet(ripLo, ripHi) << 1;
    const s1 = s0 | 1;
    if (this.jitRegion[s0] < 0 || (this.jitRip64I32[s0 << 1] === ripLo && this.jitRip64I32[(s0 << 1) | 1] === ripHi)) return s0;
    if (this.jitRegion[s1] < 0 || (this.jitRip64I32[s1 << 1] === ripLo && this.jitRip64I32[(s1 << 1) | 1] === ripHi)) return s1;
    return force ? s1 : -1;
  }

  /**
   * Record an observed indirect JMP_R64 target via immutable `siteId`.
   * Guaranteed exact srcKey (never clobbered by jitTable collisions) and bounded recompiles!
   */
  recordIndirectTarget(siteId, targetLo, targetHi) {
    const site = this.indirectSites[siteId];
    if (!site || site.rid < 0) return false;
    const rid = site.rid;
    const reg = this.regions[rid];
    if (!reg || !reg.valid) return false;
    const srcKey = site.srcKey;
    const tgtKey = ripKey(targetLo, targetHi);

    let set = this.indirectTargets.get(srcKey);
    if (!set) {
      set = new Set();
      this.indirectTargets.set(srcKey, set);
    }

    const rc = this.indirectRecompiles.get(site.rootRipBig) || 0;
    if (set.has(tgtKey) || set.size >= MAX_INDIRECT_PER_SLOT || rc >= MAX_RECOMPILES) {
      this.indirectSaturated.add(srcKey);
    } else {
      set.add(tgtKey);
      this.indirectRecompiles.set(site.rootRipBig, rc + 1);
    }
    this._detachRegion(rid);
    this.regions[rid] = null;
    const rootDslot = this.cache.hashSlot(reg.rootRipLo, reg.rootRipHi);
    if (this.cache.bValid[rootDslot] && this.cache.bRipLo[rootDslot] === reg.rootRipLo && this.cache.bRipHi[rootDslot] === reg.rootRipHi) {
      this.cache.bHotCount[rootDslot] = HOT_THRESHOLD;
    }
    return true;
  }

  /**
   * Increment hotness of DecodeCache `slot` and compile a hot CFG region once threshold is hit.
   * Returns jSlot >= 0 if compiled/found, else -1.
   */
  maybeCompile(slot) {
    if (this.cache.bRegion[slot] === -2) return -1; // uncompilable (e.g. single OP_FALLBACK)
    const h = ++this.cache.bHotCount[slot];
    if (h < HOT_THRESHOLD) return -1;
    const jSlot = this.compileRegion(slot);
    if (jSlot < 0) {
      this.cache.bRegion[slot] = -2;
      return -1;
    }
    return jSlot;
  }

  /**
   * Trace connected hot CFG blocks from `rootSlot` and compile into one Wasm 1.0 module.
   */
  compileRegion(rootSlot) {
    const cache = this.cache;
    const mem = this.mem;
    if (!cache.bValid[rootSlot]) return -1;
    // Reset hot counter immediately so a collision never triggers a recompile storm!
    cache.bHotCount[rootSlot] = 0;

    // If a valid compiled region already exists for this root RIP, just re-attach it in 0ms!
    const rootLo0 = cache.bRipLo[rootSlot];
    const rootHi0 = cache.bRipHi[rootSlot];
    const rootKey0 = ripKey(rootLo0, rootHi0);
    const existingRid = this.rootRipToRid.get(rootKey0);
    if (existingRid !== undefined && this.regions[existingRid]?.valid) {
      const reg = this.regions[existingRid];
      const js = this._allocJitSlot(rootLo0, rootHi0, true);
      this.jitRip64I32[js << 1] = rootLo0;
      this.jitRip64I32[(js << 1) | 1] = rootHi0;
      this.jitRegion[js] = existingRid;
      this.jitEntry[js] = 0;
      if (!reg.jitSlots.includes(js)) {
        const next = new Int32Array(reg.jitSlots.length + 1);
        next.set(reg.jitSlots);
        next[reg.jitSlots.length] = js;
        reg.jitSlots = next;
      }
      reg.hits++;
      return js;
    }

    const t0 = performance.now();
    const flushesBefore = cache.flushes;
    const mapEpoch = mem.mapEpoch;

    // BFS trace over static CFG edges + observed indirect targets
    const blocks = []; // { slot, ver, ripLo, ripHi, ripBig, startBase, endBase, count, endRipLo, endRipHi }
    const ripToBlockIdx = new Map();
    const slotSeen = new Set();
    const pagesMap = new Map(); // physPage -> epoch
    const callReturnRips = new Map(); // ripBig -> blockIdx (filled after BFS)
    const callReturnCandidates = new Set();
    let totalOps = 0;

    const tryAddBlock = (rLo, rHi) => {
      const key = ripKey(rLo, rHi);
      if (ripToBlockIdx.has(key)) return ripToBlockIdx.get(key);
      if (blocks.length >= MAX_REGION_BLOCKS || totalOps >= MAX_REGION_OPS) return -1;

      const targetSlot = cache.hashSlot(rLo, rHi);
      if (slotSeen.has(targetSlot)) return -1; // never evict a block already in this region

      let s = cache.lookup(rLo, rHi, mem);
      if (s < 0) {
        s = cache.decodeBlock(rLo, rHi, mem);
        if (cache.flushes !== flushesBefore) return -2; // cache flushed mid-trace -> abort!
        if (s < 0) return -1;
      }

      const p1 = cache.bPhysP1[s];
      const e1 = cache.bEpoch1[s];
      const p2 = cache.bPhysP2[s];
      const e2 = cache.bEpoch2[s];
      const newPages = (!pagesMap.has(p1) ? 1 : 0) + (p2 >= 0 && p2 !== p1 && !pagesMap.has(p2) ? 1 : 0);
      if (pagesMap.size + newPages > MAX_REGION_PAGES) return -1;

      // Do not include blocks that are a single OP_FALLBACK (unless root, in which case skip compiling)
      const count = cache.bCount[s];
      const sBase = cache.bStartBase[s];
      if (count === 1 && cache.ops[sBase] === OP_FALLBACK) return -1;

      pagesMap.set(p1, e1);
      if (p2 >= 0) pagesMap.set(p2, e2);

      const idx = blocks.length;
      slotSeen.add(s);
      ripToBlockIdx.set(key, idx);
      totalOps += count;
      blocks.push({
        slot: s,
        jSlot: this._allocJitSlot(rLo, rHi, blocks.length === 0),
        ver: cache.bSlotVer[s],
        ripLo: rLo,
        ripHi: rHi,
        ripBig: key,
        startBase: sBase,
        endBase: cache.bEndBase[s],
        count,
        endRipLo: cache.bEndRipLo[s],
        endRipHi: cache.bEndRipHi[s],
      });
      return idx;
    };

    const rootIdx = tryAddBlock(cache.bRipLo[rootSlot], cache.bRipHi[rootSlot]);
    if (rootIdx < 0) return -1;

    const ops = cache.ops;
    for (let bi = 0; bi < blocks.length; bi++) {
      const blk = blocks[bi];
      const lastBase = blk.endBase - OP_STRIDE;
      const lastKind = ops[lastBase];

      const follow = (lo, hi) => {
        const res = tryAddBlock(lo, hi);
        if (res === -2) return false;
        return true;
      };

      if (lastKind === OP_JMP_REL) {
        if (!follow(ops[lastBase + 2], ops[lastBase + 4])) return -1;
      } else if (
        lastKind === OP_JCC_REL ||
        lastKind === OP_CMP64_RR_JCC ||
        lastKind === OP_CMP64_RI_JCC ||
        lastKind === OP_TEST64_RR_JCC
      ) {
        if (!follow(ops[lastBase + 2], ops[lastBase + 4])) return -1;
        if (!follow(ops[lastBase + 7], blk.endRipHi)) return -1;
      } else if (lastKind === OP_CALL_REL) {
        const retLo = ops[lastBase + 7];
        const retHi = blk.endRipHi;
        callReturnCandidates.add(ripKey(retLo, retHi));
        // Follow return continuation AND direct callee so leaf helpers inline into the same Wasm region
        if (!follow(retLo, retHi)) return -1;
        if (!follow(ops[lastBase + 2], ops[lastBase + 4])) return -1;
      } else if (lastKind === OP_JMP_R64) {
        const targets = this.indirectTargets.get(blk.ripBig);
        if (targets) {
          for (const tBig of targets) {
            const tLo = Number(tBig & 0xffffffffn) | 0;
            const tHi = Number((tBig >> 32n) & 0xffffffffn) | 0;
            if (!follow(tLo, tHi)) return -1;
          }
        }
      } else if (lastKind !== OP_RET && lastKind !== OP_RET_IMM16 && lastKind !== OP_CALL_M64 && lastKind !== OP_FALLBACK) {
        // Straight-line fallthrough block (e.g., hit MAX_BLOCK_OPS or page limit)
        if (!follow(blk.endRipLo, blk.endRipHi)) return -1;
      }
    }

    // Re-verify all blocks still match DecodeCache slot versions & page epochs (zero races!)
    if (cache.flushes !== flushesBefore || mem.mapEpoch !== mapEpoch) return -1;
    for (const blk of blocks) {
      if (!cache.bValid[blk.slot] || cache.bSlotVer[blk.slot] !== blk.ver) return -1;
    }
    for (const key of callReturnCandidates) {
      const idx = ripToBlockIdx.get(key);
      if (idx !== undefined) callReturnRips.set(key, idx);
    }

    const rootBlk = blocks[0];
    const pendingSites = [];
    // Compile the traced CFG region into one WebAssembly 1.0 module
    const { wasmBytes, run } = this._emitRegionModule(blocks, ripToBlockIdx, callReturnRips, rootBlk.ripBig, pendingSites);

    // Allocate slot in bounded region cache (LFU eviction: never evict hot loops!)
    let rid = -1;
    for (let i = 0; i < MAX_REGIONS; i++) {
      const cand = (this.nextRegionId + i) % MAX_REGIONS;
      if (!this.regions[cand]) { rid = cand; break; }
    }
    if (rid < 0) {
      let minHits = Infinity;
      let victim = 0;
      for (let i = 0; i < MAX_REGIONS; i++) {
        const r = this.regions[i];
        if (!r || r.hits < minHits) {
          minHits = r ? r.hits : 0;
          victim = i;
          if (minHits <= 1) break;
        }
      }
      rid = victim;
      this._detachRegion(rid);
      this.stats.regionsEvicted++;
    }
    this.nextRegionId = (rid + 1) % MAX_REGIONS;

    const pages = new Int32Array(pagesMap.size);
    const pageEpochs = new Uint32Array(pagesMap.size);
    let pi = 0;
    for (const [p, ep] of pagesMap.entries()) {
      pages[pi] = p;
      pageEpochs[pi] = ep;
      pi++;
      let set = this.pageToRegions.get(p);
      if (!set) { set = new Set(); this.pageToRegions.set(p, set); }
      set.add(rid);
    }

    const jitSlotsList = [];
    let rootJSlot = -1;
    for (let i = 0; i < blocks.length; i++) {
      const blk = blocks[i];
      const js = this._allocJitSlot(blk.ripLo, blk.ripHi, i === 0);
      if (js >= 0) {
        this.jitRip64I32[js << 1] = blk.ripLo;
        this.jitRip64I32[(js << 1) | 1] = blk.ripHi;
        this.jitRegion[js] = rid;
        this.jitEntry[js] = i;
        jitSlotsList.push(js);
        if (i === 0) rootJSlot = js;
      }
    }
    const jitSlots = Int32Array.from(jitSlotsList);

    const region = {
      id: rid,
      valid: true,
      hits: 1,
      rootRipLo: rootBlk.ripLo,
      rootRipHi: rootBlk.ripHi,
      rootRipBig: rootBlk.ripBig,
      mapEpoch,
      pages,
      pageEpochs,
      jitSlots,
      run,
      bytesLength: wasmBytes.byteLength,
    };
    this.regions[rid] = region;
    for (let i = 0; i < pendingSites.length; i++) pendingSites[i].rid = rid;
    this.rootRipToRid.set(rootBlk.ripBig, rid);
    this.table.set(rid, run);

    this.stats.regionsCompiled++;
    this.stats.compileWallMs += performance.now() - t0;
    this.stats.totalWasmBytes += wasmBytes.byteLength;
    this.stats.blocksInRegions += blocks.length;

    return rootJSlot;
  }

  _emitRegionModule(blocks, ripToBlockIdx, callReturnRips, rootRipBig, pendingSites) {
    const L = this.mem.wasmLayout;
    const ops = this.cache.ops;
    const cache = this.cache;

    const FN_SYNC_CF   = 0;
    const FN_MAT_FLAGS = 1;
    const FN_EVAL_COND = 2;
    const FN_TLB_FAST  = 3;
    const FN_MUL64_HI  = 4;

    // Scan region once for exact live GPR masks, flags, x87, FS, GS, RDTSC, IMUL (skip untouched loads/spills!)
    let usesX87 = false;
    let usesFs = false;
    let usesGs = false;
    let usesRdtsc = false;
    let usesFlags = false;
    let usesMulHi = false;
    let gprReadMask = 0;
    let gprWriteMask = 0;
    const markR = (r) => { gprReadMask |= (1 << (r & 15)); };
    const markW = (r) => { gprWriteMask |= (1 << (r & 15)); };
    const markRW = (r) => { const m = 1 << (r & 15); gprReadMask |= m; gprWriteMask |= m; };
    const r8Reg = (r, hasRex) => (!hasRex && r >= 4 && r <= 7) ? (r - 4) : r;

    for (const blk of blocks) {
      for (let base = blk.startBase; base < blk.endBase; base += OP_STRIDE) {
        const k = ops[base];
        const packed = ops[base + 1];
        const dst = packed & 15;
        const src = (packed >>> 4) & 15;
        const sub = (packed >>> 24) & 7;
        const hasRex = ((packed >>> 23) & 1) !== 0;
        const seg = (packed >>> 18) & 3;
        const eaMode = (packed >>> 20) & 7;
        if (seg === SEG_FS) usesFs = true;
        if (seg === SEG_GS) usesGs = true;
        if (eaMode === EA_BASE_DISP) markR((packed >>> 8) & 15);
        else if (eaMode === EA_BASE_IDX_DISP) { markR((packed >>> 8) & 15); markR((packed >>> 12) & 15); }
        else if (eaMode === EA_IDX_DISP) markR((packed >>> 12) & 15);

        switch (k) {
          case OP_NOP: case OP_JMP_REL: case OP_FALLBACK: break;
          case OP_JCC_REL: case OP_CLD: case OP_STD: usesFlags = true; break;
          case OP_MOV_R64_R64: case OP_MOV_R32_R32: case OP_MOVSXD_R64_R32:
          case OP_MOVZX_R64_R16: case OP_MOVSX_R64_R16:
            markR(src); markW(dst); break;
          case OP_MOVZX_R64_R8: case OP_MOVSX_R64_R8:
            markR(r8Reg(src, hasRex)); markW(dst); break;
          case OP_MOV_R8_R8:
            markR(r8Reg(src, hasRex)); markRW(r8Reg(dst, hasRex)); break;
          case OP_MOV_R64_IMM32: case OP_MOV_R64_IMM64: case OP_MOV_R32_IMM32:
          case OP_MOV_R64_M64: case OP_MOV_R32_M32: case OP_MOVZX_R64_M8:
          case OP_MOVZX_R64_M16: case OP_MOVSXD_R64_M32: case OP_MOVSX_R64_M8:
          case OP_MOVSX_R64_M16: case OP_LEA_R64:
            markW(dst); break;
          case OP_MOV_R16_M16: markRW(dst); break;
          case OP_MOV_R8_IMM8: case OP_MOV_R8_M8: markRW(r8Reg(dst, hasRex)); break;
          case OP_SETCC_R8: markRW(r8Reg(dst, hasRex)); usesFlags = true; break;
          case OP_CMOVCC64_RR: markR(src); markRW(dst); usesFlags = true; break;
          case OP_MOV_M64_R64: case OP_MOV_M32_R32: case OP_MOV_M16_R16: markR(dst); break;
          case OP_MOV_M8_R8: markR(r8Reg(dst, hasRex)); break;
          case OP_MOV_M64_IMM32: case OP_MOV_M32_IMM32: case OP_MOV_M8_IMM8: break;
          case OP_ALU64_RR: case OP_ALU32_RR:
            markR(dst); markR(src); if (sub !== 7) markW(dst); usesFlags = true; break;
          case OP_ALU64_RI: case OP_ALU32_RI:
            markR(dst); if (sub !== 7) markW(dst); usesFlags = true; break;
          case OP_ALU8_RI: {
            const r = r8Reg(dst, hasRex); markR(r); if (sub !== 7) markW(r); usesFlags = true; break;
          }
          case OP_ALU64_RM: markR(dst); if (sub !== 7) markW(dst); usesFlags = true; break;
          case OP_ALU64_MR: markR(dst); usesFlags = true; break;
          case OP_ALU64_MI: case OP_ALU32_MI: case OP_ALU8_MI:
          case OP_INC_M64: case OP_DEC_M64: case OP_TEST8_MI: case OP_BT_M_IMM:
            usesFlags = true; break;
          case OP_INC_R64: case OP_DEC_R64: case OP_NEG_R64:
          case OP_SHIFT64_RI: case OP_SHIFT32_RI:
            markRW(dst); usesFlags = true; break;
          case OP_SHIFT64_RCL:
            markRW(dst); markR(1); usesFlags = true; break;
          case OP_NOT_R64: markRW(dst); break;
          case OP_BT64_RI: case OP_BT32_RI:
            markR(dst); if (sub > 4) markW(dst); usesFlags = true; break;
          case OP_IMUL64_RR: case OP_IMUL64_RRI:
            markR(src); if (k === OP_IMUL64_RR) markR(dst); markW(dst); usesFlags = true; usesMulHi = true; break;
          case OP_TEST64_RR: case OP_TEST32_RR: case OP_CMP64_RR_JCC: case OP_TEST64_RR_JCC:
            markR(dst); markR(src); usesFlags = true; break;
          case OP_TEST8_RR: markR(r8Reg(dst, hasRex)); markR(r8Reg(src, hasRex)); usesFlags = true; break;
          case OP_TEST8_RI: markR(r8Reg(dst, hasRex)); usesFlags = true; break;
          case OP_TEST32_RI: case OP_CMP64_RI_JCC: markR(dst); usesFlags = true; break;
          case OP_PUSH_R64: markR(dst); markRW(4); break;
          case OP_POP_R64: markRW(4); markW(dst); break;
          case OP_PUSH_M64: case OP_PUSH_IMM: case OP_POP_M64:
          case OP_CALL_REL: case OP_CALL_M64: case OP_RET: case OP_RET_IMM16:
            markRW(4); break;
          case OP_LEAVE: markRW(4); markRW(5); break;
          case OP_JMP_R64: markR(dst); break;
          case OP_CDQE: markRW(0); break;
          case OP_CQO: markR(0); markW(2); break;
          case OP_IMUL64_1OP: case OP_IDIV64_1OP:
            markR(dst); markRW(0); markRW(2); usesFlags = true; if (k === OP_IMUL64_1OP) usesMulHi = true; break;
          case OP_RDTSC: usesRdtsc = true; markW(0); markW(2); break;
          case OP_LODSQ: case OP_LODSD: case OP_LODSB:
            markRW(0); markRW(6); usesFlags = true; break;
          case OP_STOSB: case OP_STOSD:
            markR(0); markRW(7); usesFlags = true; break;
          case OP_XLATB:
            markRW(0); markR(3); break;
          case OP_X87:
            usesX87 = true;
            if (ops[base + 7]) usesFlags = true; // FCOMI/FUCOMI writes EFLAGS
            break;
          default:
            gprReadMask = 0xffff; gprWriteMask = 0xffff; usesFlags = true; break;
        }
      }
    }
    const gprLoadMask = gprReadMask | gprWriteMask;

    const b = new ByteBuf(Math.max(4096, blocks.length * 320));

    const emitLoadGprs = () => {
      for (let r = 0; r < 16; r++) {
        if (gprLoadMask & (1 << r)) {
          b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offGpr + r * 8); b.lset(R(r));
        }
      }
      if (usesFlags) {
        b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offRflags); b.lset(L_RFLAGS);
        b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offLfOp); b.lset(L_LFOP);
        b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offLfCin); b.lset(L_LFCIN);
        b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offLfA); b.lset(L_LFA);
        b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offLfB); b.lset(L_LFB);
        b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offLfRes); b.lset(L_LFRES);
      }
      if (usesFs) { b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offFsBase); b.lset(L_FSBASE); }
      if (usesGs) { b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offGsBase); b.lset(L_GSBASE); }
      if (usesRdtsc) {
        b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offTscBase); b.lset(L_TSCBASE);
        b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offNsPerInstr); b.lset(L_NSPERINS);
      }
      if (usesX87) {
        b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offX87Fsw); b.lset(L_X87FSW);
        b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offX87Ftw); b.lset(L_X87FTW);
        b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offX87Fcw); b.lset(L_X87FCW);
      }
    };

    const emitSpillGprs = () => {
      for (let r = 0; r < 16; r++) {
        if (gprWriteMask & (1 << r)) {
          b.i32c(0); b.lget(R(r)); b.memOp(OP.I64_STORE, 3, L.offGpr + r * 8);
        }
      }
      b.i32c(0); b.lget(L_EXITRIP); b.memOp(OP.I64_STORE, 3, L.offRip);
      if (usesFlags) {
        b.i32c(0); b.lget(L_RFLAGS); b.memOp(OP.I32_STORE, 2, L.offRflags);
        b.i32c(0); b.lget(L_LFOP); b.memOp(OP.I32_STORE, 2, L.offLfOp);
        b.i32c(0); b.lget(L_LFCIN); b.memOp(OP.I32_STORE, 2, L.offLfCin);
        b.i32c(0); b.lget(L_LFA); b.memOp(OP.I64_STORE, 3, L.offLfA);
        b.i32c(0); b.lget(L_LFB); b.memOp(OP.I64_STORE, 3, L.offLfB);
        b.i32c(0); b.lget(L_LFRES); b.memOp(OP.I64_STORE, 3, L.offLfRes);
      }
      b.i32c(0); b.lget(L_EXITRSN); b.memOp(OP.I32_STORE, 2, L.offExitReason);
      b.i32c(0); b.lget(L_EXEC); b.memOp(OP.I32_STORE, 2, L.offExecuted);
      b.i32c(0); b.lget(L_EXITSLOT); b.memOp(OP.I32_STORE, 2, L.offExitSlot);
      if (usesX87) {
        // Exact 2-bit FTW tags (0/1/2) are recomputed once at the end of runChain (zero per-region overhead!)
        b.i32c(0); b.lget(L_X87FSW); b.memOp(OP.I32_STORE, 2, L.offX87Fsw);
        b.i32c(0); b.lget(L_X87FTW); b.memOp(OP.I32_STORE, 2, L.offX87Ftw);
        b.i32c(0); b.lget(L_X87FCW); b.memOp(OP.I32_STORE, 2, L.offX87Fcw);
      }
    };

    // Compile-time helpers for GPR 8/16/32/64 access
    const emitGetR8 = (reg, hasRex) => {
      if (!hasRex && reg >= 4 && reg <= 7) {
        b.lget(R(reg - 4)); b.i64c32(8); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64); b.i32c(0xff); b.u8(OP.I32_AND);
      } else {
        b.lget(R(reg)); b.u8(OP.I32_WRAP_I64); b.i32c(0xff); b.u8(OP.I32_AND);
      }
    };
    const emitSetR8FromTmp1 = (reg, hasRex) => {
      if (!hasRex && reg >= 4 && reg <= 7) {
        const rr = R(reg - 4);
        b.lget(rr); b.i64c(-65281, -1); b.u8(OP.I64_AND); // ~0xff00
        b.lget(L_TMP1); b.i32c(0xff); b.u8(OP.I32_AND); b.u8(OP.I64_EXTEND_I32_U); b.i64c32(8); b.u8(OP.I64_SHL);
        b.u8(OP.I64_OR); b.lset(rr);
      } else {
        const rr = R(reg);
        b.lget(rr); b.i64c(-256, -1); b.u8(OP.I64_AND); // ~0xff
        b.lget(L_TMP1); b.i32c(0xff); b.u8(OP.I32_AND); b.u8(OP.I64_EXTEND_I32_U);
        b.u8(OP.I64_OR); b.lset(rr);
      }
    };
    const emitSetR16FromTmp1 = (reg) => {
      const rr = R(reg);
      b.lget(rr); b.i64c(-65536, -1); b.u8(OP.I64_AND);
      b.lget(L_TMP1); b.i32c(0xffff); b.u8(OP.I32_AND); b.u8(OP.I64_EXTEND_I32_U);
      b.u8(OP.I64_OR); b.lset(rr);
    };

    const emitSyncCf = () => {
      b.lget(L_RFLAGS); b.lget(L_LFOP); b.lget(L_LFCIN); b.lget(L_LFA); b.lget(L_LFB); b.lget(L_LFRES);
      b.u8(OP.CALL); b.uleb(FN_SYNC_CF); b.lset(L_RFLAGS);
    };
    const emitMatFlags = () => {
      b.lget(L_LFOP);
      b.if_();
        b.lget(L_RFLAGS); b.lget(L_LFOP); b.lget(L_LFCIN); b.lget(L_LFA); b.lget(L_LFB); b.lget(L_LFRES);
        b.u8(OP.CALL); b.uleb(FN_MAT_FLAGS); b.lset(L_RFLAGS);
        b.i32c(LF_NONE); b.lset(L_LFOP);
      b.end();
    };

    // Compile-time EA specialization directly from static packed/disp/nextRip
    const emitEaConst = (packed, disp, opRipLo, nextRipLo, curRipHi) => {
      const mode = (packed >>> 20) & 7;
      const seg = (packed >>> 18) & 3;
      const baseReg = (packed >>> 8) & 15;
      const idxReg = (packed >>> 12) & 15;
      const scale = (packed >>> 16) & 3;

      if (mode === EA_BASE_DISP) {
        b.lget(R(baseReg));
        if (disp !== 0) { b.i64c32(disp); b.u8(OP.I64_ADD); }
      } else if (mode === EA_BASE_IDX_DISP) {
        b.lget(R(baseReg));
        b.lget(R(idxReg));
        if (scale > 0) { b.i64c32(scale); b.u8(OP.I64_SHL); }
        b.u8(OP.I64_ADD);
        if (disp !== 0) { b.i64c32(disp); b.u8(OP.I64_ADD); }
      } else if (mode === EA_RIP_REL) {
        const sLo = (nextRipLo + disp) | 0;
        const sHi = (curRipHi + ((nextRipLo >>> 0) < (opRipLo >>> 0) ? 1 : 0) + (disp < 0 ? -1 : 0) + ((sLo >>> 0) < (nextRipLo >>> 0) ? 1 : 0)) | 0;
        b.i64c(sLo, sHi);
      } else if (mode === EA_IDX_DISP) {
        b.lget(R(idxReg));
        if (scale > 0) { b.i64c32(scale); b.u8(OP.I64_SHL); }
        if (disp !== 0) { b.i64c32(disp); b.u8(OP.I64_ADD); }
      } else {
        // EA_DISP_ONLY
        b.i64c32(disp);
      }

      if (seg === SEG_FS) { b.lget(L_FSBASE); b.u8(OP.I64_ADD); }
      else if (seg === SEG_GS) { b.lget(L_GSBASE); b.u8(OP.I64_ADD); }
      b.lset(L_EA);
    };

    const emitBailAt = (instrOff, opRipLo, opRipHi, reason, slot, dExit) => {
      if (instrOff > 0) {
        b.lget(L_EXEC); b.i32c(instrOff); b.u8(OP.I32_ADD); b.lset(L_EXEC);
      }
      b.i64c(opRipLo, opRipHi); b.lset(L_EXITRIP);
      b.i32c(reason); b.lset(L_EXITRSN);
      b.i32c(slot); b.lset(L_EXITSLOT);
      b.br(dExit);
    };

    const emitTlbOrBail = (addrLocal, maxOff, isWrite, instrOff, opRipLo, opRipHi, slot, dExit) => {
      // Single-check interleaved fast-RAM TLB (1 cache line for tag64+phys, zero tlbFlags load!) + 64-byte codeLines SMC guard
      b.lget(addrLocal); b.u8(OP.I32_WRAP_I64); b.ltee(L_TMP3); b.i32c(0xfff); b.u8(OP.I32_AND); b.lset(L_TMP1);
      if (maxOff < 4095) {
        b.lget(L_TMP1); b.i32c(maxOff); b.u8(OP.I32_GT_U);
        b.if_(); emitBailAt(instrOff, opRipLo, opRipHi, EXIT_SLOW_OP, slot, dExit + 1); b.end();
      }
      // slotOff = (((i32(vAddr >> 32) * 31) ^ (addrLo >>> 12)) & 4095) << 4
      b.lget(addrLocal); b.i64c32(32); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64);
      b.i32c(31); b.u8(OP.I32_MUL);
      b.lget(L_TMP3); b.i32c(12); b.u8(OP.I32_SHR_U);
      b.u8(OP.I32_XOR); b.i32c(4095); b.u8(OP.I32_AND); b.i32c(4); b.u8(OP.I32_SHL); b.ltee(L_TMP2);
      // tlbFast.tag64 == (vAddr & ~4095) iff present AND TLB_FAST_RAM
      b.memOp(OP.I64_LOAD, 3, L.offTlbFast);
      b.lget(addrLocal); b.i64c(-4096, -1); b.u8(OP.I64_AND); b.u8(OP.I64_NE);
      b.if_(); emitBailAt(instrOff, opRipLo, opRipHi, EXIT_SLOW_OP, slot, dExit + 1); b.end();
      // phys = tlbFast.phys | off (same cache line as tag64!)
      b.lget(L_TMP2); b.memOp(OP.I32_LOAD, 2, L.offTlbFast + 8);
      b.lget(L_TMP1); b.u8(OP.I32_OR); b.lset(L_PHYS);
      if (isWrite) {
        // 64-byte cache-line SMC guard (eliminates false SMC exits on same-page data writes!)
        b.lget(L_PHYS); b.i32c(9); b.u8(OP.I32_SHR_U); b.memOp(OP.I32_LOAD16_U, 0, L.offCodeLines);
        b.lget(L_PHYS); b.i32c(6); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND);
        b.u8(OP.I32_SHR_U); b.i32c(3); b.u8(OP.I32_AND);
        b.if_(); emitBailAt(instrOff, opRipLo, opRipHi, EXIT_SLOW_OP, slot, dExit + 1); b.end();
      }
    };

    // Emit direct native 64-bit comparison for fused CMP64_RR_JCC / CMP64_RI_JCC (no helper call!)
    const emitFusedSub64Cond = (cc) => {
      switch (cc) {
        case 2:  b.lget(L_LFA); b.lget(L_LFB); b.u8(OP.I64_LT_U); return;
        case 3:  b.lget(L_LFA); b.lget(L_LFB); b.u8(OP.I64_GE_U); return;
        case 4:  b.lget(L_LFRES); b.u8(OP.I64_EQZ); return;
        case 5:  b.lget(L_LFRES); b.i64c32(0); b.u8(OP.I64_NE); return;
        case 6:  b.lget(L_LFA); b.lget(L_LFB); b.u8(OP.I64_LE_U); return;
        case 7:  b.lget(L_LFA); b.lget(L_LFB); b.u8(OP.I64_GT_U); return;
        case 8:  b.lget(L_LFRES); b.i64c32(0); b.u8(OP.I64_LT_S); return;
        case 9:  b.lget(L_LFRES); b.i64c32(0); b.u8(OP.I64_GE_S); return;
        case 12: b.lget(L_LFA); b.lget(L_LFB); b.u8(OP.I64_LT_S); return;
        case 13: b.lget(L_LFA); b.lget(L_LFB); b.u8(OP.I64_GE_S); return;
        case 14: b.lget(L_LFA); b.lget(L_LFB); b.u8(OP.I64_LE_S); return;
        case 15: b.lget(L_LFA); b.lget(L_LFB); b.u8(OP.I64_GT_S); return;
        default:
          b.i32c(cc); b.lget(L_RFLAGS); b.lget(L_LFOP); b.lget(L_LFCIN); b.lget(L_LFA); b.lget(L_LFB); b.lget(L_LFRES);
          b.u8(OP.CALL); b.uleb(FN_EVAL_COND); return;
      }
    };

    const emitRflagsCond = (cc) => {
      switch (cc) {
        case 0:  b.lget(L_RFLAGS); b.i32c(FLAG_OF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE); return;
        case 1:  b.lget(L_RFLAGS); b.i32c(FLAG_OF); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ); return;
        case 2:  b.lget(L_RFLAGS); b.i32c(FLAG_CF); b.u8(OP.I32_AND); return;
        case 3:  b.lget(L_RFLAGS); b.i32c(FLAG_CF); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ); return;
        case 4:  b.lget(L_RFLAGS); b.i32c(FLAG_ZF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE); return;
        case 5:  b.lget(L_RFLAGS); b.i32c(FLAG_ZF); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ); return;
        case 6:  b.lget(L_RFLAGS); b.i32c(FLAG_CF | FLAG_ZF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE); return;
        case 7:  b.lget(L_RFLAGS); b.i32c(FLAG_CF | FLAG_ZF); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ); return;
        case 8:  b.lget(L_RFLAGS); b.i32c(FLAG_SF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE); return;
        case 9:  b.lget(L_RFLAGS); b.i32c(FLAG_SF); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ); return;
        case 10: b.lget(L_RFLAGS); b.i32c(FLAG_PF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE); return;
        case 11: b.lget(L_RFLAGS); b.i32c(FLAG_PF); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ); return;
        case 12:
          b.lget(L_RFLAGS); b.i32c(7); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
          b.lget(L_RFLAGS); b.i32c(11); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
          b.u8(OP.I32_NE); return;
        case 13:
          b.lget(L_RFLAGS); b.i32c(7); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
          b.lget(L_RFLAGS); b.i32c(11); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
          b.u8(OP.I32_EQ); return;
        case 14:
          b.lget(L_RFLAGS); b.i32c(FLAG_ZF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE);
          b.lget(L_RFLAGS); b.i32c(7); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
          b.lget(L_RFLAGS); b.i32c(11); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
          b.u8(OP.I32_NE); b.u8(OP.I32_OR); return;
        default:
          b.lget(L_RFLAGS); b.i32c(FLAG_ZF); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ);
          b.lget(L_RFLAGS); b.i32c(7); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
          b.lget(L_RFLAGS); b.i32c(11); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
          b.u8(OP.I32_EQ); b.u8(OP.I32_AND); return;
      }
    };

    const emitFusedLogic64Cond = (cc) => {
      switch (cc) {
        case 4:  b.lget(L_LFRES); b.u8(OP.I64_EQZ); return;
        case 5:  b.lget(L_LFRES); b.i64c32(0); b.u8(OP.I64_NE); return;
        case 8:
        case 12: b.lget(L_LFRES); b.i64c32(0); b.u8(OP.I64_LT_S); return;
        case 9:
        case 13: b.lget(L_LFRES); b.i64c32(0); b.u8(OP.I64_GE_S); return;
        case 14: b.lget(L_LFRES); b.i64c32(0); b.u8(OP.I64_LE_S); return;
        case 15: b.lget(L_LFRES); b.i64c32(0); b.u8(OP.I64_GT_S); return;
        default:
          b.i32c(cc); b.lget(L_RFLAGS); b.lget(L_LFOP); b.lget(L_LFCIN); b.lget(L_LFA); b.lget(L_LFB); b.lget(L_LFRES);
          b.u8(OP.CALL); b.uleb(FN_EVAL_COND); return;
      }
    };

    const emitSmartCond = (cc, flagKind) => {
      if (flagKind === 'none') { emitRflagsCond(cc); return; }
      if (flagKind === 'sub64') { emitFusedSub64Cond(cc); return; }
      if (flagKind === 'logic64') { emitFusedLogic64Cond(cc); return; }
      if (flagKind === 'logic8' && (cc === 4 || cc === 5)) {
        b.lget(L_LFRES); b.i64c32(0xff); b.u8(OP.I64_AND);
        if (cc === 4) b.u8(OP.I64_EQZ); else { b.i64c32(0); b.u8(OP.I64_NE); }
        return;
      }
      if (flagKind === 'logic32' && (cc === 4 || cc === 5 || cc === 8 || cc === 9 || cc >= 12)) {
        b.lget(L_LFRES); b.u8(OP.I32_WRAP_I64);
        if (cc === 4) b.u8(OP.I32_EQZ);
        else if (cc === 5) { b.i32c(0); b.u8(OP.I32_NE); }
        else if (cc === 8 || cc === 12) { b.i32c(0); b.u8(OP.I32_LT_S); }
        else if (cc === 9 || cc === 13) { b.i32c(0); b.u8(OP.I32_GE_S); }
        else if (cc === 14) { b.i32c(0); b.u8(OP.I32_LE_S); }
        else { b.i32c(0); b.u8(OP.I32_GT_S); }
        return;
      }
      // Runtime fast path when flagKind is unknown (e.g. start of block after CMP or BT): avoid cross-module call!
      b.lget(L_LFOP); b.u8(OP.I32_EQZ);
      b.if_(VAL_I32);
        emitRflagsCond(cc);
      b.else_();
        b.lget(L_LFOP); b.i32c(LF_SUB64); b.u8(OP.I32_EQ);
        b.lget(L_LFCIN); b.u8(OP.I32_EQZ); b.u8(OP.I32_AND);
        b.if_(VAL_I32);
          emitFusedSub64Cond(cc);
        b.else_();
          b.i32c(cc); b.lget(L_RFLAGS); b.lget(L_LFOP); b.lget(L_LFCIN); b.lget(L_LFA); b.lget(L_LFB); b.lget(L_LFRES);
          b.u8(OP.CALL); b.uleb(FN_EVAL_COND);
        b.end();
      b.end();
    };

    const emitAlu64Op = (sub, emitA, emitB, setDst, skipFlags = false) => {
      emitA(); b.lset(L_V1);
      emitB(); b.lset(L_V2);
      if (skipFlags && sub !== 2 && sub !== 3 && sub !== 7) {
        b.lget(L_V1); b.lget(L_V2);
        if (sub === 0) b.u8(OP.I64_ADD);
        else if (sub === 1) b.u8(OP.I64_OR);
        else if (sub === 4) b.u8(OP.I64_AND);
        else if (sub === 5) b.u8(OP.I64_SUB);
        else b.u8(OP.I64_XOR);
        b.lset(L_RES64);
        setDst();
        return;
      }
      b.lget(L_V1); b.lset(L_LFA);
      b.lget(L_V2); b.lset(L_LFB);
      switch (sub) {
        case 0:
          b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_ADD); b.ltee(L_RES64); b.lset(L_LFRES);
          b.i32c(LF_ADD64); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN); break;
        case 1:
          b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_OR); b.ltee(L_RES64); b.lset(L_LFRES);
          b.i32c(LF_LOGIC64); b.lset(L_LFOP); break;
        case 2:
          emitSyncCf();
          b.lget(L_RFLAGS); b.i32c(1); b.u8(OP.I32_AND); b.ltee(L_LFCIN);
          b.u8(OP.I64_EXTEND_I32_U); b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_ADD); b.u8(OP.I64_ADD);
          b.ltee(L_RES64); b.lset(L_LFRES); b.i32c(LF_ADD64); b.lset(L_LFOP); break;
        case 3:
          emitSyncCf();
          b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_SUB);
          b.lget(L_RFLAGS); b.i32c(1); b.u8(OP.I32_AND); b.ltee(L_LFCIN);
          b.u8(OP.I64_EXTEND_I32_U); b.u8(OP.I64_SUB);
          b.ltee(L_RES64); b.lset(L_LFRES); b.i32c(LF_SUB64); b.lset(L_LFOP); break;
        case 4:
          b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_AND); b.ltee(L_RES64); b.lset(L_LFRES);
          b.i32c(LF_LOGIC64); b.lset(L_LFOP); break;
        case 5:
        case 7:
          b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_SUB); b.ltee(L_RES64); b.lset(L_LFRES);
          b.i32c(LF_SUB64); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN); break;
        case 6:
          b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_XOR); b.ltee(L_RES64); b.lset(L_LFRES);
          b.i32c(LF_LOGIC64); b.lset(L_LFOP); break;
      }
      if (sub !== 7) setDst();
    };

    const emitAlu32Op = (sub, emitA32, emitB32, setDst32, skipFlags = false) => {
      emitA32(); b.lset(L_TMP1);
      emitB32(); b.lset(L_TMP2);
      if (skipFlags && sub !== 2 && sub !== 3 && sub !== 7) {
        b.lget(L_TMP1); b.lget(L_TMP2);
        if (sub === 0) b.u8(OP.I32_ADD);
        else if (sub === 1) b.u8(OP.I32_OR);
        else if (sub === 4) b.u8(OP.I32_AND);
        else if (sub === 5) b.u8(OP.I32_SUB);
        else b.u8(OP.I32_XOR);
        b.lset(L_TMP3);
        setDst32();
        return;
      }
      b.lget(L_TMP1); b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFA);
      b.lget(L_TMP2); b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFB);
      switch (sub) {
        case 0:
          b.lget(L_TMP1); b.lget(L_TMP2); b.u8(OP.I32_ADD); b.ltee(L_TMP3);
          b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
          b.i32c(LF_ADD32); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN); break;
        case 1:
          b.lget(L_TMP1); b.lget(L_TMP2); b.u8(OP.I32_OR); b.ltee(L_TMP3);
          b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
          b.i32c(LF_LOGIC32); b.lset(L_LFOP); break;
        case 2:
          emitSyncCf();
          b.lget(L_RFLAGS); b.i32c(1); b.u8(OP.I32_AND); b.ltee(L_LFCIN);
          b.lget(L_TMP1); b.lget(L_TMP2); b.u8(OP.I32_ADD); b.u8(OP.I32_ADD); b.ltee(L_TMP3);
          b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES); b.i32c(LF_ADD32); b.lset(L_LFOP); break;
        case 3:
          emitSyncCf();
          b.lget(L_TMP1); b.lget(L_TMP2); b.u8(OP.I32_SUB);
          b.lget(L_RFLAGS); b.i32c(1); b.u8(OP.I32_AND); b.ltee(L_LFCIN);
          b.u8(OP.I32_SUB); b.ltee(L_TMP3);
          b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES); b.i32c(LF_SUB32); b.lset(L_LFOP); break;
        case 4:
          b.lget(L_TMP1); b.lget(L_TMP2); b.u8(OP.I32_AND); b.ltee(L_TMP3);
          b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
          b.i32c(LF_LOGIC32); b.lset(L_LFOP); break;
        case 5:
        case 7:
          b.lget(L_TMP1); b.lget(L_TMP2); b.u8(OP.I32_SUB); b.ltee(L_TMP3);
          b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
          b.i32c(LF_SUB32); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN); break;
        case 6:
          b.lget(L_TMP1); b.lget(L_TMP2); b.u8(OP.I32_XOR); b.ltee(L_TMP3);
          b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
          b.i32c(LF_LOGIC32); b.lset(L_LFOP); break;
      }
      if (sub !== 7) setDst32();
    };

    // Emit jump to static target (tLo, tHi) after adding blockInstrCount to L_EXEC
    const emitStaticBranch = (tLo, tHi, blockInstrs, slot, dExit, dLoop) => {
      b.lget(L_EXEC); b.i32c(blockInstrs); b.u8(OP.I32_ADD); b.lset(L_EXEC);
      const tIdx = ripToBlockIdx.get(ripKey(tLo, tHi));
      if (tIdx !== undefined) {
        b.i32c(tIdx); b.lset(L_PC);
        b.br(dLoop);
      } else {
        b.i64c(tLo, tHi); b.lset(L_EXITRIP);
        b.i32c(EXIT_RIP); b.lset(L_EXITRSN);
        b.i32c(slot); b.lset(L_EXITSLOT);
        b.br(dExit);
      }
    };

    // Emit x87 helpers inline
    const emitX87LoadSt = (stIdx, dstF64) => {
      b.lget(L_X87FSW); b.i32c(11); b.u8(OP.I32_SHR_U);
      if (stIdx !== 0) { b.i32c(stIdx); b.u8(OP.I32_ADD); }
      b.i32c(7); b.u8(OP.I32_AND);
      b.i32c(3); b.u8(OP.I32_SHL);
      b.memOp(OP.F64_LOAD, 3, L.offX87Regs);
      b.lset(dstF64);
    };
    const emitX87SetSt = (stIdx, valF64) => {
      // Write f64 value directly; exact 2-bit FTW tag (0/1/2) is recomputed on region exit (zero per-op tag branches!)
      b.lget(L_X87FSW); b.i32c(11); b.u8(OP.I32_SHR_U);
      if (stIdx !== 0) { b.i32c(stIdx); b.u8(OP.I32_ADD); }
      b.i32c(7); b.u8(OP.I32_AND);
      b.i32c(3); b.u8(OP.I32_SHL);
      b.lget(valF64);
      b.memOp(OP.F64_STORE, 3, L.offX87Regs);
    };
    const emitX87Pop = (dstF64) => {
      b.lget(L_X87FSW); b.i32c(11); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.ltee(L_TMP1); // old top
      if (dstF64 !== null) {
        b.i32c(3); b.u8(OP.I32_SHL); b.memOp(OP.F64_LOAD, 3, L.offX87Regs); b.lset(dstF64);
      } else {
        b.u8(OP.DROP);
      }
      // ftw |= 3 << (oldTop << 1)
      b.lget(L_X87FTW); b.i32c(3); b.lget(L_TMP1); b.i32c(1); b.u8(OP.I32_SHL); b.u8(OP.I32_SHL); b.u8(OP.I32_OR); b.lset(L_X87FTW);
      // top = (oldTop + 1) & 7
      b.lget(L_X87FSW); b.i32c(~0x3800); b.u8(OP.I32_AND);
      b.lget(L_TMP1); b.i32c(1); b.u8(OP.I32_ADD); b.i32c(7); b.u8(OP.I32_AND); b.i32c(11); b.u8(OP.I32_SHL);
      b.u8(OP.I32_OR); b.lset(L_X87FSW);
    };
    const emitX87PushOrBail = (valF64, instrOff, opRipLo, opRipHi, slot, dExit) => {
      // newTop = (top - 1) & 7; bail if slot is non-empty (rare stack overflow -> JS handles exact FSW flags)
      b.lget(L_X87FSW); b.i32c(11); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_SUB); b.i32c(7); b.u8(OP.I32_AND); b.ltee(L_TMP1);
      b.i32c(1); b.u8(OP.I32_SHL); b.lset(L_TMP3); // shift
      b.lget(L_X87FTW); b.lget(L_TMP3); b.u8(OP.I32_SHR_U); b.i32c(3); b.u8(OP.I32_AND); b.i32c(3); b.u8(OP.I32_NE);
      b.if_();
        emitBailAt(instrOff, opRipLo, opRipHi, EXIT_SLOW_OP, slot, dExit + 1);
      b.end();
      // Update top in FSW
      b.lget(L_X87FSW); b.i32c(~0x3800); b.u8(OP.I32_AND);
      b.lget(L_TMP1); b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR); b.lset(L_X87FSW);
      // Store value and mark slot non-empty (0); exact 2-bit tag (0/1/2) recomputed once on exit!
      b.lget(L_TMP1); b.i32c(3); b.u8(OP.I32_SHL); b.lget(valF64); b.memOp(OP.F64_STORE, 3, L.offX87Regs);
      b.lget(L_X87FTW); b.i32c(3); b.lget(L_TMP3); b.u8(OP.I32_SHL); b.i32c(-1); b.u8(OP.I32_XOR); b.u8(OP.I32_AND); b.lset(L_X87FTW);
    };

    // Emit entry prologue
    emitLoadGprs();
    b.lget(P_ENTRY); b.lset(L_PC);
    b.i32c(0); b.lset(L_EXEC);
    b.i32c(EXIT_BUDGET); b.lset(L_EXITRSN);
    b.i32c(-1); b.lset(L_EXITSLOT);

    const N = blocks.length;
    const pcTargets = [];
    for (let i = 0; i < N; i++) pcTargets.push(i);

    // Main region dispatch loop:
    //   block blkExit
    //     loop mainLoop
    //       block b_{N-1} ... block b_0
    //         local.get L_PC; br_table [0..N-1] 0
    //       end (block 0) ... end (block N-1)
    //     end (mainLoop)
    //   end (blkExit)
    b.block(); // blkExit
      b.loop(); // mainLoop
        for (let i = 0; i < N; i++) b.block();
        b.lget(L_PC);
        b.brTable(pcTargets, 0);

        for (let bi = 0; bi < N; bi++) {
          b.end();
          const blk = blocks[bi];
          const remBlocks = N - 1 - bi;
          const dLoop = remBlocks;
          const dExit = remBlocks + 1;

          // Compute exact x86 instruction count of this block (fused CMP/TEST+Jcc counts as 2!)
          let blockInstrs = 0;
          const opInstrOff = [];
          for (let base = blk.startBase; base < blk.endBase; base += OP_STRIDE) {
            opInstrOff.push(blockInstrs);
            const k = ops[base];
            blockInstrs += (k === OP_CMP64_RR_JCC || k === OP_CMP64_RI_JCC || k === OP_TEST64_RR_JCC) ? 2 : 1;
          }

          // Sound intrablock backward dead-flag analysis (safe because budget is checked once at block entry!)
          const opCount = blk.count;
          const deadFlags = new Uint8Array(opCount);
          let flagsLive = true;
          for (let oi = opCount - 1; oi >= 0; oi--) {
            const base = blk.startBase + oi * OP_STRIDE;
            const k = ops[base];
            const sub = (ops[base + 1] >>> 24) & 7;
            // Fused CMP/TEST+Jcc overwrites all 6 flags unconditionally before reading them
            if (k === OP_CMP64_RR_JCC || k === OP_CMP64_RI_JCC || k === OP_TEST64_RR_JCC) {
              flagsLive = false;
              continue;
            }
            // Pure non-bailing register ops that overwrite ALL 6 arithmetic flags without reading flags
            if (
              ((k === OP_ALU64_RR || k === OP_ALU64_RI || k === OP_ALU32_RR || k === OP_ALU32_RI) && sub !== 2 && sub !== 3) ||
              k === OP_NEG_R64 || k === OP_TEST64_RR || k === OP_TEST32_RR || k === OP_TEST32_RI ||
              k === OP_TEST8_RR || k === OP_TEST8_RI ||
              ((k === OP_SHIFT64_RI || k === OP_SHIFT32_RI) && sub >= 4 && ops[base + 3] !== 0)
            ) {
              if (!flagsLive) deadFlags[oi] = 1;
              flagsLive = false;
              continue;
            }
            // INC/DEC r64 and IMUL preserve non-targeted flags, so dead only when ALL flags are dead after!
            if (k === OP_INC_R64 || k === OP_DEC_R64 || k === OP_IMUL64_1OP || k === OP_IMUL64_RR || k === OP_IMUL64_RRI) {
              if (!flagsLive) deadFlags[oi] = 1;
              continue;
            }
            // Pure non-bailing register ops that neither read nor write flags keep flagsLive unchanged
            if (
              k === OP_NOP || k === OP_MOV_R64_R64 || k === OP_MOV_R32_R32 || k === OP_MOV_R64_IMM32 ||
              k === OP_MOV_R64_IMM64 || k === OP_MOV_R32_IMM32 || k === OP_MOV_R8_IMM8 || k === OP_MOV_R8_R8 ||
              k === OP_LEA_R64 || k === OP_MOVZX_R64_R8 || k === OP_MOVZX_R64_R16 || k === OP_MOVSXD_R64_R32 ||
              k === OP_MOVSX_R64_R8 || k === OP_MOVSX_R64_R16 || k === OP_NOT_R64 || k === OP_CDQE ||
              k === OP_CQO || k === OP_RDTSC || k === OP_JMP_REL || k === OP_JMP_R64
            ) {
              continue;
            }
            // Any memory op (can bail on TLB/MMIO/SMC), x87 op, or flag reader makes flags live before it
            flagsLive = true;
          }

          // ONCE-per-block budget check! Guarantees we never overrun maxSteps or break PIT boundaries.
          b.lget(L_EXEC); b.i32c(blockInstrs); b.u8(OP.I32_ADD); b.lget(P_MAXSTEPS); b.u8(OP.I32_GT_S);
          b.if_();
            emitBailAt(0, blk.ripLo, blk.ripHi, EXIT_BUDGET, blk.slot, dExit + 1);
          b.end();

          let terminated = false;
          let curFlagKind = 'unknown';
          for (let oi = 0, base = blk.startBase; base < blk.endBase; oi++, base += OP_STRIDE) {
            const k = ops[base];
            const packed = ops[base + 1];
            const disp = ops[base + 2];
            const immLo = ops[base + 3];
            const immHi = ops[base + 4];
            const insLen = ops[base + 5];
            const opRipLo = ops[base + 6];
            const meta = ops[base + 7];
            const curRipHi = blk.ripHi;
            const nextRipLo = (opRipLo + insLen) | 0;
            const dst = packed & 15;
            const src = (packed >>> 4) & 15;
            const sub = (packed >>> 24) & 7;
            const cc = (packed >>> 24) & 15;
            const hasRex = ((packed >>> 23) & 1) !== 0;
            const instrOff = opInstrOff[oi];

            switch (k) {
              case OP_NOP:
                break;

              case OP_MOV_R64_R64:
                if (dst !== src) { b.lget(R(src)); b.lset(R(dst)); }
                break;

              case OP_MOV_R32_R32:
                b.lget(R(src)); b.i64c(-1, 0); b.u8(OP.I64_AND); b.lset(R(dst));
                break;

              case OP_MOV_R64_IMM32:
                b.i64c32(immLo); b.lset(R(dst));
                break;

              case OP_MOV_R64_IMM64:
                b.i64c(immLo, immHi); b.lset(R(dst));
                break;

              case OP_MOV_R32_IMM32:
                b.i64c(immLo, 0); b.lset(R(dst));
                break;

              case OP_MOV_R8_IMM8:
                b.i32c(immLo & 0xff); b.lset(L_TMP1);
                emitSetR8FromTmp1(dst, hasRex);
                break;

              case OP_MOV_R8_R8:
                emitGetR8(src, hasRex); b.lset(L_TMP1);
                emitSetR8FromTmp1(dst, hasRex);
                break;

              case OP_LEA_R64:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                b.lget(L_EA); b.lset(R(dst));
                break;

              case OP_MOV_R64_M64:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4088, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(R(dst));
                break;

              case OP_MOV_M64_R64:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4088, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.lget(R(dst)); b.memOp(OP.I64_STORE, 0, 0);
                break;

              case OP_MOV_R32_M32:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4092, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD32_U, 0, 0); b.lset(R(dst));
                break;

              case OP_MOVSXD_R64_M32:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4092, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD32_S, 0, 0); b.lset(R(dst));
                break;

              case OP_MOV_M32_R32:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4092, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.lget(R(dst)); b.u8(OP.I32_WRAP_I64); b.memOp(OP.I32_STORE, 0, 0);
                break;

              case OP_MOV_R16_M16:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4094, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I32_LOAD16_U, 0, 0); b.lset(L_TMP1);
                emitSetR16FromTmp1(dst);
                break;

              case OP_MOV_M16_R16:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4094, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.lget(R(dst)); b.u8(OP.I32_WRAP_I64); b.memOp(OP.I32_STORE16, 0, 0);
                break;

              case OP_MOV_R8_M8:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4095, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I32_LOAD8_U, 0, 0); b.lset(L_TMP1);
                emitSetR8FromTmp1(dst, hasRex);
                break;

              case OP_MOV_M8_R8:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4095, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); emitGetR8(dst, hasRex); b.memOp(OP.I32_STORE8, 0, 0);
                break;

              case OP_MOV_M64_IMM32:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4088, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.i64c32(immLo); b.memOp(OP.I64_STORE, 0, 0);
                break;

              case OP_MOV_M32_IMM32:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4092, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.i32c(immLo); b.memOp(OP.I32_STORE, 0, 0);
                break;

              case OP_MOV_M8_IMM8:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4095, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.i32c(immLo & 0xff); b.memOp(OP.I32_STORE8, 0, 0);
                break;

              case OP_MOVZX_R64_M8:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4095, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD8_U, 0, 0); b.lset(R(dst));
                break;

              case OP_MOVZX_R64_M16:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4094, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD16_U, 0, 0); b.lset(R(dst));
                break;

              case OP_MOVZX_R64_R8:
                emitGetR8(src, hasRex); b.u8(OP.I64_EXTEND_I32_U); b.lset(R(dst));
                break;

              case OP_MOVZX_R64_R16:
                b.lget(R(src)); b.i64c(0xffff, 0); b.u8(OP.I64_AND); b.lset(R(dst));
                break;

              case OP_MOVSXD_R64_R32:
                b.lget(R(src)); b.u8(OP.I32_WRAP_I64); b.u8(OP.I64_EXTEND_I32_S); b.lset(R(dst));
                break;

              case OP_MOVSX_R64_M8:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4095, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD8_S, 0, 0); b.lset(R(dst));
                break;

              case OP_MOVSX_R64_M16:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4094, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD16_S, 0, 0); b.lset(R(dst));
                break;

              case OP_MOVSX_R64_R8:
                emitGetR8(src, hasRex); b.i32c(24); b.u8(OP.I32_SHL); b.i32c(24); b.u8(OP.I32_SHR_S);
                b.u8(OP.I64_EXTEND_I32_S); b.lset(R(dst));
                break;

              case OP_MOVSX_R64_R16:
                b.lget(R(src)); b.u8(OP.I32_WRAP_I64); b.i32c(16); b.u8(OP.I32_SHL); b.i32c(16); b.u8(OP.I32_SHR_S);
                b.u8(OP.I64_EXTEND_I32_S); b.lset(R(dst));
                break;

              case OP_NOT_R64:
                b.lget(R(dst)); b.i64c(-1, -1); b.u8(OP.I64_XOR); b.lset(R(dst));
                break;

              case OP_NEG_R64:
                if (deadFlags[oi]) {
                  b.i64c32(0); b.lget(R(dst)); b.u8(OP.I64_SUB); b.lset(R(dst));
                } else {
                  b.i64c32(0); b.lset(L_LFA);
                  b.lget(R(dst)); b.lset(L_LFB);
                  b.i64c32(0); b.lget(L_LFB); b.u8(OP.I64_SUB); b.ltee(L_LFRES); b.lset(R(dst));
                  b.i32c(LF_SUB64); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN);
                }
                break;

              case OP_CDQE:
                b.lget(R(0)); b.u8(OP.I32_WRAP_I64); b.u8(OP.I64_EXTEND_I32_S); b.lset(R(0));
                break;

              case OP_CQO:
                b.lget(R(0)); b.i64c32(63); b.u8(OP.I64_SHR_S); b.lset(R(2));
                break;

              case OP_INC_R64:
                if (deadFlags[oi] || (packed & 0x10000000) !== 0) {
                  b.lget(R(dst)); b.i64c32(1); b.u8(OP.I64_ADD); b.lset(R(dst));
                } else {
                  emitSyncCf();
                  b.lget(R(dst)); b.ltee(L_LFA);
                  b.i64c32(1); b.u8(OP.I64_ADD); b.ltee(L_LFRES); b.lset(R(dst));
                  b.i32c(LF_INC64); b.lset(L_LFOP);
                }
                break;

              case OP_DEC_R64:
                if (deadFlags[oi] || (packed & 0x10000000) !== 0) {
                  b.lget(R(dst)); b.i64c32(1); b.u8(OP.I64_SUB); b.lset(R(dst));
                } else {
                  emitSyncCf();
                  b.lget(R(dst)); b.ltee(L_LFA);
                  b.i64c32(1); b.u8(OP.I64_SUB); b.ltee(L_LFRES); b.lset(R(dst));
                  b.i32c(LF_DEC64); b.lset(L_LFOP);
                }
                break;

              case OP_INC_M64:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4088, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                emitSyncCf();
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.ltee(L_LFA);
                b.i64c32(1); b.u8(OP.I64_ADD); b.lset(L_LFRES);
                b.lget(L_PHYS); b.lget(L_LFRES); b.memOp(OP.I64_STORE, 0, 0);
                b.i32c(LF_INC64); b.lset(L_LFOP);
                break;

              case OP_DEC_M64:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4088, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                emitSyncCf();
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.ltee(L_LFA);
                b.i64c32(1); b.u8(OP.I64_SUB); b.lset(L_LFRES);
                b.lget(L_PHYS); b.lget(L_LFRES); b.memOp(OP.I64_STORE, 0, 0);
                b.i32c(LF_DEC64); b.lset(L_LFOP);
                break;

              case OP_ALU64_RR:
                emitAlu64Op(sub, () => b.lget(R(dst)), () => b.lget(R(src)), () => { b.lget(L_RES64); b.lset(R(dst)); }, deadFlags[oi] !== 0);
                break;

              case OP_ALU64_RI:
                emitAlu64Op(sub, () => b.lget(R(dst)), () => b.i64c32(immLo), () => { b.lget(L_RES64); b.lset(R(dst)); }, deadFlags[oi] !== 0);
                break;

              case OP_ALU64_RM:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4088, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                emitAlu64Op(
                  sub,
                  () => b.lget(R(dst)),
                  () => { b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); },
                  () => { b.lget(L_RES64); b.lset(R(dst)); },
                );
                break;

              case OP_ALU64_MR:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4088, sub === 7 ? 0 : 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                emitAlu64Op(
                  sub,
                  () => { b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); },
                  () => b.lget(R(dst)),
                  () => { b.lget(L_PHYS); b.lget(L_RES64); b.memOp(OP.I64_STORE, 0, 0); },
                );
                break;

              case OP_ALU64_MI:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4088, sub === 7 ? 0 : 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                emitAlu64Op(
                  sub,
                  () => { b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); },
                  () => b.i64c32(immLo),
                  () => { b.lget(L_PHYS); b.lget(L_RES64); b.memOp(OP.I64_STORE, 0, 0); },
                );
                break;

              case OP_ALU32_RR:
                emitAlu32Op(
                  sub,
                  () => { b.lget(R(dst)); b.u8(OP.I32_WRAP_I64); },
                  () => { b.lget(R(src)); b.u8(OP.I32_WRAP_I64); },
                  () => { b.lget(L_TMP3); b.u8(OP.I64_EXTEND_I32_U); b.lset(R(dst)); },
                  deadFlags[oi] !== 0,
                );
                break;

              case OP_ALU32_RI:
                emitAlu32Op(
                  sub,
                  () => { b.lget(R(dst)); b.u8(OP.I32_WRAP_I64); },
                  () => b.i32c(immLo),
                  () => { b.lget(L_TMP3); b.u8(OP.I64_EXTEND_I32_U); b.lset(R(dst)); },
                  deadFlags[oi] !== 0,
                );
                break;

              case OP_ALU32_MI:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4092, sub === 7 ? 0 : 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                emitAlu32Op(
                  sub,
                  () => { b.lget(L_PHYS); b.memOp(OP.I32_LOAD, 0, 0); },
                  () => b.i32c(immLo),
                  () => { b.lget(L_PHYS); b.lget(L_TMP3); b.memOp(OP.I32_STORE, 0, 0); },
                );
                break;

              case OP_TEST64_RR:
                b.lget(R(dst)); b.lget(R(src)); b.u8(OP.I64_AND); b.lset(L_LFRES);
                b.i32c(LF_LOGIC64); b.lset(L_LFOP);
                break;

              case OP_TEST32_RR:
                b.lget(R(dst)); b.u8(OP.I32_WRAP_I64); b.lget(R(src)); b.u8(OP.I32_WRAP_I64); b.u8(OP.I32_AND);
                b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
                b.i32c(LF_LOGIC32); b.lset(L_LFOP);
                break;

              case OP_TEST32_RI:
                if ((packed >>> 24) & 1) {
                  b.lget(R(0)); b.i64c32(immLo); b.u8(OP.I64_AND); b.lset(L_LFRES);
                  b.i32c(LF_LOGIC64); b.lset(L_LFOP);
                } else {
                  b.lget(R(0)); b.u8(OP.I32_WRAP_I64); b.i32c(immLo); b.u8(OP.I32_AND);
                  b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
                  b.i32c(LF_LOGIC32); b.lset(L_LFOP);
                }
                break;

              case OP_TEST8_RR:
                emitGetR8(dst, hasRex); emitGetR8(src, hasRex); b.u8(OP.I32_AND);
                b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
                b.i32c(LF_LOGIC8); b.lset(L_LFOP);
                break;

              case OP_TEST8_RI:
                emitGetR8(dst, hasRex); b.i32c(immLo & 0xff); b.u8(OP.I32_AND);
                b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
                b.i32c(LF_LOGIC8); b.lset(L_LFOP);
                break;

              case OP_TEST8_MI:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4095, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I32_LOAD8_U, 0, 0); b.i32c(immLo & 0xff); b.u8(OP.I32_AND);
                b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
                b.i32c(LF_LOGIC8); b.lset(L_LFOP);
                break;

              case OP_SHIFT64_RI: {
                const cnt = immLo & 63;
                if (cnt !== 0) {
                  if (deadFlags[oi] && sub >= 4) {
                    b.lget(R(dst)); b.i64c32(cnt);
                    b.u8(sub === 4 ? OP.I64_SHL : (sub === 5 ? OP.I64_SHR_U : OP.I64_SHR_S));
                    b.lset(R(dst));
                    break;
                  }
                  emitMatFlags();
                  b.lget(R(dst)); b.lset(L_V1);
                  if (sub === 4) { // SHL
                    b.lget(L_V1); b.i64c32(64 - cnt); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TMP1); // cf
                    b.lget(L_V1); b.i64c32(cnt); b.u8(OP.I64_SHL); b.ltee(L_RES64); b.lset(R(dst));
                    b.lget(L_RFLAGS); b.i32c(~ARITH_FLAGS_MASK); b.u8(OP.I32_AND); b.lget(L_TMP1); b.u8(OP.I32_OR);
                    if (cnt === 1) {
                      b.lget(L_RES64); b.i64c32(63); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64);
                      b.lget(L_TMP1); b.u8(OP.I32_XOR); b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR);
                    }
                    b.lset(L_RFLAGS);
                  } else if (sub === 5 || sub === 7) { // SHR / SAR
                    b.lget(L_V1); b.i64c32(cnt - 1); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TMP1); // cf
                    b.lget(L_V1); b.i64c32(cnt); b.u8(sub === 5 ? OP.I64_SHR_U : OP.I64_SHR_S); b.ltee(L_RES64); b.lset(R(dst));
                    b.lget(L_RFLAGS); b.i32c(~ARITH_FLAGS_MASK); b.u8(OP.I32_AND); b.lget(L_TMP1); b.u8(OP.I32_OR);
                    if (sub === 5 && cnt === 1) {
                      b.lget(L_V1); b.i64c32(63); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64);
                      b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR);
                    }
                    b.lset(L_RFLAGS);
                  } else if (sub === 0) { // ROL
                    b.lget(L_V1); b.i64c32(cnt); b.u8(OP.I64_ROTL); b.ltee(L_RES64); b.lset(R(dst));
                    b.lget(L_RES64); b.u8(OP.I32_WRAP_I64); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TMP1);
                    b.lget(L_RFLAGS); b.i32c(cnt === 1 ? ~(FLAG_CF | FLAG_OF) : ~FLAG_CF); b.u8(OP.I32_AND);
                    b.lget(L_TMP1); b.u8(OP.I32_OR);
                    if (cnt === 1) {
                      b.lget(L_RES64); b.i64c32(63); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64);
                      b.lget(L_TMP1); b.u8(OP.I32_XOR); b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR);
                    }
                    b.lset(L_RFLAGS);
                  } else { // ROR (1)
                    b.lget(L_V1); b.i64c32(cnt); b.u8(OP.I64_ROTR); b.ltee(L_RES64); b.lset(R(dst));
                    b.lget(L_RES64); b.i64c32(63); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64); b.lset(L_TMP1);
                    b.lget(L_RFLAGS); b.i32c(cnt === 1 ? ~(FLAG_CF | FLAG_OF) : ~FLAG_CF); b.u8(OP.I32_AND);
                    b.lget(L_TMP1); b.u8(OP.I32_OR);
                    if (cnt === 1) {
                      b.lget(L_TMP1);
                      b.lget(L_RES64); b.i64c32(62); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64); b.i32c(1); b.u8(OP.I32_AND);
                      b.u8(OP.I32_XOR); b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR);
                    }
                    b.lset(L_RFLAGS);
                  }
                  if (sub >= 4) {
                    b.lget(L_RES64); b.u8(OP.I64_EQZ);
                    b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_ZF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
                    b.lget(L_RES64); b.i64c32(0); b.u8(OP.I64_LT_S);
                    b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_SF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
                    b.lget(L_RES64); b.u8(OP.I32_WRAP_I64); b.i32c(0xff); b.u8(OP.I32_AND);
                    b.u8(OP.I32_POPCNT); b.i32c(1); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ);
                    b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_PF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
                  }
                }
                break;
              }

              case OP_SHIFT32_RI: {
                const cnt = immLo & 31;
                if (cnt !== 0) {
                  if (deadFlags[oi] && sub >= 4) {
                    b.lget(R(dst)); b.u8(OP.I32_WRAP_I64); b.i32c(cnt);
                    b.u8(sub === 4 ? OP.I32_SHL : (sub === 5 ? OP.I32_SHR_U : OP.I32_SHR_S));
                    b.u8(OP.I64_EXTEND_I32_U); b.lset(R(dst));
                    break;
                  }
                  emitMatFlags();
                  b.lget(R(dst)); b.u8(OP.I32_WRAP_I64); b.lset(L_TMP2);
                  if (sub === 4) {
                    b.lget(L_TMP2); b.i32c(32 - cnt); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TMP1);
                    b.lget(L_TMP2); b.i32c(cnt); b.u8(OP.I32_SHL); b.ltee(L_TMP3); b.u8(OP.I64_EXTEND_I32_U); b.lset(R(dst));
                    b.lget(L_RFLAGS); b.i32c(~ARITH_FLAGS_MASK); b.u8(OP.I32_AND); b.lget(L_TMP1); b.u8(OP.I32_OR);
                    if (cnt === 1) {
                      b.lget(L_TMP3); b.i32c(31); b.u8(OP.I32_SHR_U); b.lget(L_TMP1); b.u8(OP.I32_XOR);
                      b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR);
                    }
                    b.lset(L_RFLAGS);
                  } else if (sub === 5 || sub === 7) {
                    b.lget(L_TMP2); b.i32c(cnt - 1); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TMP1);
                    b.lget(L_TMP2); b.i32c(cnt); b.u8(sub === 5 ? OP.I32_SHR_U : OP.I32_SHR_S); b.ltee(L_TMP3); b.u8(OP.I64_EXTEND_I32_U); b.lset(R(dst));
                    b.lget(L_RFLAGS); b.i32c(~ARITH_FLAGS_MASK); b.u8(OP.I32_AND); b.lget(L_TMP1); b.u8(OP.I32_OR);
                    if (sub === 5 && cnt === 1) {
                      b.lget(L_TMP2); b.i32c(31); b.u8(OP.I32_SHR_U); b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR);
                    }
                    b.lset(L_RFLAGS);
                  } else if (sub === 0) {
                    b.lget(L_TMP2); b.i32c(cnt); b.u8(OP.I32_ROTL); b.ltee(L_TMP3); b.u8(OP.I64_EXTEND_I32_U); b.lset(R(dst));
                    b.lget(L_TMP3); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TMP1);
                    b.lget(L_RFLAGS); b.i32c(cnt === 1 ? ~(FLAG_CF | FLAG_OF) : ~FLAG_CF); b.u8(OP.I32_AND); b.lget(L_TMP1); b.u8(OP.I32_OR);
                    if (cnt === 1) {
                      b.lget(L_TMP3); b.i32c(31); b.u8(OP.I32_SHR_U); b.lget(L_TMP1); b.u8(OP.I32_XOR);
                      b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR);
                    }
                    b.lset(L_RFLAGS);
                  } else {
                    b.lget(L_TMP2); b.i32c(cnt); b.u8(OP.I32_ROTR); b.ltee(L_TMP3); b.u8(OP.I64_EXTEND_I32_U); b.lset(R(dst));
                    b.lget(L_TMP3); b.i32c(31); b.u8(OP.I32_SHR_U); b.lset(L_TMP1);
                    b.lget(L_RFLAGS); b.i32c(cnt === 1 ? ~(FLAG_CF | FLAG_OF) : ~FLAG_CF); b.u8(OP.I32_AND); b.lget(L_TMP1); b.u8(OP.I32_OR);
                    if (cnt === 1) {
                      b.lget(L_TMP1); b.lget(L_TMP3); b.i32c(30); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
                      b.u8(OP.I32_XOR); b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR);
                    }
                    b.lset(L_RFLAGS);
                  }
                  if (sub >= 4) {
                    b.lget(L_TMP3); b.u8(OP.I32_EQZ);
                    b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_ZF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
                    b.lget(L_TMP3); b.i32c(0); b.u8(OP.I32_LT_S);
                    b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_SF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
                    b.lget(L_TMP3); b.i32c(0xff); b.u8(OP.I32_AND); b.u8(OP.I32_POPCNT); b.i32c(1); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ);
                    b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_PF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
                  }
                }
                break;
              }

              case OP_BT64_RI: {
                emitMatFlags();
                const bit = immLo & 63;
                const maskLo = bit < 32 ? (1 << bit) : 0;
                const maskHi = bit >= 32 ? (1 << (bit - 32)) : 0;
                b.lget(L_RFLAGS); b.i32c(~FLAG_CF); b.u8(OP.I32_AND);
                b.lget(R(dst)); b.i64c(maskLo, maskHi); b.u8(OP.I64_AND); b.i64c32(0); b.u8(OP.I64_NE);
                b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                if (sub === 5) { b.lget(R(dst)); b.i64c(maskLo, maskHi); b.u8(OP.I64_OR); b.lset(R(dst)); }
                else if (sub === 6) { b.lget(R(dst)); b.i64c(~maskLo, ~maskHi); b.u8(OP.I64_AND); b.lset(R(dst)); }
                else if (sub === 7) { b.lget(R(dst)); b.i64c(maskLo, maskHi); b.u8(OP.I64_XOR); b.lset(R(dst)); }
                break;
              }

              case OP_BT32_RI: {
                emitMatFlags();
                const mask = (1 << (immLo & 31)) | 0;
                b.lget(R(dst)); b.u8(OP.I32_WRAP_I64); b.lset(L_TMP1);
                b.lget(L_RFLAGS); b.i32c(~FLAG_CF); b.u8(OP.I32_AND);
                b.lget(L_TMP1); b.i32c(mask); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE);
                b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                if (sub === 5) { b.lget(L_TMP1); b.i32c(mask); b.u8(OP.I32_OR); b.u8(OP.I64_EXTEND_I32_U); b.lset(R(dst)); }
                else if (sub === 6) { b.lget(L_TMP1); b.i32c(~mask); b.u8(OP.I32_AND); b.u8(OP.I64_EXTEND_I32_U); b.lset(R(dst)); }
                else if (sub === 7) { b.lget(L_TMP1); b.i32c(mask); b.u8(OP.I32_XOR); b.u8(OP.I64_EXTEND_I32_U); b.lset(R(dst)); }
                break;
              }

              case OP_BT_M_IMM: {
                const byteOff = immLo >>> 3;
                const mask = 1 << (immLo & 7);
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                if (byteOff !== 0) { b.lget(L_EA); b.i64c32(byteOff); b.u8(OP.I64_ADD); b.lset(L_EA); }
                emitTlbOrBail(L_EA, 4095, sub === 4 ? 0 : 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                emitMatFlags();
                b.lget(L_PHYS); b.memOp(OP.I32_LOAD8_U, 0, 0); b.lset(L_TMP1);
                b.lget(L_RFLAGS); b.i32c(~FLAG_CF); b.u8(OP.I32_AND);
                b.lget(L_TMP1); b.i32c(mask); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE);
                b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                if (sub !== 4) {
                  b.lget(L_PHYS);
                  b.lget(L_TMP1);
                  if (sub === 5) { b.i32c(mask); b.u8(OP.I32_OR); }
                  else if (sub === 6) { b.i32c(~mask); b.u8(OP.I32_AND); }
                  else { b.i32c(mask); b.u8(OP.I32_XOR); }
                  b.memOp(OP.I32_STORE8, 0, 0);
                }
                break;
              }

              case OP_IMUL64_RR:
              case OP_IMUL64_RRI:
              case OP_IMUL64_1OP: {
                if (k === OP_IMUL64_1OP) {
                  b.lget(R(0)); b.lset(L_V1);
                  b.lget(R(dst)); b.lset(L_V2);
                } else if (k === OP_IMUL64_RR) {
                  b.lget(R(dst)); b.lset(L_V1);
                  b.lget(R(src)); b.lset(L_V2);
                } else {
                  b.lget(R(src)); b.lset(L_V1);
                  b.i64c32(immLo); b.lset(L_V2);
                }
                b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_MUL); b.lset(L_RES64);
                if (k !== OP_IMUL64_1OP && deadFlags[oi]) {
                  b.lget(L_RES64); b.lset(R(dst));
                  break;
                }
                // Local inlinable mul64SignedHi (index 5 in module when usesMulHi is true!)
                b.lget(L_V1); b.lget(L_V2); b.u8(OP.CALL); b.uleb(5); b.lset(L_EA);
                if (k === OP_IMUL64_1OP) {
                  b.lget(L_RES64); b.lset(R(0));
                  b.lget(L_EA); b.lset(R(2));
                } else {
                  b.lget(L_RES64); b.lset(R(dst));
                }
                if (!deadFlags[oi]) {
                  emitMatFlags();
                  b.lget(L_RFLAGS); b.i32c(~(FLAG_CF | FLAG_OF)); b.u8(OP.I32_AND); b.lset(L_RFLAGS);
                  b.lget(L_EA); b.lget(L_RES64); b.i64c32(63); b.u8(OP.I64_SHR_S); b.u8(OP.I64_NE);
                  b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_CF | FLAG_OF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
                }
                break;
              }

              case OP_IDIV64_1OP: {
                // Fast native i64.div_s / i64.rem_s when RDX == (RAX >>s 63) and divisor != 0 and no INT64_MIN/-1 overflow
                b.lget(R(dst)); b.ltee(L_V2); b.u8(OP.I64_EQZ); // d == 0
                b.lget(R(2)); b.lget(R(0)); b.i64c32(63); b.u8(OP.I64_SHR_S); b.u8(OP.I64_NE); b.u8(OP.I32_OR); // RDX != sign(RAX)
                b.lget(R(0)); b.i64c(0, -2147483648); b.u8(OP.I64_EQ);
                b.lget(L_V2); b.i64c(-1, -1); b.u8(OP.I64_EQ); b.u8(OP.I32_AND); b.u8(OP.I32_OR); // INT64_MIN / -1
                b.if_();
                  emitBailAt(instrOff, opRipLo, curRipHi, EXIT_SLOW_OP, blk.slot, dExit + 1);
                b.end();
                b.lget(R(0)); b.lset(L_V1);
                b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_DIV_S); b.lset(R(0));
                b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_REM_S); b.lset(R(2));
                break;
              }

              case OP_CMOVCC64_RR:
                emitSmartCond(cc, curFlagKind);
                b.if_(); b.lget(R(src)); b.lset(R(dst)); b.end();
                break;

              case OP_SETCC_R8:
                emitSmartCond(cc, curFlagKind); b.lset(L_TMP1);
                emitSetR8FromTmp1(dst, hasRex);
                break;

              case OP_RDTSC:
                b.lget(L_TSCBASE);
                b.lget(L_EXEC);
                if (instrOff > 0) { b.i32c(instrOff); b.u8(OP.I32_ADD); }
                b.u8(OP.I64_EXTEND_I32_U); b.lget(L_NSPERINS); b.u8(OP.I64_MUL);
                b.u8(OP.I64_ADD); b.ltee(L_V1);
                b.i64c(-1, 0); b.u8(OP.I64_AND); b.lset(R(0));
                b.lget(L_V1); b.i64c32(32); b.u8(OP.I64_SHR_U); b.lset(R(2));
                break;

              case OP_XLATB: {
                b.lget(R(3)); b.lget(R(0)); b.i64c(0xff, 0); b.u8(OP.I64_AND); b.u8(OP.I64_ADD);
                const seg = (packed >>> 18) & 3;
                if (seg === SEG_FS) { b.lget(L_FSBASE); b.u8(OP.I64_ADD); }
                else if (seg === SEG_GS) { b.lget(L_GSBASE); b.u8(OP.I64_ADD); }
                b.lset(L_EA);
                emitTlbOrBail(L_EA, 4095, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I32_LOAD8_U, 0, 0); b.lset(L_TMP1);
                emitSetR8FromTmp1(0, false);
                break;
              }

              case OP_LODSQ:
                b.lget(R(6)); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4088, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(R(0));
                b.lget(L_EA);
                b.lget(L_RFLAGS); b.i32c(FLAG_DF); b.u8(OP.I32_AND);
                b.if_(VAL_I64); b.i64c32(-8); b.else_(); b.i64c32(8); b.end();
                b.u8(OP.I64_ADD); b.lset(R(6));
                break;

              case OP_LODSD:
                b.lget(R(6)); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4092, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD32_U, 0, 0); b.lset(R(0));
                b.lget(L_EA);
                b.lget(L_RFLAGS); b.i32c(FLAG_DF); b.u8(OP.I32_AND);
                b.if_(VAL_I64); b.i64c32(-4); b.else_(); b.i64c32(4); b.end();
                b.u8(OP.I64_ADD); b.lset(R(6));
                break;

              case OP_LODSB:
                b.lget(R(6)); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4095, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I32_LOAD8_U, 0, 0); b.lset(L_TMP1);
                emitSetR8FromTmp1(0, false);
                b.lget(L_EA);
                b.lget(L_RFLAGS); b.i32c(FLAG_DF); b.u8(OP.I32_AND);
                b.if_(VAL_I64); b.i64c32(-1); b.else_(); b.i64c32(1); b.end();
                b.u8(OP.I64_ADD); b.lset(R(6));
                break;

              case OP_STOSB:
                b.lget(R(7)); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4095, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.lget(R(0)); b.u8(OP.I32_WRAP_I64); b.memOp(OP.I32_STORE8, 0, 0);
                b.lget(L_EA);
                b.lget(L_RFLAGS); b.i32c(FLAG_DF); b.u8(OP.I32_AND);
                b.if_(VAL_I64); b.i64c32(-1); b.else_(); b.i64c32(1); b.end();
                b.u8(OP.I64_ADD); b.lset(R(7));
                break;

              case OP_STOSD:
                b.lget(R(7)); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4092, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.lget(R(0)); b.u8(OP.I32_WRAP_I64); b.memOp(OP.I32_STORE, 0, 0);
                b.lget(L_EA);
                b.lget(L_RFLAGS); b.i32c(FLAG_DF); b.u8(OP.I32_AND);
                b.if_(VAL_I64); b.i64c32(-4); b.else_(); b.i64c32(4); b.end();
                b.u8(OP.I64_ADD); b.lset(R(7));
                break;

              case OP_PUSH_R64:
                b.lget(R(dst)); b.lset(L_V1);
                b.lget(R(4)); b.i64c32(8); b.u8(OP.I64_SUB); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4088, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_EA); b.lset(R(4));
                b.lget(L_PHYS); b.lget(L_V1); b.memOp(OP.I64_STORE, 0, 0);
                break;

              case OP_PUSH_IMM:
                b.lget(R(4)); b.i64c32(8); b.u8(OP.I64_SUB); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4088, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_EA); b.lset(R(4));
                b.lget(L_PHYS); b.i64c32(immLo); b.memOp(OP.I64_STORE, 0, 0);
                break;

              case OP_PUSH_M64:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4088, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_V1);
                b.lget(R(4)); b.i64c32(8); b.u8(OP.I64_SUB); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4088, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_EA); b.lset(R(4));
                b.lget(L_PHYS); b.lget(L_V1); b.memOp(OP.I64_STORE, 0, 0);
                break;

              case OP_POP_R64:
                b.lget(R(4)); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4088, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_V1);
                b.lget(L_EA); b.i64c32(8); b.u8(OP.I64_ADD); b.lset(R(4));
                b.lget(L_V1); b.lset(R(dst));
                break;

              case OP_LEAVE:
                b.lget(R(5)); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4088, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_V1);
                b.lget(L_EA); b.i64c32(8); b.u8(OP.I64_ADD); b.lset(R(4));
                b.lget(L_V1); b.lset(R(5));
                break;

              // ---- Inline x87 FPU fast paths ----
              case OP_X87: {
                const isMem = (packed & 1) !== 0;
                const xOp = immHi;
                const modrm = immLo;
                const xReg = (modrm >>> 3) & 7;
                const xRm = modrm & 7;
                if (!isInlineX87Supported(xOp, modrm, isMem)) {
                  emitBailAt(instrOff, opRipLo, curRipHi, EXIT_SLOW_OP, blk.slot, dExit);
                  terminated = true;
                  break;
                }
                if (isMem) {
                  emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                  if (xOp === 0xdd && xReg === 0) { // FLD m64fp
                    emitTlbOrBail(L_EA, 4088, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                    b.lget(L_PHYS); b.memOp(OP.F64_LOAD, 0, 0); b.lset(L_F1);
                    emitX87PushOrBail(L_F1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                  } else if (xOp === 0xdd && (xReg === 2 || xReg === 3)) { // FST/FSTP m64fp
                    emitTlbOrBail(L_EA, 4088, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                    if (xReg === 3) emitX87Pop(L_F1); else emitX87LoadSt(0, L_F1);
                    b.lget(L_PHYS); b.lget(L_F1); b.memOp(OP.F64_STORE, 0, 0);
                  } else if (xOp === 0xdf && xReg === 5) { // FILD m64int
                    emitTlbOrBail(L_EA, 4088, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                    b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.u8(OP.F64_CONVERT_I64_S); b.lset(L_F1);
                    emitX87PushOrBail(L_F1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                  } else if ((xOp === 0xdd && xReg === 1) || (xOp === 0xdf && xReg === 7)) {
                    // FISTTP m64int (trunc) or FISTP m64int (round per FCW RC; inline RC==0 nearest-even)
                    if (xOp === 0xdf) {
                      b.lget(L_X87FCW); b.i32c(0x0c00); b.u8(OP.I32_AND);
                      b.if_(); emitBailAt(instrOff, opRipLo, curRipHi, EXIT_SLOW_OP, blk.slot, dExit + 1); b.end();
                    }
                    emitTlbOrBail(L_EA, 4088, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                    emitX87LoadSt(0, L_F1);
                    if (xOp === 0xdf) { b.lget(L_F1); b.u8(OP.F64_NEAREST); b.lset(L_F1); }
                    // Guard against NaN / out-of-i64-range before i64.trunc_f64_s (never trap!)
                    b.lget(L_F1); b.f64c(-9223372036854775808.0); b.u8(OP.F64_GE);
                    b.lget(L_F1); b.f64c(9223372036854775808.0); b.u8(OP.F64_LT);
                    b.u8(OP.I32_AND);
                    b.if_();
                      emitX87Pop(null);
                      b.lget(L_PHYS); b.lget(L_F1); b.u8(OP.I64_TRUNC_F64_S); b.memOp(OP.I64_STORE, 0, 0);
                    b.else_();
                      emitBailAt(instrOff, opRipLo, curRipHi, EXIT_SLOW_OP, blk.slot, dExit + 1);
                    b.end();
                  } else if (xOp === 0xdc) { // FADD/FMUL/FSUB/FSUBR/FDIV/FDIVR m64fp
                    emitTlbOrBail(L_EA, 4088, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                    emitX87LoadSt(0, L_F1);
                    b.lget(L_PHYS); b.memOp(OP.F64_LOAD, 0, 0); b.lset(L_F2);
                    if (xReg === 0) { b.lget(L_F1); b.lget(L_F2); b.u8(OP.F64_ADD); }
                    else if (xReg === 1) { b.lget(L_F1); b.lget(L_F2); b.u8(OP.F64_MUL); }
                    else if (xReg === 4) { b.lget(L_F1); b.lget(L_F2); b.u8(OP.F64_SUB); }
                    else if (xReg === 5) { b.lget(L_F2); b.lget(L_F1); b.u8(OP.F64_SUB); }
                    else if (xReg === 6) { b.lget(L_F1); b.lget(L_F2); b.u8(OP.F64_DIV); }
                    else { b.lget(L_F2); b.lget(L_F1); b.u8(OP.F64_DIV); }
                    b.lset(L_F1);
                    emitX87SetSt(0, L_F1);
                  } else if (xOp === 0xd9 && xReg === 0) { // FLD m32fp
                    emitTlbOrBail(L_EA, 4092, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                    b.lget(L_PHYS); b.memOp(OP.F32_LOAD, 0, 0); b.u8(0xbb); /* f64.promote_f32 */ b.lset(L_F1);
                    emitX87PushOrBail(L_F1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                  } else if (xOp === 0xd9 && (xReg === 2 || xReg === 3)) { // FST/FSTP m32fp
                    emitTlbOrBail(L_EA, 4092, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                    if (xReg === 3) emitX87Pop(L_F1); else emitX87LoadSt(0, L_F1);
                    b.lget(L_PHYS); b.lget(L_F1); b.u8(0xb6); /* f32.demote_f64 */ b.memOp(OP.F32_STORE, 0, 0);
                  }
                } else {
                  // Register-register x87 ops
                  if (xOp === 0xd9) {
                    if (modrm >= 0xc0 && modrm <= 0xc7) { // FLD ST(i)
                      emitX87LoadSt(xRm, L_F1);
                      emitX87PushOrBail(L_F1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                    } else if (modrm >= 0xc8 && modrm <= 0xcf) { // FXCH ST(i)
                      emitX87LoadSt(0, L_F1);
                      emitX87LoadSt(xRm, L_F2);
                      emitX87SetSt(0, L_F2);
                      emitX87SetSt(xRm, L_F1);
                    } else if (modrm === 0xe0) { // FCHS
                      emitX87LoadSt(0, L_F1); b.lget(L_F1); b.u8(OP.F64_NEG); b.lset(L_F1); emitX87SetSt(0, L_F1);
                    } else if (modrm === 0xe1) { // FABS
                      emitX87LoadSt(0, L_F1); b.lget(L_F1); b.u8(OP.F64_ABS); b.lset(L_F1); emitX87SetSt(0, L_F1);
                    } else if (modrm === 0xe8) { // FLD1
                      b.f64c(1.0); b.lset(L_F1); emitX87PushOrBail(L_F1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                    } else if (modrm === 0xee) { // FLDZ
                      b.f64c(0.0); b.lset(L_F1); emitX87PushOrBail(L_F1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                    } else if (modrm === 0xfa) { // FSQRT
                      emitX87LoadSt(0, L_F1); b.lget(L_F1); b.u8(OP.F64_SQRT); b.lset(L_F1); emitX87SetSt(0, L_F1);
                    }
                  } else if (xOp === 0xd8) {
                    emitX87LoadSt(0, L_F1); emitX87LoadSt(xRm, L_F2);
                    if (xReg === 0) { b.lget(L_F1); b.lget(L_F2); b.u8(OP.F64_ADD); }
                    else if (xReg === 1) { b.lget(L_F1); b.lget(L_F2); b.u8(OP.F64_MUL); }
                    else if (xReg === 4) { b.lget(L_F1); b.lget(L_F2); b.u8(OP.F64_SUB); }
                    else if (xReg === 5) { b.lget(L_F2); b.lget(L_F1); b.u8(OP.F64_SUB); }
                    else if (xReg === 6) { b.lget(L_F1); b.lget(L_F2); b.u8(OP.F64_DIV); }
                    else { b.lget(L_F2); b.lget(L_F1); b.u8(OP.F64_DIV); }
                    b.lset(L_F1); emitX87SetSt(0, L_F1);
                  } else if (xOp === 0xdc || xOp === 0xde) {
                    emitX87LoadSt(0, L_F1); emitX87LoadSt(xRm, L_F2);
                    if (xReg === 0) { b.lget(L_F2); b.lget(L_F1); b.u8(OP.F64_ADD); }
                    else if (xReg === 1) { b.lget(L_F2); b.lget(L_F1); b.u8(OP.F64_MUL); }
                    else if (xReg === 4) { b.lget(L_F1); b.lget(L_F2); b.u8(OP.F64_SUB); } // FSUBR: st0 - sti
                    else if (xReg === 5) { b.lget(L_F2); b.lget(L_F1); b.u8(OP.F64_SUB); } // FSUB: sti - st0
                    else if (xReg === 6) { b.lget(L_F1); b.lget(L_F2); b.u8(OP.F64_DIV); } // FDIVR: st0 / sti
                    else { b.lget(L_F2); b.lget(L_F1); b.u8(OP.F64_DIV); } // FDIV: sti / st0
                    b.lset(L_F1); emitX87SetSt(xRm, L_F1);
                    if (xOp === 0xde) emitX87Pop(null);
                  } else if (xOp === 0xdd) {
                    if (xReg === 0) { // FFREE ST(i)
                      b.lget(L_X87FSW); b.i32c(11); b.u8(OP.I32_SHR_U);
                      if (xRm !== 0) { b.i32c(xRm); b.u8(OP.I32_ADD); }
                      b.i32c(7); b.u8(OP.I32_AND); b.i32c(1); b.u8(OP.I32_SHL); b.lset(L_TMP1);
                      b.lget(L_X87FTW); b.i32c(3); b.lget(L_TMP1); b.u8(OP.I32_SHL); b.u8(OP.I32_OR); b.lset(L_X87FTW);
                    } else { // FST / FSTP ST(i)
                      emitX87LoadSt(0, L_F1);
                      emitX87SetSt(xRm, L_F1);
                      if (xReg === 3) emitX87Pop(null);
                    }
                  } else if (xOp === 0xdb || xOp === 0xdf) {
                    // FCOMI/FUCOMI (0xDB) & FCOMIP/FUCOMIP (0xDF)
                    emitMatFlags();
                    emitX87LoadSt(0, L_F1); emitX87LoadSt(xRm, L_F2);
                    b.lget(L_RFLAGS); b.i32c(~ARITH_FLAGS_MASK); b.u8(OP.I32_AND); b.lset(L_RFLAGS);
                    // NaN iff (f1 != f1) || (f2 != f2)
                    b.lget(L_F1); b.lget(L_F1); b.u8(OP.F64_NE);
                    b.lget(L_F2); b.lget(L_F2); b.u8(OP.F64_NE); b.u8(OP.I32_OR);
                    b.if_();
                      b.lget(L_RFLAGS); b.i32c(FLAG_ZF | FLAG_PF | FLAG_CF); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                    b.else_();
                      b.lget(L_F1); b.lget(L_F2); b.u8(OP.F64_LT);
                      b.if_();
                        b.lget(L_RFLAGS); b.i32c(FLAG_CF); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                      b.else_();
                        b.lget(L_F1); b.lget(L_F2); b.u8(OP.F64_EQ);
                        b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_ZF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
                      b.end();
                    b.end();
                    if (xOp === 0xdf) emitX87Pop(null);
                  }
                }
                break;
              }

              // ---- Block-Terminating Control Flow ----
              case OP_CMP64_RR_JCC:
              case OP_CMP64_RI_JCC:
              case OP_TEST64_RR_JCC:
              case OP_JCC_REL: {
                if (k === OP_CMP64_RR_JCC) {
                  b.lget(R(dst)); b.lset(L_LFA);
                  b.lget(R(src)); b.lset(L_LFB);
                  b.lget(L_LFA); b.lget(L_LFB); b.u8(OP.I64_SUB); b.lset(L_LFRES);
                  b.i32c(LF_SUB64); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN);
                  emitFusedSub64Cond(cc);
                } else if (k === OP_CMP64_RI_JCC) {
                  b.lget(R(dst)); b.lset(L_LFA);
                  b.i64c32(immLo); b.lset(L_LFB);
                  b.lget(L_LFA); b.lget(L_LFB); b.u8(OP.I64_SUB); b.lset(L_LFRES);
                  b.i32c(LF_SUB64); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN);
                  emitFusedSub64Cond(cc);
                } else if (k === OP_TEST64_RR_JCC) {
                  b.lget(R(dst)); b.lget(R(src)); b.u8(OP.I64_AND); b.lset(L_LFRES);
                  b.i32c(LF_LOGIC64); b.lset(L_LFOP);
                  emitFusedLogic64Cond(cc);
                } else {
                  emitSmartCond(cc, curFlagKind);
                }
                b.if_();
                  emitStaticBranch(disp, immHi, blockInstrs, blk.slot, dExit + 1, dLoop + 1);
                b.else_();
                  emitStaticBranch(meta, blk.endRipHi, blockInstrs, blk.slot, dExit + 1, dLoop + 1);
                b.end();
                terminated = true;
                break;
              }

              case OP_JMP_REL:
                emitStaticBranch(disp, immHi, blockInstrs, blk.slot, dExit, dLoop);
                terminated = true;
                break;

              case OP_CALL_REL: {
                b.lget(R(4)); b.i64c32(8); b.u8(OP.I64_SUB); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4088, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_EA); b.lset(R(4));
                b.lget(L_PHYS); b.i64c(meta, blk.endRipHi); b.memOp(OP.I64_STORE, 0, 0);
                emitStaticBranch(disp, immHi, blockInstrs, blk.slot, dExit, dLoop);
                terminated = true;
                break;
              }

              case OP_JMP_R64: {
                b.lget(R(dst)); b.lset(L_V1);
                b.lget(L_EXEC); b.i32c(blockInstrs); b.u8(OP.I32_ADD); b.lset(L_EXEC);
                const targets = this.indirectTargets.get(blk.ripBig);
                let allFit = true;
                if (targets && targets.size > 0) {
                  for (const tBig of targets) {
                    const tIdx = ripToBlockIdx.get(tBig);
                    if (tIdx !== undefined) {
                      const tLo = Number(tBig & 0xffffffffn) | 0;
                      const tHi = Number((tBig >> 32n) & 0xffffffffn) | 0;
                      b.lget(L_V1); b.i64c(tLo, tHi); b.u8(OP.I64_EQ);
                      b.if_();
                        b.i32c(tIdx); b.lset(L_PC);
                        b.br(dLoop + 1);
                      b.end();
                    } else {
                      allFit = false;
                    }
                  }
                }
                const rc = this.indirectRecompiles.get(rootRipBig) || 0;
                const canLearnMore =
                  allFit &&
                  !this.indirectSaturated.has(blk.ripBig) &&
                  rc < MAX_RECOMPILES &&
                  (!targets || targets.size < MAX_INDIRECT_PER_SLOT);
                b.lget(L_V1); b.lset(L_EXITRIP);
                if (canLearnMore) {
                  const siteId = this.indirectSites.length;
                  const site = { srcKey: blk.ripBig, rootRipBig, rid: -1 };
                  this.indirectSites.push(site);
                  pendingSites.push(site);
                  b.i32c(EXIT_INDIRECT); b.lset(L_EXITRSN);
                  b.i32c(siteId); b.lset(L_EXITSLOT);
                } else {
                  b.i32c(EXIT_RIP); b.lset(L_EXITRSN);
                  b.i32c(blk.jSlot); b.lset(L_EXITSLOT);
                }
                b.br(dExit);
                terminated = true;
                break;
              }

              case OP_RET:
              case OP_RET_IMM16: {
                b.lget(R(4)); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4088, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_V1);
                b.lget(L_EA); b.i64c32(k === OP_RET_IMM16 ? (8 + (immLo & 0xffff)) : 8); b.u8(OP.I64_ADD); b.lset(R(4));
                b.lget(L_EXEC); b.i32c(blockInstrs); b.u8(OP.I32_ADD); b.lset(L_EXEC);
                if (callReturnRips.size > 0 && callReturnRips.size <= 12) {
                  for (const [rBig, rIdx] of callReturnRips.entries()) {
                    const rLo = Number(rBig & 0xffffffffn) | 0;
                    const rHi = Number((rBig >> 32n) & 0xffffffffn) | 0;
                    b.lget(L_V1); b.i64c(rLo, rHi); b.u8(OP.I64_EQ);
                    b.if_();
                      b.i32c(rIdx); b.lset(L_PC);
                      b.br(dLoop + 1);
                    b.end();
                  }
                }
                b.lget(L_V1); b.lset(L_EXITRIP);
                b.i32c(EXIT_RIP); b.lset(L_EXITRSN);
                b.i32c(blk.slot); b.lset(L_EXITSLOT);
                b.br(dExit);
                terminated = true;
                break;
              }

              case OP_CALL_M64: {
                // Atomic indirect CALL [ea]: read target first, verify stack push TLB+SMC, push nextRip, exit EXIT_RIP -> runChain!
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4088, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_V1); // target RIP
                b.lget(R(4)); b.i64c32(8); b.u8(OP.I64_SUB); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4088, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_EA); b.lset(R(4));
                const retHi = (nextRipLo >>> 0) < (opRipLo >>> 0) ? ((curRipHi + 1) | 0) : curRipHi;
                b.lget(L_PHYS); b.i64c(nextRipLo, retHi); b.memOp(OP.I64_STORE, 0, 0);
                b.lget(L_EXEC); b.i32c(blockInstrs); b.u8(OP.I32_ADD); b.lset(L_EXEC);
                b.lget(L_V1); b.lset(L_EXITRIP);
                b.i32c(EXIT_RIP); b.lset(L_EXITRSN);
                b.i32c(blk.slot); b.lset(L_EXITSLOT);
                b.br(dExit);
                terminated = true;
                break;
              }

              case OP_POP_M64: {
                // Atomic POP [ea] (non-RSP EA): read [RSP], verify [EA] write TLB+SMC, store, then RSP+=8
                b.lget(R(4)); b.lset(L_V2);
                emitTlbOrBail(L_V2, 4088, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_V1);
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4088, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.lget(L_V1); b.memOp(OP.I64_STORE, 0, 0);
                b.lget(R(4)); b.i64c32(8); b.u8(OP.I64_ADD); b.lset(R(4));
                break;
              }

              case OP_SHIFT64_RCL: {
                // Shift/Rotate r64 by (CL & 63): exact count-0 no-op and count-1 OF semantics!
                b.lget(R(1)); b.i64c32(63); b.u8(OP.I64_AND); b.ltee(L_V2);
                b.i64c32(0); b.u8(OP.I64_NE);
                b.if_();
                  if (deadFlags[oi] && sub >= 4) {
                    b.lget(R(dst)); b.lget(L_V2);
                    b.u8(sub === 4 ? OP.I64_SHL : (sub === 5 ? OP.I64_SHR_U : OP.I64_SHR_S));
                    b.lset(R(dst));
                  } else {
                    emitMatFlags();
                    b.lget(R(dst)); b.lset(L_V1);
                    b.lget(L_V2); b.u8(OP.I32_WRAP_I64); b.lset(L_TMP2); // cnt (1..63)
                    if (sub === 4) { // SHL
                      b.lget(L_V1); b.i64c32(64); b.lget(L_V2); b.u8(OP.I64_SUB); b.u8(OP.I64_SHR_U);
                      b.u8(OP.I32_WRAP_I64); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TMP1); // cf
                      b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_SHL); b.ltee(L_RES64); b.lset(R(dst));
                      b.lget(L_RFLAGS); b.i32c(~ARITH_FLAGS_MASK); b.u8(OP.I32_AND); b.lget(L_TMP1); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                      b.lget(L_TMP2); b.i32c(1); b.u8(OP.I32_EQ);
                      b.if_();
                        b.lget(L_RFLAGS);
                        b.lget(L_RES64); b.i64c32(63); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64);
                        b.lget(L_TMP1); b.u8(OP.I32_XOR); b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                      b.end();
                    } else if (sub === 5 || sub === 7) { // SHR / SAR
                      b.lget(L_V1); b.lget(L_V2); b.i64c32(1); b.u8(OP.I64_SUB); b.u8(OP.I64_SHR_U);
                      b.u8(OP.I32_WRAP_I64); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TMP1);
                      b.lget(L_V1); b.lget(L_V2); b.u8(sub === 5 ? OP.I64_SHR_U : OP.I64_SHR_S); b.ltee(L_RES64); b.lset(R(dst));
                      b.lget(L_RFLAGS); b.i32c(~ARITH_FLAGS_MASK); b.u8(OP.I32_AND); b.lget(L_TMP1); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                      if (sub === 5) {
                        b.lget(L_TMP2); b.i32c(1); b.u8(OP.I32_EQ);
                        b.if_();
                          b.lget(L_RFLAGS);
                          b.lget(L_V1); b.i64c32(63); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64);
                          b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                        b.end();
                      }
                    } else if (sub === 0) { // ROL
                      b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_ROTL); b.ltee(L_RES64); b.lset(R(dst));
                      b.lget(L_RES64); b.u8(OP.I32_WRAP_I64); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TMP1);
                      b.lget(L_RFLAGS); b.i32c(~FLAG_CF); b.u8(OP.I32_AND); b.lget(L_TMP1); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                      b.lget(L_TMP2); b.i32c(1); b.u8(OP.I32_EQ);
                      b.if_();
                        b.lget(L_RFLAGS); b.i32c(~FLAG_OF); b.u8(OP.I32_AND);
                        b.lget(L_RES64); b.i64c32(63); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64);
                        b.lget(L_TMP1); b.u8(OP.I32_XOR); b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                      b.end();
                    } else { // ROR (1)
                      b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_ROTR); b.ltee(L_RES64); b.lset(R(dst));
                      b.lget(L_RES64); b.i64c32(63); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64); b.lset(L_TMP1);
                      b.lget(L_RFLAGS); b.i32c(~FLAG_CF); b.u8(OP.I32_AND); b.lget(L_TMP1); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                      b.lget(L_TMP2); b.i32c(1); b.u8(OP.I32_EQ);
                      b.if_();
                        b.lget(L_RFLAGS); b.i32c(~FLAG_OF); b.u8(OP.I32_AND);
                        b.lget(L_TMP1);
                        b.lget(L_RES64); b.i64c32(62); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64); b.i32c(1); b.u8(OP.I32_AND);
                        b.u8(OP.I32_XOR); b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                      b.end();
                    }
                    if (sub >= 4) {
                      b.lget(L_RES64); b.u8(OP.I64_EQZ);
                      b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_ZF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
                      b.lget(L_RES64); b.i64c32(0); b.u8(OP.I64_LT_S);
                      b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_SF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
                      b.lget(L_RES64); b.u8(OP.I32_WRAP_I64); b.i32c(0xff); b.u8(OP.I32_AND);
                      b.u8(OP.I32_POPCNT); b.i32c(1); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ);
                      b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_PF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
                    }
                  }
                b.end();
                break;
              }

              case OP_ALU8_RI:
              case OP_ALU8_MI: {
                const isMem8 = (k === OP_ALU8_MI);
                if (isMem8) {
                  emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                  emitTlbOrBail(L_EA, 4095, sub === 7 ? 0 : 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                  b.lget(L_PHYS); b.memOp(OP.I32_LOAD8_U, 0, 0); b.lset(L_TMP1);
                } else {
                  emitGetR8(dst, hasRex); b.lset(L_TMP1);
                }
                const imm8 = immLo & 0xff;
                if (sub === 1 || sub === 4 || sub === 6) {
                  b.lget(L_TMP1); b.i32c(imm8);
                  b.u8(sub === 1 ? OP.I32_OR : (sub === 4 ? OP.I32_AND : OP.I32_XOR));
                  b.i32c(0xff); b.u8(OP.I32_AND); b.lset(L_TMP3);
                  if (isMem8) { b.lget(L_PHYS); b.lget(L_TMP3); b.memOp(OP.I32_STORE8, 0, 0); }
                  else { b.lget(L_TMP3); b.lset(L_TMP1); emitSetR8FromTmp1(dst, hasRex); }
                  if (!deadFlags[oi] || isMem8) {
                    b.lget(L_TMP3); b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
                    b.i32c(LF_LOGIC8); b.lset(L_LFOP);
                  }
                } else {
                  const isAdd8 = (sub === 0 || sub === 2);
                  if (sub === 2 || sub === 3) {
                    emitSyncCf();
                    b.lget(L_RFLAGS); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TMP2);
                  } else {
                    b.i32c(0); b.lset(L_TMP2);
                  }
                  if (isAdd8) {
                    b.lget(L_TMP1); b.i32c(imm8); b.u8(OP.I32_ADD); b.lget(L_TMP2); b.u8(OP.I32_ADD); b.lset(L_TMP3);
                  } else {
                    b.lget(L_TMP1); b.i32c(imm8); b.u8(OP.I32_SUB); b.lget(L_TMP2); b.u8(OP.I32_SUB); b.lset(L_TMP3);
                  }
                  // Compute exact 8-bit CF, PF, AF, ZF, SF, OF into L_RFLAGS and clear LF_NONE
                  // L_TMP1=a8, imm8=b8, L_TMP3=raw res
                  b.lget(L_RFLAGS); b.i32c(~ARITH_FLAGS_MASK); b.u8(OP.I32_AND);
                  // CF = (res >>> 8) & 1
                  b.lget(L_TMP3); b.i32c(8); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND); b.u8(OP.I32_OR);
                  // AF = (a ^ b ^ res) & 0x10
                  b.lget(L_TMP1); b.i32c(imm8); b.u8(OP.I32_XOR); b.lget(L_TMP3); b.u8(OP.I32_XOR);
                  b.i32c(0x10); b.u8(OP.I32_AND); b.u8(OP.I32_OR);
                  // OF = (((a ^ b ^ (isAdd ? 0x80 : 0)) & (a ^ res)) & 0x80) << 4
                  b.lget(L_TMP1); b.i32c(isAdd8 ? (imm8 ^ 0x80) : imm8); b.u8(OP.I32_XOR);
                  b.lget(L_TMP1); b.lget(L_TMP3); b.u8(OP.I32_XOR); b.u8(OP.I32_AND);
                  b.i32c(0x80); b.u8(OP.I32_AND); b.i32c(4); b.u8(OP.I32_SHL); b.u8(OP.I32_OR);
                  b.lset(L_RFLAGS);
                  // r8 = L_TMP3 & 0xff -> L_TMP2
                  b.lget(L_TMP3); b.i32c(0xff); b.u8(OP.I32_AND); b.ltee(L_TMP2);
                  // SF = r8 & 0x80
                  b.i32c(0x80); b.u8(OP.I32_AND); b.lget(L_RFLAGS); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                  // ZF
                  b.lget(L_TMP2); b.u8(OP.I32_EQZ);
                  b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_ZF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
                  // PF
                  b.lget(L_TMP2); b.u8(OP.I32_POPCNT); b.i32c(1); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ);
                  b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_PF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
                  b.i32c(LF_NONE); b.lset(L_LFOP);
                  if (sub !== 7) {
                    if (isMem8) { b.lget(L_PHYS); b.lget(L_TMP2); b.memOp(OP.I32_STORE8, 0, 0); }
                    else { b.lget(L_TMP2); b.lset(L_TMP1); emitSetR8FromTmp1(dst, hasRex); }
                  }
                }
                break;
              }

              case OP_ALU32_MI:
                emitEaConst(packed, disp, opRipLo, nextRipLo, curRipHi);
                emitTlbOrBail(L_EA, 4092, sub === 7 ? 0 : 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                emitAlu32Op(
                  sub,
                  () => { b.lget(L_PHYS); b.memOp(OP.I32_LOAD, 0, 0); },
                  () => b.i32c(immLo),
                  () => { b.lget(L_PHYS); b.lget(L_TMP3); b.memOp(OP.I32_STORE, 0, 0); },
                );
                break;

              case OP_LODSB:
                b.lget(R(6)); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4095, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I32_LOAD8_U, 0, 0); b.lset(L_TMP1);
                emitSetR8FromTmp1(0, false);
                b.lget(R(6));
                b.lget(L_RFLAGS); b.i32c(FLAG_DF); b.u8(OP.I32_AND);
                b.if_(VAL_I64); b.i64c32(-1); b.else_(); b.i64c32(1); b.end();
                b.u8(OP.I64_ADD); b.lset(R(6));
                break;

              case OP_STOSB:
                b.lget(R(7)); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4095, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.lget(R(0)); b.u8(OP.I32_WRAP_I64); b.memOp(OP.I32_STORE8, 0, 0);
                b.lget(R(7));
                b.lget(L_RFLAGS); b.i32c(FLAG_DF); b.u8(OP.I32_AND);
                b.if_(VAL_I64); b.i64c32(-1); b.else_(); b.i64c32(1); b.end();
                b.u8(OP.I64_ADD); b.lset(R(7));
                break;

              case OP_STOSD:
                b.lget(R(7)); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4092, 1, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.lget(R(0)); b.u8(OP.I32_WRAP_I64); b.memOp(OP.I32_STORE, 0, 0);
                b.lget(R(7));
                b.lget(L_RFLAGS); b.i32c(FLAG_DF); b.u8(OP.I32_AND);
                b.if_(VAL_I64); b.i64c32(-4); b.else_(); b.i64c32(4); b.end();
                b.u8(OP.I64_ADD); b.lset(R(7));
                break;

              case OP_LODSD:
                b.lget(R(6)); b.lset(L_EA);
                emitTlbOrBail(L_EA, 4092, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I64_LOAD32_U, 0, 0); b.lset(R(0));
                b.lget(R(6));
                b.lget(L_RFLAGS); b.i32c(FLAG_DF); b.u8(OP.I32_AND);
                b.if_(VAL_I64); b.i64c32(-4); b.else_(); b.i64c32(4); b.end();
                b.u8(OP.I64_ADD); b.lset(R(6));
                break;

              case OP_XLATB: {
                const segX = (packed >>> 18) & 3;
                b.lget(R(3)); b.lget(R(0)); b.i64c32(0xff); b.u8(OP.I64_AND); b.u8(OP.I64_ADD);
                if (segX === SEG_FS) { b.lget(L_FSBASE); b.u8(OP.I64_ADD); }
                else if (segX === SEG_GS) { b.lget(L_GSBASE); b.u8(OP.I64_ADD); }
                b.lset(L_EA);
                emitTlbOrBail(L_EA, 4095, 0, instrOff, opRipLo, curRipHi, blk.slot, dExit);
                b.lget(L_PHYS); b.memOp(OP.I32_LOAD8_U, 0, 0); b.lset(L_TMP1);
                emitSetR8FromTmp1(0, false);
                break;
              }

              case OP_CLD:
                b.lget(L_RFLAGS); b.i32c(~FLAG_DF); b.u8(OP.I32_AND); b.lset(L_RFLAGS);
                break;

              case OP_STD:
                b.lget(L_RFLAGS); b.i32c(FLAG_DF); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
                break;

              default:
                // Rare / unsupported op (OP_FALLBACK) -> clean bail at opRip!
                emitBailAt(instrOff, opRipLo, curRipHi, EXIT_SLOW_OP, blk.slot, dExit);
                terminated = true;
                break;
            }

            if (terminated) break;

            // Track exact intrablock lazy-flag state for zero-call inline Jcc/CMOVcc/SETcc!
            if (k === OP_ALU64_RR || k === OP_ALU64_RI || k === OP_ALU64_RM || k === OP_ALU64_MR || k === OP_ALU64_MI) {
              if (!deadFlags[oi] || k === OP_ALU64_RM || k === OP_ALU64_MR || k === OP_ALU64_MI) {
                if (sub === 5 || sub === 7) curFlagKind = 'sub64';
                else if (sub === 1 || sub === 4 || sub === 6) curFlagKind = 'logic64';
                else curFlagKind = 'unknown';
              }
            } else if (k === OP_TEST64_RR || (k === OP_TEST32_RI && ((packed >>> 24) & 1))) {
              curFlagKind = 'logic64';
            } else if (k === OP_TEST32_RR || k === OP_TEST32_RI) {
              curFlagKind = 'logic32';
            } else if (k === OP_ALU32_RR || k === OP_ALU32_RI || k === OP_ALU32_MI) {
              if (!deadFlags[oi] || k === OP_ALU32_MI) {
                curFlagKind = (sub === 1 || sub === 4 || sub === 6) ? 'logic32' : 'unknown';
              }
            } else if (k === OP_TEST8_RR || k === OP_TEST8_RI || k === OP_TEST8_MI) {
              curFlagKind = 'logic8';
            } else if (k === OP_ALU8_RI || k === OP_ALU8_MI) {
              if (sub === 1 || sub === 4 || sub === 6) {
                if (!deadFlags[oi] || k === OP_ALU8_MI) curFlagKind = 'logic8';
              } else {
                curFlagKind = 'none';
              }
            } else if (k === OP_BT64_RI || k === OP_BT32_RI || k === OP_BT_M_IMM) {
              curFlagKind = 'none';
            } else if (k === OP_INC_R64 || k === OP_DEC_R64 || k === OP_INC_M64 || k === OP_DEC_M64 || k === OP_NEG_R64) {
              if (!deadFlags[oi] || k === OP_INC_M64 || k === OP_DEC_M64) curFlagKind = 'unknown';
            } else if (k === OP_SHIFT64_RI || k === OP_SHIFT32_RI) {
              if (!deadFlags[oi] && ops[base + 3] !== 0) curFlagKind = 'none';
            } else if (k === OP_SHIFT64_RCL) {
              curFlagKind = 'unknown';
            } else if (k === OP_IMUL64_1OP || k === OP_IMUL64_RR || k === OP_IMUL64_RRI) {
              if (!deadFlags[oi]) curFlagKind = 'none';
            } else if (k === OP_X87 && ops[base + 7]) {
              curFlagKind = 'none';
            }
          }

          if (!terminated) {
            emitStaticBranch(blk.endRipLo, blk.endRipHi, blockInstrs, blk.slot, dExit, dLoop);
          }
        }
      b.end(); // mainLoop
    b.end(); // blkExit

    emitSpillGprs();
    b.lget(L_EXEC);

    const localFuncs = [];
    if (usesMulHi) {
      // Local index 5: V8 TurboFan inlines local mul64SignedHi straight into the hot loop (zero cross-module call!)
      localFuncs.push(makeMul64SignedHiFunc());
    }
    localFuncs.push({
      params: [VAL_I32, VAL_I32],
      results: [VAL_I32],
      locals: [
        { count: 28, type: VAL_I64 }, // locals 2..29
        { count: 14, type: VAL_I32 }, // locals 30..43
        { count: 2,  type: VAL_F64 }, // locals 44..45
      ],
      bodyBytes: b.toUint8Array(),
      exportName: 'run',
    });

    const wasmBytes = buildWasmModule({
      memPagesMin: L.totalPages,
      memPagesMax: L.totalPages,
      importedFuncs: [
        { module: 'rt', name: 'syncCf', params: [VAL_I32, VAL_I32, VAL_I32, VAL_I64, VAL_I64, VAL_I64], results: [VAL_I32] },
        { module: 'rt', name: 'matFlags', params: [VAL_I32, VAL_I32, VAL_I32, VAL_I64, VAL_I64, VAL_I64], results: [VAL_I32] },
        { module: 'rt', name: 'evalCond', params: [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I64, VAL_I64, VAL_I64], results: [VAL_I32] },
        { module: 'rt', name: 'tlbFast', params: [VAL_I64, VAL_I32, VAL_I32], results: [VAL_I32] },
        { module: 'rt', name: 'mul64SignedHi', params: [VAL_I64, VAL_I64], results: [VAL_I64] },
      ],
      funcs: localFuncs,
    });

    const mod = new WebAssembly.Module(wasmBytes);
    const inst = new WebAssembly.Instance(mod, { env: { mem: this.mem.wasmMemory }, rt: this.masterExports });
    return { wasmBytes, run: inst.exports.run };
  }
}
