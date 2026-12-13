/**
 * Top-level Virtual Machine integrating the clean-room x86-64 CPU, memory/MMU,
 * VGA, 8259A PIC, Local APIC/IOAPIC, 8254 PIT, MC146818 RTC, i8042 PS/2,
 * legacy ATA PIO IDE with CoW overlay, PCI stub, and 0xE9 host-guest message bridge.
 *
 * Supports:
 * - Deterministic execution mode (for headless tests & replay)
 * - Real-time paced mode (for browser interactive execution without burning CPU in HLT)
 * - Clean snapshot restore, reset, pause, and disposal
 */

import { Memory } from './memory.js';
import { Cpu } from './cpu/cpu.js';
import { FLAG_IF } from './cpu/flags.js';
import { VgaDevice, VGA_WIDTH, VGA_HEIGHT } from './devices/vga.js';
import { DualPic } from './devices/pic.js';
import { LocalApic, IoApic } from './devices/apic.js';
import { HpetDevice } from './devices/hpet.js';
import { PitDevice } from './devices/pit.js';
import { RtcDevice } from './devices/rtc.js';
import { Ps2Controller, asciiToKeyEvents } from './devices/ps2.js';
import { CowDisk, IdeController } from './devices/ide.js';
import { ChunkIntegrityError } from './devices/chunked-disk.js';
import { PciBus } from './devices/pci.js';
import { HostBridge } from './devices/bridge.js';
import { IoBus } from './devices/io-bus.js';
import { createPageReader } from './snapshot-pages.js';
import { parseSnapshot } from './snapshot.js';

// Virtual nanoseconds per executed guest instruction.
// TempleOS calibrates TSC at ~1.0 GHz; ~2 ns/instruction (~0.5 IPC) matches
// the reference machine's ~30 FPS / ~20% CPU idle pacing so WinMgrTask does
// not starve interactive tasks.
export const NS_PER_INSTRUCTION = 2;

export class TempleMachine {
  constructor({
    deterministic = true,
    onBridgeMessage = null,
    onSpeakerChange = null,
    onSystemReset = null,
    readSnapshotPage = null,
    wasmMode = 'off',
  } = {}) {
    this.deterministic = deterministic;
    this.onBridgeMessage = onBridgeMessage;
    this.onSpeakerChange = onSpeakerChange;
    this.onSystemReset = onSystemReset;
    this.readSnapshotPage = readSnapshotPage;
    this.wasmMode = wasmMode === 'jit' || wasmMode === 'interp' ? wasmMode : 'off';
    this._accelerator = null;

    // Devices
    this.vga = new VgaDevice();
    this.pic = new DualPic();
    this.lapic = new LocalApic();
    this.ioapic = new IoApic();
    this.hpet = new HpetDevice();
    this.pit = new PitDevice({
      onIrq0: () => this.pic.pulseIrq(0),
      onSpeakerChange: (st) => {
        if (!this._disposed && this.onSpeakerChange) this.onSpeakerChange(st);
      },
    });
    this.rtc = new RtcDevice({ deterministic });
    this.ps2 = new Ps2Controller({
      onIrq: (irq, level) => {
        if (level) this.pic.raiseIrq(irq);
        else this.pic.lowerIrq(irq);
      },
      onSystemReset: () => {
        if (!this._disposed && this.onSystemReset) this.onSystemReset();
      },
    });
    this.pci = new PciBus();
    this.bridge = new HostBridge({
      onMessage: (msg) => {
        if (!this._disposed && this.onBridgeMessage) this.onBridgeMessage(msg);
      },
    });

    this.disk = null;
    this.ide = new IdeController({
      primaryDisk: null,
      onIrq: (irq, level) => {
        if (level) this.pic.raiseIrq(irq);
        else this.pic.lowerIrq(irq);
      },
    });

    this.io = new IoBus({
      pic: this.pic,
      pit: this.pit,
      rtc: this.rtc,
      ps2: this.ps2,
      vga: this.vga,
      ide: this.ide,
      pci: this.pci,
      bridge: this.bridge,
    });

    this.mem = null;
    this.cpu = null;
    this._retainedSnapshotBytes = null; // Compact compressed (.tosnap.gz) bytes retained for Reset (~9-10 MiB, NOT ~70-100 MiB raw)
    this._snapshotHeader = null;
    this._lifecycleGen = 1;
    this._disposed = false;

    // Virtual timing stats (distinct executed vs halted time)
    this.virtualTimeNs = 0;
    this.activeTimeNs = 0;
    this.haltedTimeNs = 0;
    this.hltSkips = 0;
    this.rgbaBuffer = null;
    this._lastRenderedFrameVersion = -1;
  }

