/**
 * Prototype 1: Clean-room batched WebAssembly x86-64 decoded-block interpreter.
 *
 * Runs full bursts of up to `maxSteps` decoded instructions from DecodeCache
 * inside a single WebAssembly call using shared WebAssembly.Memory (RAM, TLB,
 * codePages, pageEpoch, DecodeCache, and CPU state).
 *
 * Zero JS eval, zero third-party deps, zero game-specific logic.
 * Exits cleanly before mutating architectural state on any unsupported op,
 * TLB miss, page-crossing access, MMIO/VGA access, or SMC code-page write.
 */

import { ByteBuf, OP, VAL_I32, VAL_I64, BLOCK_VOID, buildWasmModule } from './wasm-asm.js';
import {
  FLAG_CF, FLAG_PF, FLAG_ZF, FLAG_SF, FLAG_DF, FLAG_OF, ARITH_FLAGS_MASK,
  LF_NONE, LF_ADD64, LF_SUB64, LF_LOGIC64, LF_INC64, LF_DEC64,
  LF_ADD32, LF_SUB32, LF_LOGIC32, LF_LOGIC8,
  makeSyncCfFunc, makeMatFlagsFunc, makeEvalCondFunc, makeTlbFastFunc, makeMul64SignedHiFunc,
} from './wasm-flags.js';
import {
  EXIT_BUDGET, EXIT_RIP, EXIT_SLOW_OP,
} from './wasm-state.js';
import {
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
  OP_IMUL64_1OP, OP_BT_M_IMM, OP_TEST8_RR, OP_TEST32_RI, OP_INC_M64, OP_DEC_M64,
  OP_CMP64_RR_JCC, OP_CMP64_RI_JCC, OP_TEST64_RR_JCC,
  OP_RDTSC, OP_PUSH_IMM,
  BLOCK_TABLE_MASK,
  EA_BASE_DISP, EA_BASE_IDX_DISP, EA_IDX_DISP, EA_DISP_ONLY, EA_RIP_REL,
  SEG_FS, SEG_GS,
} from '../core/cpu/decode-cache.js';

const NUM_OP_KINDS = 93;

/**
 * Helper function inside Wasm module:
 *   calcEa(packed: i32, disp: i32, nextRipLo: i32, curRipHi: i32) -> i64
 */
function makeCalcEaFunc(L) {
  const b = new ByteBuf(512);
  // Params: 0=packed, 1=disp, 2=nextRipLo, 3=curRipHi
  // Locals: 4=mode(i32), 5=seg(i32), 6=ea(i64)
  const loadGprByExpr = (emitRegIdx) => {
    emitRegIdx();
    b.i32c(3); b.u8(OP.I32_SHL);
    b.memOp(OP.I64_LOAD, 3, L.offGpr);
  };

  b.lget(0); b.i32c(20); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.lset(4);

  // Fast common case: mode == EA_BASE_DISP (1)
  b.lget(4); b.i32c(EA_BASE_DISP); b.u8(OP.I32_EQ);
  b.if_();
    loadGprByExpr(() => { b.lget(0); b.i32c(8); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); });
    b.lget(1); b.u8(OP.I64_EXTEND_I32_S);
    b.u8(OP.I64_ADD);
    b.lset(6);
  b.else_();
  b.lget(4); b.i32c(EA_BASE_IDX_DISP); b.u8(OP.I32_EQ);
  b.if_();
    loadGprByExpr(() => { b.lget(0); b.i32c(8); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); });
    loadGprByExpr(() => { b.lget(0); b.i32c(12); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); });
    b.lget(0); b.i32c(16); b.u8(OP.I32_SHR_U); b.i32c(3); b.u8(OP.I32_AND);
    b.u8(OP.I64_EXTEND_I32_U);
    b.u8(OP.I64_SHL);
    b.u8(OP.I64_ADD);
    b.lget(1); b.u8(OP.I64_EXTEND_I32_S);
    b.u8(OP.I64_ADD);
    b.lset(6);
  b.else_();
  b.lget(4); b.i32c(EA_RIP_REL); b.u8(OP.I32_EQ);
  b.if_();
    // nextRip64 = (i64(curRipHi) << 32) | u32(nextRipLo) + sext(disp)
    b.lget(3); b.u8(OP.I64_EXTEND_I32_U); b.i64c32(32); b.u8(OP.I64_SHL);
    b.lget(2); b.u8(OP.I64_EXTEND_I32_U); b.u8(OP.I64_OR);
    b.lget(1); b.u8(OP.I64_EXTEND_I32_S); b.u8(OP.I64_ADD);
    b.lset(6);
  b.else_();
  b.lget(4); b.i32c(EA_IDX_DISP); b.u8(OP.I32_EQ);
  b.if_();
    loadGprByExpr(() => { b.lget(0); b.i32c(12); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); });
    b.lget(0); b.i32c(16); b.u8(OP.I32_SHR_U); b.i32c(3); b.u8(OP.I32_AND);
    b.u8(OP.I64_EXTEND_I32_U);
    b.u8(OP.I64_SHL);
    b.lget(1); b.u8(OP.I64_EXTEND_I32_S); b.u8(OP.I64_ADD);
    b.lset(6);
  b.else_();
    // EA_DISP_ONLY (4)
    b.lget(1); b.u8(OP.I64_EXTEND_I32_S); b.lset(6);
  b.end(); b.end(); b.end(); b.end();

  // Segment override (FS=1, GS=2)
  b.lget(0); b.i32c(18); b.u8(OP.I32_SHR_U); b.i32c(3); b.u8(OP.I32_AND); b.ltee(5);
  b.if_();
    b.lget(5); b.i32c(SEG_FS); b.u8(OP.I32_EQ);
    b.if_();
      b.lget(6); b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offFsBase); b.u8(OP.I64_ADD); b.lset(6);
    b.else_();
      b.lget(5); b.i32c(SEG_GS); b.u8(OP.I32_EQ);
      b.if_();
        b.lget(6); b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offGsBase); b.u8(OP.I64_ADD); b.lset(6);
      b.end();
    b.end();
  b.end();

  b.lget(6);
  return {
    params: [VAL_I32, VAL_I32, VAL_I32, VAL_I32],
    results: [VAL_I64],
    locals: [{ count: 2, type: VAL_I32 }, { count: 1, type: VAL_I64 }],
    bodyBytes: b.toUint8Array(),
  };
}

/**
 * Helper function inside Wasm module:
 *   lookupSlot(rip: i64, mapEpoch: i32) -> i32 (slot >= 0 or -1)
 */
function makeLookupSlotFunc(L) {
  const b = new ByteBuf(256);
  // Params: 0=rip(i64), 1=mapEpoch(i32)
  // Locals (i32): 2=slot, 3=p1, 4=p2
  // h = imul(ripLo ^ imul(ripHi, 0x9e3779b1), 0x45d9f3b)
  // h = imul(h ^ (h >>> 16), 0x85ebca6b)
  // slot = (h >>> 18) & BLOCK_TABLE_MASK
  b.lget(0); b.u8(OP.I32_WRAP_I64);
  b.lget(0); b.i64c32(32); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64);
  b.i32c(0x9e3779b1 | 0); b.u8(OP.I32_MUL);
  b.u8(OP.I32_XOR);
  b.i32c(0x45d9f3b); b.u8(OP.I32_MUL);
  b.ltee(2);
  b.lget(2); b.i32c(16); b.u8(OP.I32_SHR_U); b.u8(OP.I32_XOR);
  b.i32c(0x85ebca6b | 0); b.u8(OP.I32_MUL);
  b.i32c(18); b.u8(OP.I32_SHR_U);
  b.i32c(BLOCK_TABLE_MASK); b.u8(OP.I32_AND);
  b.ltee(2);

  // bValid[slot] != 0
  b.memOp(OP.I32_LOAD8_U, 0, L.offBValid);
  b.u8(OP.I32_EQZ);
  b.if_(); b.i32c(-1); b.u8(OP.RETURN); b.end();

  // bRip64[slot] == rip
  b.lget(2); b.i32c(3); b.u8(OP.I32_SHL);
  b.memOp(OP.I64_LOAD, 3, L.offBRip64);
  b.lget(0); b.u8(OP.I64_NE);
  b.if_(); b.i32c(-1); b.u8(OP.RETURN); b.end();

  // bMapEpoch[slot] == mapEpoch
  b.lget(2); b.i32c(2); b.u8(OP.I32_SHL);
  b.memOp(OP.I32_LOAD, 2, L.offBMapEpoch);
  b.lget(1); b.u8(OP.I32_NE);
  b.if_(); b.i32c(-1); b.u8(OP.RETURN); b.end();

  // pageEpoch[bPhysP1[slot]] == bEpoch1[slot]
  b.lget(2); b.i32c(2); b.u8(OP.I32_SHL);
  b.memOp(OP.I32_LOAD, 2, L.offBPhysP1);
  b.i32c(2); b.u8(OP.I32_SHL);
  b.memOp(OP.I32_LOAD, 2, L.offPageEpoch);
  b.lget(2); b.i32c(2); b.u8(OP.I32_SHL);
  b.memOp(OP.I32_LOAD, 2, L.offBEpoch1);
  b.u8(OP.I32_NE);
  b.if_(); b.i32c(-1); b.u8(OP.RETURN); b.end();

  // p2 = bPhysP2[slot]; if (p2 >= 0 && pageEpoch[p2] != bEpoch2[slot]) return -1
  b.lget(2); b.i32c(2); b.u8(OP.I32_SHL);
  b.memOp(OP.I32_LOAD, 2, L.offBPhysP2);
  b.ltee(4);
  b.i32c(0); b.u8(OP.I32_GE_S);
  b.if_();
    b.lget(4); b.i32c(2); b.u8(OP.I32_SHL);
    b.memOp(OP.I32_LOAD, 2, L.offPageEpoch);
    b.lget(2); b.i32c(2); b.u8(OP.I32_SHL);
    b.memOp(OP.I32_LOAD, 2, L.offBEpoch2);
    b.u8(OP.I32_NE);
    b.if_(); b.i32c(-1); b.u8(OP.RETURN); b.end();
  b.end();

  b.lget(2);
  return {
    params: [VAL_I64, VAL_I32],
    results: [VAL_I32],
    locals: [{ count: 3, type: VAL_I32 }],
    bodyBytes: b.toUint8Array(),
  };
}

/**
 * Helper functions for 8-bit register read/write (handles AH/CH/DH/BH when !hasRex).
 */
