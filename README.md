# longmode

A clean-room, pure-JavaScript x86-64 long-mode emulator designed to run an authentic, unmodified installation of **TempleOS V5.03** inside a browser Web Worker from a user-supplied post-boot snapshot.

## Design Constraints

- **Pure JavaScript ES modules** (`src/core/`, `src/worker/`).
- **Zero WebAssembly**, zero `eval()`, zero `new Function()`, zero dynamic code generation or JIT compilation.
- **Zero third-party runtime dependencies** and zero external runtime services.
- **Strict Content Security Policy compatible** (`script-src 'self'; worker-src 'self'`, no `unsafe-eval`, no `wasm-unsafe-eval`, no inline scripts).
- **Clean-room implementation**: authored from Intel/AMD manuals and hardware datasheets; no code copied or adapted from QEMU, Bochs, v86, or other emulators.
- **No faked guest behavior**: unsupported instructions or I/O ports halt loudly with structured register, RIP, opcode-byte, and trace diagnostics.

This repository is **source-only**. It does not include any TempleOS ISO, disk image, snapshot, RAM dump, or guest binary.

## Quick Start (No Guest Assets Required)

Requires **Node.js 20+**. All 68 asset-free unit, block-chain collision, SMC invalidation, loop-batching parity, lifecycle race, differential fuzz, x87, VGA register/flush, device, TOSNAP v1/v2 streaming snapshot, pager, bridge-hardening, benchmark-stats, QEMU quiescence, and chunked-disk tests run offline with zero guest images:

```bash
npm test
```

Run the standalone asset-free x86-64 long-mode example (assembles a synthetic 64-bit guest in memory with 4-level paging, VGA Mode 12h planar drawing, PS/2 scancode input, two-way `0xE9` bridge challenge-response, and both TOSNAP v1 and v2 demand-paged RAM restoration):

```bash
npm run example
```

## Running TempleOS V5.03 From a User-Supplied Image

To run the real guest operating system locally, you supply an authentic TempleOS V5.03 ISO and build a reproducible snapshot with an isolated local QEMU instance (requires `qemu-system-x86_64` and `qemu-img`):

### 1. Place and verify an authentic ISO

Save `TempleOS.ISO` (V5.03, 2017-12-15 release, 17,350,656 bytes) at `images/TempleOS.ISO`, then verify its checksums without mounting it:

```bash
npm run verify:iso
```

### 2. Install onto a compact raw disk in isolated QEMU

Boots the ISO in a network-isolated TCG VM (`-nic none -smp 1 -m 512`) and creates a 128 MiB raw IDE disk at `disks/templeos.raw`. Running this command again replaces that file. Back up any disk you want to keep first.

```bash
npm run qemu:install
```

### 3. Capture a post-boot snapshot and pack demand-loaded disk chunks

Capture the default **256 MiB** snapshot (`snapshots/templeos-v503-256m.tosnap.gz`, ~9.8 MiB gzip, ~133 MiB free guest RAM) and split the immutable base disk into SHA-256-verified 128 KiB gzip chunks (`snapshots/disk-chunks/`):

```bash
npm run qemu:capture:512m   # creates disks/templeos-base.raw + 512 MiB reference snapshot raw files
npm run pack:snapshot:512m  # packs snapshots/templeos-v503.tosnap.gz (512 MiB reference)
npm run qemu:capture:256m   # captures fresh 256 MiB guest read-only (snapshot=on)
npm run pack:snapshot:256m  # packs snapshots/templeos-v503-256m.tosnap.gz (default browser profile)
npm run pack:chunks         # packs 128 KiB SHA-256-verified chunks in snapshots/disk-chunks/
```

### 4. Verify headlessly or launch the strict-CSP browser demo

Commands below require the local guest snapshot and disk built in Step 3:

```bash
# Headless execution + PNG capture
npm run run:headless

# Automated 2x clean-restore interactive proof (Dir;, disk read/write CoW, mouse, 0xE9 bridge, reset)
npm run verify:guest

# Local strict-CSP browser demo on http://127.0.0.1:4186/
npm run serve

# Strict-CSP Chrome benchmark (add -- --desktop-only --no-clips to skip mobile emulation / ffmpeg clips)
npm run bench:browser
```

Browser URL query parameters for testing:
- `?ram=256` (default), `?ram=128`, or `?ram=512` (selects local snapshot profile if captured).
- `?disk=chunked` (default, demand-loaded 128 KiB verified chunks) or `?disk=full` (preloads full gzipped disk).
- Offline local use: `window.__longmodeDemo.loadLocalBuffers(snapshotArrayBuffer, diskArrayBuffer)` boots directly from local `ArrayBuffer`s without fetching server disk chunks (works with both TempleOS snapshots and synthetic snapshots from `examples/synthetic-guest.mjs`).

### Deployment Notes and Known Limits

- **Portable mode (no COOP/COEP required):** The standalone browser demo serves full TOSNAP v1 snapshots (~9.8 MiB gzip for 256 MiB RAM, ~50 s cold on 1.6 Mbps Slow 4G) without requiring cross-origin isolation headers.
- **Optional demand-paged RAM (TOSNAP v2):** Embedding hosts that can serve `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` can supply a `SharedArrayBuffer` `pageChannel` via `src/core/snapshot-pages.js` to split snapshots into a smaller boot working set plus SHA-256-verified 128 KiB cold RAM groups. Older v1-only readers reject TOSNAP v2 snapshots cleanly.
- **CPU, memory, games, and browser coverage:** Active unsuspended idle uses ~53.5-55.3% of one worker core (~63.8-79.9% renderer) at full 1.00x real-time 30 Hz shell refresh (~0.1% paused); unmodified 3D games run at ~1.04-1.48 guest flush FPS (~1.09-2.26 sustained distinct FPS over 10 s windows, ~50-51 MIPS) due to single-core software rasterization; Safari/WebKit, Firefox, and physical mobile handsets remain untested. See [BENCHMARKS.md](./BENCHMARKS.md) and [COMPATIBILITY.md](./COMPATIBILITY.md) for measured data.

## Documentation

- [ARCHITECTURE.md](./ARCHITECTURE.md): Engine architecture, data-only basic-block cache, guarded loop batchers, SMC invalidation, TOSNAP v1/v2 paging, demand-loaded chunked ATA disk, and Web Worker API.
- [COMPATIBILITY.md](./COMPATIBILITY.md): Supported, partial, missing, and untested capability matrix across CPU, x87, devices, guest programs, and browsers.
- [BENCHMARKS.md](./BENCHMARKS.md): Reproducible benchmark methodology, measured shell and unmodified 3D game results, Slow 4G transfer data, active idle CPU, and memory lifecycle measurements.
- [CONTRIBUTING.md](./CONTRIBUTING.md): Clean-room engineering standards and verification requirements.
- [SECURITY.md](./SECURITY.md): CSP policy, untrusted `0xE9` bridge and Worker traffic bounds, CoW disk isolation, and SHA-256 asset verification.
- [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md): Provenance and license scope boundaries.