  /**
   * Load and verify a snapshot (.tosnap or .tosnap.gz) plus immutable base disk
   * (either raw Uint8Array/ArrayBuffer for CowDisk, or a pre-constructed disk
   * backend such as ChunkedCowDisk).
   *
   * Memory policy:
   * - Retains ONLY the compact input snapshot bytes (typically ~9-10 MiB .tosnap.gz)
   *   for clean Reset, releasing the decompressed ~67-100 MiB payload immediately.
   * - Allocates a fresh demand-paged Uint8Array RAM buffer and skips zero-filling
   *   unused pages so OS RSS stays proportional to actually touched pages.
   */
  async init(snapshotBytes, diskOrBytes, { verifyHash = true } = {}) {
    this._disposed = false;
    this._lifecycleGen = ((this._lifecycleGen + 1) >>> 0) || 1;
    const gen = this._lifecycleGen;
    if (this.disk && this.disk !== diskOrBytes && typeof this.disk.cancelPending === 'function') {
      this.disk.cancelPending();
    }
    const t0 = performance.now();
    const snapU8 = snapshotBytes instanceof Uint8Array ? snapshotBytes : new Uint8Array(snapshotBytes);
    const parsed = await parseSnapshot(snapU8, { verifyHash });
    let accelerator = null;
    if (this.wasmMode !== 'off' && typeof WebAssembly !== 'undefined') {
      try {
        ({ accelerator } = await import('../wasm/accelerator.js'));
      } catch {
        // Embedders may leave the optional modules out of the distribution.
      }
    }
    if (this._disposed || gen !== this._lifecycleGen) {
      if (diskOrBytes && diskOrBytes !== this.disk && typeof diskOrBytes.dispose === 'function') {
        diskOrBytes.dispose();
      }
      return null;
    }
    const parseMs = performance.now() - t0;
    this._accelerator = accelerator;
    if (!accelerator) this.wasmMode = 'off';

    this._retainedSnapshotBytes = snapU8;
    this._snapshotHeader = parsed.header;

    const t1 = performance.now();
    if (diskOrBytes) {
      if (this.disk && this.disk !== diskOrBytes && typeof this.disk.dispose === 'function') {
        this.disk.dispose();
      }
      if (typeof diskOrBytes.readSector === 'function' && typeof diskOrBytes.writeSector === 'function') {
        this.disk = diskOrBytes;
      } else {
        const diskU8 = diskOrBytes instanceof Uint8Array ? diskOrBytes : new Uint8Array(diskOrBytes);
        this.disk = new CowDisk(diskU8);
      }
      this.ide = new IdeController({
        primaryDisk: this.disk,
        onIrq: (irq, level) => {
          if (level) this.pic.raiseIrq(irq);
          else this.pic.lowerIrq(irq);
        },
      });
      this.io.ide = this.ide;
    }

    this._applyParsedSnapshot(parsed);
    const restoreMs = performance.now() - t1;
    return {
      header: parsed.header,
      parseMs,
      restoreMs,
      totalMs: parseMs + restoreMs,
    };
  }