function makeGetReg8Func(L) {
  const b = new ByteBuf(128);
  // Params: 0=idx(i32), 1=hasRex(i32) -> i32 (0..255)
  b.lget(1); b.u8(OP.I32_EQZ);
  b.lget(0); b.i32c(4); b.u8(OP.I32_GE_U); b.u8(OP.I32_AND);
  b.lget(0); b.i32c(7); b.u8(OP.I32_LE_U); b.u8(OP.I32_AND);
  b.if_(VAL_I32);
    b.lget(0); b.i32c(4); b.u8(OP.I32_SUB); b.i32c(3); b.u8(OP.I32_SHL);
    b.memOp(OP.I32_LOAD8_U, 0, L.offGpr + 1);
  b.else_();
    b.lget(0); b.i32c(3); b.u8(OP.I32_SHL);
    b.memOp(OP.I32_LOAD8_U, 0, L.offGpr);
  b.end();
  return { params: [VAL_I32, VAL_I32], results: [VAL_I32], locals: [], bodyBytes: b.toUint8Array() };
}

function makeSetReg8Func(L) {
  const b = new ByteBuf(128);
  // Params: 0=idx(i32), 1=val(i32), 2=hasRex(i32)
  b.lget(2); b.u8(OP.I32_EQZ);
  b.lget(0); b.i32c(4); b.u8(OP.I32_GE_U); b.u8(OP.I32_AND);
  b.lget(0); b.i32c(7); b.u8(OP.I32_LE_U); b.u8(OP.I32_AND);
  b.if_();
    b.lget(0); b.i32c(4); b.u8(OP.I32_SUB); b.i32c(3); b.u8(OP.I32_SHL);
    b.lget(1);
    b.memOp(OP.I32_STORE8, 0, L.offGpr + 1);
  b.else_();
    b.lget(0); b.i32c(3); b.u8(OP.I32_SHL);
    b.lget(1);
    b.memOp(OP.I32_STORE8, 0, L.offGpr);
  b.end();
  return { params: [VAL_I32, VAL_I32, VAL_I32], results: [], locals: [], bodyBytes: b.toUint8Array() };
}

/**
 * Build and instantiate the Prototype 1 batched Wasm interpreter bound to `mem.wasmMemory`.
 */
