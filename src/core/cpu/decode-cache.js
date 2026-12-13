/**
 * Bounded, data-only decoded basic-block cache for longmode.
 *
 * Strict constraints:
 * - Zero generated JavaScript, zero eval(), zero new Function(), zero Wasm.
 * - Stores ONLY static decoded instruction descriptors in preallocated typed
 *   arrays. Never caches live register or memory operand values.
 * - Full invalidation correctness for self-modifying code (SMC), virtual
 *   aliases (tracked by physical 4 KiB page epoch), cross-page instructions
 *   (tracks both spanned physical pages), CR3/INVLPG remapping (mapEpoch),
 *   reset, faults, interrupts, and TF single-stepping.
 */

import { PageFaultError } from '../memory.js';

// Compact decoded opcode kinds executed in Cpu._execBlock()
export const OP_FALLBACK       = 0;  // Delegate single instruction to _execOne()
export const OP_MOV_R64_R64    = 1;
export const OP_MOV_R32_R32    = 2;
export const OP_MOV_R64_IMM32  = 3;  // sign-extended imm32 -> r64
export const OP_MOV_R64_IMM64  = 4;  // imm64 (immLo, immHi) -> r64
export const OP_MOV_R32_IMM32  = 5;  // zero-extended imm32 -> r64
export const OP_MOV_R8_IMM8    = 6;  // imm8 -> r8 (preserves high bits)
export const OP_MOV_R64_M64    = 7;
export const OP_MOV_M64_R64    = 8;
export const OP_MOV_R32_M32    = 9;
export const OP_MOV_M32_R32    = 10;
export const OP_MOV_R16_M16    = 11;
export const OP_MOV_M16_R16    = 12;
export const OP_MOV_R8_M8      = 13;
export const OP_MOV_M8_R8      = 14;
export const OP_MOVZX_R64_M8   = 15;
export const OP_MOVZX_R64_M16  = 16;
export const OP_MOVZX_R64_R8   = 17;
export const OP_MOVZX_R64_R16  = 18;
export const OP_MOVSXD_R64_R32 = 19;
export const OP_MOVSXD_R64_M32 = 20;
export const OP_MOVSX_R64_M8   = 21;
export const OP_MOVSX_R64_M16  = 22;
export const OP_LEA_R64        = 23;
export const OP_ALU64_RR       = 24; // sub = 0..7 (ADD/OR/ADC/SBB/AND/SUB/XOR/CMP)
export const OP_ALU64_RI       = 25; // sub = 0..7, sign-extended imm32
export const OP_ALU64_RM       = 26; // r64 op [ea]
export const OP_ALU64_MR       = 27; // [ea] op r64
export const OP_ALU32_RR       = 28; // 32-bit reg-reg (zero-extends dst except CMP)
export const OP_ALU32_RI       = 29; // 32-bit reg-imm
export const OP_INC_R64        = 30;
export const OP_DEC_R64        = 31;
export const OP_TEST64_RR      = 32;
export const OP_TEST32_RR      = 33;
export const OP_TEST8_MI       = 34; // test byte [ea], imm8
export const OP_TEST8_RI       = 35; // test r8, imm8
export const OP_SHIFT64_RI     = 36; // sub: 0=ROL,1=ROR,4=SHL,5=SHR,7=SAR; imm=count&63
export const OP_SHIFT32_RI     = 37;
export const OP_BT64_RI        = 38; // sub: 4=BT,5=BTS,6=BTR,7=BTC; imm=bit&63
export const OP_IMUL64_RR      = 39; // 0F AF r64, r64
export const OP_IMUL64_RRI     = 40; // 69/6B r64, r64, imm32
export const OP_PUSH_R64       = 41;
export const OP_POP_R64        = 42;
export const OP_JMP_REL        = 43; // targetLo in immLo, targetHi in immHi (valid if no 32b wrap or computed)
export const OP_JCC_REL        = 44; // cc in sub (0..15), disp in disp
export const OP_CALL_REL       = 45;
export const OP_RET            = 46;
export const OP_RET_IMM16      = 47;
export const OP_LODSQ          = 48; // 48 AD (non-REP)
export const OP_CMOVCC64_RR    = 49; // 48 0F 40..4F r64, r64
export const OP_SETCC_R8       = 50; // 0F 90..9F r8
export const OP_MOV_M64_IMM32  = 51; // 48 C7 /0 [ea], sign-ext imm32
export const OP_MOV_M32_IMM32  = 52; // C7 /0 [ea], imm32
export const OP_MOV_M8_IMM8    = 53; // C6 /0 [ea], imm8
export const OP_ALU64_MI       = 54; // 48 81/83 [ea], sign-ext imm32
export const OP_MOV_R8_R8      = 55; // 88/8A r8, r8
export const OP_NEG_R64        = 56; // 48 F7 /3 r64
export const OP_NOT_R64        = 57; // 48 F7 /2 r64
export const OP_CDQE           = 58; // 48 98 (sign-extend EAX -> RAX)
export const OP_CQO            = 59; // 48 99 (sign-extend RAX -> RDX:RAX)
export const OP_NOP            = 60;
export const OP_LEAVE          = 61; // C9 (RSP=RBP; RBP=pop64)
export const OP_PUSH_M64       = 62; // FF /6 [ea]
export const OP_JMP_R64        = 63; // FF /4 r64
export const OP_MOVSX_R64_R8   = 64; // 48 0F BE r64, r8
export const OP_MOVSX_R64_R16  = 65; // 48 0F BF r64, r16
export const OP_IMUL64_1OP     = 66; // 48 F7 /5 r64 (RDX:RAX = RAX * r64)
export const OP_IDIV64_1OP     = 67; // 48 F7 /7 r64
export const OP_BT_M_IMM       = 68; // 0F BA /4..7 [ea], imm8
export const OP_BT32_RI        = 69; // 0F BA /4..7 r32, imm8
export const OP_XLATB          = 70; // D7
export const OP_TEST8_RR       = 71; // 84 r8, r8
export const OP_TEST32_RI      = 72; // A9 imm32 / F7 /0 r32, imm32
export const OP_INC_M64        = 73; // 48 FF /0 [ea]
export const OP_DEC_M64        = 74; // 48 FF /1 [ea]
export const OP_X87            = 75; // D8..DF x87 FPU op (does not break basic block!)
export const OP_CMP64_RR_JCC   = 76; // Fused: CMP r64, r64 + Jcc rel (exact lazy flags preserved!)
export const OP_CMP64_RI_JCC   = 77; // Fused: CMP r64, imm32 + Jcc rel (exact lazy flags preserved!)
export const OP_TEST64_RR_JCC  = 78; // Fused: TEST r64, r64 + Jcc rel (exact lazy flags preserved!)
export const OP_RDTSC          = 79; // 0F 31
export const OP_ALU32_MI       = 80; // 81/83 [ea], imm32/imm8 (32-bit)
export const OP_ALU8_RI        = 81; // 80 r8, imm8
export const OP_ALU8_MI        = 82; // 80 [ea], imm8
export const OP_PUSH_IMM       = 83; // 6A imm8 / 68 imm32 (sign-extended to 64-bit)
export const OP_LODSB          = 84; // AC (non-REP)
export const OP_STOSB          = 85; // AA (non-REP)
export const OP_STOSD          = 86; // AB (non-REP, 32-bit)
export const OP_LODSD          = 87; // AD (non-REP, 32-bit)
export const OP_POP_M64        = 88; // 8F /0 [ea] (64-bit, non-RSP base/idx)
export const OP_CALL_M64       = 89; // FF /2 [ea] (indirect 64-bit call, breaks block)
export const OP_SHIFT64_RCL    = 90; // 48..4F D3 /0,1,4,5,7 r64, CL
export const OP_CLD            = 91; // FC
export const OP_STD            = 92; // FD

