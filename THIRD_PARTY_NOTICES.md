# Third-Party Provenance and Notices

This repository contains **only original clean-room JavaScript source code, tests, tooling, and documentation** covered by the MIT License in [LICENSE](./LICENSE).

It ships **zero third-party runtime dependencies**, **zero npm packages**, **zero WebAssembly binaries**, and **zero guest operating system images, disk images, snapshots, RAM dumps, or guest source files**.

## Scope of the MIT License

The MIT License in `LICENSE` applies strictly to the original files authored in this repository. It does not apply to:

1. **TempleOS** (created by Terry A. Davis, released into the public domain). Users supply and verify their own TempleOS V5.03 installation ISO locally using the tooling in `tools/`. All names, trademarks, or independently licensed materials associated with TempleOS or third parties remain outside this repository's MIT grant.
2. **External development tools** installed separately by the user (Node.js, QEMU, Chromium/Chrome, ffmpeg) when capturing or benchmarking local snapshots.

## Clean-Room Implementation Provenance

No emulator source code was copied, translated, adapted, or inspected from QEMU, Bochs, v86, HEMU, or any other emulator project.

The implementation was authored solely from public architecture manuals, hardware datasheets, and black-box behavioral comparison against an isolated local QEMU reference machine:

- **Intel 64 and IA-32 Architectures Software Developer's Manuals** (Volumes 1, 2A-2D, 3A-3C): x86-64 instruction encoding, ModR/M/SIB/REX rules, flag semantics, 4-level paging, IDT/IRETQ interrupt delivery, MSRs, and x87 FPU instructions.
- **AMD64 Architecture Programmer's Manual** (Volumes 1-3): Long-mode execution and 64-bit addressing conventions.
- **INCITS 317-1998 (ATA/ATAPI-4 Specification)**: Legacy ATA PIO registers, LBA28/LBA48 commands, IDENTIFY block layout, and status/error bit definitions.
- **PC Hardware Datasheets & OSDev Reference Documentation**: Intel 8259A PIC, Intel 8254 PIT, MC146818 CMOS RTC, Intel 8042 PS/2 keyboard/mouse controller (Scancode Set 1 and IntelliMouse 4-byte wheel packets), IBM VGA Mode 12h (640x480 16-color planar graphics), and IA-PC HPET specification.
- **QEMU User & QMP Protocol Documentation**: Used exclusively to drive a network-isolated black-box reference VM (`-nic none -smp 1`) for snapshot capture and differential verification.
- **TempleOS V5.03 Public-Domain Guest Behavior**: Observed as a running guest inside the isolated VM (for example, timer frequency, VGA planar usage, and startup workloads such as `Talons.HC.Z`).
