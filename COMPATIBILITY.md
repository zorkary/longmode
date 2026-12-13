# Compatibility Matrix

This document distinguishes what is **Supported**, **Partial**, **Deliberately Unsupported**, and **Untested / Not Measured**. Every claim reflects observed execution against authentic unmodified TempleOS V5.03 plus automated unit, SMC, loop-batching, pager, bridge, and QEMU differential checks.

## CPU and Execution Modes

| Subsystem | Status | Notes |
| :--- | :--- | :--- |
| 64-bit Long Mode (Ring 0) | **Supported** | Full execution from post-boot long-mode snapshot; 16 GPRs, legacy prefixes, REX, operand/address-size overrides, FS/GS overrides, ModR/M, SIB, RIP-relative addressing. |
| Integer ALU, shifts, rotates, bit ops, mul/div | **Supported** | 8/16/32/64-bit arithmetic, logic, shifts/rotates (including count=0 and count=32 edge semantics), `BT/BTS/BTR/BTC`, `BSF/BSR`, `MUL/IMUL/DIV/IDIV` (including 128-bit `RDX:RAX`). |
| String instructions (`REP`/`REPE`/`REPNE`) | **Supported** | `MOVS`, `STOS`, `LODS`, `SCAS`, `CMPS`, `INS`, `OUTS` (8/16/32/64-bit) with `DF` direction and fast bulk RAM paths. |
| Guarded data-only loop batching | **Supported** | `_scanEqualBytes`, `_skipEqualQwords`, and `_skipEqualQwordsMem` accelerate counted forward RAM equality scans over validated block chains with decode-time `bBatchKind` candidate pre-filtering plus strict page, alignment, TLB, register-disjointness, slot-version, and SMC checks. |
| Control flow and stack | **Supported** | `JMP`, `Jcc`, `CALL`, `RET`, `ENTER`, `LEAVE`, `PUSH`, `POP`, `CMOVcc`, `SETcc`, `LOOP/LOOPE/LOOPNE`, `JRCXZ`; direct block chaining validates source slot versions across direct-mapped collisions and cache pool wraps while preserving real self-loops. |
| System & privileged instructions | **Supported** | `CLI`, `STI` (with 1-instruction interrupt shadow), `CLD`, `STD`, `HLT`, `PAUSE`, `PUSHFQ`, `POPFQ`, `CPUID`, `RDTSC`, `RDMSR`/`WRMSR` (including `IA32_FS_BASE`, `IA32_GS_BASE`, `IA32_EFER`), `CR0/CR2/CR3/CR4`, `LGDT/LIDT/SGDT/SIDT`, `INVLPG`, `INT n`, `IRETQ`, `IN/OUT`, `LOCK` atomics (`CMPXCHG`, `XADD`, `XCHG`, `BTC/BTS/BTR`). |
| Self-modifying code (SMC) & HolyC JIT | **Supported** | Runtime-compiled HolyC code executes directly; physical 4 KiB page epochs + `mapEpoch` invalidate cached decoded blocks across in-place writes, virtual aliases, cross-page instructions, and `CR3`/`INVLPG` remaps. |
| 4-level IA-32e Paging | **Supported** | 4 KiB, 2 MiB, and 1 GiB pages, non-identity aliases (verified against `0x100_00000000` uncached alias), `#PF` exception delivery with `CR2` and error code. |
| TOSNAP v1 & v2 Snapshot Formats | **Supported** | v1 full sparse snapshots work without special headers; v2 demand-paged cold-group snapshots reject duplicate/overlapping mappings, are rejected loudly by v1-only readers, and require COOP/COEP for browser `SharedArrayBuffer` paging. |
| x87 Floating Point Unit | **Partial** | Implements x87 stack, `TOP`, control/status/tag words, loads/stores (`f32`/`f64`/`f80` conversion, `i16`/`i32`/`i64`), arithmetic, `FSQRT`, `FSIN`, `FCOS`, `FSINCOS`, `FPTAN`, `FPATAN`, `F2XM1`, `FYL2X`, `FSCALE`, `FPREM`, `FRNDINT`, `FCOM/FCOMI/FUCOMI`, `FCMOVcc`. **Known limitation:** internal registers use IEEE-754 `Float64` (53-bit significand) rather than 80-bit extended precision (64-bit significand), and masked/unmasked x87 numeric exceptions are simplified. No TempleOS divergence has been observed in tested workloads, but precision-sensitive 80-bit algorithms would differ in low bits. |
| Real mode, 16-bit protected mode, BIOS, bootloader | **Deliberately Unsupported** | Skipped by design via post-boot snapshot resumption. |
| Multi-core SMP (`-smp > 1`) | **Deliberately Unsupported** | Single-vCPU (`-smp 1`) architecture only. |
| SSE / AVX / AVX-512 / Ring 3 user-mode / SYSCALL | **Deliberately Unsupported** | TempleOS V5.03 runs strictly in Ring 0 and uses x87 rather than SSE/AVX; unimplemented opcodes halt loudly with diagnostics. |

## Virtual Hardware

