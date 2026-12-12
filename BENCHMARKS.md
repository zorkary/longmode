# Benchmarks and Measurement Methodology

All guest results below were measured on an Apple Silicon macOS host running Node.js v26.15.0 and headless Google Chrome (`159.0.8154.59`) against an authentic, unmodified TempleOS V5.03 installation under a strict same-origin Content Security Policy with zero competing GPU/Playwright workloads.

## Important Measurement Disclaimers

- **Emulated mobile is NOT a real phone.** Chrome DevTools mobile emulation and synthetic Worker duty-cycle throttling do not represent real handset hardware. Physical Android and iOS handsets are **not measured**.
- **Display latency proxies.** End-to-end input latency is measured from browser input dispatch until the expected green prompt glyph or 3D scene delta appears in `ctx.putImageData` (`canvasCommitMs`) and the following `requestAnimationFrame` (`rafPresentedMs`). Physical display scanout latency is **not measured**.
- **Real guest FPS vs canvas FPS.** `Guest FPS` counts complete 4-plane VGA flushes performed by TempleOS (`vga.guestFrameFlushes`). `Distinct FPS` counts visually distinct presented RGBA frames verified by pixel hash excluding the top clock bar. Repeated frames, title screens, and canvas polling never inflate these numbers.
- **Active idle CPU vs suspension.** Active idle CPU is always reported separately from manual `Pause` or host inactivity sleep.
- **Other browsers.** Safari/WebKit and Firefox are **not measured**.

## Reproducing Locally

1. **Asset-free unit & regression suite (46 tests):**
   ```bash
   npm test
   ```
2. **Asset-free synthetic 64-bit long-mode example (VGA + PS/2 + `0xE9` bridge + TOSNAP v1/v2):**
   ```bash
   npm run example
   ```
3. **Guest headless verification** (requires user-supplied local snapshot & disk built per [README.md](./README.md)):
   ```bash
   npm run verify:guest
   ```
4. **Strict-CSP Chrome benchmark** (requires the local snapshot and chunked disk, Node.js 22.4+ with built-in `WebSocket`, and Chrome/Chromium; set `CHROME_BIN` if needed):
   ```bash
   npm run bench:browser -- --desktop-only --no-clips
   ```

## Engine Footprint (JavaScript Only)

Concatenated file bytes in path order with Node.js gzip level 9 and Brotli quality 11:

| Component | Raw Bytes | Gzip Bytes | Brotli Bytes |
| :--- | ---: | ---: | ---: |
| Core + Worker JS (`src/core/**`, `src/worker/**`, 23 files) | 477,840 B (466.6 KiB) | 96,657 B (94.4 KiB) | 78,986 B (77.1 KiB) |
| Minimal Browser Demo UI (`browser/index.html`, `main.js`, `styles.css`) | 16,585 B (16.2 KiB) | 4,854 B (4.7 KiB) | 4,176 B (4.1 KiB) |

## Guest Asset Sizes (User-Supplied Local Captures)

| Asset Profile | Free Guest RAM After Boot | Gzip Bytes | Notes |
| :--- | ---: | ---: | :--- |
| 128 MiB snapshot | 15.3 MiB | 9,992,906 B (9.53 MiB) | Rejected as default: fails `OutMem` on 16 MiB alloc and `Talons.HC.Z` (~34 MiB). |
| **256 MiB snapshot v1 (portable default)** | **132.8 MiB** | **9,809,233 B (9.35 MiB)** | No COOP/COEP required; passes 64 MiB alloc, file ops, reset, and all tested games including `Talons`. |
| **256 MiB snapshot v2 (optional paged)** | **132.8 MiB** | **1,106,450 B (1.06 MiB) boot** + 521 cold groups (8,759,027 B total) | Requires COOP/COEP (`SharedArrayBuffer`) in browsers; reconstructs all 256 MiB byte-for-byte on demand. |
| 512 MiB snapshot (reference) | ~389 MiB | 10,290,193 B (9.81 MiB) | Full reference profile. |
| **Chunked disk (128 KiB verified chunks)** | n/a | **84,091 B manifest** + 487 nonzero chunks (41.16 MiB total; 537 zero chunks omitted) | 0 chunks fetched at prompt or `Dir;`; ~7-8 chunks fetched for `Dir("D:/Demo/Games");` + game start. |

## Current Release (`0.2.1`) Shell Performance: Commit 1 Baseline vs Commit 2

Measured in headless desktop Chrome (1280x900, DPR 1, live GPU/WebGL 2 host page resting while covered, strict CSP, zero competing GPU jobs):

| Metric | Commit 1 (`v1`, no batchers) | Commit 2 Portable (`v1`, no COOP/COEP) | Commit 2 Paged (`v2`, COOP/COEP) |
| :--- | ---: | ---: | ---: |
| Cold boot bytes served (HTTP / CDP incl. worker) | 10,000,638 B / 10,011,505 B | 9,907,498 B / 9,920,810 B | **1,242,480 B / 1,259,582 B** (`-87.6%`) |
| Loopback cold start (first pixels / usable glyph) | 157 ms / 960 ms | 152 ms / 449 ms | **70 ms / 340 ms** |
| Slow 4G (1.6 Mbps, 150 ms RTT) cold usable | 51,676 ms | 50,745 ms | **7,672 ms** (6.7x faster) |
| Slow 4G warm reopen / cached reload usable | 51,343 ms / 51,701 ms (`no-store`) | 49,758 ms / 50,095 ms *(9.77 MB evicted in incognito)* | **1,344 ms / 1,737 ms** (`0 B` served, `304`) |
| Typing latency (22 calibrated glyphs, canvas commit p50 / p95) | 334 ms / 716 ms | **130 ms / 143 ms** | **131 ms / 181 ms** |
| `Dir;` Enter -> red listing on canvas | 542 ms | 167 ms | **151 ms** |
| Shell idle: MIPS / Guest FPS / virtual time ratio | 58.7 MIPS / 13.5 FPS / 0.40x | **123.6 MIPS / 29.9 FPS / 1.00x** | **123.3 MIPS / 29.9 FPS / 1.00x** |
| **Active unsuspended idle CPU: worker / renderer** | 99.7% / 103.1% | **55.7% / 66.2%** | **56.0% / 64.9%** |
| **Paused CPU (explicit `pause` message)** | 0.0% | **0.1%** | **0.1%** |
| Settled renderer RSS (single session) | 652.8 MB | 671.1 MB | **502.0 MB** (`-150.8 MB`) |

