# Architecture

`longmode` is a clean-room, pure-JavaScript ES module x86-64 long-mode emulator designed to resume an authentic TempleOS V5.03 post-boot snapshot inside a browser Web Worker or Node.js under a strict Content Security Policy.

## Core Constraints

- **No WebAssembly, no `eval()`, no `new Function()`, no JIT compilation, and no generated JavaScript.**
- **Zero third-party runtime dependencies** and zero external runtime services.
- **No faked guest operations.** Unsupported opcodes, unimplemented system behaviors, and integrity mismatches halt execution with structured diagnostics (RIP, next 16 raw bytes, general registers, RFLAGS, control registers, I/O details, recent interrupts, and a 32-entry RIP ring buffer).

## High-Level Module Map

```text
src/
  core/
    machine.js             Top-level VM, deterministic/real-time pacing, reset & async disk handoff
    memory.js              Physical RAM, 4-level IA-32e page walker, 4096-entry TLB, SMC epochs
    snapshot.js            Versioned TOSNAP binary container + SHA-256 verification + sparse pages
    cpu/
      cpu.js               Long-mode CPU interpreter, lazy flags, block executor, IDT/IRETQ
      decode-cache.js      Bounded data-only decoded basic-block cache (~2.4 MiB fixed typed arrays)
      flags.js             Exact lazy/eager x86-64 RFLAGS computation (CF, PF, AF, ZF, SF, OF)
      math64.js            Paired Int32 64-bit arithmetic, shifts, bit scans, and exact 128-bit mul/div
      x87.js / x87-exec.js x87 FPU stack (Float64 backing), control/status/tag words, execution
    devices/
      vga.js               IBM VGA Mode 12h (640x480 16-color planar), dirty-row incremental RGBA
      ide.js               Legacy ATA PIO IDE controller + in-memory CoW sector overlay
      chunked-disk.js      Demand-loaded 128 KiB SHA-256-verified chunk store + 16 MiB LRU cache
      pic.js               Dual 8259A PIC with O(1) irqPending tracking
      pit.js               8254 PIT (1000 Hz IRQ0 tick + PC speaker frequency callback)
      ps2.js               8042 PS/2 keyboard (Scancode Set 1) and IntelliMouse (IRQ1/IRQ12)
      rtc.js               MC146818 CMOS RTC (host-synced interactive mode, deterministic test mode)
      apic.js / hpet.js    Local APIC, IOAPIC, and HPET MMIO devices
      pci.js               Minimal PCI Type 1 configuration space
      bridge.js            Bounded two-way text/byte port at 0xE9 (HostBridge)
      io-bus.js            I/O port dispatcher
  worker/
    emulator-worker.js     Web Worker harness with bounded 2-buffer transferable RGBA frame pool
```

## CPU Execution and Data-Only Basic-Block Cache

### Interpreter and Paired 32-Bit Arithmetic

General-purpose 64-bit registers are stored as split low/high `Int32Array(16)` halves (`regLo`, `regHi`) rather than `BigInt` objects in hot loops. `src/core/cpu/math64.js` implements paired 32-bit add/sub/adc/sbb/shift/rotate/bit-scan operations using pure 32-bit integer math and retains exact 64-bit / 128-bit slow paths for signed/unsigned 128-bit multiply and divide (`IMUL`, `MUL`, `IDIV`, `DIV`).

### Data-Only Decoded Basic-Block Cache

`src/core/cpu/decode-cache.js` stores only static decoded instruction descriptors inside fixed-size preallocated `Int32Array` / `Uint32Array` tables (~2.4 MiB total: 65,536 op slots across 8,192 direct-mapped block headers, up to 48 ops per block). It never generates executable JavaScript and never caches live register or memory operand values.

Key execution properties in `src/core/cpu/cpu.js` (`_runBurstFast`):