// Effective-address modes stored in eaMode (3 bits)
export const EA_NONE           = 0;
export const EA_BASE_DISP      = 1; // [baseReg + disp]
export const EA_BASE_IDX_DISP  = 2; // [baseReg + (idxReg << scale) + disp]
export const EA_IDX_DISP       = 3; // [(idxReg << scale) + disp] (no base)
export const EA_DISP_ONLY      = 4; // [disp] (absolute 32-bit sign-extended)
export const EA_RIP_REL        = 5; // [nextRip + disp]

// Segment override encoding (2 bits)
export const SEG_NONE          = 0;
export const SEG_FS            = 1;
export const SEG_GS            = 2;

// Pool & block-table geometry (fixed bounded memory: ~5.1 MiB total)
export const OP_STRIDE         = 8;      // 8 Int32s per decoded op
export const MAX_POOL_OPS      = 131072; // 131,072 * 32 B = 4.0 MiB
export const BLOCK_TABLE_SIZE  = 16384;  // power of 2
export const BLOCK_TABLE_MASK  = BLOCK_TABLE_SIZE - 1;
export const MAX_BLOCK_OPS     = 48;

export class DecodeCache {
  constructor(mem = null) {
    const buf = mem?.wasmMemory?.buffer || null;
    const L = mem?.wasmLayout || null;
    this.ops = buf ? new Int32Array(buf, L.offOpsPool, MAX_POOL_OPS * OP_STRIDE) : new Int32Array(MAX_POOL_OPS * OP_STRIDE);
    this.poolTop = 0;

    // Parallel typed arrays for 16,384 direct-mapped block headers (shared with WebAssembly.Memory when provided)
    this.bValid    = buf ? new Uint8Array(buf, L.offBValid, BLOCK_TABLE_SIZE) : new Uint8Array(BLOCK_TABLE_SIZE);
    this.bRipLo    = new Int32Array(BLOCK_TABLE_SIZE);
    this.bRipHi    = new Int32Array(BLOCK_TABLE_SIZE);
    this.bRip64I32 = buf ? new Int32Array(buf, L.offBRip64, BLOCK_TABLE_SIZE * 2) : new Int32Array(BLOCK_TABLE_SIZE * 2);
    this.bPhysP1   = buf ? new Int32Array(buf, L.offBPhysP1, BLOCK_TABLE_SIZE) : new Int32Array(BLOCK_TABLE_SIZE);
    this.bEpoch1   = buf ? new Uint32Array(buf, L.offBEpoch1, BLOCK_TABLE_SIZE) : new Uint32Array(BLOCK_TABLE_SIZE);
    this.bPhysP2   = buf ? new Int32Array(buf, L.offBPhysP2, BLOCK_TABLE_SIZE) : new Int32Array(BLOCK_TABLE_SIZE); // -1 if single-page
    this.bEpoch2   = buf ? new Uint32Array(buf, L.offBEpoch2, BLOCK_TABLE_SIZE) : new Uint32Array(BLOCK_TABLE_SIZE);
    this.bMapEpoch = buf ? new Uint32Array(buf, L.offBMapEpoch, BLOCK_TABLE_SIZE) : new Uint32Array(BLOCK_TABLE_SIZE);
    this.bStart    = new Int32Array(BLOCK_TABLE_SIZE);
    this.bCount    = new Uint16Array(BLOCK_TABLE_SIZE);
    this.bStartBase = buf ? new Int32Array(buf, L.offBStartBase, BLOCK_TABLE_SIZE) : new Int32Array(BLOCK_TABLE_SIZE);
    this.bEndBase   = buf ? new Int32Array(buf, L.offBEndBase, BLOCK_TABLE_SIZE) : new Int32Array(BLOCK_TABLE_SIZE);
    this.bEndRipLo  = new Int32Array(BLOCK_TABLE_SIZE);
    this.bEndRipHi  = new Int32Array(BLOCK_TABLE_SIZE);
    this.bEndRip64I32 = buf ? new Int32Array(buf, L.offBEndRip64, BLOCK_TABLE_SIZE * 2) : new Int32Array(BLOCK_TABLE_SIZE * 2);
    this.bBatchKind = new Uint8Array(BLOCK_TABLE_SIZE);

    // Hotness counters & uncompilable hint (for runtime Wasm hot-region compiler)
    this.bHotCount = new Uint32Array(BLOCK_TABLE_SIZE);
    this.bRegion   = new Int16Array(BLOCK_TABLE_SIZE).fill(-1);
    this.bIndirectTargets = new Map(); // legacy compat

    // Direct block-to-block chaining metadata (sound across SMC, aliases, remaps, and evictions)
    this.bSlotVer   = buf ? new Uint32Array(buf, L.offBSlotVer, BLOCK_TABLE_SIZE) : new Uint32Array(BLOCK_TABLE_SIZE);
    this.bTakenSlot = (buf ? new Int32Array(buf, L.offBTakenSlot, BLOCK_TABLE_SIZE) : new Int32Array(BLOCK_TABLE_SIZE)).fill(-1);
    this.bTakenVer  = buf ? new Uint32Array(buf, L.offBTakenVer, BLOCK_TABLE_SIZE) : new Uint32Array(BLOCK_TABLE_SIZE);
    this.bTakenGen  = buf ? new Uint32Array(buf, L.offBTakenGen, BLOCK_TABLE_SIZE) : new Uint32Array(BLOCK_TABLE_SIZE);
    this.bFallSlot  = (buf ? new Int32Array(buf, L.offBFallSlot, BLOCK_TABLE_SIZE) : new Int32Array(BLOCK_TABLE_SIZE)).fill(-1);
    this.bFallVer   = buf ? new Uint32Array(buf, L.offBFallVer, BLOCK_TABLE_SIZE) : new Uint32Array(BLOCK_TABLE_SIZE);
    this.bFallGen   = buf ? new Uint32Array(buf, L.offBFallGen, BLOCK_TABLE_SIZE) : new Uint32Array(BLOCK_TABLE_SIZE);
    this.chainGen   = 1;

    this.hits = 0;
    this.misses = 0;
    this.flushes = 0;
    this.blocksDecoded = 0;
    this.onFlush = null;
  }

  bumpChainGen() {
    this.chainGen = ((this.chainGen + 1) >>> 0) || 1;
  }

  flush() {
    this.bValid.fill(0);
    this.bBatchKind.fill(0);
    this.bHotCount.fill(0);
    this.bRegion.fill(-1);
    this.bIndirectTargets.clear();
    this.bTakenSlot.fill(-1);
    this.bFallSlot.fill(-1);
    this.poolTop = 0;
    this.bumpChainGen();
    this.flushes++;
    if (this.onFlush) this.onFlush();
  }

  hashSlot(ripLo, ripHi) {
    let h = Math.imul(ripLo ^ Math.imul(ripHi, 0x9e3779b1), 0x45d9f3b);
    h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
    return (h >>> 18) & BLOCK_TABLE_MASK;
  }

