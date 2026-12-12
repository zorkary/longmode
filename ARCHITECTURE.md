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
    memory.js              Physical RAM, 4-level IA-32e page walker, 4096-entry TLB, SMC epochs, cold page hook
    snapshot.js            Versioned TOSNAP v1/v2 binary container + SHA-256 verification + overlap validation
    snapshot-pages.js      Optional 128 KiB demand-paged cold RAM group loader & SharedArrayBuffer worker reader
    cpu/
      cpu.js               Long-mode CPU interpreter, lazy flags, block executor, guarded loop batchers, IDT/IRETQ
      decode-cache.js      Bounded data-only decoded basic-block cache (~2.4 MiB fixed typed arrays)
      flags.js             Exact lazy/eager x86-64 RFLAGS computation (CF, PF, AF, ZF, SF, OF)
      math64.js            Paired Int32 64-bit arithmetic, shifts, bit scans, and exact 128-bit mul/div
      x87.js / x87-exec.js x87 FPU stack (Float64 backing), control/status/tag words, execution
    devices/
      vga.js               IBM VGA Mode 12h (640x480 16-color planar), dirty-row incremental RGBA
      ide.js               Legacy ATA PIO IDE controller + in-memory CoW sector overlay
      chunked-disk.js      Demand-loaded 128 KiB SHA-256-verified chunk store + bounded LRU cache
      pic.js               Dual 8259A PIC with O(1) irqPending tracking
      pit.js               8254 PIT (1000 Hz IRQ0 tick + PC speaker frequency callback)
      ps2.js               8042 PS/2 keyboard (Scancode Set 1) and IntelliMouse (IRQ1/IRQ12)
      rtc.js               MC146818 CMOS RTC (host-synced interactive mode, deterministic test mode)
      apic.js / hpet.js    Local APIC, IOAPIC, and HPET MMIO devices
      pci.js               Minimal PCI Type 1 configuration space
      bridge.js            Bounded two-way text/byte port at 0xE9 (HostBridge)
      io-bus.js            I/O port dispatcher
  worker/
    emulator-worker.js     Web Worker harness with 2-buffer transferable RGBA pool & bounded bridge/speaker rates
```

## CPU Execution and Data-Only Basic-Block Cache

### Interpreter and Paired 32-Bit Arithmetic

General-purpose 64-bit registers are stored as split low/high `Int32Array(16)` halves (`gprLo`, `gprHi`) rather than `BigInt` objects in hot loops. `src/core/cpu/math64.js` implements paired 32-bit add/sub/adc/sbb/shift/rotate/bit-scan operations using pure 32-bit integer math and retains exact 64-bit / 128-bit slow paths for signed/unsigned 128-bit multiply and divide (`IMUL`, `MUL`, `IDIV`, `DIV`).

### Data-Only Decoded Basic-Block Cache and Guarded Loop Batchers

`src/core/cpu/decode-cache.js` stores only static decoded instruction descriptors inside fixed-size preallocated `Int32Array` / `Uint32Array` tables (~2.4 MiB total: 65,536 op slots across 8,192 direct-mapped block headers, up to 48 ops per block). It never generates executable JavaScript and never caches live register or memory operand values.

Key execution properties in `src/core/cpu/cpu.js` (`_runBurstFast`):

- **Direct in-loop block chaining:** `JMP`, `JCC`, and `CALL` transitions link directly to validated target block slots (`bTakenSlot`, `bFallSlot`), avoiding outer loop re-entry until the burst budget, PIT deadline, interrupt boundary, or page/SMC change occurs. `_linkTaken`/`_linkFall` snapshot the source slot version (`bSlotVer[curSlot]`) before target lookup/decode and recheck source validity, slot version, and `chainGen` before publishing links or entering loop batchers, so direct-mapped slot collisions never turn jumps/fall-throughs/calls into accidental self-links while true self-loops remain chained.
- **Macro-op fusion:** Adjacent `CMP r64, r64 + Jcc`, `CMP r64, imm32 + Jcc`, and `TEST r64, r64 + Jcc` pairs fuse into single cached descriptors while preserving exact lazy RFLAGS state (and falling back cleanly to single-instruction `step()` when `RFLAGS.TF` is set).
- **Guarded RAM scan/skip batchers with decode-time pre-filtering:** Three general architectural pattern recognizers (`_scanEqualBytes`, `_skipEqualQwords`, `_skipEqualQwordsMem`) accelerate counted forward equal-byte and equal-qword RAM comparison loops over validated cached block chains. `DecodeCache.decodeBlock()` stamps a static `bBatchKind` candidate byte so non-matching `JE` blocks are rejected in O(1) before batcher dispatch, while every batcher still enforces dynamic `DF === 0`, `chainGen`/`bSlotVer`/`bValid` chain validity, mutually distinct registers, TLB `TLB_FAST_RAM` mapping, 4 KiB page boundaries, 32-bit no-wrap limits, and exact burst instruction budgets; mismatches, page crossings, faults, interrupts, and remaps always fall back to the normal dispatcher with identical register and flag state.
- **Dead-flag hints:** Intra-block `INC/DEC r64` instructions immediately overwritten by a full flag-writing op mark a static hint bit to skip unnecessary carry-preserving lazy-flag saves when no intervening flag reader or fault boundary exists.
- **Full self-modifying code (SMC) and mapping invalidation:** TempleOS compiles HolyC into executable RAM at runtime. `Memory` tracks per-4 KiB physical page `codePages` flags and `pageEpoch` counters plus a global `mapEpoch` incremented on `CR3` reload or `INVLPG`:
  - Writing to any cached code page (in-place or via a different virtual alias) increments that physical page's epoch and sets `mem.smcHit = 1`, immediately exiting the block loop and rejecting stale entries.
  - Instructions or blocks spanning two 4 KiB pages record both physical page numbers and epochs (`bPhysPage1`/`bEpoch1`, `bPhysPage2`/`bEpoch2`).
  - `TF` single-stepping, hardware faults (`#PF`, `#DE`), external PIC interrupts, `STI` interrupt shadows, and VM resets all materialize exact RIP and RFLAGS before leaving the fast path.

