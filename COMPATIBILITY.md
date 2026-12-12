# Compatibility Matrix

This document distinguishes what is **Supported**, **Partial**, **Deliberately Unsupported**, and **Untested / Not Measured**. Every claim reflects observed execution against authentic unmodified TempleOS V5.03 plus automated unit, SMC, and QEMU differential tests.

## CPU and Execution Modes

| Subsystem | Status | Notes |
| :--- | :--- | :--- |
| 64-bit Long Mode (Ring 0) | **Supported** | Full execution from post-boot long-mode snapshot; 16 GPRs, legacy prefixes, REX, operand/address-size overrides, FS/GS overrides, ModR/M, SIB, RIP-relative addressing. |
| Integer ALU, shifts, rotates, bit ops, mul/div | **Supported** | 8/16/32/64-bit arithmetic, logic, shifts/rotates (including count=0 and count=32 edge semantics), `BT/BTS/BTR/BTC`, `BSF/BSR`, `MUL/IMUL/DIV/IDIV` (including 128-bit `RDX:RAX`). |
| String instructions (`REP`/`REPE`/`REPNE`) | **Supported** | `MOVS`, `STOS`, `LODS`, `SCAS`, `CMPS`, `INS`, `OUTS` (8/16/32/64-bit) with `DF` direction and fast bulk RAM paths. |
| Control flow and stack | **Supported** | `JMP`, `Jcc`, `CALL`, `RET`, `ENTER`, `LEAVE`, `PUSH`, `POP`, `CMOVcc`, `SETcc`, `LOOP/LOOPE/LOOPNE`, `JRCXZ`. |
| System & privileged instructions | **Supported** | `CLI`, `STI` (with 1-instruction interrupt shadow), `CLD`, `STD`, `HLT`, `PAUSE`, `PUSHFQ`, `POPFQ`, `CPUID`, `RDTSC`, `RDMSR`/`WRMSR` (including `IA32_FS_BASE`, `IA32_GS_BASE`, `IA32_EFER`), `CR0/CR2/CR3/CR4`, `LGDT/LIDT/SGDT/SIDT`, `INVLPG`, `INT n`, `IRETQ`, `IN/OUT`, `LOCK` atomics (`CMPXCHG`, `XADD`, `XCHG`, `BTC/BTS/BTR`). |
| Self-modifying code (SMC) & HolyC JIT | **Supported** | Runtime-compiled HolyC code executes directly; physical 4 KiB page epochs + `mapEpoch` invalidate cached decoded blocks across in-place writes, virtual aliases, cross-page instructions, and `CR3`/`INVLPG` remaps. |
| 4-level IA-32e Paging | **Supported** | 4 KiB, 2 MiB, and 1 GiB pages, non-identity aliases (verified against `0x100_00000000` uncached alias), `#PF` exception delivery with `CR2` and error code. |
| x87 Floating Point Unit | **Partial** | Implements x87 stack, `TOP`, control/status/tag words, loads/stores (`f32`/`f64`/`f80` conversion, `i16`/`i32`/`i64`), arithmetic, `FSQRT`, `FSIN`, `FCOS`, `FSINCOS`, `FPTAN`, `FPATAN`, `F2XM1`, `FYL2X`, `FSCALE`, `FPREM`, `FRNDINT`, `FCOM/FCOMI/FUCOMI`, `FCMOVcc`. **Known limitation:** internal registers use IEEE-754 `Float64` (53-bit significand) rather than 80-bit extended precision (64-bit significand), and masked/unmasked x87 numeric exceptions are simplified. No TempleOS divergence has been observed in tested workloads, but precision-sensitive 80-bit algorithms would differ in low bits. |
| Real mode, 16-bit protected mode, BIOS, bootloader | **Deliberately Unsupported** | Skipped by design via post-boot snapshot resumption. |
| Multi-core SMP (`-smp > 1`) | **Deliberately Unsupported** | Single-vCPU (`-smp 1`) architecture only. |
| SSE / AVX / AVX-512 / Ring 3 user-mode / SYSCALL | **Deliberately Unsupported** | TempleOS V5.03 runs strictly in Ring 0 and uses x87 rather than SSE/AVX; unimplemented opcodes halt loudly with diagnostics. |

## Virtual Hardware