  _applyParsedSnapshot(parsed) {
    const { header } = parsed;
    // Allocate untouched RAM on paged reset. Clearing all 256 MiB commits
    // every physical page and loses the benefit of the sparse working set.
    const isFreshMem = !!header.coldGroups || !this.mem || this.mem.ramSize !== header.ramSize ||
      this.mem.accelerator !== this._accelerator;
    if (isFreshMem) {
      // Fresh zero-filled ArrayBuffer: skip full-buffer fill(0) so untouched guest
      // pages stay demand-paged virtual memory instead of faulting into RSS.
      const memoryOptions = {
        ramSize: header.ramSize,
        vga: this.vga,
        lapic: this.lapic,
        ioapic: this.ioapic,
        hpet: this.hpet,
      };
      const newCpu = () => new Cpu({
        memory: this.mem, ioBus: this.io, pic: this.pic, lapic: this.lapic, wasmMode: this.wasmMode,
      });
      // Only fall back before executing any guest code. Never catch guest
      // faults, retry an instruction, or replay I/O to switch engines.
      if (this._accelerator) {
        try {
          this.mem = new Memory({ ...memoryOptions, accelerator: this._accelerator });
          this.cpu = newCpu();
          this.cpu.wasmInterp = this._accelerator.createWasmInterpreter(this.mem);
        } catch (err) {
          if (!['CompileError', 'LinkError', 'RangeError'].includes(err.name)) throw err;
          this._accelerator = null;
          this.wasmMode = 'off';
          this.mem = this.cpu = null;
        }
      }
      if (!this._accelerator) {
        this.mem = new Memory(memoryOptions);
        this.cpu = newCpu();
      }
    }
    parsed.restoreRam(this.mem.ram, { skipZeroFill: isFreshMem });
    this.mem.ensurePage = header.coldGroups
      ? createPageReader(header.coldGroups, this.mem.ram, this.readSnapshotPage)
      : null;
    this.mem.codePages.fill(0);
    this.mem.codeLines.fill(0);
    this.mem.flushTlb();

    if (!isFreshMem) {
      this.cpu.decodeCache.flush();
      if (this.cpu.wasmJit) this.cpu.wasmJit.flushAll();
    }

    this.virtualTimeNs = 0;
    this.activeTimeNs = 0;
    this.haltedTimeNs = 0;
    this.hltSkips = 0;

    this.vga.loadState(header.devices?.vga?.planesBase64
      ? { ...header.devices.vga, planes: Uint8Array.from(atob(header.devices.vga.planesBase64), (c) => c.charCodeAt(0)) }
      : (header.devices?.vga?.planes ? header.devices.vga : null));
    this.pic.loadState(header.devices?.pic);
    this.lapic.loadState(header.devices?.lapic);
    this.ioapic.reset();
    this.hpet.loadState(header.devices?.hpet ?? { baseCounter: '1038000000' });
    this.pit.loadState(header.devices?.pit, 0);
    this.rtc.loadState(header.devices?.rtc);
    this.ps2.loadState(header.devices?.ps2);
    this.ide.reset();
    this.ide.resetOverlay();
    this.bridge.reset();

    this.cpu.loadState(header.cpu);
    this.cpu.tscOffset = header.cpu?.tsc ? BigInt(header.cpu.tsc) : 13_062_000_000n;
    if (header.clock) {
      const { now, next, starts } = header.clock;
      if (!Number.isFinite(now) || now < 0 || !Number.isFinite(next) || next <= now ||
          next - now > this.pit.channels[0].periodNs + 1 || !Array.isArray(starts) ||
          starts.length !== 3 || starts.some(t => !Number.isFinite(t) || t < 0 || t > now)) {
        throw Error('Invalid snapshot clock');
      }
      this.virtualTimeNs = now;
      this.pit.nextIrq0Ns = next;
      starts.forEach((t, i) => { this.pit.channels[i].startTimeNs = t; });
    }
    this.cpu.virtualTimeNs = this.virtualTimeNs;
    this.mem.virtualTimeNs = this.virtualTimeNs;
    this._lastRenderedFrameVersion = -1;
  }

  /**
   * Restore full RAM, CPU, devices, and clear CoW disk overlay + pending fetches
   * by re-decompressing the compact retained snapshot (no ~70-100 MiB raw copy kept in RAM).
   */
  async restoreFromLoadedSnapshot({ verifyHash = true } = {}) {
    if (this._disposed) return false;
    const snapBytes = this._retainedSnapshotBytes;
    if (!snapBytes) {
      throw new Error('No snapshot loaded');
    }
    this._lifecycleGen = ((this._lifecycleGen + 1) >>> 0) || 1;
    const gen = this._lifecycleGen;
    if (this.disk && typeof this.disk.cancelPending === 'function') {
      this.disk.cancelPending();
    }
    const parsed = await parseSnapshot(snapBytes, { verifyHash });
    if (this._disposed || gen !== this._lifecycleGen) return false;
    this._applyParsedSnapshot(parsed);
    return true;
  }

  resetDiskOverlay() {
    this.ide.resetOverlay();
  }

  /**
   * Await and fulfill an in-progress demand-loaded disk chunk read cleanly.
   * Race-safe across reset(), dispose(), retries, and SHA-256 verification failures.
   */
  async fulfillPendingDiskRead() {
    if (this._disposed || !this.ide || !this.ide.hasPendingRead()) {
      return { status: 'none' };
    }
    const gen = this._lifecycleGen;
    const chunkIdx = this.ide.getPendingChunkIndex();
    if (!this.disk || typeof this.disk.ensureChunk !== 'function') {
      this.ide.failPendingRead(0x04);
      return { status: 'failed' };
    }
    try {
      await this.disk.ensureChunk(chunkIdx);
      if (this._disposed || gen !== this._lifecycleGen) {
        return { status: 'cancelled' };
      }
      const res = this.ide.completePendingRead();
      return { status: res === true ? 'completed' : String(res), chunkIdx };
    } catch (err) {
      if (this._disposed || gen !== this._lifecycleGen || err?.name === 'AbortError') {
        return { status: 'cancelled' };
      }
      this.ide.failPendingRead(0x40); // ATA UNC error
      if (err instanceof ChunkIntegrityError) {
        throw err; // Integrity mismatch must fail loudly
      }
      return { status: 'error', error: err?.message || String(err), chunkIdx };
    }
  }