## Memory and Snapshot Format

### 4-Level IA-32e Paging

`src/core/memory.js` implements authentic 4-level paging (`PML4 -> PDPT -> PD -> PT`) supporting 4 KiB, 2 MiB (`PS=1` in PD), and 1 GiB (`PS=1` in PDPT) pages, including non-identity virtual aliases (such as TempleOS's uncached alias mapping at `0x100_00000000`) through a 4,096-entry direct-mapped TLB.

### Versioned Sparse Snapshot (`TOSNAP` v1 and v2)

`src/core/snapshot.js` defines the `TOSNAP` binary container:

- **Format Version 1 (`SNAPSHOT_VERSION = 1`):** Complete sparse RAM snapshot. Magic header (`TOSN`), version check, JSON metadata header (CPU registers, MSRs, segment descriptors, x87 state, device state, optional deterministic `clock`, RAM size, page counts), and an SHA-256 digest over the sparse page payload.
- **Format Version 2 (`SNAPSHOT_PAGED_VERSION = 2`):** Optional demand-paged sparse snapshot carrying a validated `coldGroups` descriptor array (128 KiB / 32-page groups with 32-bit occupancy masks and SHA-256 digests). `validateHotAndCold()` rejects duplicate mappings, out-of-range page/group indices, malformed masks/hashes, version/header mismatches, and any hot/cold page overlap. Older v1-only readers reject v2 snapshots loudly rather than silently loading incomplete RAM.
- **Demand-paged cold RAM (`src/core/snapshot-pages.js`):** When `header.coldGroups` is present, `Memory.ensurePage` materializes missing cold 128 KiB groups on first translation, read, or write without overwriting hot, zero-initialized, or already-written pages. In browser hosts with cross-origin isolation (COOP/COEP), `sharedPageReader()` lets the dedicated Worker block on a bounded `SharedArrayBuffer` while the host fetches and verifies the requested group.
- **Memory policy and streaming decompression:** `gunzipBytes()` streams `DecompressionStream('gzip')` chunks directly into an exact or bounded `Uint8Array` (avoiding duplicate `chunks[]` plus join allocations, enforcing mid-stream `maxBytes`/`expectedBytes` caps, supporting `AbortSignal` cancellation, and cleaning up failed streams without unhandled rejections). On `init()`, `TempleMachine` retains only the compact compressed `.tosnap.gz` bytes for `reset()`, releasing the temporary decompressed payload immediately. Freshly allocated guest RAM skips full-buffer zeroing (`skipZeroFill: true`) so untouched guest pages remain OS demand-paged virtual memory. Paged resets allocate a fresh sparse `Memory` buffer rather than zero-filling all 256 MiB, while full v1 resets reuse the existing `Memory` buffer in place. Both `TempleMachine` and `emulator-worker.js` guard post-parse `init`/`reset` continuations (success and error paths) with captured lifecycle generations and disposal state so disposed or superseded operations never allocate RAM or emit late events.

## Demand-Loaded Verified Disk Storage

`src/core/devices/chunked-disk.js` (`ChunkedCowDisk`) serves the immutable base hard disk as 128 KiB gzip-compressed chunks described by `snapshots/disk-chunks/manifest.json` (zero-filled chunks are omitted from transfer):

- **Independent SHA-256 verification and strict fetch policy:** Every chunk filename is validated against `/^c\d{4}\.bin\.gz$/`, fetched with `{ credentials: 'omit', mode: 'same-origin', redirect: 'error' }`, decompressed via `DecompressionStream`, and verified with `crypto.subtle.digest('SHA-256', ...)`. Any mismatch throws `ChunkIntegrityError` and halts loudly.
- **Bounded LRU cache, coalescing, and read-ahead:** Default 16 MiB cache budget (128 chunks), in-flight request deduplication, 1-chunk sequential read-ahead, and bounded retry/backoff on transient HTTP failures.
- **Copy-on-write (CoW) isolation:** Guest writes land solely in an in-memory sector `Map` (`overlay`) that always takes priority over cached or uncached base chunks and clears cleanly on `reset()`.
- **Asynchronous ATA PIO handoff:** When a guest `READ SECTORS` hits an uncached base chunk, `IdeController` keeps ATA `SR_BSY` asserted and yields out of `vm.run()` with `pendingDiskChunk >= 0`. The Worker awaits `vm.fulfillPendingDiskRead()`, verifies the chunk, checks lifecycle generation counters (discarding late arrivals if `reset()` or `dispose()` occurred), and transitions ATA cleanly to `SR_DRQ` + `IRQ14`.

## VGA Rendering and Virtual Time

- **VGA Mode 12h (`src/core/devices/vga.js`):** Emulates four 64 KiB planar buffers at `0xA0000-0xAFFFF`, Sequencer, Graphics Controller (write modes 0-3, read modes 0-1, latches, set/reset, bit mask, ALU ops), CRTC, Attribute Controller, and 6-bit RGB DAC. Actual visible register changes (plane enable `attr[0x12] & 0x0f`, mapped palette/DAC entries, CRTC start address `0x0C`/`0x0D`, and effective CRTC stride `0x13`) dirty the frame and advance `frameVersion`, while unrelated or no-op register writes do not spuriously invalidate. Per-scanline `dirtyRows` tracking updates only modified rows into a persistent 640x480 `Uint32Array` RGBA backbuffer via `syncRgba()`, returning whether any visible RGBA pixel actually changed so the Worker skips redundant 1.23 MB host frame uploads on pixel-identical guest flushes while preserving first frames, forced resets, register-only visual updates, and exact `guestFrameFlushes` counts.
- **Virtual Time and HLT:** Guest virtual time advances at `NS_PER_INSTRUCTION = 2` ns/instruction (~1.0 GHz guest TSC calibration). When halted with `IF=1`, `TempleMachine` advances virtual time directly to the next PIT `IRQ0` tick (1000 Hz). In interactive browser mode, the Worker sleeps up to `10 ms` when caught up and halted, cancelling immediately on any keyboard or mouse message (`wakeOnInput()`).

## Embedding the Web Worker API

A host web page can embed `src/worker/emulator-worker.js` directly without importing or depending on any `src/core/` internals. All communication passes over standard `Worker.postMessage`.

### Host to Worker Messages

| Message `type` | Fields | Description |
| :--- | :--- | :--- |
| `init` | `snapshot` (`ArrayBuffer`, transferable), either `diskManifest` + `diskBaseUrl` OR `disk` (`ArrayBuffer`, transferable), optional `pageChannel` (`SharedArrayBuffer` for TOSNAP v2), `deterministic`, `autoStart`, `maxDiskCacheBytes`, `diskReadAhead`, `workerSlowdown` | Parses and SHA-256-verifies snapshot, configures chunked or local disk backend (and optional cold-page channel), restores state, sends initial frame, and starts execution unless `autoStart: false`. |
| `pause` | *(none)* | Halts Worker execution slices cleanly. |
| `resume` | *(none)* | Resumes execution slices. |
| `reset` | *(none)* | Cancels in-flight disk fetches, restores CPU/RAM/devices from retained compressed snapshot, resets rate-limit windows, clears CoW disk overlay and bridge queues. |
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
| `stats` | `ips`, `fps` (guest flushes/s), `canvasFps`, `virtualTimeRatio`, `workerCpuPct`, `activeMsInWindow`, `haltedMsInWindow`, `bridgeDroppedMessages`, `speakerDroppedMessages`, `instructionsExecuted`, `guestFrameFlushes`, `irq0Count`, `irq1Count`, `irq12Count`, `diskStats`, etc. | Emitted every 500 ms. |
| `speaker` | `enabled` (`boolean`), `hz` (`number`) | PC speaker tone state change, rate-limited to 64 msg/s (host decides whether to synthesize audio; silent by default). |
| `bridge` | `message` (`string`) | Complete newline-delimited untrusted UTF-8 message written by guest via `OutU8(0xE9, ch)` (4,096 B max line, rate-limited to 64 msg/s). |
| `page` | `index` (`number`), `hash` (`string`) | Emitted only when using TOSNAP v2 with `pageChannel` to request a missing SHA-256-pinned 128 KiB cold RAM group. |
| `bridgeQueued` | `accepted`, `dropped`, `queued` | Result of `pushBridgeData`. |
| `paused` / `resumed` / `resetDone` / `disposed` | *(none)* | Lifecycle acknowledgements. |
| `error` | `message`, `diagnostic` | Structured halt diagnostic on unsupported instruction, unmapped I/O, or chunk/snapshot/page integrity failure. |