| Device | Status | Notes |
| :--- | :--- | :--- |
| VGA Mode 12h (640x480, 16-color planar) | **Supported** | Four 64 KiB planes at `0xA0000-0xAFFFF`, Sequencer, Graphics Controller (write modes 0-3, read modes 0-1, latches, set/reset, bit mask, ALU ops), CRTC, Attribute Controller, 6-bit DAC, incremental dirty-row RGBA conversion. VGA text modes and SVGA/VBE modes are not implemented. |
| Dual 8259A PIC | **Supported** | Master/slave IRQ0-IRQ15, edge/level handling, IMR/IRR/ISR, EOI, verified 1000 Hz `IRQ0`. |
| Local APIC / IOAPIC / HPET | **Partial** | MMIO register interfaces implemented for snapshot compatibility and guest probing (`0xFEE00000`, `0xFEC00000`, `0xFED00000`); timer interrupts in the captured TempleOS V5.03 guest run via legacy 8254 PIT + 8259A PIC. |
| 8254 PIT + PC Speaker | **Supported** | Channel 0 (~1000 Hz `IRQ0`) and Channel 2 speaker gate/frequency exposed via `{ enabled, hz }` callback (silent on host by default). |
| MC146818 CMOS RTC | **Supported** | Host wall-clock synced in interactive mode; fixed deterministic clock in tests. |
| 8042 PS/2 Keyboard & Mouse | **Supported** | Scancode Set 1 (`IRQ1`), extended `0xE0` keys, focus-loss key release, IntelliMouse 4-byte wheel/movement packets (`IRQ12`). |
| Legacy ATA PIO IDE + CoW / Chunked Disk | **Supported** | Primary/secondary legacy ports, `IDENTIFY`, `READ/WRITE SECTORS` (LBA28/LBA48), `FLUSH CACHE`, immutable base disk + disposable in-memory CoW overlay, optional 128 KiB SHA-256-verified chunked demand loading with async `SR_BSY -> SR_DRQ` handoff. DMA/AHCI/ATAPI CD-ROM runtime playback are not implemented. |
| Custom `0xE9` Host-Guest Bridge | **Supported** | Bounded UTF-8 text/byte channel (4,096 B max guest line, 8,192 B max host queue, returns `0x00` when empty). |
| Networking, Audio DSP, USB, PCI passthrough | **Deliberately Unsupported** | None exposed; guest is completely isolated. |

## Tested Unmodified TempleOS V5.03 Guest Workloads

All programs below were tested unmodified from the installed TempleOS V5.03 filesystem on the default **256 MiB** snapshot (`~132.8 MiB` free guest RAM) and preserved **512 MiB** reference snapshot:

| Workload | Result | Notes |
| :--- | :--- | :--- |
| Interactive Desktop, Shell, `Dir;`, Editor | **Working** | Verified across Node headless runs, 2x clean restores, and strict-CSP Chrome (loopback, emulated Android 4x, and Slow 4G). |
| HolyC Runtime Compiler & `0xE9` Bridge | **Working** | Compiled and executed dynamic HolyC routines reading fresh random host challenges via `InU8(0xE9)` and returning computed results via `OutU8(0xE9, ...)`. |
| Filesystem Write, Read-Back & CoW Reset | **Working** | Guest writes to `C:/Tmp/...` succeed, read back accurately, and vanish completely after `reset()`. |
| `Titanium.HC.Z` (3D action game) | **Working (slow FPS)** | Boots cleanly to interactive 3D gameplay; ~1.97 guest FPS / 3.37 distinct presented FPS on desktop Chrome (~49.4 MIPS). |
| `Varoom.HC.Z` (3D racing game) | **Working (slow FPS)** | Boots cleanly to interactive 3D driving; ~0.99 guest FPS / 1.30 distinct presented FPS on desktop Chrome (~45.9 MIPS). |
| `CastleFrankenstein.HC.Z` (3D maze) | **Working (headless verified)** | Renders 3D corridors + minimap cleanly with zero errors; 49.4 MIPS / 2.47 guest FPS in headless Node. |
| `FlatTops.HC.Z` (3D naval game) | **Working (headless verified)** | Renders 3D ocean/ships cleanly with zero errors; 32.4 MIPS / 1.62 guest FPS in headless Node. |
| `BlackDiamond.HC.Z` (3D skiing) | **Working (headless verified)** | Renders 3D slopes/trees cleanly with zero errors; 56.4 MIPS / 5.64 guest FPS in headless Node. |
| `X-Caliber/Run.HC.Z` & `AfterEgypt` | **Working (headless verified)** | Renders cleanly with zero errors (64-66 MIPS headless). |
| `Talons.HC.Z` (3D flight game) | **Working, very slow startup (~5B instr)** | **Not a stall or emulator bug.** Detailed instruction tracing confirmed monotonic progress through `InitMap()`: `InitElevations` (~715M instr over 8,192 hills on a 1024x1024 grid) + `CalcNormals` (~150M instr, then displays `"Initializing..."`) + 8 descending passes of `MPDoPanels` (`threshold = 8..1`, scanning 1024x1024 cells with nested `TestSameSlope`, ~4.2B instr total). Requires ~5.0-5.2 billion genuine guest instructions on 1 vCPU (~2 minutes at ~40-60 MIPS) and ~34 MiB of free guest RAM (fails with guest `OutMem` on a 128 MiB snapshot; succeeds on 256 MiB and 512 MiB snapshots). |

## Browser and Platform Matrix

| Environment | Status | Notes |
| :--- | :--- | :--- |
| Node.js 20+ (tested on Node v26.15.0, Apple Silicon macOS) | **Verified** | 36/36 asset-free unit/SMC/fuzz/disk tests pass; headless guest verification & QEMU differential oracle pass. |
| Desktop Google Chrome (strict CSP, Apple Silicon macOS) | **Verified** | Full interactive benchmark passed on loopback and controlled Slow 4G with zero CSP/console/worker errors. |
| Chrome Emulated Android (448x997, DPR 3, 4x CPU + 25% Worker duty-cycle) | **Measured (Emulated only)** | Synthetic DevTools emulation + Worker duty-cycle throttle. **Not a physical phone measurement.** |
| Safari / WebKit | **Not measured** | `safaridriver` remote automation is disabled on the development host; untested. |
| Firefox | **Not measured** | Not installed on the development host; untested. |
| Physical Android / iOS Handsets | **Not measured** | Real mobile browser performance, thermal throttling, and memory pressure remain unmeasured. |