  /**
   * Execute up to `maxInstructions` genuine guest instructions (or until `maxVirtualNs`
   * elapses if specified). Efficiently fast-forwards HLT to the next eligible timer event.
   */
  run({ maxInstructions = 100000, maxVirtualNs = Infinity, stopOnUnwakeableHlt = true } = {}) {
    const cpu = this.cpu;
    const pit = this.pit;
    const pic = this.pic;
    const startInstr = cpu.instructionsExecuted;
    const targetInstr = startInstr + maxInstructions;
    const targetTimeNs = this.virtualTimeNs + maxVirtualNs;

    while (cpu.instructionsExecuted < targetInstr && this.virtualTimeNs < targetTimeNs) {
      if (this.ide.hasPendingRead()) {
        break;
      }
      if (cpu.halted) {
        // Check if an interrupt is already pending right now
        if ((cpu.rflags & FLAG_IF) && pic.irqPending) {
          cpu.step();
          continue;
        }
        // Can a future PIT IRQ0 wake us?
        const irq0Enabled = (cpu.rflags & FLAG_IF) !== 0 && ((pic.master.imr & 0x01) === 0);
        if (!irq0Enabled) {
          if (stopOnUnwakeableHlt) break;
          const skip = targetTimeNs - this.virtualTimeNs;
          if (Number.isFinite(skip) && skip > 0) {
            this.virtualTimeNs += skip;
            this.haltedTimeNs += skip;
            cpu.virtualTimeNs = this.virtualTimeNs;
            this.mem.virtualTimeNs = this.virtualTimeNs;
          }
          break;
        }
        const nextTick = pit.getNextIrq0TimeNs();
        if (nextTick > targetTimeNs) {
          const skip = targetTimeNs - this.virtualTimeNs;
          this.virtualTimeNs = targetTimeNs;
          this.haltedTimeNs += skip;
          cpu.virtualTimeNs = this.virtualTimeNs;
          this.mem.virtualTimeNs = this.virtualTimeNs;
          break;
        }
        const skip = Math.max(0, nextTick - this.virtualTimeNs);
        this.virtualTimeNs = nextTick;
        this.haltedTimeNs += skip;
        this.hltSkips++;
        cpu.virtualTimeNs = this.virtualTimeNs;
        this.mem.virtualTimeNs = this.virtualTimeNs;
        pit.advanceTo(this.virtualTimeNs);
        continue;
      }

      // Compute exact safe burst length up to next PIT IRQ0 boundary (preserving timer precision!)
      const remInstr = targetInstr - cpu.instructionsExecuted;
      const remTimeNs = targetTimeNs - this.virtualTimeNs;
      const nextTickNs = pit.getNextIrq0TimeNs();
      const nsUntilTick = Math.max(NS_PER_INSTRUCTION, nextTickNs - this.virtualTimeNs);
      const maxTimeInstr = Math.max(1, Math.floor(Math.min(remTimeNs, nsUntilTick) / NS_PER_INSTRUCTION));
      const burst = Math.min(remInstr, maxTimeInstr, 65536);

      const done = cpu.runBurst(burst, this.virtualTimeNs, NS_PER_INSTRUCTION);
      if (done > 0) {
        const dtNs = done * NS_PER_INSTRUCTION;
        this.virtualTimeNs += dtNs;
        this.activeTimeNs += dtNs;
        cpu.virtualTimeNs = this.virtualTimeNs;
        this.mem.virtualTimeNs = this.virtualTimeNs;
      }
      pit.advanceTo(this.virtualTimeNs);
      if (this.ide.hasPendingRead()) {
        break;
      }
    }

    pit.advanceTo(this.virtualTimeNs);
    return {
      executed: cpu.instructionsExecuted - startInstr,
      halted: cpu.halted,
      virtualTimeNs: this.virtualTimeNs,
      pendingDiskChunk: this.ide.getPendingChunkIndex(),
    };
  }