  /**
   * Look up a cached basic block for (ripLo, ripHi), validating:
   * - exact virtual RIP tag
   * - mem.mapEpoch (CR3 / INVLPG invalidation)
   * - mem.pageEpoch[physPage1] (and physPage2 if block spans 2 pages) for SMC & alias safety
   * Returns block slot index (0..BLOCK_TABLE_SIZE-1), or -1 on miss/stale.
   */
  lookup(ripLo, ripHi, mem) {
    const slot = this.hashSlot(ripLo, ripHi);
    if (
      this.bValid[slot] !== 0 &&
      this.bRipLo[slot] === ripLo &&
      this.bRipHi[slot] === ripHi &&
      this.bMapEpoch[slot] === mem.mapEpoch &&
      mem.pageEpoch[this.bPhysP1[slot]] === this.bEpoch1[slot]
    ) {
      const p2 = this.bPhysP2[slot];
      if (p2 < 0 || mem.pageEpoch[p2] === this.bEpoch2[slot]) {
        this.hits++;
        return slot;
      }
    }
    this.misses++;
    return -1;
  }

  /**
   * Decode a new basic block starting at (startRipLo, startRipHi) from guest memory.
   * Only decodes from fast RAM pages; returns -1 if initial page is non-RAM/faulting.
   */
  decodeBlock(startRipLo, startRipHi, mem) {
    let firstPhys;
    try {
      firstPhys = mem.translateFast(startRipLo, startRipHi, false);
    } catch (err) {
      if (err instanceof PageFaultError) return -1;
      throw err;
    }
    if (firstPhys < 0) return -1;

    if (this.poolTop + MAX_BLOCK_OPS > MAX_POOL_OPS) {
      this.flush();
    }

    const pPage1 = firstPhys >>> 12;
    const epoch1 = mem.pageEpoch[pPage1];
    let pPage2 = -1;
    let epoch2 = 0;
    let vPage1Lo = startRipLo >>> 12;
    let vPage1Hi = startRipHi;
    let vPage2Lo = -1;
    let vPage2Hi = 0;

    // Fast byte reader bound to at most 2 translated physical RAM pages
    let curLo = startRipLo;
    let curHi = startRipHi;
    let pageLimitHit = false;
    const ram = mem.ram;

    const readByte = () => {
      const vpLo = curLo >>> 12;
      const off = curLo & 0xfff;
      let phys;
      if (vpLo === vPage1Lo && curHi === vPage1Hi) {
        phys = (pPage1 << 12) | off;
      } else if (pPage2 >= 0 && vpLo === vPage2Lo && curHi === vPage2Hi) {
        phys = (pPage2 << 12) | off;
      } else if (pPage2 < 0) {
        let p;
        try {
          p = mem.translateFast(curLo, curHi, false);
        } catch (err) {
          if (err instanceof PageFaultError) {
            pageLimitHit = true;
            return -1;
          }
          throw err;
        }
        if (p < 0) {
          pageLimitHit = true;
          return -1;
        }
        pPage2 = p >>> 12;
        epoch2 = mem.pageEpoch[pPage2];
        vPage2Lo = vpLo;
        vPage2Hi = curHi;
        phys = p;
      } else {
        pageLimitHit = true;
        return -1;
      }
      const nextLo = (curLo + 1) | 0;
      if (nextLo === 0) curHi = (curHi + 1) | 0;
      curLo = nextLo;
      return ram[phys];
    };

    const readI8 = () => {
      const b = readByte();
      return b < 0 ? 0 : ((b << 24) >> 24);
    };

    const readU16 = () => {
      const b0 = readByte();
      const b1 = readByte();
      return (b0 < 0 || b1 < 0) ? 0 : (b0 | (b1 << 8));
    };

    const readI32 = () => {
      const b0 = readByte();
      const b1 = readByte();
      const b2 = readByte();
      const b3 = readByte();
      return (b0 < 0 || b1 < 0 || b2 < 0 || b3 < 0)
        ? 0
        : (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24));
    };

    const ops = this.ops;
    const startIdx = this.poolTop;
    let count = 0;

    while (count < MAX_BLOCK_OPS) {
      const insRipLo = curLo;
      const insRipHi = curHi;
      // Do not mix instructions with different ripHi inside one block (rare 4 GiB boundary)
      if (insRipHi !== startRipHi) break;

      const savedPPage2 = pPage2;
      const savedVPage2Lo = vPage2Lo;
      const savedVPage2Hi = vPage2Hi;
      const savedEpoch2 = epoch2;
      pageLimitHit = false;

      const decoded = decodeSingleInstruction(readByte, readI8, readU16, readI32, () => curLo, insRipLo);

      if (pageLimitHit) {
        // Crossed into a 3rd page mid-instruction: roll back and end block before this instruction
        pPage2 = savedPPage2;
        vPage2Lo = savedVPage2Lo;
        vPage2Hi = savedVPage2Hi;
        epoch2 = savedEpoch2;
        if (count === 0) return -1;
        break;
      }

      const base = (startIdx + count) * OP_STRIDE;
      const insLen = (curLo - insRipLo) | 0;
      const k = decoded.kind;

      // Precompute absolute target RIP for relative branches/calls so runtime does zero target math
      if (k === OP_JMP_REL || k === OP_JCC_REL || k === OP_CALL_REL) {
        const disp = decoded.disp;
        const tLo = (curLo + disp) | 0;
        const tHi = (curHi + (disp < 0 ? -1 : 0) + ((tLo >>> 0) < (curLo >>> 0) ? 1 : 0)) | 0;

        // Data-only macro-op fusion: fuse non-faulting register CMP/TEST + Jcc into one dispatch
        // (runtime still updates lazy flags faithfully and guards maxSteps >= executed + 2).
        if (k === OP_JCC_REL && count >= 1 && curHi === startRipHi) {
          const prevBase = (startIdx + count - 1) * OP_STRIDE;
          const prevKind = ops[prevBase];
          const prevPacked = ops[prevBase + 1];
          const cc = (decoded.packed >>> 24) & 15;
          if (prevKind === OP_ALU64_RR && ((prevPacked >>> 24) & 7) === 7) {
            ops[prevBase]     = OP_CMP64_RR_JCC;
            ops[prevBase + 1] = (prevPacked & 0x00ffffff) | (cc << 24);
            ops[prevBase + 2] = tLo;
            ops[prevBase + 4] = tHi;
            ops[prevBase + 5] = (ops[prevBase + 5] + insLen) | 0;
            ops[prevBase + 7] = curLo; // fallthrough nextRipLo
            break;
          }
          if (prevKind === OP_ALU64_RI && ((prevPacked >>> 24) & 7) === 7) {
            ops[prevBase]     = OP_CMP64_RI_JCC;
            ops[prevBase + 1] = (prevPacked & 0x00ffffff) | (cc << 24);
            ops[prevBase + 2] = tLo;
            // ops[prevBase + 3] keeps sign-extended imm32
            ops[prevBase + 4] = tHi;
            ops[prevBase + 5] = (ops[prevBase + 5] + insLen) | 0;
            ops[prevBase + 7] = curLo;
            break;
          }
          if (prevKind === OP_TEST64_RR) {
            ops[prevBase]     = OP_TEST64_RR_JCC;
            ops[prevBase + 1] = (prevPacked & 0x00ffffff) | (cc << 24);
            ops[prevBase + 2] = tLo;
            ops[prevBase + 4] = tHi;
            ops[prevBase + 5] = (ops[prevBase + 5] + insLen) | 0;
            ops[prevBase + 7] = curLo;
            break;
          }
        }

        ops[base]     = k;
        ops[base + 1] = decoded.packed;
        ops[base + 2] = tLo;
        ops[base + 3] = decoded.immLo;
        ops[base + 4] = tHi;
        ops[base + 5] = insLen;
        ops[base + 6] = insRipLo;
        ops[base + 7] = curLo; // nextRipLo
        count++;
        break;
      }

      ops[base]     = k;
      ops[base + 1] = decoded.packed;
      ops[base + 2] = decoded.disp;
      ops[base + 3] = decoded.immLo;
      ops[base + 4] = decoded.immHi;
      ops[base + 5] = insLen; // instrLen (0 for fallback)
      ops[base + 6] = insRipLo;
      ops[base + 7] = decoded.meta;
      count++;

      if (decoded.endsBlock) break;
    }