| Device | Status | Notes |
| :--- | :--- | :--- |
| VGA Mode 12h (640x480, 16-color planar) | **Supported** | Four 64 KiB planes at `0xA0000-0xAFFFF`, Sequencer, Graphics Controller (write modes 0-3, read modes 0-1, latches, set/reset, bit mask, ALU ops), CRTC (start address + stride invalidation), Attribute Controller (plane enable + palette invalidation), 6-bit DAC, incremental dirty-row RGBA conversion with pixel-diff upload skipping. VGA text modes and SVGA/VBE modes are not implemented. |
| Dual 8259A PIC | **Supported** | Master/slave IRQ0-IRQ15, edge/level handling, IMR/IRR/ISR, EOI, verified 1000 Hz `IRQ0`. |
| Local APIC / IOAPIC / HPET | **Partial** | MMIO register interfaces implemented for snapshot compatibility and guest probing (`0xFEE00000`, `0xFEC00000`, `0xFED00000`); timer interrupts in the captured TempleOS V5.03 guest run via legacy 8254 PIT + 8259A PIC. |
| 8254 PIT + PC Speaker | **Supported** | Channel 0 (~1000 Hz `IRQ0`) and Channel 2 speaker gate/frequency exposed via `{ enabled, hz }` callback (rate-limited to 64 msg/s in Worker, silent on host by default). |
| MC146818 CMOS RTC | **Supported** | Host wall-clock synced in interactive mode; fixed deterministic clock in tests. |
| 8042 PS/2 Keyboard & Mouse | **Supported** | Scancode Set 1 (`IRQ1`), extended `0xE0` keys, focus-loss key release, IntelliMouse 4-byte wheel/movement packets (`IRQ12`). |
| Legacy ATA PIO IDE + CoW / Chunked Disk | **Supported** | Primary/secondary legacy ports, `IDENTIFY`, `READ/WRITE SECTORS` (LBA28/LBA48), `FLUSH CACHE`, immutable base disk + disposable in-memory CoW overlay, optional 128 KiB SHA-256-verified chunked demand loading with strict same-origin no-credentials fetch and async `SR_BSY -> SR_DRQ` handoff. DMA/AHCI/ATAPI CD-ROM runtime playback are not implemented. |
| Custom `0xE9` Host-Guest Bridge | **Supported** | Bounded UTF-8 text/byte channel (4,096 B max guest line, 8,192 B max host queue, 64 msg/s Worker rate limit, returns `0x00` when empty). |
| Networking, Audio DSP, USB, PCI passthrough | **Deliberately Unsupported** | None exposed; guest is completely isolated. |

## Tested Unmodified TempleOS V5.03 Guest Workloads

All programs below were tested unmodified from the installed TempleOS V5.03 filesystem on the default **256 MiB** snapshot (`~132.8 MiB` free guest RAM) and preserved **512 MiB** reference snapshot:

| Workload | Result | Notes |
| :--- | :--- | :--- |
| Interactive Desktop, Shell, `Dir;`, Editor | **Working** | Full `1.00x` real-time 30 Hz shell refresh (~122 MIPS, `122-123 ms` typing median / `162-181 ms` p95 on desktop Chrome); verified across Node headless runs, 2x clean restores, and strict-CSP Chrome (loopback and Slow 4G). |
| HolyC Runtime Compiler & `0xE9` Bridge | **Working** | Compiled and executed dynamic HolyC routines reading fresh random host challenges via `InU8(0xE9)` and returning computed results via `OutU8(0xE9, ...)`. |
| Filesystem Write, Read-Back & CoW Reset | **Working** | Guest writes to `C:/Tmp/...` succeed, read back accurately, and vanish completely after `reset()`. |
| `Titanium.HC.Z` (3D action game) | **Working (slow FPS)** | Boots cleanly to interactive 3D gameplay with verified steering effect (`2,406` diverged pixels vs unsteered); `1.48` guest flush FPS / `2.26` sustained distinct FPS over 10.2 s on desktop Chrome (`50.4 MIPS`, `510 ms` median input-to-next-image proxy). |
| `Varoom.HC.Z` (3D racing game) | **Working (slow FPS)** | Boots cleanly to interactive 3D driving with verified steering effect (`17,400` diverged pixels vs unsteered); `1.04` guest flush FPS / `1.09` sustained distinct FPS over 10.1 s on desktop Chrome (`50.6 MIPS`, `779 ms` median input-to-next-image proxy). |
| `CastleFrankenstein.HC.Z`, `FlatTops.HC.Z`, `BlackDiamond.HC.Z`, `X-Caliber`, `AfterEgypt` | **Working (headless verified)** | Earlier headless Node verification rendered cleanly with zero errors (~1.6-5.6 guest FPS headless). |
| `Talons.HC.Z` (3D flight game) | **Working, very slow startup (~5B instr)** | **Not a stall or emulator bug.** Monotonic progress through `InitMap()` (`InitElevations` + `CalcNormals` + 8 passes of `MPDoPanels`) requires ~5.0-5.2 billion genuine guest instructions on 1 vCPU and ~34 MiB free guest RAM (fails with guest `OutMem` on 128 MiB; succeeds on 256 MiB and 512 MiB). |

## Browser and Platform Matrix

| Environment | Status | Notes |
| :--- | :--- | :--- |
| Node.js 20+ (tested on Node v26.15.0, Apple Silicon macOS) | **Verified** | 68/68 asset-free public tests + synthetic example pass; headless guest verification, preset parity, and isolated QEMU black-box oracle pass. |
| Desktop Google Chrome (`159.x`, strict CSP, Apple Silicon macOS) | **Verified** | Interactive shell, unmodified `Titanium`/`Varoom`, loopback, Slow 4G, and multi-cycle fault/lifecycle checks passed with zero CSP/console/worker errors. |
| Chrome Emulated Mobile (`448x997`, DPR 3) | **Emulated only** | Synthetic DevTools emulation only. **Not a physical phone measurement.** |
| Safari / WebKit | **Not measured** | `safaridriver` remote automation is disabled on the test host; untested (including `SharedArrayBuffer` / COOP-COEP and `DecompressionStream`). |
| Firefox | **Not measured** | Not installed on the test host; untested. |
| Physical Android / iOS Handsets | **Not measured** | Real mobile performance, thermal throttling, touch UX, and memory pressure remain unmeasured. |
