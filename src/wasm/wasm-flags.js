/**
 * Clean-room WebAssembly helper generators for exact x86-64 lazy RFLAGS,
 * condition codes, 64-bit signed multiply overflow, and fast TLB lookup.
 *
 * Matches src/core/cpu/flags.js and src/core/cpu/cpu.js bit-for-bit.
 */

import { ByteBuf, OP, VAL_I32, VAL_I64, BLOCK_VOID } from './wasm-asm.js';

export const FLAG_CF = 0x000001;
export const FLAG_PF = 0x000004;
export const FLAG_AF = 0x000010;
export const FLAG_ZF = 0x000040;
export const FLAG_SF = 0x000080;
export const FLAG_DF = 0x000400;
export const FLAG_OF = 0x000800;
export const ARITH_FLAGS_MASK = FLAG_CF | FLAG_PF | FLAG_AF | FLAG_ZF | FLAG_SF | FLAG_OF;

export const LF_NONE    = 0;
export const LF_ADD64   = 1;
export const LF_SUB64   = 2;
export const LF_LOGIC64 = 3;
export const LF_INC64   = 4;
export const LF_DEC64   = 5;
export const LF_ADD32   = 6;
export const LF_SUB32   = 7;
export const LF_LOGIC32 = 8;
export const LF_INC32   = 9;
export const LF_DEC32   = 10;
export const LF_LOGIC8  = 11;

/**
 * Emit Wasm function:
 *   syncCf(rflags: i32, lfOp: i32, lfCin: i32, lfA: i64, lfB: i64, lfRes: i64) -> i32
 * Updates FLAG_CF in rflags from lazy flags when lfOp modifies CF.
 */
export function makeSyncCfFunc() {
  const b = new ByteBuf(512);
  // Params: 0=rflags, 1=lfOp, 2=lfCin, 3=lfA, 4=lfB, 5=lfRes
  // Local 6 (i32): cf
  // If lfOp == NONE || INC64 || DEC64 || INC32 || DEC32 -> return rflags unchanged
  b.lget(1); b.u8(OP.I32_EQZ);
  b.lget(1); b.i32c(LF_INC64); b.u8(OP.I32_EQ); b.u8(OP.I32_OR);
  b.lget(1); b.i32c(LF_DEC64); b.u8(OP.I32_EQ); b.u8(OP.I32_OR);
  b.lget(1); b.i32c(LF_INC32); b.u8(OP.I32_EQ); b.u8(OP.I32_OR);
  b.lget(1); b.i32c(LF_DEC32); b.u8(OP.I32_EQ); b.u8(OP.I32_OR);
  b.if_();
    b.lget(0);
    b.u8(OP.RETURN);
  b.end();

  // Default cf = 0 (covers LF_LOGIC64/32/8)
  b.i32c(0); b.lset(6);

  // LF_ADD64: cf = lfCin ? (lfRes <=u lfA) : (lfRes <u lfA)
  b.lget(1); b.i32c(LF_ADD64); b.u8(OP.I32_EQ);
  b.if_();
    b.lget(2);
    b.if_(VAL_I32);
      b.lget(5); b.lget(3); b.u8(OP.I64_LE_U);
    b.else_();
      b.lget(5); b.lget(3); b.u8(OP.I64_LT_U);
    b.end();
    b.lset(6);
  b.else_();
  // LF_SUB64: cf = lfCin ? (lfA <=u lfB) : (lfA <u lfB)
  b.lget(1); b.i32c(LF_SUB64); b.u8(OP.I32_EQ);
  b.if_();
    b.lget(2);
    b.if_(VAL_I32);
      b.lget(3); b.lget(4); b.u8(OP.I64_LE_U);
    b.else_();
      b.lget(3); b.lget(4); b.u8(OP.I64_LT_U);
    b.end();
    b.lset(6);
  b.else_();
  // LF_ADD32: cf = lfCin ? (res32 <=u a32) : (res32 <u a32)
  b.lget(1); b.i32c(LF_ADD32); b.u8(OP.I32_EQ);
  b.if_();
    b.lget(2);
    b.if_(VAL_I32);
      b.lget(5); b.u8(OP.I32_WRAP_I64); b.lget(3); b.u8(OP.I32_WRAP_I64); b.u8(OP.I32_LE_U);
    b.else_();
      b.lget(5); b.u8(OP.I32_WRAP_I64); b.lget(3); b.u8(OP.I32_WRAP_I64); b.u8(OP.I32_LT_U);
    b.end();
    b.lset(6);
  b.else_();
  // LF_SUB32: cf = lfCin ? (a32 <=u b32) : (a32 <u b32)
  b.lget(1); b.i32c(LF_SUB32); b.u8(OP.I32_EQ);
  b.if_();
    b.lget(2);
    b.if_(VAL_I32);
      b.lget(3); b.u8(OP.I32_WRAP_I64); b.lget(4); b.u8(OP.I32_WRAP_I64); b.u8(OP.I32_LE_U);
    b.else_();
      b.lget(3); b.u8(OP.I32_WRAP_I64); b.lget(4); b.u8(OP.I32_WRAP_I64); b.u8(OP.I32_LT_U);
    b.end();
    b.lset(6);
  b.end();
  b.end();
  b.end();
  b.end();

  // return (rflags & ~1) | cf
  b.lget(0); b.i32c(~FLAG_CF); b.u8(OP.I32_AND);
  b.lget(6); b.u8(OP.I32_OR);

  return {
    params: [VAL_I32, VAL_I32, VAL_I32, VAL_I64, VAL_I64, VAL_I64],
    results: [VAL_I32],
    locals: [{ count: 1, type: VAL_I32 }],
    bodyBytes: b.toUint8Array(),
  };
}

