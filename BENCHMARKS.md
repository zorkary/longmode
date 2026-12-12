# Benchmarks and Measurement Methodology

All guest results below were measured on an Apple Silicon macOS host running Node.js v26.15.0 and headless Google Chrome (`159.0.8154.59`) against an authentic, unmodified TempleOS V5.03 installation under a strict same-origin Content Security Policy with zero competing GPU/Playwright workloads.

## Important Measurement Disclaimers

- **Emulated mobile is NOT a real phone.** Chrome DevTools mobile emulation and synthetic Worker duty-cycle throttling do not represent real handset hardware. Physical Android and iOS handsets are **not measured**.
- **Display latency proxies.** Shell typing latency is measured from browser key dispatch until the expected green prompt glyph appears in `ctx.putImageData` (`canvasCommitMs`) and the following `requestAnimationFrame` (`rafPresentedMs`). Game steering timing is explicitly labeled as an **input-to-next-image proxy** (time from keyDown to the next distinct canvas body image, not proven per-key motion); actual per-key game input effect is verified separately by deterministic steered-vs-unsteered pixel divergence. Physical display scanout latency is **not measured**.
- **Separate frame-rate metrics.** `Guest Flush FPS` counts complete 4-plane VGA flushes performed by TempleOS (`vga.guestFrameFlushes`). `Sustained Distinct FPS` divides total visually distinct presented RGBA images (verified by pixel hash excluding the top clock bar) by the **actual full wall interval** from window reset through stop (`tools/bench-stats.mjs`). `Inter-change Burst FPS` (first-to-last change span only) and `Canvas Refresh FPS` (actual `putImageData` uploads/sec) are always reported separately. Leading and trailing quiet intervals are included in `longStalls` and `boundaryStallsMs`.
- **Active idle CPU vs suspension.** Active idle CPU is always reported separately from manual `Pause` or host inactivity sleep.
- **Other browsers.** Safari/WebKit and Firefox are **not measured**.

## Reproducing Locally

1. **Asset-free unit & regression suite (59 tests across 17 files):**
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
| Core + Worker JS (`src/core/**`, `src/worker/**`, 23 files) | 488,560 B (477.1 KiB) | 98,808 B (96.5 KiB) | 80,776 B (78.9 KiB) |
| Minimal Browser Demo UI (`browser/index.html`, `main.js`, `styles.css`) | 16,585 B (16.2 KiB) | 4,854 B (4.7 KiB) | 4,176 B (4.1 KiB) |

## Guest Asset Sizes (User-Supplied Local Captures)

| Asset Profile | Free Guest RAM After Boot | Gzip Bytes | Notes |
| :--- | ---: | ---: | :--- |
| 128 MiB snapshot | 15.3 MiB | 9,992,906 B (9.53 MiB) | Rejected as default: fails `OutMem` on 16 MiB alloc and `Talons.HC.Z` (~34 MiB). |
| **256 MiB snapshot v1 (portable default)** | **132.8 MiB** | **9,809,233 B (9.35 MiB)** | No COOP/COEP required; passes 64 MiB alloc, file ops, reset, and all tested games including `Talons`. |
| **256 MiB snapshot v2 (optional paged)** | **132.8 MiB** | **1,106,450 B (1.06 MiB) boot** + 521 cold groups (8,759,027 B total) | Requires COOP/COEP (`SharedArrayBuffer`) in browsers; reconstructs all 256 MiB byte-for-byte on demand. |
| 512 MiB snapshot (reference) | ~389 MiB | 10,290,193 B (9.81 MiB) | Full reference profile. |
| **Chunked disk (128 KiB verified chunks)** | n/a | **84,091 B manifest** + 487 nonzero chunks (41.16 MiB total; 537 zero chunks omitted) | 0 chunks fetched at prompt or `Dir;`; ~7-8 chunks fetched for `Dir("D:/Demo/Games");` + game start. |

## Measured Engine Optimizations (Commit 2 -> Current)

All three optimizations were profiled before implementation and kept based on measured wins with zero guest-specific shortcuts:

1. **Decode-time loop-batcher candidate pre-filter (`DecodeCache.bBatchKind`):**
   - Eliminated 100% of source-block shape misses at `cpu.js` branch dispatch while keeping identical hits and skipped instructions:
     - Shell idle (500M instr): `2,544,020` -> `272,048` batcher calls (`-89.3%`, `2,271,972` wasted calls removed).
     - `Titanium` (90M instr): `246,109` -> `17,497` batcher calls (`-92.9%`, `228,612` wasted calls removed).
     - `Varoom` (90M instr): `823,301` -> `5,965` batcher calls (`-99.3%`, `817,336` wasted calls removed).
   - Interleaved A/B Node throughput (3 isolated pairs): shell idle `140.27` -> `162.93 MIPS` (`+16.2%`), `Titanium` `59.00` -> `61.83 MIPS` (`+4.8%`), `Varoom` `45.88` -> `52.77 MIPS` (`+15.0%`).
