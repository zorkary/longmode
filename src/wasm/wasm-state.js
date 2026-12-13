/**
 * Zero-allocation state bridge between JS Cpu and shared WebAssembly.Memory.
 * Only called once per batched Wasm burst (not per instruction).
 */

export const EXIT_BUDGET     = 0; // executed === maxSteps
export const EXIT_RIP        = 1; // exited block/region to target RIP (cache miss / unlinked / indirect)
export const EXIT_SLOW_OP    = 2; // unsupported op, TLB miss, MMIO/VGA, or SMC code-page write (execute 1 op in JS)
export const EXIT_UNLINKED_T = 3; // taken branch edge not yet linked in DecodeCache
export const EXIT_UNLINKED_F = 4; // fallthrough branch edge not yet linked in DecodeCache
export const EXIT_INDIRECT   = 5; // indirect JMP_R64 / RET target not in compiled region

export class WasmStateBridge {
  constructor(mem) {
    this.mem = mem;
    this.layout = mem.wasmLayout;
    const buf = mem.wasmMemory.buffer;
    const sb = this.layout.stateBase;
    // All state fields are inside [stateBase .. stateBase + 512)
    this.i32 = new Int32Array(buf, sb, 128);
    this.u32 = new Uint32Array(buf, sb, 128);
  }

  pushFromCpu(cpu, vTimeStartNs, nsPerInstr) {
    const s = this.i32;
    const lo = cpu.gprLo;
    const hi = cpu.gprHi;
    for (let i = 0; i < 16; i++) {
      s[i << 1] = lo[i];
      s[(i << 1) | 1] = hi[i];
    }
    // offRip = 128 -> idx 32, 33
    s[32] = cpu.ripLo;
    s[33] = cpu.ripHi;
    // offRflags = 136 -> idx 34, 35
    s[34] = cpu.rflags | 0;
    s[35] = 0;
    // offFsBase = 144 -> idx 36, 37
    s[36] = cpu.fsBaseLo;
    s[37] = cpu.fsBaseHi;
    // offGsBase = 152 -> idx 38, 39
    s[38] = cpu.gsBaseLo;
    s[39] = cpu.gsBaseHi;
    // offLfOp = 160 -> idx 40, offLfCin = 164 -> idx 41
    s[40] = cpu._lfOp | 0;
    s[41] = cpu._lfCin | 0;
    // offLfA = 168 -> idx 42, 43
    s[42] = cpu._lfALo;
    s[43] = cpu._lfAHi;
    // offLfB = 176 -> idx 44, 45
    s[44] = cpu._lfBLo;
    s[45] = cpu._lfBHi;
    // offLfRes = 184 -> idx 46, 47
    s[46] = cpu._lfResLo;
    s[47] = cpu._lfResHi;
    // offExitReason = 192 -> idx 48, offExecuted = 196 -> idx 49
    s[48] = 0;
    s[49] = 0;
    // offTscBase = 200 -> idx 50, 51
    const offBig = cpu.tscOffset;
    if (offBig >= 0n && offBig < 4_000_000_000_000_000n && vTimeStartNs < 4_000_000_000_000_000) {
      const t = Number(offBig) + Math.floor(vTimeStartNs);
      s[50] = t | 0;
      s[51] = Math.floor(t / 4294967296) | 0;
    } else {
      const tsc = offBig + BigInt(Math.floor(vTimeStartNs));
      s[50] = Number(tsc & 0xffffffffn) | 0;
      s[51] = Number((tsc >> 32n) & 0xffffffffn) | 0;
    }
    // offNsPerInstr = 208 -> idx 52, 53
    s[52] = nsPerInstr | 0;
    s[53] = 0;
    // offMapEpoch = 236 -> idx 59, offChainGen = 240 -> idx 60
    s[59] = cpu.mem.mapEpoch | 0;
    s[60] = cpu.decodeCache.chainGen | 0;
    // offX87Fsw = 320 -> idx 80, offX87Ftw = 324 -> idx 81, offX87Fcw = 328 -> idx 82
    s[80] = cpu.x87.fsw & 0xffff;
    s[81] = cpu.x87.ftw & 0xffff;
    s[82] = cpu.x87.fcw & 0xffff;
  }

  pullToCpu(cpu) {
    const s = this.i32;
    const lo = cpu.gprLo;
    const hi = cpu.gprHi;
    for (let i = 0; i < 16; i++) {
      lo[i] = s[i << 1];
      hi[i] = s[(i << 1) | 1];
    }
    cpu.ripLo = s[32];
    cpu.ripHi = s[33];
    cpu.rflags = s[34] >>> 0;
    cpu._lfOp = s[40];
    cpu._lfCin = s[41];
    cpu._lfALo = s[42];
    cpu._lfAHi = s[43];
    cpu._lfBLo = s[44];
    cpu._lfBHi = s[45];
    cpu._lfResLo = s[46];
    cpu._lfResHi = s[47];
    cpu.x87.fsw = s[80] & 0xffff;
    cpu.x87.ftw = s[81] & 0xffff;
    cpu.x87.fcw = s[82] & 0xffff;
    return {
      exitReason: s[48],
      executed: s[49],
      aux0Lo: s[54],
      aux0Hi: s[55],
      aux1Lo: s[56],
      aux1Hi: s[57],
      exitSlot: s[58],
      exitBase: s[61],
    };
  }
}