export function createWasmInterpreter(mem) {
  const L = mem.wasmLayout;
  const FN_SYNC_CF   = 0;
  const FN_MAT_FLAGS = 1;
  const FN_EVAL_COND = 2;
  const FN_TLB_FAST  = 3;
  const FN_MUL64_HI  = 4;
  const FN_CALC_EA   = 5;
  const FN_LOOKUP    = 6;
  const FN_GET_R8    = 7;
  const FN_SET_R8    = 8;

  const b = new ByteBuf(16384);

  // Params of run(startSlot: i32, maxSteps: i32) -> i32 (executed)
  const P_SLOT     = 0;
  const P_MAXSTEPS = 1;

  // i32 locals (2..21)
  const L_EXEC     = 2;
  const L_SLOT     = 3;
  const L_BASE     = 4;
  const L_ENDBASE  = 5;
  const L_OPBYTE   = 6;  // base << 2 (byte offset into opsPool)
  const L_KIND     = 7;
  const L_PACKED   = 8;
  const L_RFLAGS   = 9;
  const L_LFOP     = 10;
  const L_LFCIN    = 11;
  const L_MAPEPOCH = 12;
  const L_CHAINGEN = 13;
  const L_CURRIPHI = 14;
  const L_TMP1     = 15;
  const L_TMP2     = 16;
  const L_TMP3     = 17;
  const L_PHYS     = 18;
  const L_EXITRSN  = 19;
  const L_TMP4     = 20;
  const L_TAKEN    = 21;

  // i64 locals (22..33)
  const L_LFA      = 22;
  const L_LFB      = 23;
  const L_LFRES    = 24;
  const L_EA       = 25;
  const L_V1       = 26;
  const L_V2       = 27;
  const L_RES64    = 28;
  const L_EXITRIP  = 29;
  const L_TSCBASE  = 30;
  const L_NSPERINS = 31;
  const L_TARGET   = 32;
  const L_V3       = 33;

  // Convenience emitters
  const gprAddr = (regLocal) => { b.lget(regLocal); b.i32c(3); b.u8(OP.I32_SHL); };
  const loadGpr = (regLocal) => { gprAddr(regLocal); b.memOp(OP.I64_LOAD, 3, L.offGpr); };
  const storeGpr = (regLocal, emitVal) => { gprAddr(regLocal); emitVal(); b.memOp(OP.I64_STORE, 3, L.offGpr); };
  const loadGprConst = (regIdx) => { b.i32c(regIdx * 8); b.memOp(OP.I64_LOAD, 3, L.offGpr); };
  const storeGprConst = (regIdx, emitVal) => { b.i32c(regIdx * 8); emitVal(); b.memOp(OP.I64_STORE, 3, L.offGpr); };

  const loadOpField = (wordIdx) => {
    b.lget(L_OPBYTE);
    b.memOp(OP.I32_LOAD, 2, L.offOpsPool + wordIdx * 4);
  };
  const emitCurOpRip64 = () => {
    b.lget(L_CURRIPHI); b.u8(OP.I64_EXTEND_I32_U); b.i64c32(32); b.u8(OP.I64_SHL);
    loadOpField(6); b.u8(OP.I64_EXTEND_I32_U); b.u8(OP.I64_OR);
  };
  const emitCalcEaToLocal = () => {
    b.lget(L_PACKED);
    loadOpField(2); // disp
    loadOpField(6); loadOpField(5); b.u8(OP.I32_ADD); // nextRipLo
    b.lget(L_CURRIPHI);
    b.u8(OP.CALL); b.uleb(FN_CALC_EA);
    b.lset(L_EA);
  };
  const emitTlbOrBail = (addrLocal, maxOff, isWrite, exitDepth) => {
    b.lget(addrLocal); b.i32c(maxOff); b.i32c(isWrite);
    b.u8(OP.CALL); b.uleb(FN_TLB_FAST);
    b.ltee(L_PHYS);
    b.i32c(0); b.u8(OP.I32_LT_S);
    b.if_();
      emitCurOpRip64(); b.lset(L_EXITRIP);
      b.i32c(EXIT_SLOW_OP); b.lset(L_EXITRSN);
      b.br(exitDepth + 1); // +1 for the `if_` block!
    b.end();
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

  // Load initial state from stateBase
  b.i32c(0); b.lset(L_EXEC);
  b.lget(P_SLOT); b.lset(L_SLOT);
  b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offRflags); b.lset(L_RFLAGS);
  b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offLfOp); b.lset(L_LFOP);
  b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offLfCin); b.lset(L_LFCIN);
  b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offLfA); b.lset(L_LFA);
  b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offLfB); b.lset(L_LFB);
  b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offLfRes); b.lset(L_LFRES);
  b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offMapEpoch); b.lset(L_MAPEPOCH);
  b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offChainGen); b.lset(L_CHAINGEN);
  b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offTscBase); b.lset(L_TSCBASE);
  b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offNsPerInstr); b.lset(L_NSPERINS);
  b.i32c(0); b.memOp(OP.I64_LOAD, 3, L.offRip); b.lset(L_EXITRIP);
  b.i32c(EXIT_BUDGET); b.lset(L_EXITRSN);

  // Load initial block bounds & curRipHi from startSlot
  b.lget(L_SLOT); b.i32c(2); b.u8(OP.I32_SHL); b.memOp(OP.I32_LOAD, 2, L.offBStartBase); b.lset(L_BASE);
  b.lget(L_SLOT); b.i32c(2); b.u8(OP.I32_SHL); b.memOp(OP.I32_LOAD, 2, L.offBEndBase); b.lset(L_ENDBASE);
  b.lget(L_SLOT); b.i32c(3); b.u8(OP.I32_SHL); b.memOp(OP.I32_LOAD, 2, L.offBRip64 + 4); b.lset(L_CURRIPHI);

  // Helper: chain to target RIP (L_TARGET) using bTakenSlot/bFallSlot or lookupSlot.
  // Called at depth `dExit` to `blkExit` and `dLoop` to `mainLoop`.
  const emitChainToTarget = (useLink, isTakenLink, dExit, dLoop) => {
    // If executed >= maxSteps -> EXIT_BUDGET at L_TARGET
    b.lget(L_EXEC); b.lget(P_MAXSTEPS); b.u8(OP.I32_GE_S);
    b.if_();
      b.lget(L_TARGET); b.lset(L_EXITRIP);
      b.i32c(EXIT_BUDGET); b.lset(L_EXITRSN);
      b.br(dExit + 1);
    b.end();

    if (useLink) {
      const offSlot = isTakenLink ? L.offBTakenSlot : L.offBFallSlot;
      const offVer  = isTakenLink ? L.offBTakenVer  : L.offBFallVer;
      const offGen  = isTakenLink ? L.offBTakenGen  : L.offBFallGen;
      // Fast link check: nextSlot = bTakenSlot[curSlot]; valid if nextSlot >= 0 && bTakenGen[curSlot] == chainGen && bSlotVer[nextSlot] == bTakenVer[curSlot]
      b.lget(L_SLOT); b.i32c(2); b.u8(OP.I32_SHL); b.ltee(L_TMP1);
      b.memOp(OP.I32_LOAD, 2, offSlot); b.ltee(L_TMP2);
      b.i32c(0); b.u8(OP.I32_GE_S);
      b.if_();
        b.lget(L_TMP1); b.memOp(OP.I32_LOAD, 2, offGen); b.lget(L_CHAINGEN); b.u8(OP.I32_EQ);
        b.if_();
          b.lget(L_TMP2); b.i32c(2); b.u8(OP.I32_SHL); b.memOp(OP.I32_LOAD, 2, L.offBSlotVer);
          b.lget(L_TMP1); b.memOp(OP.I32_LOAD, 2, offVer); b.u8(OP.I32_EQ);
          b.if_();
            // Direct chain hit!
            b.lget(L_TMP2); b.lset(L_SLOT);
            b.lget(L_TMP2); b.i32c(2); b.u8(OP.I32_SHL); b.ltee(L_TMP3);
            b.memOp(OP.I32_LOAD, 2, L.offBStartBase); b.lset(L_BASE);
            b.lget(L_TMP3); b.memOp(OP.I32_LOAD, 2, L.offBEndBase); b.lset(L_ENDBASE);
            b.lget(L_TARGET); b.i64c32(32); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64); b.lset(L_CURRIPHI);
            b.br(dLoop + 3);
          b.end();
        b.end();
      b.end();
    }

    // Fallback: direct DecodeCache lookupSlot(L_TARGET, L_MAPEPOCH)
    b.lget(L_TARGET); b.lget(L_MAPEPOCH);
    b.u8(OP.CALL); b.uleb(FN_LOOKUP);
    b.ltee(L_TMP2);
    b.i32c(0); b.u8(OP.I32_GE_S);
    b.if_();
      if (useLink) {
        const offSlot = isTakenLink ? L.offBTakenSlot : L.offBFallSlot;
        const offVer  = isTakenLink ? L.offBTakenVer  : L.offBFallVer;
        const offGen  = isTakenLink ? L.offBTakenGen  : L.offBFallGen;
        // Opportunistically cache direct link in DecodeCache!
        b.lget(L_SLOT); b.i32c(2); b.u8(OP.I32_SHL); b.ltee(L_TMP1);
        b.lget(L_TMP2); b.memOp(OP.I32_STORE, 2, offSlot);
        b.lget(L_TMP1); b.lget(L_TMP2); b.i32c(2); b.u8(OP.I32_SHL); b.memOp(OP.I32_LOAD, 2, L.offBSlotVer);
        b.memOp(OP.I32_STORE, 2, offVer);
        b.lget(L_TMP1); b.lget(L_CHAINGEN); b.memOp(OP.I32_STORE, 2, offGen);
      }
      b.lget(L_TMP2); b.lset(L_SLOT);
      b.lget(L_TMP2); b.i32c(2); b.u8(OP.I32_SHL); b.ltee(L_TMP3);
      b.memOp(OP.I32_LOAD, 2, L.offBStartBase); b.lset(L_BASE);
      b.lget(L_TMP3); b.memOp(OP.I32_LOAD, 2, L.offBEndBase); b.lset(L_ENDBASE);
      b.lget(L_TARGET); b.i64c32(32); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64); b.lset(L_CURRIPHI);
      b.br(dLoop + 1);
    b.end();

    // DecodeCache miss -> exit cleanly to JS at L_TARGET
    b.lget(L_TARGET); b.lset(L_EXITRIP);
    b.i32c(EXIT_RIP); b.lset(L_EXITRSN);
    b.br(dExit);
  };

  // Structured handler cases for br_table dispatch
  const handlers = new Map();
  // Each handler is called with (dNext, dExit, dLoop):
  //   br(dNext): normal op completed -> increment executed, advance base += 8, check endBase/maxSteps
  //   br(dExit): exit entire run() cleanly (L_EXITRIP, L_EXITRSN already set)
  //   br(dLoop): jump straight to next loop iteration (for branches that already updated executed/slot/base/endBase!)

  handlers.set(OP_NOP, (dNext) => { b.br(dNext); });

  handlers.set(OP_MOV_R64_R64, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP2);
    storeGpr(L_TMP1, () => loadGpr(L_TMP2));
    b.br(dNext);
  });

  handlers.set(OP_MOV_R32_R32, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP2);
    storeGpr(L_TMP1, () => { gprAddr(L_TMP2); b.memOp(OP.I64_LOAD32_U, 2, L.offGpr); });
    b.br(dNext);
  });

  handlers.set(OP_MOV_R64_IMM32, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => { loadOpField(3); b.u8(OP.I64_EXTEND_I32_S); });
    b.br(dNext);
  });

  handlers.set(OP_MOV_R64_IMM64, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => { b.lget(L_OPBYTE); b.memOp(OP.I64_LOAD, 2, L.offOpsPool + 12); });
    b.br(dNext);
  });

  handlers.set(OP_MOV_R32_IMM32, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => { loadOpField(3); b.u8(OP.I64_EXTEND_I32_U); });
    b.br(dNext);
  });

  handlers.set(OP_MOV_R8_IMM8, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND);
    loadOpField(3);
    b.lget(L_PACKED); b.i32c(23); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
    b.u8(OP.CALL); b.uleb(FN_SET_R8);
    b.br(dNext);
  });

  handlers.set(OP_MOV_R8_R8, (dNext) => {
    b.lget(L_PACKED); b.i32c(23); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TMP3);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND);
    b.lget(L_TMP3); b.u8(OP.CALL); b.uleb(FN_GET_R8);
    b.lget(L_TMP3); b.u8(OP.CALL); b.uleb(FN_SET_R8);
    b.br(dNext);
  });

  handlers.set(OP_LEA_R64, (dNext) => {
    emitCalcEaToLocal();
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => b.lget(L_EA));
    b.br(dNext);
  });

  handlers.set(OP_MOV_R64_M64, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4088, 0, dExit);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => { b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); });
    b.br(dNext);
  });

  handlers.set(OP_MOV_M64_R64, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4088, 1, dExit);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PHYS); loadGpr(L_TMP1); b.memOp(OP.I64_STORE, 0, 0);
    b.br(dNext);
  });

  handlers.set(OP_MOV_R32_M32, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4092, 0, dExit);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => { b.lget(L_PHYS); b.memOp(OP.I64_LOAD32_U, 0, 0); });
    b.br(dNext);
  });

  handlers.set(OP_MOVSXD_R64_M32, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4092, 0, dExit);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => { b.lget(L_PHYS); b.memOp(OP.I64_LOAD32_S, 0, 0); });
    b.br(dNext);
  });

  handlers.set(OP_MOV_M32_R32, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4092, 1, dExit);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PHYS); gprAddr(L_TMP1); b.memOp(OP.I32_LOAD, 2, L.offGpr); b.memOp(OP.I32_STORE, 0, 0);
    b.br(dNext);
  });

  handlers.set(OP_MOV_R16_M16, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4094, 0, dExit);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    gprAddr(L_TMP1); b.lget(L_PHYS); b.memOp(OP.I32_LOAD16_U, 0, 0); b.memOp(OP.I32_STORE16, 1, L.offGpr);
    b.br(dNext);
  });

  handlers.set(OP_MOV_M16_R16, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4094, 1, dExit);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PHYS); gprAddr(L_TMP1); b.memOp(OP.I32_LOAD16_U, 1, L.offGpr); b.memOp(OP.I32_STORE16, 0, 0);
    b.br(dNext);
  });

  handlers.set(OP_MOV_R8_M8, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4095, 0, dExit);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND);
    b.lget(L_PHYS); b.memOp(OP.I32_LOAD8_U, 0, 0);
    b.lget(L_PACKED); b.i32c(23); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
    b.u8(OP.CALL); b.uleb(FN_SET_R8);
    b.br(dNext);
  });

  handlers.set(OP_MOV_M8_R8, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4095, 1, dExit);
    b.lget(L_PHYS);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND);
    b.lget(L_PACKED); b.i32c(23); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
    b.u8(OP.CALL); b.uleb(FN_GET_R8);
    b.memOp(OP.I32_STORE8, 0, 0);
    b.br(dNext);
  });

  handlers.set(OP_MOV_M64_IMM32, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4088, 1, dExit);
    b.lget(L_PHYS); loadOpField(3); b.u8(OP.I64_EXTEND_I32_S); b.memOp(OP.I64_STORE, 0, 0);
    b.br(dNext);
  });

  handlers.set(OP_MOV_M32_IMM32, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4092, 1, dExit);
    b.lget(L_PHYS); loadOpField(3); b.memOp(OP.I32_STORE, 0, 0);
    b.br(dNext);
  });

  handlers.set(OP_MOV_M8_IMM8, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4095, 1, dExit);
    b.lget(L_PHYS); loadOpField(3); b.memOp(OP.I32_STORE8, 0, 0);
    b.br(dNext);
  });

  handlers.set(OP_MOVZX_R64_M8, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4095, 0, dExit);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => { b.lget(L_PHYS); b.memOp(OP.I64_LOAD8_U, 0, 0); });
    b.br(dNext);
  });

  handlers.set(OP_MOVZX_R64_M16, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4094, 0, dExit);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => { b.lget(L_PHYS); b.memOp(OP.I64_LOAD16_U, 0, 0); });
    b.br(dNext);
  });

  handlers.set(OP_MOVZX_R64_R8, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => {
      b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND);
      b.lget(L_PACKED); b.i32c(23); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
      b.u8(OP.CALL); b.uleb(FN_GET_R8);
      b.u8(OP.I64_EXTEND_I32_U);
    });
    b.br(dNext);
  });

  handlers.set(OP_MOVZX_R64_R16, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP2);
    storeGpr(L_TMP1, () => { gprAddr(L_TMP2); b.memOp(OP.I64_LOAD16_U, 1, L.offGpr); });
    b.br(dNext);
  });

  handlers.set(OP_MOVSXD_R64_R32, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP2);
    storeGpr(L_TMP1, () => { gprAddr(L_TMP2); b.memOp(OP.I64_LOAD32_S, 2, L.offGpr); });
    b.br(dNext);
  });

  handlers.set(OP_MOVSX_R64_M8, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4095, 0, dExit);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => { b.lget(L_PHYS); b.memOp(OP.I64_LOAD8_S, 0, 0); });
    b.br(dNext);
  });

  handlers.set(OP_MOVSX_R64_M16, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4094, 0, dExit);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => { b.lget(L_PHYS); b.memOp(OP.I64_LOAD16_S, 0, 0); });
    b.br(dNext);
  });

  handlers.set(OP_MOVSX_R64_R8, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => {
      b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND);
      b.lget(L_PACKED); b.i32c(23); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
      b.u8(OP.CALL); b.uleb(FN_GET_R8);
      b.i32c(24); b.u8(OP.I32_SHL); b.i32c(24); b.u8(OP.I32_SHR_S);
      b.u8(OP.I64_EXTEND_I32_S);
    });
    b.br(dNext);
  });

  handlers.set(OP_MOVSX_R64_R16, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP2);
    storeGpr(L_TMP1, () => { gprAddr(L_TMP2); b.memOp(OP.I64_LOAD16_S, 1, L.offGpr); });
    b.br(dNext);
  });

  handlers.set(OP_NOT_R64, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => { loadGpr(L_TMP1); b.i64c(-1, -1); b.u8(OP.I64_XOR); });
    b.br(dNext);
  });

  handlers.set(OP_NEG_R64, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    loadGpr(L_TMP1); b.lset(L_LFB);
    b.i64c32(0); b.lset(L_LFA);
    b.i64c32(0); b.lget(L_LFB); b.u8(OP.I64_SUB); b.ltee(L_LFRES);
    b.lset(L_RES64);
    storeGpr(L_TMP1, () => b.lget(L_RES64));
    b.i32c(LF_SUB64); b.lset(L_LFOP);
    b.i32c(0); b.lset(L_LFCIN);
    b.br(dNext);
  });

  handlers.set(OP_CDQE, (dNext) => {
    storeGprConst(0, () => { b.i32c(0); b.memOp(OP.I64_LOAD32_S, 2, L.offGpr); });
    b.br(dNext);
  });

  handlers.set(OP_CQO, (dNext) => {
    storeGprConst(2, () => { loadGprConst(0); b.i64c32(63); b.u8(OP.I64_SHR_S); });
    b.br(dNext);
  });

  handlers.set(OP_INC_R64, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    emitSyncCf();
    loadGpr(L_TMP1); b.ltee(L_LFA);
    b.i64c32(1); b.u8(OP.I64_ADD); b.lset(L_LFRES);
    storeGpr(L_TMP1, () => b.lget(L_LFRES));
    b.i32c(LF_INC64); b.lset(L_LFOP);
    b.br(dNext);
  });

  handlers.set(OP_DEC_R64, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    emitSyncCf();
    loadGpr(L_TMP1); b.ltee(L_LFA);
    b.i64c32(1); b.u8(OP.I64_SUB); b.lset(L_LFRES);
    storeGpr(L_TMP1, () => b.lget(L_LFRES));
    b.i32c(LF_DEC64); b.lset(L_LFOP);
    b.br(dNext);
  });

  handlers.set(OP_INC_M64, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4088, 1, dExit);
    emitSyncCf();
    b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.ltee(L_LFA);
    b.i64c32(1); b.u8(OP.I64_ADD); b.lset(L_LFRES);
    b.lget(L_PHYS); b.lget(L_LFRES); b.memOp(OP.I64_STORE, 0, 0);
    b.i32c(LF_INC64); b.lset(L_LFOP);
    b.br(dNext);
  });

  handlers.set(OP_DEC_M64, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4088, 1, dExit);
    emitSyncCf();
    b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.ltee(L_LFA);
    b.i64c32(1); b.u8(OP.I64_SUB); b.lset(L_LFRES);
    b.lget(L_PHYS); b.lget(L_LFRES); b.memOp(OP.I64_STORE, 0, 0);
    b.i32c(LF_DEC64); b.lset(L_LFOP);
    b.br(dNext);
  });

  // Shared 64-bit ALU core: expects L_V1 (a), L_V2 (b), L_TMP2 (sub 0..7); outputs L_RES64 + updates lazy flags
  const emitAlu64Core = () => {
    b.lget(L_V1); b.lset(L_LFA);
    b.lget(L_V2); b.lset(L_LFB);
    b.block();
      b.block(); b.block(); b.block(); b.block(); b.block(); b.block(); b.block(); b.block();
        b.lget(L_TMP2);
        b.brTable([0, 1, 2, 3, 4, 5, 6, 7], 0);
      b.end(); // 0: ADD
        b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_ADD); b.lset(L_RES64);
        b.i32c(LF_ADD64); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN); b.br(7);
      b.end(); // 1: OR
        b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_OR); b.lset(L_RES64);
        b.i32c(LF_LOGIC64); b.lset(L_LFOP); b.br(6);
      b.end(); // 2: ADC
        emitSyncCf();
        b.lget(L_RFLAGS); b.i32c(1); b.u8(OP.I32_AND); b.ltee(L_LFCIN);
        b.u8(OP.I64_EXTEND_I32_U);
        b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_ADD); b.u8(OP.I64_ADD); b.lset(L_RES64);
        b.i32c(LF_ADD64); b.lset(L_LFOP); b.br(5);
      b.end(); // 3: SBB
        emitSyncCf();
        b.lget(L_RFLAGS); b.i32c(1); b.u8(OP.I32_AND); b.ltee(L_LFCIN);
        b.u8(OP.I64_EXTEND_I32_U); b.lset(L_V3);
        b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_SUB); b.lget(L_V3); b.u8(OP.I64_SUB); b.lset(L_RES64);
        b.i32c(LF_SUB64); b.lset(L_LFOP); b.br(4);
      b.end(); // 4: AND
        b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_AND); b.lset(L_RES64);
        b.i32c(LF_LOGIC64); b.lset(L_LFOP); b.br(3);
      b.end(); // 5: SUB
        b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_SUB); b.lset(L_RES64);
        b.i32c(LF_SUB64); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN); b.br(2);
      b.end(); // 6: XOR
        b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_XOR); b.lset(L_RES64);
        b.i32c(LF_LOGIC64); b.lset(L_LFOP); b.br(1);
      b.end(); // 7: CMP
        b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_SUB); b.lset(L_RES64);
        b.i32c(LF_SUB64); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN);
    b.end();
    b.lget(L_RES64); b.lset(L_LFRES);
  };

  handlers.set(OP_ALU64_RR, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP3);
    b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.lset(L_TMP2);
    loadGpr(L_TMP1); b.lset(L_V1);
    loadGpr(L_TMP3); b.lset(L_V2);
    emitAlu64Core();
    b.lget(L_TMP2); b.i32c(7); b.u8(OP.I32_NE);
    b.if_(); storeGpr(L_TMP1, () => b.lget(L_RES64)); b.end();
    b.br(dNext);
  });

  handlers.set(OP_ALU64_RI, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.lset(L_TMP2);
    loadGpr(L_TMP1); b.lset(L_V1);
    loadOpField(3); b.u8(OP.I64_EXTEND_I32_S); b.lset(L_V2);
    emitAlu64Core();
    b.lget(L_TMP2); b.i32c(7); b.u8(OP.I32_NE);
    b.if_(); storeGpr(L_TMP1, () => b.lget(L_RES64)); b.end();
    b.br(dNext);
  });

  handlers.set(OP_ALU64_RM, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4088, 0, dExit);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.lset(L_TMP2);
    loadGpr(L_TMP1); b.lset(L_V1);
    b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_V2);
    emitAlu64Core();
    b.lget(L_TMP2); b.i32c(7); b.u8(OP.I32_NE);
    b.if_(); storeGpr(L_TMP1, () => b.lget(L_RES64)); b.end();
    b.br(dNext);
  });

  handlers.set(OP_ALU64_MR, (dNext, dExit) => {
    b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.lset(L_TMP2);
    emitCalcEaToLocal();
    // For CMP (sub=7), memory is only read (isWrite=0); otherwise isWrite=1!
    b.lget(L_EA); b.i32c(4088); b.lget(L_TMP2); b.i32c(7); b.u8(OP.I32_NE);
    b.u8(OP.CALL); b.uleb(FN_TLB_FAST); b.ltee(L_PHYS);
    b.i32c(0); b.u8(OP.I32_LT_S);
    b.if_(); emitCurOpRip64(); b.lset(L_EXITRIP); b.i32c(EXIT_SLOW_OP); b.lset(L_EXITRSN); b.br(dExit + 1); b.end();
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_V1);
    loadGpr(L_TMP1); b.lset(L_V2);
    emitAlu64Core();
    b.lget(L_TMP2); b.i32c(7); b.u8(OP.I32_NE);
    b.if_(); b.lget(L_PHYS); b.lget(L_RES64); b.memOp(OP.I64_STORE, 0, 0); b.end();
    b.br(dNext);
  });

  handlers.set(OP_ALU64_MI, (dNext, dExit) => {
    b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.lset(L_TMP2);
    emitCalcEaToLocal();
    b.lget(L_EA); b.i32c(4088); b.lget(L_TMP2); b.i32c(7); b.u8(OP.I32_NE);
    b.u8(OP.CALL); b.uleb(FN_TLB_FAST); b.ltee(L_PHYS);
    b.i32c(0); b.u8(OP.I32_LT_S);
    b.if_(); emitCurOpRip64(); b.lset(L_EXITRIP); b.i32c(EXIT_SLOW_OP); b.lset(L_EXITRSN); b.br(dExit + 1); b.end();
    b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_V1);
    loadOpField(3); b.u8(OP.I64_EXTEND_I32_S); b.lset(L_V2);
    emitAlu64Core();
    b.lget(L_TMP2); b.i32c(7); b.u8(OP.I32_NE);
    b.if_(); b.lget(L_PHYS); b.lget(L_RES64); b.memOp(OP.I64_STORE, 0, 0); b.end();
    b.br(dNext);
  });

  // Shared 32-bit ALU core: L_TMP3 = a32, L_TMP4 = b32, L_TMP2 = sub 0..7 -> L_TMP3 = res32
  const emitAlu32Core = () => {
    b.lget(L_TMP3); b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFA);
    b.lget(L_TMP4); b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFB);
    b.block();
      b.block(); b.block(); b.block(); b.block(); b.block(); b.block(); b.block(); b.block();
        b.lget(L_TMP2);
        b.brTable([0, 1, 2, 3, 4, 5, 6, 7], 0);
      b.end(); // 0: ADD
        b.lget(L_TMP3); b.lget(L_TMP4); b.u8(OP.I32_ADD); b.lset(L_TMP3);
        b.i32c(LF_ADD32); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN); b.br(7);
      b.end(); // 1: OR
        b.lget(L_TMP3); b.lget(L_TMP4); b.u8(OP.I32_OR); b.lset(L_TMP3);
        b.i32c(LF_LOGIC32); b.lset(L_LFOP); b.br(6);
      b.end(); // 2: ADC
        emitSyncCf();
        b.lget(L_RFLAGS); b.i32c(1); b.u8(OP.I32_AND); b.ltee(L_LFCIN);
        b.lget(L_TMP3); b.lget(L_TMP4); b.u8(OP.I32_ADD); b.u8(OP.I32_ADD); b.lset(L_TMP3);
        b.i32c(LF_ADD32); b.lset(L_LFOP); b.br(5);
      b.end(); // 3: SBB
        emitSyncCf();
        b.lget(L_RFLAGS); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_LFCIN);
        b.lget(L_TMP3); b.lget(L_TMP4); b.u8(OP.I32_SUB); b.lget(L_LFCIN); b.u8(OP.I32_SUB); b.lset(L_TMP3);
        b.i32c(LF_SUB32); b.lset(L_LFOP); b.br(4);
      b.end(); // 4: AND
        b.lget(L_TMP3); b.lget(L_TMP4); b.u8(OP.I32_AND); b.lset(L_TMP3);
        b.i32c(LF_LOGIC32); b.lset(L_LFOP); b.br(3);
      b.end(); // 5: SUB
        b.lget(L_TMP3); b.lget(L_TMP4); b.u8(OP.I32_SUB); b.lset(L_TMP3);
        b.i32c(LF_SUB32); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN); b.br(2);
      b.end(); // 6: XOR
        b.lget(L_TMP3); b.lget(L_TMP4); b.u8(OP.I32_XOR); b.lset(L_TMP3);
        b.i32c(LF_LOGIC32); b.lset(L_LFOP); b.br(1);
      b.end(); // 7: CMP
        b.lget(L_TMP3); b.lget(L_TMP4); b.u8(OP.I32_SUB); b.lset(L_TMP3);
        b.i32c(LF_SUB32); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN);
    b.end();
    b.lget(L_TMP3); b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
  };

  handlers.set(OP_ALU32_RR, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.lset(L_TMP2);
    gprAddr(L_TMP1); b.memOp(OP.I32_LOAD, 2, L.offGpr); b.lset(L_TMP3);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.i32c(3); b.u8(OP.I32_SHL);
    b.memOp(OP.I32_LOAD, 2, L.offGpr); b.lset(L_TMP4);
    emitAlu32Core();
    b.lget(L_TMP2); b.i32c(7); b.u8(OP.I32_NE);
    b.if_(); storeGpr(L_TMP1, () => { b.lget(L_TMP3); b.u8(OP.I64_EXTEND_I32_U); }); b.end();
    b.br(dNext);
  });

  handlers.set(OP_ALU32_RI, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.lset(L_TMP2);
    gprAddr(L_TMP1); b.memOp(OP.I32_LOAD, 2, L.offGpr); b.lset(L_TMP3);
    loadOpField(3); b.lset(L_TMP4);
    emitAlu32Core();
    b.lget(L_TMP2); b.i32c(7); b.u8(OP.I32_NE);
    b.if_(); storeGpr(L_TMP1, () => { b.lget(L_TMP3); b.u8(OP.I64_EXTEND_I32_U); }); b.end();
    b.br(dNext);
  });

  handlers.set(OP_TEST64_RR, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP2);
    loadGpr(L_TMP1); loadGpr(L_TMP2); b.u8(OP.I64_AND); b.lset(L_LFRES);
    b.i32c(LF_LOGIC64); b.lset(L_LFOP);
    b.br(dNext);
  });

  handlers.set(OP_TEST32_RR, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP2);
    gprAddr(L_TMP1); b.memOp(OP.I32_LOAD, 2, L.offGpr);
    gprAddr(L_TMP2); b.memOp(OP.I32_LOAD, 2, L.offGpr);
    b.u8(OP.I32_AND); b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
    b.i32c(LF_LOGIC32); b.lset(L_LFOP);
    b.br(dNext);
  });

  handlers.set(OP_TEST32_RI, (dNext) => {
    b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
    b.if_();
      loadGprConst(0); loadOpField(3); b.u8(OP.I64_EXTEND_I32_S); b.u8(OP.I64_AND); b.lset(L_LFRES);
      b.i32c(LF_LOGIC64); b.lset(L_LFOP);
    b.else_();
      b.i32c(0); b.memOp(OP.I32_LOAD, 2, L.offGpr); loadOpField(3); b.u8(OP.I32_AND);
      b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
      b.i32c(LF_LOGIC32); b.lset(L_LFOP);
    b.end();
    b.br(dNext);
  });

  handlers.set(OP_TEST8_RR, (dNext) => {
    b.lget(L_PACKED); b.i32c(23); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TMP3);
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lget(L_TMP3); b.u8(OP.CALL); b.uleb(FN_GET_R8);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lget(L_TMP3); b.u8(OP.CALL); b.uleb(FN_GET_R8);
    b.u8(OP.I32_AND); b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
    b.i32c(LF_LOGIC8); b.lset(L_LFOP);
    b.br(dNext);
  });

  handlers.set(OP_TEST8_RI, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND);
    b.lget(L_PACKED); b.i32c(23); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
    b.u8(OP.CALL); b.uleb(FN_GET_R8);
    loadOpField(3); b.i32c(0xff); b.u8(OP.I32_AND); b.u8(OP.I32_AND);
    b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
    b.i32c(LF_LOGIC8); b.lset(L_LFOP);
    b.br(dNext);
  });

  handlers.set(OP_TEST8_MI, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4095, 0, dExit);
    b.lget(L_PHYS); b.memOp(OP.I32_LOAD8_U, 0, 0);
    loadOpField(3); b.i32c(0xff); b.u8(OP.I32_AND); b.u8(OP.I32_AND);
    b.u8(OP.I64_EXTEND_I32_U); b.lset(L_LFRES);
    b.i32c(LF_LOGIC8); b.lset(L_LFOP);
    b.br(dNext);
  });

  handlers.set(OP_SHIFT64_RI, (dNext) => {
    loadOpField(3); b.ltee(L_TMP3); // cnt (0..63)
    b.if_();
      emitMatFlags();
      b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
      b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.lset(L_TMP2);
      loadGpr(L_TMP1); b.lset(L_V1);
      b.lget(L_TMP3); b.u8(OP.I64_EXTEND_I32_U); b.lset(L_V2); // cnt64
      // sub: 4=SHL, 5=SHR, 7=SAR, 0=ROL, 1=ROR
      b.lget(L_TMP2); b.i32c(4); b.u8(OP.I32_GE_U);
      b.if_();
        // SHL/SHR/SAR: updates all arith flags
        b.i32c(0); b.lset(L_TMP4); // of
        b.lget(L_TMP2); b.i32c(4); b.u8(OP.I32_EQ);
        b.if_(); // SHL
          b.lget(L_V1); b.i64c32(64); b.lget(L_V2); b.u8(OP.I64_SUB); b.u8(OP.I64_SHR_U);
          b.u8(OP.I32_WRAP_I64); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TAKEN); // cf
          b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_SHL); b.lset(L_RES64);
          b.lget(L_TMP3); b.i32c(1); b.u8(OP.I32_EQ);
          b.if_();
            b.lget(L_RES64); b.i64c32(63); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64);
            b.lget(L_TAKEN); b.u8(OP.I32_XOR); b.lset(L_TMP4);
          b.end();
        b.else_();
          b.lget(L_V1); b.lget(L_V2); b.i64c32(1); b.u8(OP.I64_SUB); b.u8(OP.I64_SHR_U);
          b.u8(OP.I32_WRAP_I64); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TAKEN); // cf
          b.lget(L_TMP2); b.i32c(5); b.u8(OP.I32_EQ);
          b.if_(); // SHR
            b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_SHR_U); b.lset(L_RES64);
            b.lget(L_TMP3); b.i32c(1); b.u8(OP.I32_EQ);
            b.if_(); b.lget(L_V1); b.i64c32(63); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64); b.lset(L_TMP4); b.end();
          b.else_(); // SAR
            b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_SHR_S); b.lset(L_RES64);
          b.end();
        b.end();
        storeGpr(L_TMP1, () => b.lget(L_RES64));
        // Update RFLAGS (CF, OF, ZF, SF, PF, AF=0)
        b.lget(L_RFLAGS); b.i32c(~ARITH_FLAGS_MASK); b.u8(OP.I32_AND);
        b.lget(L_TAKEN); b.u8(OP.I32_OR); // CF (bit 0)
        b.lget(L_TMP4); b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR); // OF (bit 11)
        b.lset(L_RFLAGS);
        b.lget(L_RES64); b.u8(OP.I64_EQZ);
        b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_ZF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
        b.lget(L_RES64); b.i64c32(0); b.u8(OP.I64_LT_S);
        b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_SF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
        b.lget(L_RES64); b.u8(OP.I32_WRAP_I64); b.i32c(0xff); b.u8(OP.I32_AND);
        b.u8(OP.I32_POPCNT); b.i32c(1); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ);
        b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_PF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
      b.else_();
        // ROL (0) / ROR (1)
        b.lget(L_TMP2); b.u8(OP.I32_EQZ);
        b.if_(); // ROL
          b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_ROTL); b.lset(L_RES64);
          b.lget(L_RES64); b.u8(OP.I32_WRAP_I64); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TAKEN);
          storeGpr(L_TMP1, () => b.lget(L_RES64));
          b.lget(L_RFLAGS); b.i32c(~FLAG_CF); b.u8(OP.I32_AND); b.lget(L_TAKEN); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
          b.lget(L_TMP3); b.i32c(1); b.u8(OP.I32_EQ);
          b.if_();
            b.lget(L_RFLAGS); b.i32c(~FLAG_OF); b.u8(OP.I32_AND);
            b.lget(L_RES64); b.i64c32(63); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64);
            b.lget(L_TAKEN); b.u8(OP.I32_XOR); b.i32c(11); b.u8(OP.I32_SHL);
            b.u8(OP.I32_OR); b.lset(L_RFLAGS);
          b.end();
        b.else_(); // ROR
          b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_ROTR); b.lset(L_RES64);
          b.lget(L_RES64); b.i64c32(63); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64); b.lset(L_TAKEN);
          storeGpr(L_TMP1, () => b.lget(L_RES64));
          b.lget(L_RFLAGS); b.i32c(~FLAG_CF); b.u8(OP.I32_AND); b.lget(L_TAKEN); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
          b.lget(L_TMP3); b.i32c(1); b.u8(OP.I32_EQ);
          b.if_();
            b.lget(L_RFLAGS); b.i32c(~FLAG_OF); b.u8(OP.I32_AND);
            b.lget(L_TAKEN);
            b.lget(L_RES64); b.i64c32(62); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64); b.i32c(1); b.u8(OP.I32_AND);
            b.u8(OP.I32_XOR); b.i32c(11); b.u8(OP.I32_SHL);
            b.u8(OP.I32_OR); b.lset(L_RFLAGS);
          b.end();
        b.end();
      b.end();
    b.end();
    b.br(dNext);
  });

  handlers.set(OP_SHIFT32_RI, (dNext) => {
    loadOpField(3); b.ltee(L_TMP3); // cnt (0..31)
    b.if_();
      emitMatFlags();
      b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
      b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.lset(L_TMP2);
      gprAddr(L_TMP1); b.memOp(OP.I32_LOAD, 2, L.offGpr); b.lset(L_PHYS); // val32
      b.lget(L_TMP2); b.i32c(4); b.u8(OP.I32_GE_U);
      b.if_();
        b.i32c(0); b.lset(L_TMP4);
        b.lget(L_TMP2); b.i32c(4); b.u8(OP.I32_EQ);
        b.if_();
          b.lget(L_PHYS); b.i32c(32); b.lget(L_TMP3); b.u8(OP.I32_SUB); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TAKEN);
          b.lget(L_PHYS); b.lget(L_TMP3); b.u8(OP.I32_SHL); b.lset(L_PHYS);
          b.lget(L_TMP3); b.i32c(1); b.u8(OP.I32_EQ);
          b.if_(); b.lget(L_PHYS); b.i32c(31); b.u8(OP.I32_SHR_U); b.lget(L_TAKEN); b.u8(OP.I32_XOR); b.lset(L_TMP4); b.end();
        b.else_();
          b.lget(L_PHYS); b.lget(L_TMP3); b.i32c(1); b.u8(OP.I32_SUB); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TAKEN);
          b.lget(L_TMP2); b.i32c(5); b.u8(OP.I32_EQ);
          b.if_();
            b.lget(L_TMP3); b.i32c(1); b.u8(OP.I32_EQ);
            b.if_(); b.lget(L_PHYS); b.i32c(31); b.u8(OP.I32_SHR_U); b.lset(L_TMP4); b.end();
            b.lget(L_PHYS); b.lget(L_TMP3); b.u8(OP.I32_SHR_U); b.lset(L_PHYS);
          b.else_();
            b.lget(L_PHYS); b.lget(L_TMP3); b.u8(OP.I32_SHR_S); b.lset(L_PHYS);
          b.end();
        b.end();
        storeGpr(L_TMP1, () => { b.lget(L_PHYS); b.u8(OP.I64_EXTEND_I32_U); });
        b.lget(L_RFLAGS); b.i32c(~ARITH_FLAGS_MASK); b.u8(OP.I32_AND);
        b.lget(L_TAKEN); b.u8(OP.I32_OR);
        b.lget(L_TMP4); b.i32c(11); b.u8(OP.I32_SHL); b.u8(OP.I32_OR);
        b.lset(L_RFLAGS);
        b.lget(L_PHYS); b.u8(OP.I32_EQZ);
        b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_ZF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
        b.lget(L_PHYS); b.i32c(0); b.u8(OP.I32_LT_S);
        b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_SF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
        b.lget(L_PHYS); b.i32c(0xff); b.u8(OP.I32_AND); b.u8(OP.I32_POPCNT); b.i32c(1); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ);
        b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_PF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
      b.else_();
        b.lget(L_TMP2); b.u8(OP.I32_EQZ);
        b.if_();
          b.lget(L_PHYS); b.lget(L_TMP3); b.u8(OP.I32_ROTL); b.lset(L_PHYS);
          b.lget(L_PHYS); b.i32c(1); b.u8(OP.I32_AND); b.lset(L_TAKEN);
          storeGpr(L_TMP1, () => { b.lget(L_PHYS); b.u8(OP.I64_EXTEND_I32_U); });
          b.lget(L_RFLAGS); b.i32c(~FLAG_CF); b.u8(OP.I32_AND); b.lget(L_TAKEN); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
          b.lget(L_TMP3); b.i32c(1); b.u8(OP.I32_EQ);
          b.if_();
            b.lget(L_RFLAGS); b.i32c(~FLAG_OF); b.u8(OP.I32_AND);
            b.lget(L_PHYS); b.i32c(31); b.u8(OP.I32_SHR_U); b.lget(L_TAKEN); b.u8(OP.I32_XOR); b.i32c(11); b.u8(OP.I32_SHL);
            b.u8(OP.I32_OR); b.lset(L_RFLAGS);
          b.end();
        b.else_();
          b.lget(L_PHYS); b.lget(L_TMP3); b.u8(OP.I32_ROTR); b.lset(L_PHYS);
          b.lget(L_PHYS); b.i32c(31); b.u8(OP.I32_SHR_U); b.lset(L_TAKEN);
          storeGpr(L_TMP1, () => { b.lget(L_PHYS); b.u8(OP.I64_EXTEND_I32_U); });
          b.lget(L_RFLAGS); b.i32c(~FLAG_CF); b.u8(OP.I32_AND); b.lget(L_TAKEN); b.u8(OP.I32_OR); b.lset(L_RFLAGS);
          b.lget(L_TMP3); b.i32c(1); b.u8(OP.I32_EQ);
          b.if_();
            b.lget(L_RFLAGS); b.i32c(~FLAG_OF); b.u8(OP.I32_AND);
            b.lget(L_TAKEN); b.lget(L_PHYS); b.i32c(30); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
            b.u8(OP.I32_XOR); b.i32c(11); b.u8(OP.I32_SHL);
            b.u8(OP.I32_OR); b.lset(L_RFLAGS);
          b.end();
        b.end();
      b.end();
    b.end();
    b.br(dNext);
  });

  handlers.set(OP_BT64_RI, (dNext) => {
    emitMatFlags();
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.lset(L_TMP2);
    loadGpr(L_TMP1); b.lset(L_V1);
    b.i64c32(1); loadOpField(3); b.u8(OP.I64_EXTEND_I32_U); b.u8(OP.I64_SHL); b.lset(L_V2); // mask
    b.lget(L_RFLAGS); b.i32c(~FLAG_CF); b.u8(OP.I32_AND);
    b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_AND); b.i64c32(0); b.u8(OP.I64_NE);
    b.u8(OP.I32_OR); b.lset(L_RFLAGS);
    b.lget(L_TMP2); b.i32c(5); b.u8(OP.I32_EQ);
    b.if_(); storeGpr(L_TMP1, () => { b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_OR); });
    b.else_();
    b.lget(L_TMP2); b.i32c(6); b.u8(OP.I32_EQ);
    b.if_(); storeGpr(L_TMP1, () => { b.lget(L_V1); b.lget(L_V2); b.i64c(-1, -1); b.u8(OP.I64_XOR); b.u8(OP.I64_AND); });
    b.else_();
    b.lget(L_TMP2); b.i32c(7); b.u8(OP.I32_EQ);
    b.if_(); storeGpr(L_TMP1, () => { b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_XOR); });
    b.end(); b.end(); b.end();
    b.br(dNext);
  });

  handlers.set(OP_BT_M_IMM, (dNext, dExit) => {
    b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.lset(L_TMP2);
    emitCalcEaToLocal();
    loadOpField(3); b.lset(L_TMP3);
    // ea += imm >>> 3
    b.lget(L_EA); b.lget(L_TMP3); b.i32c(3); b.u8(OP.I32_SHR_U); b.u8(OP.I64_EXTEND_I32_U); b.u8(OP.I64_ADD); b.lset(L_EA);
    // TLB lookup (isWrite = sub != 4)
    b.lget(L_EA); b.i32c(4095); b.lget(L_TMP2); b.i32c(4); b.u8(OP.I32_NE);
    b.u8(OP.CALL); b.uleb(FN_TLB_FAST); b.ltee(L_PHYS);
    b.i32c(0); b.u8(OP.I32_LT_S);
    b.if_(); emitCurOpRip64(); b.lset(L_EXITRIP); b.i32c(EXIT_SLOW_OP); b.lset(L_EXITRSN); b.br(dExit + 1); b.end();
    emitMatFlags();
    b.i32c(1); b.lget(L_TMP3); b.i32c(7); b.u8(OP.I32_AND); b.u8(OP.I32_SHL); b.lset(L_TMP4); // mask
    b.lget(L_PHYS); b.memOp(OP.I32_LOAD8_U, 0, 0); b.lset(L_TMP1); // byte
    b.lget(L_RFLAGS); b.i32c(~FLAG_CF); b.u8(OP.I32_AND);
    b.lget(L_TMP1); b.lget(L_TMP4); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE);
    b.u8(OP.I32_OR); b.lset(L_RFLAGS);
    b.lget(L_TMP2); b.i32c(4); b.u8(OP.I32_NE);
    b.if_();
      b.lget(L_TMP2); b.i32c(5); b.u8(OP.I32_EQ);
      b.if_(); b.lget(L_TMP1); b.lget(L_TMP4); b.u8(OP.I32_OR); b.lset(L_TMP1);
      b.else_();
      b.lget(L_TMP2); b.i32c(6); b.u8(OP.I32_EQ);
      b.if_(); b.lget(L_TMP1); b.lget(L_TMP4); b.i32c(-1); b.u8(OP.I32_XOR); b.u8(OP.I32_AND); b.lset(L_TMP1);
      b.else_(); b.lget(L_TMP1); b.lget(L_TMP4); b.u8(OP.I32_XOR); b.lset(L_TMP1);
      b.end(); b.end();
      b.lget(L_PHYS); b.lget(L_TMP1); b.memOp(OP.I32_STORE8, 0, 0);
    b.end();
    b.br(dNext);
  });

  const emitImulFlags = () => {
    // Expects L_RES64 (lo), L_V3 (hi); sets CF & OF if hi != (lo >>s 63)
    b.lget(L_RFLAGS); b.i32c(~(FLAG_CF | FLAG_OF)); b.u8(OP.I32_AND); b.lset(L_RFLAGS);
    b.lget(L_V3); b.lget(L_RES64); b.i64c32(63); b.u8(OP.I64_SHR_S); b.u8(OP.I64_NE);
    b.if_(); b.lget(L_RFLAGS); b.i32c(FLAG_CF | FLAG_OF); b.u8(OP.I32_OR); b.lset(L_RFLAGS); b.end();
  };

  handlers.set(OP_IMUL64_RR, (dNext) => {
    emitMatFlags();
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP2);
    loadGpr(L_TMP1); b.lset(L_V1);
    loadGpr(L_TMP2); b.lset(L_V2);
    b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_MUL); b.lset(L_RES64);
    b.lget(L_V1); b.lget(L_V2); b.u8(OP.CALL); b.uleb(FN_MUL64_HI); b.lset(L_V3);
    storeGpr(L_TMP1, () => b.lget(L_RES64));
    emitImulFlags();
    b.br(dNext);
  });

  handlers.set(OP_IMUL64_RRI, (dNext) => {
    emitMatFlags();
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP2);
    loadGpr(L_TMP2); b.lset(L_V1);
    loadOpField(3); b.u8(OP.I64_EXTEND_I32_S); b.lset(L_V2);
    b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_MUL); b.lset(L_RES64);
    b.lget(L_V1); b.lget(L_V2); b.u8(OP.CALL); b.uleb(FN_MUL64_HI); b.lset(L_V3);
    storeGpr(L_TMP1, () => b.lget(L_RES64));
    emitImulFlags();
    b.br(dNext);
  });

  handlers.set(OP_IMUL64_1OP, (dNext) => {
    emitMatFlags();
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    loadGprConst(0); b.lset(L_V1);
    loadGpr(L_TMP1); b.lset(L_V2);
    b.lget(L_V1); b.lget(L_V2); b.u8(OP.I64_MUL); b.lset(L_RES64);
    b.lget(L_V1); b.lget(L_V2); b.u8(OP.CALL); b.uleb(FN_MUL64_HI); b.lset(L_V3);
    storeGprConst(0, () => b.lget(L_RES64));
    storeGprConst(2, () => b.lget(L_V3));
    emitImulFlags();
    b.br(dNext);
  });

  handlers.set(OP_CMOVCC64_RR, (dNext) => {
    b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND);
    b.lget(L_RFLAGS); b.lget(L_LFOP); b.lget(L_LFCIN); b.lget(L_LFA); b.lget(L_LFB); b.lget(L_LFRES);
    b.u8(OP.CALL); b.uleb(FN_EVAL_COND);
    b.if_();
      b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
      b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP2);
      storeGpr(L_TMP1, () => loadGpr(L_TMP2));
    b.end();
    b.br(dNext);
  });

  handlers.set(OP_SETCC_R8, (dNext) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND);
    b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND);
    b.lget(L_RFLAGS); b.lget(L_LFOP); b.lget(L_LFCIN); b.lget(L_LFA); b.lget(L_LFB); b.lget(L_LFRES);
    b.u8(OP.CALL); b.uleb(FN_EVAL_COND);
    b.lget(L_PACKED); b.i32c(23); b.u8(OP.I32_SHR_U); b.i32c(1); b.u8(OP.I32_AND);
    b.u8(OP.CALL); b.uleb(FN_SET_R8);
    b.br(dNext);
  });

  handlers.set(OP_RDTSC, (dNext) => {
    b.lget(L_TSCBASE);
    b.lget(L_EXEC); b.u8(OP.I64_EXTEND_I32_U); b.lget(L_NSPERINS); b.u8(OP.I64_MUL);
    b.u8(OP.I64_ADD); b.lset(L_V1);
    storeGprConst(0, () => { b.lget(L_V1); b.i64c(-1, 0); b.u8(OP.I64_AND); });
    storeGprConst(2, () => { b.lget(L_V1); b.i64c32(32); b.u8(OP.I64_SHR_U); });
    b.br(dNext);
  });

  handlers.set(OP_LODSQ, (dNext, dExit) => {
    loadGprConst(6); b.lset(L_EA);
    emitTlbOrBail(L_EA, 4088, 0, dExit);
    storeGprConst(0, () => { b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); });
    storeGprConst(6, () => {
      b.lget(L_EA);
      b.lget(L_RFLAGS); b.i32c(FLAG_DF); b.u8(OP.I32_AND);
      b.if_(VAL_I64); b.i64c32(-8); b.else_(); b.i64c32(8); b.end();
      b.u8(OP.I64_ADD);
    });
    b.br(dNext);
  });

  handlers.set(OP_PUSH_R64, (dNext, dExit) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    loadGpr(L_TMP1); b.lset(L_V1); // read before modifying RSP (handles PUSH RSP!)
    loadGprConst(4); b.i64c32(8); b.u8(OP.I64_SUB); b.lset(L_EA);
    emitTlbOrBail(L_EA, 4088, 1, dExit);
    storeGprConst(4, () => b.lget(L_EA));
    b.lget(L_PHYS); b.lget(L_V1); b.memOp(OP.I64_STORE, 0, 0);
    b.br(dNext);
  });

  handlers.set(OP_PUSH_IMM, (dNext, dExit) => {
    loadGprConst(4); b.i64c32(8); b.u8(OP.I64_SUB); b.lset(L_EA);
    emitTlbOrBail(L_EA, 4088, 1, dExit);
    storeGprConst(4, () => b.lget(L_EA));
    b.lget(L_PHYS); loadOpField(3); b.u8(OP.I64_EXTEND_I32_S); b.memOp(OP.I64_STORE, 0, 0);
    b.br(dNext);
  });

  handlers.set(OP_PUSH_M64, (dNext, dExit) => {
    emitCalcEaToLocal();
    emitTlbOrBail(L_EA, 4088, 0, dExit);
    b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_V1);
    loadGprConst(4); b.i64c32(8); b.u8(OP.I64_SUB); b.lset(L_EA);
    emitTlbOrBail(L_EA, 4088, 1, dExit);
    storeGprConst(4, () => b.lget(L_EA));
    b.lget(L_PHYS); b.lget(L_V1); b.memOp(OP.I64_STORE, 0, 0);
    b.br(dNext);
  });

  handlers.set(OP_POP_R64, (dNext, dExit) => {
    loadGprConst(4); b.lset(L_EA);
    emitTlbOrBail(L_EA, 4088, 0, dExit);
    b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_V1);
    storeGprConst(4, () => { b.lget(L_EA); b.i64c32(8); b.u8(OP.I64_ADD); });
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    storeGpr(L_TMP1, () => b.lget(L_V1));
    b.br(dNext);
  });

  handlers.set(OP_LEAVE, (dNext, dExit) => {
    loadGprConst(5); b.lset(L_EA);
    emitTlbOrBail(L_EA, 4088, 0, dExit);
    b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_V1);
    storeGprConst(4, () => { b.lget(L_EA); b.i64c32(8); b.u8(OP.I64_ADD); });
    storeGprConst(5, () => b.lget(L_V1));
    b.br(dNext);
  });

  // ---- Branches & Control Flow ----
  const emitJccTail = (isFused, dExit, dLoop) => {
    b.lget(L_PACKED); b.i32c(24); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND);
    b.lget(L_RFLAGS); b.lget(L_LFOP); b.lget(L_LFCIN); b.lget(L_LFA); b.lget(L_LFB); b.lget(L_LFRES);
    b.u8(OP.CALL); b.uleb(FN_EVAL_COND);
    b.lset(L_TAKEN);
    b.lget(L_EXEC); b.i32c(isFused ? 2 : 1); b.u8(OP.I32_ADD); b.lset(L_EXEC);
    b.lget(L_TAKEN);
    b.if_();
      // target64 = (i64(ops[base+4]) << 32) | u32(ops[base+2])
      loadOpField(4); b.u8(OP.I64_EXTEND_I32_U); b.i64c32(32); b.u8(OP.I64_SHL);
      loadOpField(2); b.u8(OP.I64_EXTEND_I32_U); b.u8(OP.I64_OR);
      b.lset(L_TARGET);
      emitChainToTarget(true, true, dExit + 1, dLoop + 1);
    b.else_();
      // fall64 = (i64(bEndRipHi[slot]) << 32) | u32(ops[base+7])
      b.lget(L_SLOT); b.i32c(3); b.u8(OP.I32_SHL); b.memOp(OP.I32_LOAD, 2, L.offBEndRip64 + 4);
      b.u8(OP.I64_EXTEND_I32_U); b.i64c32(32); b.u8(OP.I64_SHL);
      loadOpField(7); b.u8(OP.I64_EXTEND_I32_U); b.u8(OP.I64_OR);
      b.lset(L_TARGET);
      emitChainToTarget(true, false, dExit + 1, dLoop + 1);
    b.end();
  };

  handlers.set(OP_JCC_REL, (_dNext, dExit, dLoop) => {
    emitJccTail(false, dExit, dLoop);
  });

  handlers.set(OP_CMP64_RR_JCC, (_dNext, dExit, dLoop) => {
    b.lget(L_EXEC); b.i32c(2); b.u8(OP.I32_ADD); b.lget(P_MAXSTEPS); b.u8(OP.I32_GT_S);
    b.if_(); emitCurOpRip64(); b.lset(L_EXITRIP); b.i32c(EXIT_BUDGET); b.lset(L_EXITRSN); b.br(dExit + 1); b.end();
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP2);
    loadGpr(L_TMP1); b.lset(L_LFA);
    loadGpr(L_TMP2); b.lset(L_LFB);
    b.lget(L_LFA); b.lget(L_LFB); b.u8(OP.I64_SUB); b.lset(L_LFRES);
    b.i32c(LF_SUB64); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN);
    emitJccTail(true, dExit, dLoop);
  });

  handlers.set(OP_CMP64_RI_JCC, (_dNext, dExit, dLoop) => {
    b.lget(L_EXEC); b.i32c(2); b.u8(OP.I32_ADD); b.lget(P_MAXSTEPS); b.u8(OP.I32_GT_S);
    b.if_(); emitCurOpRip64(); b.lset(L_EXITRIP); b.i32c(EXIT_BUDGET); b.lset(L_EXITRSN); b.br(dExit + 1); b.end();
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    loadGpr(L_TMP1); b.lset(L_LFA);
    loadOpField(3); b.u8(OP.I64_EXTEND_I32_S); b.lset(L_LFB);
    b.lget(L_LFA); b.lget(L_LFB); b.u8(OP.I64_SUB); b.lset(L_LFRES);
    b.i32c(LF_SUB64); b.lset(L_LFOP); b.i32c(0); b.lset(L_LFCIN);
    emitJccTail(true, dExit, dLoop);
  });

  handlers.set(OP_TEST64_RR_JCC, (_dNext, dExit, dLoop) => {
    b.lget(L_EXEC); b.i32c(2); b.u8(OP.I32_ADD); b.lget(P_MAXSTEPS); b.u8(OP.I32_GT_S);
    b.if_(); emitCurOpRip64(); b.lset(L_EXITRIP); b.i32c(EXIT_BUDGET); b.lset(L_EXITRSN); b.br(dExit + 1); b.end();
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    b.lget(L_PACKED); b.i32c(4); b.u8(OP.I32_SHR_U); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP2);
    loadGpr(L_TMP1); loadGpr(L_TMP2); b.u8(OP.I64_AND); b.lset(L_LFRES);
    b.i32c(LF_LOGIC64); b.lset(L_LFOP);
    emitJccTail(true, dExit, dLoop);
  });

  handlers.set(OP_JMP_REL, (_dNext, dExit, dLoop) => {
    loadOpField(4); b.u8(OP.I64_EXTEND_I32_U); b.i64c32(32); b.u8(OP.I64_SHL);
    loadOpField(2); b.u8(OP.I64_EXTEND_I32_U); b.u8(OP.I64_OR);
    b.lset(L_TARGET);
    b.lget(L_EXEC); b.i32c(1); b.u8(OP.I32_ADD); b.lset(L_EXEC);
    emitChainToTarget(true, true, dExit, dLoop);
  });

  handlers.set(OP_JMP_R64, (_dNext, dExit, dLoop) => {
    b.lget(L_PACKED); b.i32c(15); b.u8(OP.I32_AND); b.lset(L_TMP1);
    loadGpr(L_TMP1); b.lset(L_TARGET);
    b.lget(L_EXEC); b.i32c(1); b.u8(OP.I32_ADD); b.lset(L_EXEC);
    emitChainToTarget(false, false, dExit, dLoop);
  });

  handlers.set(OP_CALL_REL, (_dNext, dExit, dLoop) => {
    loadGprConst(4); b.i64c32(8); b.u8(OP.I64_SUB); b.lset(L_EA);
    emitTlbOrBail(L_EA, 4088, 1, dExit);
    // retAddr = (i64(bEndRipHi[slot]) << 32) | u32(ops[base+7])
    b.lget(L_SLOT); b.i32c(3); b.u8(OP.I32_SHL); b.memOp(OP.I32_LOAD, 2, L.offBEndRip64 + 4);
    b.u8(OP.I64_EXTEND_I32_U); b.i64c32(32); b.u8(OP.I64_SHL);
    loadOpField(7); b.u8(OP.I64_EXTEND_I32_U); b.u8(OP.I64_OR);
    b.lset(L_V1);
    storeGprConst(4, () => b.lget(L_EA));
    b.lget(L_PHYS); b.lget(L_V1); b.memOp(OP.I64_STORE, 0, 0);
    // target = (i64(ops[base+4]) << 32) | u32(ops[base+2])
    loadOpField(4); b.u8(OP.I64_EXTEND_I32_U); b.i64c32(32); b.u8(OP.I64_SHL);
    loadOpField(2); b.u8(OP.I64_EXTEND_I32_U); b.u8(OP.I64_OR);
    b.lset(L_TARGET);
    b.lget(L_EXEC); b.i32c(1); b.u8(OP.I32_ADD); b.lset(L_EXEC);
    emitChainToTarget(true, true, dExit, dLoop);
  });

  handlers.set(OP_RET, (_dNext, dExit, dLoop) => {
    loadGprConst(4); b.lset(L_EA);
    emitTlbOrBail(L_EA, 4088, 0, dExit);
    b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_TARGET);
    storeGprConst(4, () => { b.lget(L_EA); b.i64c32(8); b.u8(OP.I64_ADD); });
    b.lget(L_EXEC); b.i32c(1); b.u8(OP.I32_ADD); b.lset(L_EXEC);
    emitChainToTarget(false, false, dExit, dLoop);
  });

  handlers.set(OP_RET_IMM16, (_dNext, dExit, dLoop) => {
    loadGprConst(4); b.lset(L_EA);
    emitTlbOrBail(L_EA, 4088, 0, dExit);
    b.lget(L_PHYS); b.memOp(OP.I64_LOAD, 0, 0); b.lset(L_TARGET);
    storeGprConst(4, () => {
      b.lget(L_EA); loadOpField(3); b.i32c(8); b.u8(OP.I32_ADD); b.u8(OP.I64_EXTEND_I32_U); b.u8(OP.I64_ADD);
    });
    b.lget(L_EXEC); b.i32c(1); b.u8(OP.I32_ADD); b.lset(L_EXEC);
    emitChainToTarget(false, false, dExit, dLoop);
  });

  // Compact jump table mapping: assign dense case indices 0..K-1 for supported ops, K = slow fallback
  const handledKinds = [...handlers.keys()].sort((a, b2) => a - b2);
  const caseOfKind = new Map();
  handledKinds.forEach((k, idx) => caseOfKind.set(k, idx));
  const slowCaseIdx = handledKinds.length;
  const brTargets = [];
  for (let k = 0; k < NUM_OP_KINDS; k++) {
    brTargets.push(caseOfKind.has(k) ? caseOfKind.get(k) : slowCaseIdx);
  }
  const numCases = slowCaseIdx + 1;

  // Main dispatch loop:
  //   block blkExit
  //     loop mainLoop
  //       block blkNext
  //         block c_{N-1} ... block c_0
  //           br_table
  //         end (c_0 -> handler 0)
  //         ...
  //         end (c_{N-1} -> slow fallback)
  //       end (blkNext: executed++, base += 8, check endBase / maxSteps)
  //     end (mainLoop)
  //   end (blkExit)
  b.block(); // blkExit
    b.loop(); // mainLoop
      b.block(); // blkNext
        b.lget(L_BASE); b.i32c(2); b.u8(OP.I32_SHL); b.ltee(L_OPBYTE);
        b.memOp(OP.I32_LOAD, 2, L.offOpsPool); b.lset(L_KIND);
        b.lget(L_OPBYTE); b.memOp(OP.I32_LOAD, 2, L.offOpsPool + 4); b.lset(L_PACKED);

        for (let i = 0; i < numCases; i++) b.block();
        b.lget(L_KIND);
        b.brTable(brTargets, slowCaseIdx);

        for (let ci = 0; ci < numCases; ci++) {
          b.end();
          // Inside handler ci, remaining open inner blocks = (numCases - 1 - ci)
          const rem = numCases - 1 - ci;
          const dNext = rem;
          const dLoop = rem + 1;
          const dExit = rem + 2;
          if (ci < slowCaseIdx) {
            const kind = handledKinds[ci];
            handlers.get(kind)(dNext, dExit, dLoop);
          } else {
            // Slow / unsupported op fallback -> bail cleanly at current op RIP
            emitCurOpRip64(); b.lset(L_EXITRIP);
            b.i32c(EXIT_SLOW_OP); b.lset(L_EXITRSN);
            b.br(dExit);
          }
        }
      b.end(); // blkNext

      // Normal non-branch op finished: executed++, base += 8
      b.lget(L_EXEC); b.i32c(1); b.u8(OP.I32_ADD); b.lset(L_EXEC);
      b.lget(L_BASE); b.i32c(8); b.u8(OP.I32_ADD); b.lset(L_BASE);

      // End of block? Chain to bEndRip64[slot]!
      b.lget(L_BASE); b.lget(L_ENDBASE); b.u8(OP.I32_EQ);
      b.if_();
        b.lget(L_SLOT); b.i32c(3); b.u8(OP.I32_SHL); b.memOp(OP.I64_LOAD, 3, L.offBEndRip64);
        b.lset(L_TARGET);
        emitChainToTarget(false, false, 2, 1); // inside `if_`: dLoop=1, dExit=2
      b.end();

      // Budget reached mid-block? Compute exact next RIP from previous op!
      b.lget(L_EXEC); b.lget(P_MAXSTEPS); b.u8(OP.I32_GE_S);
      b.if_();
        // nextRipLo = ops[prevBase + 6] + ops[prevBase + 5]
        b.lget(L_OPBYTE); b.memOp(OP.I32_LOAD, 2, L.offOpsPool + 24); b.ltee(L_TMP1); // prevRipLo
        b.lget(L_OPBYTE); b.memOp(OP.I32_LOAD, 2, L.offOpsPool + 20); b.u8(OP.I32_ADD); b.ltee(L_TMP2); // nLo
        // carry if (nLo >>> 0) < (prevRipLo >>> 0)
        b.lget(L_CURRIPHI);
        b.lget(L_TMP2); b.lget(L_TMP1); b.u8(OP.I32_LT_U);
        b.u8(OP.I32_ADD);
        b.u8(OP.I64_EXTEND_I32_U); b.i64c32(32); b.u8(OP.I64_SHL);
        b.lget(L_TMP2); b.u8(OP.I64_EXTEND_I32_U); b.u8(OP.I64_OR);
        b.lset(L_EXITRIP);
        b.i32c(EXIT_BUDGET); b.lset(L_EXITRSN);
        b.br(2); // blkExit
      b.end();

      b.br(0); // continue mainLoop
    b.end(); // mainLoop
  b.end(); // blkExit

  // Save state back to stateBase
  b.i32c(0); b.lget(L_EXITRIP); b.memOp(OP.I64_STORE, 3, L.offRip);
  b.i32c(0); b.lget(L_RFLAGS); b.memOp(OP.I32_STORE, 2, L.offRflags);
  b.i32c(0); b.lget(L_LFOP); b.memOp(OP.I32_STORE, 2, L.offLfOp);
  b.i32c(0); b.lget(L_LFCIN); b.memOp(OP.I32_STORE, 2, L.offLfCin);
  b.i32c(0); b.lget(L_LFA); b.memOp(OP.I64_STORE, 3, L.offLfA);
  b.i32c(0); b.lget(L_LFB); b.memOp(OP.I64_STORE, 3, L.offLfB);
  b.i32c(0); b.lget(L_LFRES); b.memOp(OP.I64_STORE, 3, L.offLfRes);
  b.i32c(0); b.lget(L_EXITRSN); b.memOp(OP.I32_STORE, 2, L.offExitReason);
  b.i32c(0); b.lget(L_EXEC); b.memOp(OP.I32_STORE, 2, L.offExecuted);
  b.i32c(0); b.lget(L_SLOT); b.memOp(OP.I32_STORE, 2, L.offExitSlot);
  b.i32c(0); b.lget(L_BASE); b.memOp(OP.I32_STORE, 2, L.offExitBase);
  b.lget(L_EXEC);

  const wasmBytes = buildWasmModule({
    memPagesMin: L.totalPages,
    memPagesMax: L.totalPages,
    funcs: [
      makeSyncCfFunc(),
      makeMatFlagsFunc(),
      makeEvalCondFunc(FN_MAT_FLAGS),
      makeTlbFastFunc(L),
      makeMul64SignedHiFunc(),
      makeCalcEaFunc(L),
      makeLookupSlotFunc(L),
      makeGetReg8Func(L),
      makeSetReg8Func(L),
      {
        params: [VAL_I32, VAL_I32],
        results: [VAL_I32],
        locals: [
          { count: 20, type: VAL_I32 }, // locals 2..21
          { count: 12, type: VAL_I64 }, // locals 22..33
        ],
        bodyBytes: b.toUint8Array(),
        exportName: 'run',
      },
    ],
  });

  const mod = new WebAssembly.Module(wasmBytes);
  const inst = new WebAssembly.Instance(mod, { env: { mem: mem.wasmMemory } });
  return {
    bytesLength: wasmBytes.byteLength,
    run: inst.exports.run,
  };
}