- **Direct in-loop block chaining:** `JMP`, `JCC`, and `CALL` transitions link directly to validated target block slots (`bTakenSlot`, `bFallSlot`), avoiding outer loop re-entry until the burst budget, PIT deadline, interrupt boundary, or page/SMC change occurs.
- **Macro-op fusion:** Adjacent `CMP r64, r64 + Jcc`, `CMP r64, imm32 + Jcc`, and `TEST r64, r64 + Jcc` pairs fuse into single cached descriptors while preserving exact lazy RFLAGS state (and falling back cleanly to single-instruction `step()` when `RFLAGS.TF` is set).
- **Dead-flag hints:** Intra-block `INC/DEC r64` instructions immediately overwritten by a full flag-writing op mark a static hint bit to skip unnecessary carry-preserving lazy-flag saves when no intervening flag reader or fault boundary exists.
- **Full self-modifying code (SMC) and mapping invalidation:** TempleOS compiles HolyC into executable RAM at runtime. `Memory` tracks per-4 KiB physical page `codePages` flags and `pageEpoch` counters plus a global `mapEpoch` incremented on `CR3` reload or `INVLPG`:
  - Writing to any cached code page (in-place or via a different virtual alias) increments that physical page's epoch and sets `mem.smcHit = 1`, immediately exiting the block loop and rejecting stale entries.
  - Instructions or blocks spanning two 4 KiB pages record both physical page numbers and epochs (`bPhysPage1`/`bEpoch1`, `bPhysPage2`/`bEpoch2`).
  - `TF` single-stepping, hardware faults (`#PF`, `#DE`), external PIC interrupts, `STI` interrupt shadows, and VM resets all materialize exact RIP and RFLAGS before leaving the fast path.

## Memory and Snapshot Format

### 4-Level IA-32e Paging