/**
 * Emit Wasm function:
 *   matFlags(rflags: i32, lfOp: i32, lfCin: i32, lfA: i64, lfB: i64, lfRes: i64) -> i32
 * Exact bit-for-bit materialization of all 6 arithmetic flags (CF, PF, AF, ZF, SF, OF).
 */
export function makeMatFlagsFunc() {
  const b = new ByteBuf(1024);
  // Params: 0=rflags, 1=lfOp, 2=lfCin, 3=lfA, 4=lfB, 5=lfRes
  // Locals (i32): 6=f, 7=a32, 8=b32, 9=r32, 10=savedCf
  b.lget(1); b.u8(OP.I32_EQZ);
  b.if_();
    b.lget(0); b.u8(OP.RETURN);
  b.end();

  b.lget(0); b.i32c(FLAG_CF); b.u8(OP.I32_AND); b.lset(10);
  b.lget(0); b.i32c(~ARITH_FLAGS_MASK); b.u8(OP.I32_AND); b.lset(6);

  // Common PF from low 8 bits of lfRes: ((popcnt(res & 0xff) & 1) == 0) ? FLAG_PF : 0
  b.lget(6);
  b.lget(5); b.u8(OP.I32_WRAP_I64); b.i32c(0xff); b.u8(OP.I32_AND);
  b.u8(OP.I32_POPCNT); b.i32c(1); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ);
  b.if_(VAL_I32); b.i32c(FLAG_PF); b.else_(); b.i32c(0); b.end();
  b.u8(OP.I32_OR); b.lset(6);

  // Split 64-bit ops (1..5) vs 32-bit/8-bit ops (6..11)
  b.lget(1); b.i32c(LF_DEC64); b.u8(OP.I32_LE_U);
  b.if_();
    // 64-bit ZF & SF
    b.lget(5); b.u8(OP.I64_EQZ);
    b.if_(); b.lget(6); b.i32c(FLAG_ZF); b.u8(OP.I32_OR); b.lset(6); b.end();
    b.lget(5); b.i64c32(0); b.u8(OP.I64_LT_S);
    b.if_(); b.lget(6); b.i32c(FLAG_SF); b.u8(OP.I32_OR); b.lset(6); b.end();

    // LF_ADD64 (1)
    b.lget(1); b.i32c(LF_ADD64); b.u8(OP.I32_EQ);
    b.if_();
      // CF
      b.lget(2);
      b.if_(VAL_I32); b.lget(5); b.lget(3); b.u8(OP.I64_LE_U);
      b.else_(); b.lget(5); b.lget(3); b.u8(OP.I64_LT_U); b.end();
      b.if_(); b.lget(6); b.i32c(FLAG_CF); b.u8(OP.I32_OR); b.lset(6); b.end();
      // AF = ((a ^ b ^ res) & 0x10) != 0
      b.lget(3); b.lget(4); b.u8(OP.I64_XOR); b.lget(5); b.u8(OP.I64_XOR);
      b.u8(OP.I32_WRAP_I64); b.i32c(0x10); b.u8(OP.I32_AND);
      b.if_(); b.lget(6); b.i32c(FLAG_AF); b.u8(OP.I32_OR); b.lset(6); b.end();
      // OF = ((~(a ^ b)) & (a ^ res)) < 0
      b.lget(3); b.lget(4); b.u8(OP.I64_XOR); b.i64c(-1, -1); b.u8(OP.I64_XOR);
      b.lget(3); b.lget(5); b.u8(OP.I64_XOR); b.u8(OP.I64_AND);
      b.i64c32(0); b.u8(OP.I64_LT_S);
      b.if_(); b.lget(6); b.i32c(FLAG_OF); b.u8(OP.I32_OR); b.lset(6); b.end();
    b.else_();
    // LF_SUB64 (2)
    b.lget(1); b.i32c(LF_SUB64); b.u8(OP.I32_EQ);
    b.if_();
      // CF
      b.lget(2);
      b.if_(VAL_I32); b.lget(3); b.lget(4); b.u8(OP.I64_LE_U);
      b.else_(); b.lget(3); b.lget(4); b.u8(OP.I64_LT_U); b.end();
      b.if_(); b.lget(6); b.i32c(FLAG_CF); b.u8(OP.I32_OR); b.lset(6); b.end();
      // AF
      b.lget(3); b.lget(4); b.u8(OP.I64_XOR); b.lget(5); b.u8(OP.I64_XOR);
      b.u8(OP.I32_WRAP_I64); b.i32c(0x10); b.u8(OP.I32_AND);
      b.if_(); b.lget(6); b.i32c(FLAG_AF); b.u8(OP.I32_OR); b.lset(6); b.end();
      // OF = ((a ^ b) & (a ^ res)) < 0
      b.lget(3); b.lget(4); b.u8(OP.I64_XOR);
      b.lget(3); b.lget(5); b.u8(OP.I64_XOR); b.u8(OP.I64_AND);
      b.i64c32(0); b.u8(OP.I64_LT_S);
      b.if_(); b.lget(6); b.i32c(FLAG_OF); b.u8(OP.I32_OR); b.lset(6); b.end();
    b.else_();
    // LF_INC64 (4): preserves CF, b=1
    b.lget(1); b.i32c(LF_INC64); b.u8(OP.I32_EQ);
    b.if_();
      b.lget(6); b.lget(10); b.u8(OP.I32_OR); b.lset(6);
      b.lget(3); b.i64c32(1); b.u8(OP.I64_XOR); b.lget(5); b.u8(OP.I64_XOR);
      b.u8(OP.I32_WRAP_I64); b.i32c(0x10); b.u8(OP.I32_AND);
      b.if_(); b.lget(6); b.i32c(FLAG_AF); b.u8(OP.I32_OR); b.lset(6); b.end();
      b.lget(5); b.i64c(0, -2147483648); b.u8(OP.I64_EQ);
      b.if_(); b.lget(6); b.i32c(FLAG_OF); b.u8(OP.I32_OR); b.lset(6); b.end();
    b.else_();
    // LF_DEC64 (5): preserves CF, b=1
    b.lget(1); b.i32c(LF_DEC64); b.u8(OP.I32_EQ);
    b.if_();
      b.lget(6); b.lget(10); b.u8(OP.I32_OR); b.lset(6);
      b.lget(3); b.i64c32(1); b.u8(OP.I64_XOR); b.lget(5); b.u8(OP.I64_XOR);
      b.u8(OP.I32_WRAP_I64); b.i32c(0x10); b.u8(OP.I32_AND);
      b.if_(); b.lget(6); b.i32c(FLAG_AF); b.u8(OP.I32_OR); b.lset(6); b.end();
      b.lget(3); b.i64c(0, -2147483648); b.u8(OP.I64_EQ);
      b.if_(); b.lget(6); b.i32c(FLAG_OF); b.u8(OP.I32_OR); b.lset(6); b.end();
    b.end(); // DEC64
    b.end(); // INC64
    b.end(); // SUB64
    b.end(); // ADD64
    // (LF_LOGIC64 = 3 already has ZF, SF, PF set and CF/AF/OF cleared!)
  b.else_();
    // 32-bit / 8-bit ops
    b.lget(3); b.u8(OP.I32_WRAP_I64); b.lset(7);
    b.lget(4); b.u8(OP.I32_WRAP_I64); b.lset(8);
    b.lget(5); b.u8(OP.I32_WRAP_I64); b.lset(9);

    b.lget(1); b.i32c(LF_LOGIC8); b.u8(OP.I32_EQ);
    b.if_();
      b.lget(9); b.i32c(0xff); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ);
      b.if_(); b.lget(6); b.i32c(FLAG_ZF); b.u8(OP.I32_OR); b.lset(6); b.end();
      b.lget(9); b.i32c(0x80); b.u8(OP.I32_AND);
      b.if_(); b.lget(6); b.i32c(FLAG_SF); b.u8(OP.I32_OR); b.lset(6); b.end();
    b.else_();
      // 32-bit ZF & SF
      b.lget(9); b.u8(OP.I32_EQZ);
      b.if_(); b.lget(6); b.i32c(FLAG_ZF); b.u8(OP.I32_OR); b.lset(6); b.end();
      b.lget(9); b.i32c(0); b.u8(OP.I32_LT_S);
      b.if_(); b.lget(6); b.i32c(FLAG_SF); b.u8(OP.I32_OR); b.lset(6); b.end();

      // LF_ADD32 (6)
      b.lget(1); b.i32c(LF_ADD32); b.u8(OP.I32_EQ);
      b.if_();
        b.lget(2);
        b.if_(VAL_I32); b.lget(9); b.lget(7); b.u8(OP.I32_LE_U);
        b.else_(); b.lget(9); b.lget(7); b.u8(OP.I32_LT_U); b.end();
        b.if_(); b.lget(6); b.i32c(FLAG_CF); b.u8(OP.I32_OR); b.lset(6); b.end();
        b.lget(7); b.lget(8); b.u8(OP.I32_XOR); b.lget(9); b.u8(OP.I32_XOR);
        b.i32c(0x10); b.u8(OP.I32_AND);
        b.if_(); b.lget(6); b.i32c(FLAG_AF); b.u8(OP.I32_OR); b.lset(6); b.end();
        b.lget(7); b.lget(8); b.u8(OP.I32_XOR); b.i32c(-1); b.u8(OP.I32_XOR);
        b.lget(7); b.lget(9); b.u8(OP.I32_XOR); b.u8(OP.I32_AND);
        b.i32c(0); b.u8(OP.I32_LT_S);
        b.if_(); b.lget(6); b.i32c(FLAG_OF); b.u8(OP.I32_OR); b.lset(6); b.end();
      b.else_();
      // LF_SUB32 (7)
      b.lget(1); b.i32c(LF_SUB32); b.u8(OP.I32_EQ);
      b.if_();
        b.lget(2);
        b.if_(VAL_I32); b.lget(7); b.lget(8); b.u8(OP.I32_LE_U);
        b.else_(); b.lget(7); b.lget(8); b.u8(OP.I32_LT_U); b.end();
        b.if_(); b.lget(6); b.i32c(FLAG_CF); b.u8(OP.I32_OR); b.lset(6); b.end();
        b.lget(7); b.lget(8); b.u8(OP.I32_XOR); b.lget(9); b.u8(OP.I32_XOR);
        b.i32c(0x10); b.u8(OP.I32_AND);
        b.if_(); b.lget(6); b.i32c(FLAG_AF); b.u8(OP.I32_OR); b.lset(6); b.end();
        b.lget(7); b.lget(8); b.u8(OP.I32_XOR);
        b.lget(7); b.lget(9); b.u8(OP.I32_XOR); b.u8(OP.I32_AND);
        b.i32c(0); b.u8(OP.I32_LT_S);
        b.if_(); b.lget(6); b.i32c(FLAG_OF); b.u8(OP.I32_OR); b.lset(6); b.end();
      b.else_();
      // LF_INC32 (9)
      b.lget(1); b.i32c(LF_INC32); b.u8(OP.I32_EQ);
      b.if_();
        b.lget(6); b.lget(10); b.u8(OP.I32_OR); b.lset(6);
        b.lget(7); b.i32c(1); b.u8(OP.I32_XOR); b.lget(9); b.u8(OP.I32_XOR);
        b.i32c(0x10); b.u8(OP.I32_AND);
        b.if_(); b.lget(6); b.i32c(FLAG_AF); b.u8(OP.I32_OR); b.lset(6); b.end();
        b.lget(9); b.i32c(-2147483648); b.u8(OP.I32_EQ);
        b.if_(); b.lget(6); b.i32c(FLAG_OF); b.u8(OP.I32_OR); b.lset(6); b.end();
      b.else_();
      // LF_DEC32 (10)
      b.lget(1); b.i32c(LF_DEC32); b.u8(OP.I32_EQ);
      b.if_();
        b.lget(6); b.lget(10); b.u8(OP.I32_OR); b.lset(6);
        b.lget(7); b.i32c(1); b.u8(OP.I32_XOR); b.lget(9); b.u8(OP.I32_XOR);
        b.i32c(0x10); b.u8(OP.I32_AND);
        b.if_(); b.lget(6); b.i32c(FLAG_AF); b.u8(OP.I32_OR); b.lset(6); b.end();
        b.lget(7); b.i32c(-2147483648); b.u8(OP.I32_EQ);
        b.if_(); b.lget(6); b.i32c(FLAG_OF); b.u8(OP.I32_OR); b.lset(6); b.end();
      b.end();
      b.end();
      b.end();
      b.end();
    b.end();
  b.end();

  b.lget(6);

  return {
    params: [VAL_I32, VAL_I32, VAL_I32, VAL_I64, VAL_I64, VAL_I64],
    results: [VAL_I32],
    locals: [{ count: 5, type: VAL_I32 }],
    bodyBytes: b.toUint8Array(),
  };
}