2. **Zero-diff host frame upload skipping (`VgaDevice.syncRgba` + Worker `maybeSendFrame`):**
   - On a strict-CSP Chrome 30 Hz no-op 4-plane flush guest (4.0 s window), `guestFlushFps` stayed at `30.40 FPS` (vs `30.16 FPS` before) while host `putImageData` uploads dropped from `122` (`30.49/s`) to `0` (`0.00/s`, `-100%`), main-thread task duration fell from `34.21 ms` (`0.85%`) to `5.74 ms` (`0.14%`, `-83.2%`), and Worker CPU fell from `0.56%` to `0.34%` (`-39.3%`).
   - On stock TempleOS V5.03 desktop (`desktop-3s`) and maximized `WinMax;`, profiling confirmed TempleOS genuinely alters 15-32 scanlines (`16` median) on 100% of its 30 Hz flushes (`90/90`), so all 30 FPS are delivered faithfully (~30 us per 16-row `syncRgba()` scan).
3. **Streaming bounded gzip decompression (`gunzipBytes` in `snapshot.js` and `chunked-disk.js`):**
   - Clean-process decompression of the 256 MiB snapshot (`9.81 MiB` gz -> `64.00 MiB` raw): peak `ArrayBuffer` memory dropped from `142.24 MiB` (`+59.40 MiB` above output) to `86.70 MiB` (`+3.86 MiB` above output, `-93.5%` overhead), and Node RSS peak dropped from `186.9 MB` to `121.1 MB` (`-65.8 MB` / `-35.2%`).

## Shell Performance (Live WebGL 2 Host Page, Strict CSP)

Measured in headless desktop Chrome (1280x900, DPR 1, live GPU/WebGL 2 host page resting while covered, strict CSP, zero competing GPU jobs):

| Metric | Commit 1 Baseline (`v1`, no batchers) | Current Portable (`v1`, no COOP/COEP) | Current Paged (`v2`, COOP/COEP) |
| :--- | ---: | ---: | ---: |
| Cold boot bytes served (HTTP / CDP incl. worker) | 10,000,638 B / 10,011,505 B | 9,909,693 B / 9,922,074 B | **1,244,675 B / 1,260,761 B** (`-87.4%`) |
| Loopback cold start (first pixels / usable glyph) | 157 ms / 960 ms | 181 ms / 441 ms | **93 ms / 364 ms** |
| Slow 4G (1.6 Mbps, 150 ms RTT) cold usable | 51,676 ms | 50,784 ms | **7,696 ms** (6.6x faster) |
| Slow 4G warm reopen / cached reload usable | 51,343 ms / 51,701 ms (`no-store`) | 49,760 ms / 50,232 ms *(9.77 MB evicted in incognito)* | **1,371 ms / 1,741 ms** (`0 B` served, `304`) |
| Typing latency (22 calibrated glyphs, canvas commit p50 / p95) | 334 ms / 716 ms | **123 ms / 162 ms** | **122 ms / 181 ms** |
| `Dir;` Enter -> red listing on canvas | 542 ms | 160 ms | **154 ms** |
| Shell idle: MIPS / Guest Flush FPS / virtual time ratio | 58.7 MIPS / 13.5 FPS / 0.40x | **122.4 MIPS / 29.6 FPS / 1.00x** | **121.7 MIPS / 29.4 FPS / 1.00x** |
| **Active unsuspended idle CPU: worker / renderer** | 99.7% / 103.1% | **53.5% / 63.8%** | **55.3% / 79.9%** |
| **Paused CPU (explicit `pause` message)** | 0.0% | **0.1%** | **0.1%** |
| Settled renderer RSS (single session) | 652.8 MB | 645.9 MB | **491.7 MB** (`-161.1 MB`) |

### Honest Limits of Shell Mode

