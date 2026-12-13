/**
 * Shared WebAssembly.Memory layout for the isolated Wasm experiment.
 *
 * All guest physical RAM and hot VM state live in a single WebAssembly.Memory
 * instance so JS and Wasm share RAM, TLB, codePages, pageEpoch, and CPU state
 * with zero copies.
 */

export const WASM_PAGE_BYTES = 65536;
export const TLB_SIZE = 4096;

export function computeWasmLayout(ramSize) {
  const numPages = Math.max(1, (ramSize + 4095) >>> 12); // number of 4 KiB guest physical pages
  const stateBase = (ramSize + 65535) & ~65535;          // aligned to 64 KiB boundary

  // CPU & x87 hot state block [stateBase .. stateBase + 4096)
  const offGpr        = stateBase + 0;    // 16 x i64 = 128 B
  const offRip        = stateBase + 128;  // i64
  const offRflags     = stateBase + 136;  // i64 (low 32 bits used)
  const offFsBase     = stateBase + 144;  // i64
  const offGsBase     = stateBase + 152;  // i64
  const offLfOp       = stateBase + 160;  // i32
  const offLfCin      = stateBase + 164;  // i32
  const offLfA        = stateBase + 168;  // i64
  const offLfB        = stateBase + 176;  // i64
  const offLfRes      = stateBase + 184;  // i64
  const offExitReason = stateBase + 192;  // i32 (0=budget, 1=exitRip, 2=slowOp/slowMem, 3=smc, 4=unlinked)
  const offExecuted   = stateBase + 196;  // i32
  const offTscBase    = stateBase + 200;  // i64
  const offNsPerInstr = stateBase + 208;  // i64
  const offExitAux0   = stateBase + 216;  // i64 (e.g. target RIP or opRip)
  const offExitAux1   = stateBase + 224;  // i64 (secondary info)
  const offExitSlot   = stateBase + 232;  // i32 (current block slot / op base)
  const offMapEpoch   = stateBase + 236;  // i32 (current mem.mapEpoch)
  const offChainGen   = stateBase + 240;  // i32 (current cache.chainGen)
  const offExitBase   = stateBase + 244;  // i32 (op base inside opsPool on exit)
  const offX87Regs    = stateBase + 256;  // 8 x f64 = 64 B
  const offX87Fsw     = stateBase + 320;  // i32
  const offX87Ftw     = stateBase + 324;  // i32
  const offX87Fcw     = stateBase + 328;  // i32
  const offIdentityRange = stateBase + 336; // i64: verified contiguous identity-mapped bytes above 0x200000 (0 if unverified/paged)

  // Direct-mapped 4096-entry interleaved fast-RAM TLB [stateBase + 4096 .. stateBase + 69632)
  // Each 16-byte entry: +0 = tag64 (vAddr & ~4095n if TLB_FAST_RAM, else 1n), +8 = physPageLo (i32)
  const offTlbFast    = stateBase + 4096;               // 4096 x 16 = 65,536 B

  // Per-4KiB-page SMC bitmap, epochs, and 64-byte code-line bitmap (1 bit per 64 B line)
  const offCodePages  = (offTlbFast + TLB_SIZE * 16 + 4095) & ~4095; // numPages x 1 B (64 KiB @ 256M)
  const offPageEpoch  = (offCodePages + numPages + 4095) & ~4095; // numPages x 4 B (256 KiB @ 256M)
  const offCodeLines  = (offPageEpoch + numPages * 4 + 4095) & ~4095; // numPages x 8 B + 4 B guard (512 KiB @ 256M)

  // Shared decoded ops pool for Wasm batched interpreter (4 MiB @ 131072 ops * 32 B)
  const offOpsPool    = (offCodeLines + numPages * 8 + 4 + 65535) & ~65535;
  const opsPoolBytes  = 131072 * 8 * 4; // 4 MiB

  // Block table metadata for Wasm batched interpreter (16,384 slots)
  const offBlockMeta  = offOpsPool + opsPoolBytes;
  const bSlots = 16384;
  const offBValid     = offBlockMeta;
  const offBRip64     = offBValid + bSlots;                  // 16384 * 8 = 128 KiB
  const offBStartBase = offBRip64 + bSlots * 8;              // 64 KiB
  const offBEndBase   = offBStartBase + bSlots * 4;          // 64 KiB
  const offBEndRip64  = offBEndBase + bSlots * 4;            // 128 KiB
  const offBTakenSlot = offBEndRip64 + bSlots * 8;           // 64 KiB
  const offBTakenVer  = offBTakenSlot + bSlots * 4;          // 64 KiB
  const offBTakenGen  = offBTakenVer + bSlots * 4;           // 64 KiB
  const offBFallSlot  = offBTakenGen + bSlots * 4;           // 64 KiB
  const offBFallVer   = offBFallSlot + bSlots * 4;           // 64 KiB
  const offBFallGen   = offBFallVer + bSlots * 4;            // 64 KiB
  const offBSlotVer   = offBFallGen + bSlots * 4;            // 64 KiB
  const offBMapEpoch  = offBSlotVer + bSlots * 4;            // 64 KiB
  const offBPhysP1    = offBMapEpoch + bSlots * 4;           // 64 KiB
  const offBEpoch1    = offBPhysP1 + bSlots * 4;             // 64 KiB
  const offBPhysP2    = offBEpoch1 + bSlots * 4;             // 64 KiB
  const offBEpoch2    = offBPhysP2 + bSlots * 4;             // 64 KiB

  // Independent 32,768-slot Wasm JIT lookup table (decoupled from DecodeCache flushes!)
  const jitSlots      = 32768;
  const offJitRip64   = offBEpoch2 + bSlots * 4;             // 32768 * 8 = 256 KiB
  const offJitRegion  = offJitRip64 + jitSlots * 8;          // 32768 * 2 = 64 KiB (Int16Array)
  const offJitEntry   = offJitRegion + jitSlots * 2;         // 32768 * 2 = 64 KiB (Int16Array)
  const endBytes      = offJitEntry + jitSlots * 2;

  const totalPages = Math.ceil(endBytes / WASM_PAGE_BYTES);
  return {
    ramSize,
    numPages,
    totalPages,
    totalBytes: totalPages * WASM_PAGE_BYTES,
    stateBase,
    offGpr, offRip, offRflags, offFsBase, offGsBase,
    offLfOp, offLfCin, offLfA, offLfB, offLfRes,
    offExitReason, offExecuted, offTscBase, offNsPerInstr,
    offExitAux0, offExitAux1, offExitSlot, offMapEpoch, offChainGen, offExitBase,
    offX87Regs, offX87Fsw, offX87Ftw, offX87Fcw, offIdentityRange,
    offTlbFast,
    offCodePages, offPageEpoch, offCodeLines,
    offOpsPool, opsPoolBytes,
    bSlots,
    offBValid, offBRip64, offBStartBase, offBEndBase, offBEndRip64,
    offBTakenSlot, offBTakenVer, offBTakenGen,
    offBFallSlot, offBFallVer, offBFallGen,
    offBSlotVer, offBMapEpoch, offBPhysP1, offBEpoch1, offBPhysP2, offBEpoch2,
    jitSlots, offJitRip64, offJitRegion, offJitEntry,
  };
}