/**
 * Emit Wasm function:
 *   evalCond(cc: i32, rflags: i32, lfOp: i32, lfCin: i32, lfA: i64, lfB: i64, lfRes: i64) -> i32 (0 or 1)
 * Evaluates all 16 x86 condition codes with fast paths for JE/JNE/SUB64/LOGIC64 and exact matFlags fallback.
 */
export function makeEvalCondFunc(matFlagsFuncIdx) {
  const b = new ByteBuf(1024);
  // Params: 0=cc, 1=rflags, 2=lfOp, 3=lfCin, 4=lfA, 5=lfB, 6=lfRes
  // Local 7 (i32): f, Local 8 (i32): inv, Local 9 (i32): base
  // Fast path: JE (4) / JNE (5) when lfOp != 0
  b.lget(2);
  b.if_();
    b.lget(0); b.i32c(14); b.u8(OP.I32_AND); b.i32c(4); b.u8(OP.I32_EQ); // cc == 4 or 5
    b.if_();
      b.lget(2); b.i32c(LF_DEC64); b.u8(OP.I32_LE_U);
      b.if_(VAL_I32);
        b.lget(6); b.u8(OP.I64_EQZ);
      b.else_();
        b.lget(2); b.i32c(LF_LOGIC8); b.u8(OP.I32_EQ);
        b.if_(VAL_I32);
          b.lget(6); b.u8(OP.I32_WRAP_I64); b.i32c(0xff); b.u8(OP.I32_AND); b.u8(OP.I32_EQZ);
        b.else_();
          b.lget(6); b.u8(OP.I32_WRAP_I64); b.u8(OP.I32_EQZ);
        b.end();
      b.end();
      // XOR with (cc & 1)
      b.lget(0); b.i32c(1); b.u8(OP.I32_AND); b.u8(OP.I32_XOR);
      b.u8(OP.RETURN);
    b.end();

    // Fast path: LF_SUB64 && lfCin == 0
    b.lget(2); b.i32c(LF_SUB64); b.u8(OP.I32_EQ);
    b.lget(3); b.u8(OP.I32_EQZ); b.u8(OP.I32_AND);
    b.if_();
      b.lget(0); b.i32c(12); b.u8(OP.I32_EQ); b.if_(); b.lget(4); b.lget(5); b.u8(OP.I64_LT_S); b.u8(OP.RETURN); b.end();
      b.lget(0); b.i32c(13); b.u8(OP.I32_EQ); b.if_(); b.lget(4); b.lget(5); b.u8(OP.I64_GE_S); b.u8(OP.RETURN); b.end();
      b.lget(0); b.i32c(14); b.u8(OP.I32_EQ); b.if_(); b.lget(4); b.lget(5); b.u8(OP.I64_LE_S); b.u8(OP.RETURN); b.end();
      b.lget(0); b.i32c(15); b.u8(OP.I32_EQ); b.if_(); b.lget(4); b.lget(5); b.u8(OP.I64_GT_S); b.u8(OP.RETURN); b.end();
      b.lget(0); b.i32c(2);  b.u8(OP.I32_EQ); b.if_(); b.lget(4); b.lget(5); b.u8(OP.I64_LT_U); b.u8(OP.RETURN); b.end();
      b.lget(0); b.i32c(3);  b.u8(OP.I32_EQ); b.if_(); b.lget(4); b.lget(5); b.u8(OP.I64_GE_U); b.u8(OP.RETURN); b.end();
      b.lget(0); b.i32c(6);  b.u8(OP.I32_EQ); b.if_(); b.lget(4); b.lget(5); b.u8(OP.I64_LE_U); b.u8(OP.RETURN); b.end();
      b.lget(0); b.i32c(7);  b.u8(OP.I32_EQ); b.if_(); b.lget(4); b.lget(5); b.u8(OP.I64_GT_U); b.u8(OP.RETURN); b.end();
    b.end();

    // Materialize flags into local 7
    b.lget(1); b.lget(2); b.lget(3); b.lget(4); b.lget(5); b.lget(6);
    b.u8(OP.CALL); b.uleb(matFlagsFuncIdx);
    b.lset(7);
  b.else_();
    b.lget(1); b.lset(7);
  b.end();

  // Evaluate even condition code (cc & 14) on f = local 7, then XOR with (cc & 1)
  b.lget(0); b.i32c(1); b.u8(OP.I32_AND); b.lset(8);
  b.lget(0); b.i32c(1); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND); b.lset(9);

  // 0: OF, 1: CF, 2: ZF, 3: CF|ZF, 4: SF, 5: PF, 6: SF!=OF, 7: ZF|(SF!=OF)
  b.block(VAL_I32); // result of even condition (0 or 1)
    b.block(); b.block(); b.block(); b.block(); b.block(); b.block(); b.block(); b.block();
      b.lget(9);
      b.brTable([0, 1, 2, 3, 4, 5, 6, 7], 0);
    b.end(); // 0: OF
      b.lget(7); b.i32c(FLAG_OF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE); b.br(7);
    b.end(); // 1: CF
      b.lget(7); b.i32c(FLAG_CF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE); b.br(6);
    b.end(); // 2: ZF
      b.lget(7); b.i32c(FLAG_ZF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE); b.br(5);
    b.end(); // 3: CF|ZF
      b.lget(7); b.i32c(FLAG_CF | FLAG_ZF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE); b.br(4);
    b.end(); // 4: SF
      b.lget(7); b.i32c(FLAG_SF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE); b.br(3);
    b.end(); // 5: PF
      b.lget(7); b.i32c(FLAG_PF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE); b.br(2);
    b.end(); // 6: SF != OF
      b.lget(7); b.i32c(FLAG_SF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE);
      b.lget(7); b.i32c(FLAG_OF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE);
      b.u8(OP.I32_NE); b.br(1);
    b.end(); // 7: ZF || (SF != OF)
      b.lget(7); b.i32c(FLAG_ZF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE);
      b.lget(7); b.i32c(FLAG_SF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE);
      b.lget(7); b.i32c(FLAG_OF); b.u8(OP.I32_AND); b.i32c(0); b.u8(OP.I32_NE);
      b.u8(OP.I32_NE);
      b.u8(OP.I32_OR);
  b.end();

  b.lget(8); b.u8(OP.I32_XOR);

  return {
    params: [VAL_I32, VAL_I32, VAL_I32, VAL_I32, VAL_I64, VAL_I64, VAL_I64],
    results: [VAL_I32],
    locals: [{ count: 3, type: VAL_I32 }],
    bodyBytes: b.toUint8Array(),
  };
}