- **Active idle CPU:** At full 1.00x real-time 30 Hz shell refresh, TempleOS continuously redraws 4,800 text cells (`GrUpdateTextBG`/`GrUpdateTextFG`) and compares screen buffers. Guarded loop batchers with decode-time pre-filtering dropped active worker CPU from 99.7% (falling 2.5x behind real time at 0.40x) to **53.5-55.3%** at full 1.00x real time, and pausing drops CPU to **0.1%**, but unsuspended active idle still consumes roughly half of one CPU core.
- **Typing latency floor:** Stepping stock TempleOS millisecond-by-millisecond shows that its 30 Hz `WinMgrTask` takes `102-134 ms` of guest virtual time (`~118 ms` median) from `IRQ1` to VGA glyph commit. At faithful 1.00x real-time pacing, desktop median sits just above that guest floor (`122-123 ms`).
- **Portable (no COOP/COEP) startup cost:** Without cross-origin isolation headers (`COOP`/`COEP`), browsers cannot use `SharedArrayBuffer` for TOSNAP v2 cold RAM paging and must download the full ~9.8 MiB v1 snapshot (`~50.8 s` cold on 1.6 Mbps Slow 4G). In disposable incognito Chrome contexts, a single `9.77 MiB` object also exceeds Chromium's per-entry in-memory HTTP cache cap and is re-fetched on reopen, whereas the `1.11 MiB` v2 boot snapshot remains cached (`0 B` on warm reopen).
- **Retained renderer RSS across rapid cycles:** Over 12 consecutive mixed fault/open/close/reset cycles (17 Web Workers created and terminated, 0 workers alive, 0 leaked timers, 0 unexpected issues), V8 JS heap stayed flat (`0.9 MB` base -> `4.7 MB` peak -> `2.6 MB` post-GC), while macOS Chrome renderer RSS plateaued at `~609-622 MB` across Cycles 9-12 and settled at `584.7 MB` post-GC (`+289.6 MB` above `295.1 MB` base). This RSS plateau is reported as an observation; the underlying browser memory allocator behavior was not isolated.

## Unmodified 3D Games (Measured Separately From Shell)

Measured in strict-CSP desktop Chrome (`1280x900`, DPR 1, live GPU, 256 MiB snapshot + chunked disk, `0` CSP/console/worker errors) on unmodified `Titanium.HC.Z` and `Varoom.HC.Z` over full ~10 s wall windows (`tools/bench-stats.mjs`), paired with deterministic Node steered-vs-unsteered pixel divergence proofs (`90M` instructions each):

| Metric | `Titanium.HC.Z` (Unmodified) | `Varoom.HC.Z` (Unmodified) |
| :--- | ---: | ---: |
| Startup to controllable gameplay | 8,120.9 ms | 7,089.5 ms |
| Input-to-next-image proxy (5 probes, canvas commit p50 / p95) | 509.8 ms / 528.9 ms | 778.9 ms / 799.1 ms |
| Input-to-next-image proxy rAF (p50 / p95) | 510.1 ms / 529.0 ms | 782.3 ms / 800.3 ms |
| Measurement wall window / active change span | 10,162.1 ms / 9,188.2 ms | 10,051.2 ms / 8,426.0 ms |
| Sustained gameplay: Guest MIPS | **50.42 MIPS** | **50.59 MIPS** |
| Sustained gameplay: **Guest Flush FPS** (`guestFrameFlushes`) | **1.48 FPS** | **1.04 FPS** |
| Sustained gameplay: **Sustained Distinct Scene FPS** (full wall window) | **2.26 FPS** (23 frames) | **1.09 FPS** (11 frames) |
| Active-span Inter-change Burst FPS *(not sustained FPS)* | 2.39 FPS | 1.19 FPS |
| Canvas Refresh FPS (`putImageData` commits / wall window) | 2.26 FPS (23 commits) | 1.09 FPS (11 commits) |
| Inter-change frame time p50 / p95 / max | 594.9 / 718.9 / 755.5 ms | 920.9 / 1,033.3 / 1,033.3 ms |
| Boundary quiet gaps (leading / trailing / max window gap) | 526.0 / 447.9 / 755.5 ms | 790.1 / 835.1 / 1,033.3 ms |
| Long stalls incl. boundaries (>250 ms / >500 ms / >1000 ms) | 16 / 15 / 0 | 11 / 11 / 1 |
| Virtual time / wall time ratio | 0.101x | 0.101x |
| Worker CPU utilization | 99.5% | 99.5% |
| Steering `IRQ1` delivered during test | 174 | 188 |
| Steered vs unsteered body pixel divergence (Node deterministic) | **2,406 px** (verified) | **17,400 px** (verified) |
| Chrome largest child RSS | 706.9 MB | 712.5 MB |

### Limiting Bottleneck for 3D Games

Unmodified TempleOS 3D games render purely in software on a single CPU core via per-pixel Z-buffered routines (`GrPlot0`/`GrPlot3`), x87 transforms, and full 640x480 4-plane VGA updates, consuming ~25-45 million non-diff guest instructions per rendered frame. Because the shell's loop batchers target equal-memory diff scans rather than 3D rasterization (and no game-specific hacks are used), `Titanium` runs at `~1.48` guest flush FPS (`~2.26` sustained distinct FPS) and `Varoom` at `~1.04` guest flush FPS (`~1.09` sustained distinct FPS) at ~50-51 MIPS in a zero-Wasm, zero-JIT pure-JS interpreter.