`src/core/memory.js` implements authentic 4-level paging (`PML4 -> PDPT -> PD -> PT`) supporting 4 KiB, 2 MiB (`PS=1` in PD), and 1 GiB (`PS=1` in PDPT) pages, including non-identity virtual aliases (such as TempleOS's uncached alias mapping at `0x100_00000000`) through a 4,096-entry direct-mapped TLB.

### Versioned Sparse Snapshot (`TOSNAP`)

`src/core/snapshot.js` defines the `TOSNAP` binary container (format version 1):

- Magic header (`TOSN`), version check, JSON metadata header (CPU registers, MSRs, segment descriptors, x87 state, device state, RAM size, page counts), and an SHA-256 digest over the sparse page payload.
- Sparse 4 KiB nonzero page storage compressed with gzip (browser-native `DecompressionStream`).
- On `init()`, `TempleMachine` retains only the compact compressed `.tosnap.gz` bytes (~9.8 MiB for the 256 MiB default profile) for `reset()`, immediately releasing the temporary decompressed payload. Freshly allocated guest RAM skips full-buffer zeroing (`skipZeroFill: true`) so untouched guest pages remain OS demand-paged virtual memory rather than faulting into physical RSS. On `reset()`, the existing `Memory` buffer is reused in place to avoid doubling peak `ArrayBuffer` memory.

## Demand-Loaded Verified Disk Storage

`src/core/devices/chunked-disk.js` (`ChunkedCowDisk`) serves the immutable base hard disk as 128 KiB gzip-compressed chunks described by `snapshots/disk-chunks/manifest.json` (zero-filled chunks are omitted from transfer):

- **Independent SHA-256 verification:** Every fetched chunk is decompressed via `DecompressionStream` and hashed with `crypto.subtle.digest('SHA-256', ...)`. Any mismatch throws `ChunkIntegrityError` and halts loudly.
- **Bounded LRU cache, coalescing, and read-ahead:** Default 16 MiB cache budget (128 chunks), in-flight request deduplication, 1-chunk sequential read-ahead, and bounded retry/backoff on transient HTTP failures.
- **Copy-on-write (CoW) isolation:** Guest writes land solely in an in-memory sector `Map` (`overlay`) that always takes priority over cached or uncached base chunks and clears cleanly on `reset()`.
- **Asynchronous ATA PIO handoff:** When a guest `READ SECTORS` hits an uncached base chunk, `IdeController` keeps ATA `SR_BSY` asserted and yields out of `vm.run()` with `pendingDiskChunk >= 0`. The Worker awaits `vm.fulfillPendingDiskRead()`, verifies the chunk, checks lifecycle generation counters (discarding late arrivals if `reset()` or `dispose()` occurred), and transitions ATA cleanly to `SR_DRQ` + `IRQ14`.

## VGA Rendering and Virtual Time

- **VGA Mode 12h (`src/core/devices/vga.js`):** Emulates four 64 KiB planar buffers at `0xA0000-0xAFFFF`, Sequencer, Graphics Controller (write modes 0-3, read modes 0-1, latches, set/reset, bit mask, ALU ops), CRTC, Attribute Controller, and 6-bit RGB DAC. Per-scanline `dirtyRows` tracking updates only modified rows into a persistent 640x480 `Uint32Array` RGBA backbuffer, and tracks complete guest 4-plane flushes (`guestFrameFlushes`) separately from host canvas polling.
- **Virtual Time and HLT:** Guest virtual time advances at `NS_PER_INSTRUCTION = 2` ns/instruction (~1.0 GHz guest TSC calibration). When halted with `IF=1`, `TempleMachine` advances virtual time directly to the next PIT `IRQ0` tick (1000 Hz) rather than spinning host CPU.

## Embedding the Web Worker API

A host web page can embed `src/worker/emulator-worker.js` directly without importing or depending on any `src/core/` internals. All communication passes over standard `Worker.postMessage`.

### Host to Worker Messages

| Message `type` | Fields | Description |
| :--- | :--- | :--- |
| `init` | `snapshot` (`ArrayBuffer`, transferable), either `diskManifest` + `diskBaseUrl` OR `disk` (`ArrayBuffer`, transferable), optional `deterministic`, `autoStart`, `maxDiskCacheBytes`, `diskReadAhead`, `workerSlowdown` | Parses and SHA-256-verifies snapshot, configures chunked or local disk backend, restores state, sends initial frame, and starts execution unless `autoStart: false`. |
| `pause` | *(none)* | Halts Worker execution slices cleanly. |
| `resume` | *(none)* | Resumes execution slices. |
| `reset` | *(none)* | Cancels in-flight disk fetches, restores CPU/RAM/devices from retained compressed snapshot, clears CoW disk overlay and bridge queues. |
| `keyDown` | `code` (DOM `KeyboardEvent.code`) | Injects Scancode Set 1 make code + `IRQ1` and wakes the Worker immediately if sleeping. |
| `keyUp` | `code` (DOM `KeyboardEvent.code`) | Injects Scancode Set 1 break code + `IRQ1`. |
| `releaseAllKeys` | *(none)* | Releases held keys (call on window `blur` / visibility loss). |
| `mouseMove` | `dx`, `dy`, optional `wheel` | Queues PS/2 IntelliMouse movement packet + `IRQ12`. |
| `mouseButton` | `button` (`0`=left, `1`=middle, `2`=right), `pressed` (`boolean`) | Updates PS/2 mouse button state + `IRQ12`. |
| `pushBridgeData` | `text` (`string`) | Enqueues UTF-8 bytes into the bounded `0xE9` Host-to-Guest queue (8,192 B max). |
| `returnFrameBuffer` | `buffer` (`ArrayBuffer`, transferable) | Returns a 640x480x4 RGBA buffer back to the Worker's 2-buffer pool (bounded backpressure). |
| `dispose` | *(none)* | Cancels pending fetches, clears references to RAM/caches/buffers, and replies `disposed` so the host can call `worker.terminate()`. |

### Worker to Host Messages

| Message `type` | Fields | Description |
| :--- | :--- | :--- |
| `ready` | `header` (`guest`, `ramSize`, `formatVersion`), `initTiming` (`parseMs`, `restoreMs`, `totalMs`) | Emitted once snapshot verification and restoration succeed. |
| `frame` | `buffer` (`ArrayBuffer`, transferable, 1,228,800 B), `width` (640), `height` (480), `frameVersion`, `vgaWrites`, `keyLatencyMs` | Delivered zero-copy when guest pixels change; host draws via `putImageData` and returns `buffer` with `returnFrameBuffer`. |
| `stats` | `ips`, `fps` (guest flushes/s), `canvasFps`, `virtualTimeRatio`, `workerCpuPct`, `instructionsExecuted`, `guestFrameFlushes`, `irq0Count`, `irq1Count`, `irq12Count`, `diskStats`, etc. | Emitted every 500 ms. |
| `speaker` | `enabled` (`boolean`), `hz` (`number`) | PC speaker tone state change (host decides whether to synthesize audio; silent by default). |
| `bridge` | `message` (`string`) | Complete newline-delimited untrusted UTF-8 message written by guest via `OutU8(0xE9, ch)` (4,096 B max line). |
| `bridgeQueued` | `accepted`, `dropped`, `queued` | Result of `pushBridgeData`. |
| `paused` / `resumed` / `resetDone` / `disposed` | *(none)* | Lifecycle acknowledgements. |
| `error` | `message`, `diagnostic` | Structured halt diagnostic on unsupported instruction, unmapped I/O, or chunk/snapshot integrity failure. |