/**
 * Emit Wasm function:
 *   tlbFast(vAddr: i64, maxOff: i32, isWrite: i32) -> i32 (physAddr >= 0 or -1 on miss/cross/mmio/codePage)
 * maxOff: 4095 for 1B, 4094 for 2B, 4092 for 4B, 4088 for 8B.
 */
export function makeTlbFastFunc(L) {
  const b = new ByteBuf(256);
  // Params: 0=vAddr(i64), 1=maxOff(i32), 2=isWrite(i32)
  // Locals (i32): 3=off, 4=idx, 5=phys
  b.lget(0); b.u8(OP.I32_WRAP_I64); b.i32c(0xfff); b.u8(OP.I32_AND); b.ltee(3);
  b.lget(1); b.u8(OP.I32_GT_U);
  b.if_(); b.i32c(-1); b.u8(OP.RETURN); b.end();

  // slotOff = (((i32(vAddr >> 32) * 31) ^ (i32(vAddr) >>> 12)) & 4095) << 4
  b.lget(0); b.i64c32(32); b.u8(OP.I64_SHR_U); b.u8(OP.I32_WRAP_I64);
  b.i32c(31); b.u8(OP.I32_MUL);
  b.lget(0); b.u8(OP.I32_WRAP_I64); b.i32c(12); b.u8(OP.I32_SHR_U);
  b.u8(OP.I32_XOR); b.i32c(4095); b.u8(OP.I32_AND); b.i32c(4); b.u8(OP.I32_SHL); b.ltee(4);

  // Single-check interleaved fast-RAM TLB: tag64 == (vAddr & ~4095) iff present AND TLB_FAST_RAM!
  b.memOp(OP.I64_LOAD, 3, L.offTlbFast);
  b.lget(0); b.i64c(-4096, -1); b.u8(OP.I64_AND);
  b.u8(OP.I64_NE);
  b.if_(); b.i32c(-1); b.u8(OP.RETURN); b.end();

  // phys = tlbFast.phys | off (same cache line as tag64!)
  b.lget(4); b.memOp(OP.I32_LOAD, 2, L.offTlbFast + 8);
  b.lget(3); b.u8(OP.I32_OR); b.ltee(5);

  // If isWrite && 64-byte codeLines bitmap hits at phys or phys+7 -> return -1 (SMC bailout)
  b.lget(2);
  b.if_();
    b.lget(5); b.i32c(9); b.u8(OP.I32_SHR_U);
    b.memOp(OP.I32_LOAD16_U, 0, L.offCodeLines);
    b.lget(5); b.i32c(6); b.u8(OP.I32_SHR_U); b.i32c(7); b.u8(OP.I32_AND);
    b.u8(OP.I32_SHR_U);
    b.i32c(3); b.u8(OP.I32_AND);
    b.if_(); b.i32c(-1); b.u8(OP.RETURN); b.end();
  b.end();

  // Return phys (already on stack!)
  return {
    params: [VAL_I64, VAL_I32, VAL_I32],
    results: [VAL_I32],
    locals: [{ count: 3, type: VAL_I32 }],
    bodyBytes: b.toUint8Array(),
  };
}