    if (count === 0) return -1;

    // Intrablock dead-flag hint on INC/DEC r64 when immediately followed by a non-faulting
    // register op that unconditionally overwrites all 6 arithmetic flags without reading any flag.
    for (let i = 0; i < count - 1; i++) {
      const b = (startIdx + i) * OP_STRIDE;
      const k = ops[b];
      if (k === OP_INC_R64 || k === OP_DEC_R64) {
        const nk = ops[b + OP_STRIDE];
        let overwritesAll = false;
        if (
          nk === OP_CMP64_RR_JCC || nk === OP_CMP64_RI_JCC || nk === OP_TEST64_RR_JCC ||
          nk === OP_TEST64_RR || nk === OP_TEST32_RR || nk === OP_TEST8_RR ||
          nk === OP_TEST8_RI || nk === OP_TEST32_RI
        ) {
          overwritesAll = true;
        } else if (nk === OP_ALU64_RR || nk === OP_ALU64_RI || nk === OP_ALU32_RR || nk === OP_ALU32_RI) {
          const nsub = (ops[b + OP_STRIDE + 1] >>> 24) & 7;
          if (nsub !== 2 && nsub !== 3) overwritesAll = true; // not ADC/SBB
        }
        if (overwritesAll) {
          ops[b + 1] |= 0x10000000;
        }
      }
    }

    // Mark exact spanned 64-byte physical code lines in mem.codeLines (eliminates false SMC on same-page data!)
    const lastBase = (startIdx + count - 1) * OP_STRIDE;
    const lastLen = ops[lastBase + 5];
    const effEndLo = (ops[lastBase + 6] + (lastLen > 0 ? lastLen : 15)) | 0;
    const totalLen = Math.max(1, (effEndLo - startRipLo) >>> 0);
    const firstOff = firstPhys & 0xfff;
    const len1 = Math.min(totalLen, 4096 - firstOff);
    mem.markCodeRange(firstPhys, len1);
    if (pPage2 >= 0 && totalLen > len1) {
      mem.markCodeRange(pPage2 << 12, Math.min(4096, totalLen - len1));
    }

    const slot = this.hashSlot(startRipLo, startRipHi);
    this.bSlotVer[slot]   = ((this.bSlotVer[slot] + 1) >>> 0) || 1;
    this.bValid[slot]     = 1;
    this.bRipLo[slot]     = startRipLo;
    this.bRipHi[slot]     = startRipHi;
    this.bRip64I32[slot << 1]       = startRipLo;
    this.bRip64I32[(slot << 1) | 1] = startRipHi;
    this.bPhysP1[slot]    = pPage1;
    this.bEpoch1[slot]    = epoch1;
    this.bPhysP2[slot]    = pPage2;
    this.bEpoch2[slot]    = epoch2;
    this.bMapEpoch[slot]  = mem.mapEpoch;
    this.bStart[slot]     = startIdx;
    this.bCount[slot]     = count;
    this.bStartBase[slot] = startIdx * OP_STRIDE;
    this.bEndBase[slot]   = (startIdx + count) * OP_STRIDE;
    this.bEndRipLo[slot]  = curLo;
    this.bEndRipHi[slot]  = curHi;
    this.bEndRip64I32[slot << 1]       = curLo;
    this.bEndRip64I32[(slot << 1) | 1] = curHi;
    this.bHotCount[slot] = 0;
    this.bRegion[slot]   = -1;
    this.bIndirectTargets.delete(slot);
    let batchKind = 0;
    if (count === 3) {
      const b0 = startIdx * OP_STRIDE;
      const k0 = ops[b0];
      const k1 = ops[b0 + 8];
      const k2 = ops[b0 + 16];
      if (((ops[b0 + 17] >>> 24) & 15) === 4) {
        if (
          k0 === OP_MOVZX_R64_M8 && k1 === OP_INC_R64 && k2 === OP_CMP64_RI_JCC &&
          ((ops[b0 + 1] >>> 18) & 31) === (EA_BASE_DISP << 2) && ops[b0 + 2] === 0
        ) {
          batchKind = 1;
        } else if (
          k0 === OP_LODSQ && k1 === OP_MOV_R64_M64 && k2 === OP_CMP64_RR_JCC &&
          ((ops[b0 + 9] >>> 18) & 31) === (EA_BASE_DISP << 2) && ops[b0 + 10] === 0
        ) {
          batchKind = 2;
        } else if (
          k0 === OP_LODSQ && k1 === OP_ALU64_MR && k2 === OP_JCC_REL &&
          ((ops[b0 + 9] >>> 24) & 7) === 7 &&
          ((ops[b0 + 9] >>> 18) & 31) === (EA_BASE_DISP << 2) && ops[b0 + 10] === 0 &&
          (ops[b0 + 9] & 15) === 0
        ) {
          batchKind = 3;
        }
      }
    }
    this.bBatchKind[slot] = batchKind;
    this.bTakenSlot[slot] = -1;
    this.bFallSlot[slot]  = -1;

    this.poolTop = startIdx + count;
    this.blocksDecoded++;
    return slot;
  }
}

// Reusable scratch return object for decodeSingleInstruction (allocation-free)
const _dec = { kind: 0, packed: 0, disp: 0, immLo: 0, immHi: 0, meta: 0, endsBlock: true };

// Pack helper:
// bits 0..3:   dstReg (or reg)
// bits 4..7:   srcReg (or rm)
// bits 8..11:  baseReg
// bits 12..15: idxReg
// bits 16..17: scale (0..3)
// bits 18..19: segOv (0=none, 1=FS, 2=GS)
// bits 20..22: eaMode (0..5)
// bits 23:     hasRex (for 8-bit register decoding SPL/BPL/SIL/DIL vs AH/CH/DH/BH)
// bits 24..27: subOp / condCode (0..15)
// bits 28..31: extra flags
function pack(dst, src, base, idx, scale, segOv, eaMode, hasRex, sub) {
  return (
    (dst & 15) |
    ((src & 15) << 4) |
    ((base & 15) << 8) |
    ((idx & 15) << 12) |
    ((scale & 3) << 16) |
    ((segOv & 3) << 18) |
    ((eaMode & 7) << 20) |
    ((hasRex ? 1 : 0) << 23) |
    ((sub & 15) << 24)
  ) | 0;
}

function makeFallback() {
  _dec.kind = OP_FALLBACK;
  _dec.packed = 0;
  _dec.disp = 0;
  _dec.immLo = 0;
  _dec.immHi = 0;
  _dec.meta = 0;
  _dec.endsBlock = true;
  return _dec;
}

const _ea = { isMem: false, mod: 0, reg: 0, rm: 0, base: 0, idx: 0, scale: 0, mode: 0, disp: 0 };

function decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB) {
  const modrm = readByte();
  if (modrm < 0) return false;
  const mod = (modrm >>> 6) & 3;
  const reg = ((modrm >>> 3) & 7) | (rexR ? 8 : 0);
  const rmLow = modrm & 7;
  const rm = rmLow | (rexB ? 8 : 0);

  _ea.mod = mod;
  _ea.reg = reg;
  _ea.rm = rm;

  if (mod === 3) {
    _ea.isMem = false;
    _ea.mode = EA_NONE;
    _ea.base = 0;
    _ea.idx = 0;
    _ea.scale = 0;
    _ea.disp = 0;
    return true;
  }

  _ea.isMem = true;
  let base = 0;
  let idx = 0;
  let scale = 0;
  let mode = EA_BASE_DISP;
  let disp = 0;

  if (rmLow === 4) {
    const sib = readByte();
    if (sib < 0) return false;
    scale = (sib >>> 6) & 3;
    const idxLow = (sib >>> 3) & 7;
    const idxReg = idxLow | (rexX ? 8 : 0);
    const baseLow = sib & 7;
    const baseReg = baseLow | (rexB ? 8 : 0);
    const hasBase = !(mod === 0 && baseLow === 5);
    const hasIdx = idxReg !== 4;

    if (hasBase && hasIdx) {
      mode = EA_BASE_IDX_DISP;
      base = baseReg;
      idx = idxReg;
    } else if (hasBase) {
      mode = EA_BASE_DISP;
      base = baseReg;
    } else if (hasIdx) {
      mode = EA_IDX_DISP;
      idx = idxReg;
      disp = readI32();
    } else {
      mode = EA_DISP_ONLY;
      disp = readI32();
    }

    if (mod === 1) disp = readI8();
    else if (mod === 2) disp = readI32();
  } else if (mod === 0 && rmLow === 5) {
    mode = EA_RIP_REL;
    disp = readI32();
  } else {
    mode = EA_BASE_DISP;
    base = rm;
    if (mod === 1) disp = readI8();
    else if (mod === 2) disp = readI32();
  }

  _ea.base = base;
  _ea.idx = idx;
  _ea.scale = scale;
  _ea.mode = mode;
  _ea.disp = disp | 0;
  return true;
}

