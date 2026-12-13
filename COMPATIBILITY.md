# Compatibility

Longmode targets a **single-vCPU, ring-0 TempleOS V5.03 post-boot snapshot**.
This is an implementation guide, not a conformance report. The combined
private candidate has no new benchmark results or platform certification.

## Runtime requirements

| Path | Requirements and limits |
| :--- | :--- |
| Node | The package declares Node 20 or newer. The browser benchmark also needs built-in `WebSocket`. An engine minimum is not a tested-version matrix. |
| Browser default | Strict JavaScript in a dedicated module worker. The demo uses canvas, transferable buffers, Web Crypto and gzip decompression. No Wasm required. |
| Optional worker acceleration | Start the demo server with `LONGMODE_WASM=1` and request `?wasm=jit` or `?wasm=interp`. Browser support and policy must allow it. Check `ready.wasmMode`; a request is not confirmation. |
| TOSNAP v1 | Self-contained sparse RAM. Use `?paged=0` for the served v1 snapshot. The disk is separate. |
| TOSNAP v2 | Requires a synchronous reader for cold groups. The demo uses same-origin synchronous worker XHR, not shared memory. A custom shared-buffer reader needs cross-origin isolation in browsers. Use v1 if paging is unavailable. |

Earlier runs used Node and desktop Chrome. Chrome mobile emulation is not
a physical device test. Safari/WebKit, Firefox, Android and iOS performance
and compatibility remain unverified here. Touch controls alone do not
establish phone support.

## Emulation scope

| Area | Implemented scope and limits |
| :--- | :--- |
| CPU | Long-mode integer, branch, stack, string, bit and selected privileged operations, interrupts and port I/O. Not a complete x86-64 ISA or exception model. |
| Memory | Four-level paging with 4 KiB, 2 MiB and 1 GiB mappings, aliases and invalidation for guest-written code. |
| x87 | Stack, loads/stores, arithmetic, comparisons and selected transcendental operations. Internal Float64 has a 53-bit significand, not extended precision's 64 bits. Rounding and numeric exceptions can differ. |
| Display | Planar 640x480, 16-color VGA Mode 12h. No VGA text or SVGA/VBE modes. |
| Timing and input | Legacy PIC/PIT, RTC, PS/2 keyboard and mouse, speaker state callbacks. APIC, IOAPIC, HPET and PCI models are limited. Not cycle accurate. |
| Storage | ATA PIO with a full or chunked base disk. Writes are in memory and lost on reset. No DMA, AHCI or runtime CD-ROM playback. |
| Host integration | Bounded `0xE9` bridge. Treat guest messages as untrusted. No emulated network adapter, USB or PCI passthrough. |

BIOS boot, real mode, general protected-mode or ring-3 execution, SMP and
general SSE/AVX workloads are outside the target. See [Architecture](./ARCHITECTURE.md)
for execution paths and worker integration.

## Earlier guest observations

These describe prior experiments, not passes for the combined candidate:

- Desktop, shell, editor, HolyC compilation, bridge exchanges and file
  write/read/reset were exercised. A shell refresh rate is not a game rate.
- Varoom responded to steering. Titanium reached gameplay but froze; the
  guest hang also reproduced in QEMU. See [Benchmarks](./BENCHMARKS.md)
  for sustained rates including stalls.
- CastleFrankenstein, FlatTops, BlackDiamond, X-Caliber and AfterEgypt
  rendered in earlier headless runs. Rendering alone does not establish
  playability or completion.
- Talons map initialization took roughly five billion guest instructions.
  The 128 MiB capture ran out of guest memory; earlier 256 and 512 MiB
  captures completed initialization. Free memory depends on snapshot state.