/**
 * Emit Wasm function:
 *   mul64SignedHi(a: i64, b: i64) -> i64
 * Computes exact high 64 bits of signed 64x64->128-bit product.
 */
export function makeMul64SignedHiFunc() {
  const b = new ByteBuf(256);
  // Params: 0=a, 1=b
  // Locals (i64): 2=a0, 3=a1, 4=b0, 5=b1, 6=p00, 7=p01, 8=p10, 9=mid, 10=uHi
  const mask32 = (buf) => { buf.i64c(-1, 0); buf.u8(OP.I64_AND); };
  b.lget(0); mask32(b); b.lset(2);
  b.lget(0); b.i64c32(32); b.u8(OP.I64_SHR_U); b.lset(3);
  b.lget(1); mask32(b); b.lset(4);
  b.lget(1); b.i64c32(32); b.u8(OP.I64_SHR_U); b.lset(5);

  b.lget(2); b.lget(4); b.u8(OP.I64_MUL); b.lset(6); // p00
  b.lget(2); b.lget(5); b.u8(OP.I64_MUL); b.lset(7); // p01
  b.lget(3); b.lget(4); b.u8(OP.I64_MUL); b.lset(8); // p10

  // mid = (p00 >>> 32) + (p01 & 0xffffffff) + (p10 & 0xffffffff)
  b.lget(6); b.i64c32(32); b.u8(OP.I64_SHR_U);
  b.lget(7); mask32(b); b.u8(OP.I64_ADD);
  b.lget(8); mask32(b); b.u8(OP.I64_ADD);
  b.lset(9);

  // uHi = (a1 * b1) + (p01 >>> 32) + (p10 >>> 32) + (mid >>> 32)
  b.lget(3); b.lget(5); b.u8(OP.I64_MUL);
  b.lget(7); b.i64c32(32); b.u8(OP.I64_SHR_U); b.u8(OP.I64_ADD);
  b.lget(8); b.i64c32(32); b.u8(OP.I64_SHR_U); b.u8(OP.I64_ADD);
  b.lget(9); b.i64c32(32); b.u8(OP.I64_SHR_U); b.u8(OP.I64_ADD);
  b.lset(10);

  // sHi = uHi - ((a >>s 63) & b) - ((b >>s 63) & a)
  b.lget(10);
  b.lget(0); b.i64c32(63); b.u8(OP.I64_SHR_S); b.lget(1); b.u8(OP.I64_AND); b.u8(OP.I64_SUB);
  b.lget(1); b.i64c32(63); b.u8(OP.I64_SHR_S); b.lget(0); b.u8(OP.I64_AND); b.u8(OP.I64_SUB);

  return {
    params: [VAL_I64, VAL_I64],
    results: [VAL_I64],
    locals: [{ count: 9, type: VAL_I64 }],
    bodyBytes: b.toUint8Array(),
  };
}