### Honest Limits of Shell Mode

- **Active idle CPU:** At full 1.00x real-time 30 Hz shell refresh, TempleOS continuously redraws 4,800 text cells (`GrUpdateTextBG`/`GrUpdateTextFG`) and compares screen buffers. Guarded loop batchers dropped active worker CPU from 99.7% (falling 2.5x behind real time at 0.40x) to **55.7-56.0%** at full 1.00x real time, and pausing drops CPU to **0.1%**, but unsuspended active idle still consumes roughly half of one CPU core.
- **Typing latency floor:** Stepping stock TempleOS millisecond-by-millisecond shows that its 30 Hz `WinMgrTask` takes `102-134 ms` of guest virtual time (`~118 ms` median) from `IRQ1` to VGA glyph commit. At faithful 1.00x real-time pacing, desktop median sits just above that guest floor (`130-131 ms`).
- **Portable (no COOP/COEP) startup cost:** Without cross-origin isolation headers (`COOP`/`COEP`), browsers cannot use `SharedArrayBuffer` for TOSNAP v2 cold RAM paging and must download the full ~9.8 MiB v1 snapshot (`~50.7 s` cold on 1.6 Mbps Slow 4G). In disposable incognito Chrome contexts, a single `9.77 MiB` object also exceeds Chromium's per-entry in-memory HTTP cache cap and is re-fetched on reopen, whereas the `1.11 MiB` v2 boot snapshot remains cached (`0 B` on warm reopen).
- **Retained renderer RSS across rapid cycles:** Over 12 consecutive mixed fault/open/close/reset cycles (17 Web Workers created and terminated, 0 workers alive, 0 leaked timers/listeners), V8 JS heap stayed flat (`0.9 MB` base -> `4.4 MB` peak -> `2.6 MB` post-GC), while macOS Chrome renderer RSS plateaued at `~608-622 MB` across Cycles 9-12 and settled at `591 MB` post-GC (`+296 MB` above base) due to Chromium/PartitionAlloc pool retention after freeing 256 MiB worker `ArrayBuffer`s.

## Unmodified 3D Games (Measured Separately From Shell)

Measured in strict-CSP desktop Chrome (`1280x900`, DPR 1, live GPU, 256 MiB snapshot + chunked disk, `0` CSP/console/worker errors) on unmodified `Titanium.HC.Z` and `Varoom.HC.Z`, paired with deterministic Node steered-vs-unsteered pixel divergence proofs (`90M` instructions each):

| Metric | `Titanium.HC.Z` (Unmodified) | `Varoom.HC.Z` (Unmodified) |
| :--- | ---: | ---: |
| Startup to controllable gameplay | 8,110.3 ms | 7,107.9 ms |
| Input-to-motion latency (5 probes, canvas commit p50 / p95) | 437.2 ms / 459.6 ms | 791.9 ms / 831.6 ms |
| Input-to-motion rAF proxy (p50 / p95) | 437.4 ms / 459.7 ms | 799.1 ms / 832.2 ms |
| Sustained gameplay (10 s): Guest MIPS | **53.16 MIPS** | **50.86 MIPS** |
| Sustained gameplay: **Guest FPS** (`guestFrameFlushes`) | **1.77 FPS** | **1.09 FPS** |
| Sustained gameplay: **Distinct Scene FPS** (`bodyHash`) | **2.93 FPS** (29 frames) | **1.61 FPS** (16 frames) |
| Frame-time p50 / p95 / max | 532.2 / 598.7 / 635.4 ms | 906.7 / 952.1 / 952.1 ms |
| Long stalls (>250 ms / >500 ms / >1000 ms) | 17 / 17 / 0 | 10 / 10 / 0 |
| Virtual time / wall time ratio | 0.106x | 0.102x |
| Worker CPU utilization | 99.7% | 99.7% |
| Steering `IRQ1` delivered during test | 172 | 190 |
| Steered vs unsteered body pixel divergence (Node deterministic) | **2,406 px** (verified) | **17,400 px** (verified) |
| Chrome largest child RSS | 649.6 MB | 716.9 MB |

### Limiting Bottleneck for 3D Games

Unmodified TempleOS 3D games render purely in software on a single CPU core via per-pixel Z-buffered routines (`GrPlot0`/`GrPlot3`), x87 transforms, and full 640x480 4-plane VGA updates, consuming ~25-45 million non-diff guest instructions per rendered frame. Because the shell's loop batchers target equal-memory diff scans rather than 3D rasterization (and no game-specific hacks are used), `Titanium` runs at `~1.77` guest FPS (`~2.93` distinct FPS) and `Varoom` at `~1.09` guest FPS (`~1.61` distinct FPS) at ~51-53 MIPS in a zero-Wasm, zero-JIT pure-JS interpreter.