  /**
   * Render current VGA planes into RGBA buffer if dirty (or forced).
   * Returns { rgba, changed, frameVersion }.
   */
  renderFrame(force = false) {
    this.rgbaBuffer ??= new Uint8ClampedArray(VGA_WIDTH * VGA_HEIGHT * 4);
    const changed = force || this.vga.dirty || this._lastRenderedFrameVersion !== this.vga.frameVersion;
    if (changed) {
      this.vga.renderRgba(this.rgbaBuffer);
      this._lastRenderedFrameVersion = this.vga.frameVersion;
    }
    return {
      rgba: this.rgbaBuffer,
      changed,
      frameVersion: this.vga.frameVersion,
    };
  }

  // ---- Input & Bridge convenience API ----

  keyDown(code) { return this.ps2.keyDown(code); }
  keyUp(code) { return this.ps2.keyUp(code); }
  releaseAllKeys() { this.ps2.releaseAllKeys(); }
  mouseMove(dx, dy, wheel = 0) { this.ps2.mouseMove(dx, dy, wheel); }
  mouseButton(button, pressed) { this.ps2.mouseButton(button, pressed); }
  pushBridgeData(text) { return this.bridge.pushBridgeData(text); }

  /**
   * Deterministically type an ASCII string by injecting PS/2 make/break events
   * spaced apart in virtual time so TempleOS's keyboard ISR processes each key cleanly.
   */
  typeStringDeterministic(str, { keyVirtualMs = 35, maxInstrPerKey = 250000 } = {}) {
    const events = asciiToKeyEvents(str);
    for (const ev of events) {
      if (ev.type === 'down') this.keyDown(ev.code);
      else this.keyUp(ev.code);
      this.run({ maxInstructions: maxInstrPerKey, maxVirtualNs: keyVirtualMs * 1e6 });
    }
  }

  getStats() {
    return {
      instructionsExecuted: this.cpu?.instructionsExecuted ?? 0,
      repIterations: this.cpu?.repIterations ?? 0,
      interruptsDelivered: this.cpu?.interruptsDelivered ?? 0,
      virtualTimeMs: this.virtualTimeNs / 1e6,
      activeTimeMs: this.activeTimeNs / 1e6,
      haltedTimeMs: this.haltedTimeNs / 1e6,
      hltSkips: this.hltSkips,
      irq0Count: this.pic.irqCounts[0],
      irq1Count: this.pic.irqCounts[1],
      irq12Count: this.pic.irqCounts[12],
      vgaWrites: this.vga.writeCount,
      vgaFrameVersion: this.vga.frameVersion,
      guestFrameFlushes: this.vga.guestFrameFlushes,
      diskReads: this.disk?.readCount ?? 0,
      diskWrites: this.disk?.writeCount ?? 0,
      diskDirtySectors: this.disk?.dirtySectorCount ?? 0,
      diskStats: typeof this.disk?.getStats === 'function' ? this.disk.getStats() : null,
      ramSize: this.mem?.ramSize ?? 0,
      retainedSnapshotBytes: this._retainedSnapshotBytes?.byteLength ?? 0,
      tlbMisses: this.mem?.tlbMisses ?? 0,
      codeInvalidations: this.mem?.codeInvalidations ?? 0,
      bridgeFromGuest: this.bridge.bytesFromGuest,
      bridgeToGuest: this.bridge.bytesToGuest,
      bridgeMessages: this.bridge.messagesReceived,
      rip: this.cpu?.getRipHex() ?? '0x0',
      halted: this.cpu?.halted ?? false,
    };
  }

  dispose() {
    this._disposed = true;
    this._lifecycleGen = ((this._lifecycleGen + 1) >>> 0) || 1;
    if (this.disk && typeof this.disk.dispose === 'function') {
      this.disk.dispose();
    }
    this._retainedSnapshotBytes = null;
    this._snapshotHeader = null;
    this.readSnapshotPage = null;
    this.onBridgeMessage = null;
    this.onSpeakerChange = null;
    this.onSystemReset = null;
    if (this.cpu) {
      if (this.cpu.wasmJit) this.cpu.wasmJit.flushAll();
      this.cpu.wasmJit = null;
      this.cpu.wasmInterp = null;
      this.cpu.wasmBridge = null;
    }
    this.mem = null;
    this.cpu = null;
    this.disk = null;
    if (this.ide) {
      this.ide.primaryDisk = null;
      this.ide.primary.disk = null;
    }
    this.rgbaBuffer = null;
  }
}