function decodeSingleInstruction(readByte, readI8, readU16, readI32, getCurLo, insRipLo) {
  let p66 = false;
  let p67 = false;
  let rep = 0;
  let lock = false;
  let segOv = SEG_NONE;
  let rex = 0;
  let hasRex = false;
  let op = -1;

  for (let i = 0; i < 15; i++) {
    const b = readByte();
    if (b < 0) return makeFallback();
    if (b === 0x66) { p66 = true; hasRex = false; rex = 0; continue; }
    if (b === 0x67) { p67 = true; hasRex = false; rex = 0; continue; }
    if (b === 0xf2 || b === 0xf3) { rep = b; hasRex = false; rex = 0; continue; }
    if (b === 0xf0) { lock = true; hasRex = false; rex = 0; continue; }
    if (b === 0x64) { segOv = SEG_FS; hasRex = false; rex = 0; continue; }
    if (b === 0x65) { segOv = SEG_GS; hasRex = false; rex = 0; continue; }
    if (b === 0x26 || b === 0x2e || b === 0x36 || b === 0x3e) { hasRex = false; rex = 0; continue; }
    if (b >= 0x40 && b <= 0x4f) { rex = b; hasRex = true; continue; }
    op = b;
    break;
  }

  // PAUSE (F3 90) -> architectural NOP
  if (rep === 0xf3 && op === 0x90 && (rex & 1) === 0 && !p67 && !lock) {
    _dec.kind = OP_NOP; _dec.packed = 0; _dec.disp = 0; _dec.immLo = 0; _dec.immHi = 0; _dec.meta = 0; _dec.endsBlock = false;
    return _dec;
  }

  // Fallback for rare prefix combinations (32-bit addr override, REP, or LOCK except 0F BA bit-test)
  if (op < 0 || p67 || rep !== 0 || (lock && op !== 0x0f)) return makeFallback();

  const rexW = (rex & 8) !== 0;
  const rexR = (rex & 4) !== 0;
  const rexX = (rex & 2) !== 0;
  const rexB = (rex & 1) !== 0;
  const opSize = rexW ? 8 : (p66 ? 2 : 4);

  const emit = (kind, packed, disp = 0, immLo = 0, immHi = 0, endsBlock = false, meta = 0) => {
    _dec.kind = kind;
    _dec.packed = packed;
    _dec.disp = disp | 0;
    _dec.immLo = immLo | 0;
    _dec.immHi = immHi | 0;
    _dec.endsBlock = endsBlock;
    _dec.meta = meta | 0;
    return _dec;
  };

  // ---- Primary 1-byte opcodes ----
  switch (op) {
    // NOP (0x90, excluding XCHG when rexB=1)
    case 0x90:
      if (!rexB) return emit(OP_NOP, 0);
      return makeFallback();

    // CDQE (48 98) / CQO (48 99)
    case 0x98:
      if (rexW) return emit(OP_CDQE, 0);
      return makeFallback();
    case 0x99:
      if (rexW) return emit(OP_CQO, 0);
      return makeFallback();

    // Non-REP string ops: STOSB (AA), STOSD (AB), LODSB (AC), LODSD/LODSQ (AD)
    case 0xaa:
      if (segOv === SEG_NONE) return emit(OP_STOSB, 0);
      return makeFallback();
    case 0xab:
      if (opSize === 4 && segOv === SEG_NONE) return emit(OP_STOSD, 0);
      return makeFallback();
    case 0xac:
      if (segOv === SEG_NONE) return emit(OP_LODSB, 0);
      return makeFallback();
    case 0xad:
      if (segOv === SEG_NONE) {
        if (rexW) return emit(OP_LODSQ, 0);
        if (opSize === 4) return emit(OP_LODSD, 0);
      }
      return makeFallback();

    // PUSH r64 (50..57) & POP r64 (58..5F)
    case 0x50: case 0x51: case 0x52: case 0x53: case 0x54: case 0x55: case 0x56: case 0x57:
      if (!p66 || rexW) {
        return emit(OP_PUSH_R64, pack((op & 7) | (rexB ? 8 : 0), 0, 0, 0, 0, 0, 0, 0, 0));
      }
      return makeFallback();
    case 0x58: case 0x59: case 0x5a: case 0x5b: case 0x5c: case 0x5d: case 0x5e: case 0x5f:
      if (!p66 || rexW) {
        return emit(OP_POP_R64, pack((op & 7) | (rexB ? 8 : 0), 0, 0, 0, 0, 0, 0, 0, 0));
      }
      return makeFallback();

    // MOV r8, imm8 (B0..B7)
    case 0xb0: case 0xb1: case 0xb2: case 0xb3: case 0xb4: case 0xb5: case 0xb6: case 0xb7: {
      const imm = readByte();
      if (imm < 0) return makeFallback();
      const reg = (op & 7) | (rexB ? 8 : 0);
      return emit(OP_MOV_R8_IMM8, pack(reg, 0, 0, 0, 0, 0, 0, hasRex, 0), 0, imm);
    }

    // MOV r32/r64, imm32/imm64 (B8..BF)
    case 0xb8: case 0xb9: case 0xba: case 0xbb: case 0xbc: case 0xbd: case 0xbe: case 0xbf: {
      const reg = (op & 7) | (rexB ? 8 : 0);
      if (opSize === 8) {
        const lo = readI32();
        const hi = readI32();
        return emit(OP_MOV_R64_IMM64, pack(reg, 0, 0, 0, 0, 0, 0, 0, 0), 0, lo, hi);
      }
      if (opSize === 4) {
        const lo = readI32();
        return emit(OP_MOV_R32_IMM32, pack(reg, 0, 0, 0, 0, 0, 0, 0, 0), 0, lo);
      }
      return makeFallback();
    }

    // ALU r/m64|32, r64|32 (01,09,11,19,21,29,31,39)
    case 0x01: case 0x09: case 0x11: case 0x19: case 0x21: case 0x29: case 0x31: case 0x39: {
      if (opSize !== 8 && opSize !== 4) return makeFallback();
      if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
      const sub = (op >>> 3) & 7;
      if (!_ea.isMem) {
        return emit(
          opSize === 8 ? OP_ALU64_RR : OP_ALU32_RR,
          pack(_ea.rm, _ea.reg, 0, 0, 0, 0, 0, 0, sub),
        );
      }
      if (opSize === 8) {
        return emit(OP_ALU64_MR, pack(_ea.reg, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, sub), _ea.disp);
      }
      return makeFallback();
    }

    // ALU r64|32, r/m64|32 (03,0B,13,1B,23,2B,33,3B)
    case 0x03: case 0x0b: case 0x13: case 0x1b: case 0x23: case 0x2b: case 0x33: case 0x3b: {
      if (opSize !== 8 && opSize !== 4) return makeFallback();
      if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
      const sub = (op >>> 3) & 7;
      if (!_ea.isMem) {
        return emit(
          opSize === 8 ? OP_ALU64_RR : OP_ALU32_RR,
          pack(_ea.reg, _ea.rm, 0, 0, 0, 0, 0, 0, sub),
        );
      }
      if (opSize === 8) {
        return emit(OP_ALU64_RM, pack(_ea.reg, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, sub), _ea.disp);
      }
      return makeFallback();
    }

    // ALU RAX/EAX, imm32 (05,0D,15,1D,25,2D,35,3D)
    case 0x05: case 0x0d: case 0x15: case 0x1d: case 0x25: case 0x2d: case 0x35: case 0x3d: {
      if (opSize !== 8 && opSize !== 4) return makeFallback();
      const imm = readI32();
      const sub = (op >>> 3) & 7;
      return emit(
        opSize === 8 ? OP_ALU64_RI : OP_ALU32_RI,
        pack(0, 0, 0, 0, 0, 0, 0, 0, sub),
        0,
        imm,
      );
    }

    // Group 1 byte: ALU r/m8, imm8 (0x80)
    case 0x80: {
      if (!decodeModRmStatic(readByte, readI8, readI32, false, rexX, rexB)) return makeFallback();
      const sub = _ea.reg & 7;
      const imm = readByte();
      if (imm < 0) return makeFallback();
      if (!_ea.isMem) {
        return emit(OP_ALU8_RI, pack(_ea.rm, 0, 0, 0, 0, 0, 0, hasRex, sub), 0, imm);
      }
      return emit(OP_ALU8_MI, pack(0, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, sub), _ea.disp, imm);
    }

    // Group 1: ALU r/m64|32, imm32 (0x81) / imm8 (0x83)
    case 0x81: case 0x83: {
      if (opSize !== 8 && opSize !== 4) return makeFallback();
      if (!decodeModRmStatic(readByte, readI8, readI32, false, rexX, rexB)) return makeFallback();
      const sub = _ea.reg & 7;
      const imm = op === 0x83 ? readI8() : readI32();
      if (!_ea.isMem) {
        return emit(
          opSize === 8 ? OP_ALU64_RI : OP_ALU32_RI,
          pack(_ea.rm, 0, 0, 0, 0, 0, 0, 0, sub),
          0,
          imm,
        );
      }
      if (opSize === 8) {
        return emit(OP_ALU64_MI, pack(0, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, sub), _ea.disp, imm);
      }
      return emit(OP_ALU32_MI, pack(0, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, sub), _ea.disp, imm);
    }

    // PUSH imm32 (0x68) / PUSH imm8 (0x6A) sign-extended to 64-bit
    case 0x68: case 0x6a: {
      if (p66 && !rexW) return makeFallback();
      const imm = op === 0x6a ? readI8() : readI32();
      return emit(OP_PUSH_IMM, 0, 0, imm);
    }

    // MOVSXD r64, r/m32 (0x63)
    case 0x63: {
      if (!rexW) return makeFallback();
      if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
      if (!_ea.isMem) {
        return emit(OP_MOVSXD_R64_R32, pack(_ea.reg, _ea.rm, 0, 0, 0, 0, 0, 0, 0));
      }
      return emit(OP_MOVSXD_R64_M32, pack(_ea.reg, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, 0), _ea.disp);
    }

    // IMUL r64, r64, imm8/imm32 (0x6B / 0x69)
    case 0x69: case 0x6b: {
      if (!rexW) return makeFallback();
      if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
      if (_ea.isMem) return makeFallback();
      const imm = op === 0x6b ? readI8() : readI32();
      return emit(OP_IMUL64_RRI, pack(_ea.reg, _ea.rm, 0, 0, 0, 0, 0, 0, 0), 0, imm);
    }

    // Jcc rel8 (70..7F)
    case 0x70: case 0x71: case 0x72: case 0x73: case 0x74: case 0x75: case 0x76: case 0x77:
    case 0x78: case 0x79: case 0x7a: case 0x7b: case 0x7c: case 0x7d: case 0x7e: case 0x7f: {
      const disp = readI8();
      const targetLo = (getCurLo() + disp) | 0;
      return emit(OP_JCC_REL, pack(0, 0, 0, 0, 0, 0, 0, 0, op & 15), disp, targetLo, 0, true);
    }

    // TEST r/m8, r8 (0x84)
    case 0x84: {
      if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
      if (_ea.isMem) return makeFallback();
      return emit(OP_TEST8_RR, pack(_ea.rm, _ea.reg, 0, 0, 0, 0, 0, hasRex, 0));
    }

    // TEST r/m64|32, r64|32 (0x85)
    case 0x85: {
      if (opSize !== 8 && opSize !== 4) return makeFallback();
      if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
      if (_ea.isMem) return makeFallback();
      return emit(opSize === 8 ? OP_TEST64_RR : OP_TEST32_RR, pack(_ea.rm, _ea.reg, 0, 0, 0, 0, 0, 0, 0));
    }

    // TEST AL, imm8 (0xA8) / TEST EAX|RAX, imm32 (0xA9)
    case 0xa8: {
      const imm = readByte();
      if (imm < 0) return makeFallback();
      return emit(OP_TEST8_RI, pack(0, 0, 0, 0, 0, 0, 0, false, 0), 0, imm);
    }
    case 0xa9: {
      if (opSize === 2) return makeFallback();
      const imm = readI32();
      return emit(OP_TEST32_RI, pack(0, 0, 0, 0, 0, 0, 0, 0, opSize === 8 ? 1 : 0), 0, imm);
    }

    // MOV r/m8, r8 (0x88)
    case 0x88: {
      if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
      if (!_ea.isMem) {
        return emit(OP_MOV_R8_R8, pack(_ea.rm, _ea.reg, 0, 0, 0, 0, 0, hasRex, 0));
      }
      return emit(OP_MOV_M8_R8, pack(_ea.reg, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, hasRex, 0), _ea.disp);
    }

    // MOV r/m, r (0x89)
    case 0x89: {
      if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
      if (!_ea.isMem) {
        if (opSize === 8) return emit(OP_MOV_R64_R64, pack(_ea.rm, _ea.reg, 0, 0, 0, 0, 0, 0, 0));
        if (opSize === 4) return emit(OP_MOV_R32_R32, pack(_ea.rm, _ea.reg, 0, 0, 0, 0, 0, 0, 0));
        return makeFallback();
      }
      const k = opSize === 8 ? OP_MOV_M64_R64 : (opSize === 4 ? OP_MOV_M32_R32 : OP_MOV_M16_R16);
      return emit(k, pack(_ea.reg, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, 0), _ea.disp);
    }

    // MOV r8, r/m8 (0x8A)
    case 0x8a: {
      if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
      if (!_ea.isMem) {
        return emit(OP_MOV_R8_R8, pack(_ea.reg, _ea.rm, 0, 0, 0, 0, 0, hasRex, 0));
      }
      return emit(OP_MOV_R8_M8, pack(_ea.reg, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, hasRex, 0), _ea.disp);
    }

    // MOV r, r/m (0x8B)
    case 0x8b: {
      if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
      if (!_ea.isMem) {
        if (opSize === 8) return emit(OP_MOV_R64_R64, pack(_ea.reg, _ea.rm, 0, 0, 0, 0, 0, 0, 0));
        if (opSize === 4) return emit(OP_MOV_R32_R32, pack(_ea.reg, _ea.rm, 0, 0, 0, 0, 0, 0, 0));
        return makeFallback();
      }
      const k = opSize === 8 ? OP_MOV_R64_M64 : (opSize === 4 ? OP_MOV_R32_M32 : OP_MOV_R16_M16);
      return emit(k, pack(_ea.reg, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, 0), _ea.disp);
    }

    // LEA r64, m (0x8D)
    case 0x8d: {
      if (!rexW || segOv !== SEG_NONE) return makeFallback();
      if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
      if (!_ea.isMem) return makeFallback();
      return emit(OP_LEA_R64, pack(_ea.reg, 0, _ea.base, _ea.idx, _ea.scale, 0, _ea.mode, 0, 0), _ea.disp);
    }

    // POP m64 (0x8F /0, non-RSP base/idx so EA does not depend on post-increment RSP)
    case 0x8f: {
      if (p66 && !rexW) return makeFallback();
      if (!decodeModRmStatic(readByte, readI8, readI32, false, rexX, rexB)) return makeFallback();
      if (!_ea.isMem || (_ea.reg & 7) !== 0 || _ea.base === 4 || _ea.idx === 4) return makeFallback();
      return emit(OP_POP_M64, pack(0, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, 0), _ea.disp);
    }

    // Shift/Rotate r64|32 by imm8 (0xC1) or 1 (0xD1)
    case 0xc1: case 0xd1: {
      if (opSize !== 8 && opSize !== 4) return makeFallback();
      if (!decodeModRmStatic(readByte, readI8, readI32, false, rexX, rexB)) return makeFallback();
      if (_ea.isMem) return makeFallback();
      const sub = _ea.reg & 7;
      if (sub === 2 || sub === 3 || sub === 6) return makeFallback(); // RCL/RCR rare -> fallback
      const rawCnt = op === 0xc1 ? readByte() : 1;
      if (rawCnt < 0) return makeFallback();
      const cnt = rawCnt & (opSize === 8 ? 63 : 31);
      return emit(
        opSize === 8 ? OP_SHIFT64_RI : OP_SHIFT32_RI,
        pack(_ea.rm, 0, 0, 0, 0, 0, 0, 0, sub),
        0,
        cnt,
      );
    }

    // Shift/Rotate r64 by CL (0xD3)
    case 0xd3: {
      if (!rexW) return makeFallback();
      if (!decodeModRmStatic(readByte, readI8, readI32, false, rexX, rexB)) return makeFallback();
      if (_ea.isMem) return makeFallback();
      const sub = _ea.reg & 7;
      if (sub === 2 || sub === 3 || sub === 6) return makeFallback();
      return emit(OP_SHIFT64_RCL, pack(_ea.rm, 0, 0, 0, 0, 0, 0, 0, sub));
    }

    // RET (0xC3) & RET imm16 (0xC2)
    case 0xc3:
      return emit(OP_RET, 0, 0, 0, 0, true);
    case 0xc2: {
      const imm = readU16();
      return emit(OP_RET_IMM16, 0, 0, imm, 0, true);
    }

    // MOV r/m8, imm8 (0xC6 /0)
    case 0xc6: {
      if (!decodeModRmStatic(readByte, readI8, readI32, false, rexX, rexB)) return makeFallback();
      if ((_ea.reg & 7) !== 0) return makeFallback();
      const imm = readByte();
      if (imm < 0) return makeFallback();
      if (!_ea.isMem) return emit(OP_MOV_R8_IMM8, pack(_ea.rm, 0, 0, 0, 0, 0, 0, hasRex, 0), 0, imm);
      return emit(OP_MOV_M8_IMM8, pack(0, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, 0), _ea.disp, imm);
    }

    // MOV r/m64|32, imm32 (0xC7 /0)
    case 0xc7: {
      if (opSize !== 8 && opSize !== 4) return makeFallback();
      if (!decodeModRmStatic(readByte, readI8, readI32, false, rexX, rexB)) return makeFallback();
      if ((_ea.reg & 7) !== 0) return makeFallback();
      const imm = readI32();
      if (!_ea.isMem) {
        return emit(opSize === 8 ? OP_MOV_R64_IMM32 : OP_MOV_R32_IMM32, pack(_ea.rm, 0, 0, 0, 0, 0, 0, 0, 0), 0, imm);
      }
      return emit(
        opSize === 8 ? OP_MOV_M64_IMM32 : OP_MOV_M32_IMM32,
        pack(0, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, 0),
        _ea.disp,
        imm,
      );
    }

    // CALL rel32 (0xE8)
    case 0xe8: {
      const disp = readI32();
      const targetLo = (getCurLo() + disp) | 0;
      return emit(OP_CALL_REL, 0, disp, targetLo, 0, true);
    }

    // JMP rel32 (0xE9) & JMP rel8 (0xEB)
    case 0xe9: {
      const disp = readI32();
      const targetLo = (getCurLo() + disp) | 0;
      return emit(OP_JMP_REL, 0, disp, targetLo, 0, true);
    }
    case 0xeb: {
      const disp = readI8();
      const targetLo = (getCurLo() + disp) | 0;
      return emit(OP_JMP_REL, 0, disp, targetLo, 0, true);
    }

    // LEAVE (0xC9)
    case 0xc9:
      if (!p66 || rexW) return emit(OP_LEAVE, 0);
      return makeFallback();

    // XLATB (0xD7)
    case 0xd7:
      return emit(OP_XLATB, pack(0, 0, 0, 0, 0, segOv, 0, 0, 0));

    // x87 FPU escape opcodes (0xD8..0xDF) - cached inline without breaking basic block!
    case 0xd8: case 0xd9: case 0xda: case 0xdb: case 0xdc: case 0xdd: case 0xde: case 0xdf: {
      const modrmStartLo = getCurLo();
      if (!decodeModRmStatic(readByte, readI8, readI32, false, rexX, rexB)) return makeFallback();
      const rawModRm = (_ea.mod << 6) | ((_ea.reg & 7) << 3) | (_ea.rm & 7);
      // Note: DB/DF F0..F7 and E8..EF (FCOMI/FUCOMI/FCOMIP/FUCOMIP) write CPU EFLAGS (ZF/PF/CF);
      // mark meta=1 so runner flushes lazy flags around them.
      const writesCpuFlags = (!_ea.isMem && (op === 0xdb || op === 0xdf) && rawModRm >= 0xe8 && rawModRm <= 0xf7) ? 1 : 0;
      return emit(
        OP_X87,
        pack(_ea.isMem ? 1 : 0, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, op & 7),
        _ea.disp,
        rawModRm,
        op,
        false,
        writesCpuFlags,
      );
    }

    // CLD (0xFC) / STD (0xFD)
    case 0xfc: return emit(OP_CLD, 0);
    case 0xfd: return emit(OP_STD, 0);

    // Group 3 byte: TEST r/m8, imm8 (0xF6 /0)
    case 0xf6: {
      if (!decodeModRmStatic(readByte, readI8, readI32, false, rexX, rexB)) return makeFallback();
      const sub = _ea.reg & 7;
      if (sub === 0 || sub === 1) {
        const imm = readByte();
        if (imm < 0) return makeFallback();
        if (!_ea.isMem) return emit(OP_TEST8_RI, pack(_ea.rm, 0, 0, 0, 0, 0, 0, hasRex, 0), 0, imm);
        return emit(OP_TEST8_MI, pack(0, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, 0), _ea.disp, imm);
      }
      return makeFallback();
    }

    // Group 3 64-bit: NOT /2, NEG /3, IMUL /5, IDIV /7 on r64 (0xF7)
    case 0xf7: {
      if (!rexW) return makeFallback();
      if (!decodeModRmStatic(readByte, readI8, readI32, false, rexX, rexB)) return makeFallback();
      if (_ea.isMem) return makeFallback();
      const sub = _ea.reg & 7;
      if (sub === 2) return emit(OP_NOT_R64, pack(_ea.rm, 0, 0, 0, 0, 0, 0, 0, 0));
      if (sub === 3) return emit(OP_NEG_R64, pack(_ea.rm, 0, 0, 0, 0, 0, 0, 0, 0));
      if (sub === 5) return emit(OP_IMUL64_1OP, pack(_ea.rm, 0, 0, 0, 0, 0, 0, 0, 0));
      if (sub === 7) return emit(OP_IDIV64_1OP, pack(_ea.rm, 0, 0, 0, 0, 0, 0, 0, 0), 0, 0, 0, true);
      return makeFallback();
    }

    // Group 5: INC /0, DEC /1, JMP r64 /4, PUSH m64 /6 (0xFF)
    case 0xff: {
      if (!decodeModRmStatic(readByte, readI8, readI32, false, rexX, rexB)) return makeFallback();
      const sub = _ea.reg & 7;
      if (sub === 0 && rexW) {
        if (!_ea.isMem) return emit(OP_INC_R64, pack(_ea.rm, 0, 0, 0, 0, 0, 0, 0, 0));
        return emit(OP_INC_M64, pack(0, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, 0), _ea.disp);
      }
      if (sub === 1 && rexW) {
        if (!_ea.isMem) return emit(OP_DEC_R64, pack(_ea.rm, 0, 0, 0, 0, 0, 0, 0, 0));
        return emit(OP_DEC_M64, pack(0, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, 0), _ea.disp);
      }
      if (sub === 2 && _ea.isMem && (!p66 || rexW)) {
        return emit(OP_CALL_M64, pack(0, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, 0), _ea.disp, 0, 0, true);
      }
      if (sub === 4 && !_ea.isMem) {
        return emit(OP_JMP_R64, pack(_ea.rm, 0, 0, 0, 0, 0, 0, 0, 0), 0, 0, 0, true);
      }
      if (sub === 6 && _ea.isMem && (!p66 || rexW)) {
        return emit(OP_PUSH_M64, pack(0, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, 0), _ea.disp);
      }
      return makeFallback();
    }

    // ---- Two-byte 0x0F escape map ----
    case 0x0f: {
      const op2 = readByte();
      if (op2 < 0) return makeFallback();
      if (lock && op2 !== 0xba) return makeFallback();

      // RDTSC (0F 31)
      if (op2 === 0x31) {
        return emit(OP_RDTSC, 0);
      }

      // Jcc rel32 (0F 80..8F)
      if (op2 >= 0x80 && op2 <= 0x8f) {
        const disp = readI32();
        const targetLo = (getCurLo() + disp) | 0;
        return emit(OP_JCC_REL, pack(0, 0, 0, 0, 0, 0, 0, 0, op2 & 15), disp, targetLo, 0, true);
      }

      // CMOVcc r64, r64 (0F 40..4F)
      if (op2 >= 0x40 && op2 <= 0x4f) {
        if (!rexW) return makeFallback();
        if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
        if (_ea.isMem) return makeFallback();
        return emit(OP_CMOVCC64_RR, pack(_ea.reg, _ea.rm, 0, 0, 0, 0, 0, 0, op2 & 15));
      }

      // SETcc r8 (0F 90..9F)
      if (op2 >= 0x90 && op2 <= 0x9f) {
        if (!decodeModRmStatic(readByte, readI8, readI32, false, rexX, rexB)) return makeFallback();
        if (_ea.isMem) return makeFallback();
        return emit(OP_SETCC_R8, pack(_ea.rm, 0, 0, 0, 0, 0, 0, hasRex, op2 & 15));
      }

      // IMUL r64, r64 (0F AF)
      if (op2 === 0xaf) {
        if (!rexW) return makeFallback();
        if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
        if (_ea.isMem) return makeFallback();
        return emit(OP_IMUL64_RR, pack(_ea.reg, _ea.rm, 0, 0, 0, 0, 0, 0, 0));
      }

      // MOVZX r64/r32, r/m8 (0F B6) & r/m16 (0F B7)
      if (op2 === 0xb6 || op2 === 0xb7) {
        if (opSize === 2) return makeFallback();
        if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
        // Both 32-bit and 64-bit MOVZX zero-extend cleanly to full 64-bit dst register!
        if (!_ea.isMem) {
          return emit(
            op2 === 0xb6 ? OP_MOVZX_R64_R8 : OP_MOVZX_R64_R16,
            pack(_ea.reg, _ea.rm, 0, 0, 0, 0, 0, hasRex, 0),
          );
        }
        return emit(
          op2 === 0xb6 ? OP_MOVZX_R64_M8 : OP_MOVZX_R64_M16,
          pack(_ea.reg, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, 0),
          _ea.disp,
        );
      }

      // MOVSX r64, r/m8 (0F BE) & r/m16 (0F BF)
      if ((op2 === 0xbe || op2 === 0xbf) && rexW) {
        if (!decodeModRmStatic(readByte, readI8, readI32, rexR, rexX, rexB)) return makeFallback();
        if (_ea.isMem) {
          return emit(
            op2 === 0xbe ? OP_MOVSX_R64_M8 : OP_MOVSX_R64_M16,
            pack(_ea.reg, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, 0),
            _ea.disp,
          );
        }
        return emit(
          op2 === 0xbe ? OP_MOVSX_R64_R8 : OP_MOVSX_R64_R16,
          pack(_ea.reg, _ea.rm, 0, 0, 0, 0, 0, hasRex, 0),
        );
      }

      // BT/BTS/BTR/BTC r/m, imm8 (0F BA /4..7; LOCK allowed only on memory BTS/BTR/BTC)
      if (op2 === 0xba && opSize !== 2) {
        if (!decodeModRmStatic(readByte, readI8, readI32, false, rexX, rexB)) return makeFallback();
        const sub = _ea.reg & 7;
        if (sub < 4) return makeFallback();
        if (lock && (!_ea.isMem || sub === 4)) return makeFallback();
        const imm = readByte();
        if (imm < 0) return makeFallback();
        if (!_ea.isMem) {
          return emit(
            rexW ? OP_BT64_RI : OP_BT32_RI,
            pack(_ea.rm, 0, 0, 0, 0, 0, 0, 0, sub),
            0,
            imm & (rexW ? 63 : 31),
          );
        }
        return emit(
          OP_BT_M_IMM,
          pack(0, 0, _ea.base, _ea.idx, _ea.scale, segOv, _ea.mode, 0, sub),
          _ea.disp,
          imm & (rexW ? 63 : 31),
        );
      }

      return makeFallback();
    }

    default:
      return makeFallback();
  }
}
