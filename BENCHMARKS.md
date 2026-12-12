# Benchmarks and Measurement Methodology

The guest results below come from earlier local runs of the engine with an authentic, unmodified TempleOS V5.03 installation on an Apple Silicon macOS host running Node.js v26.15.0 and headless Google Chrome under the strict CSP in [browser/server.mjs](./browser/server.mjs).

## Important Measurement Disclaimers

- **Emulated mobile is NOT a real phone.** Chromium's DevTools `Emulation.setCPUThrottlingRate(4)` does not throttle Dedicated Web Workers, so the 448x997 DPR 3 benchmark applies both CDP 4x main-thread throttling and a synthetic 25% Worker duty-cycle slowdown (`workerSlowdown: 4`). Physical Android and iOS handsets are **not measured**.
- **Display latency proxies.** End-to-end input latency is measured from CDP `keyDown` dispatch until the expected green prompt glyph or 3D scene delta appears in `ctx.putImageData` (`canvasCommitMs`) and the following `requestAnimationFrame` (`rafPresentedMs`). Physical display scanout latency is **not measured**.
- **Real guest FPS vs canvas FPS.** `Guest FPS` counts complete 4-plane VGA flushes performed by TempleOS (`vga.guestFrameFlushes`). `Distinct FPS` counts visually distinct presented RGBA frames verified by pixel hash. Repeated frames, title screens, and canvas polling never inflate these numbers.
- **Other browsers.** Safari/WebKit and Firefox are **not measured**.

## Reproducing Locally

1. **Asset-free unit & differential suite:**
   ```bash
   npm test
   ```
2. **Guest headless verification** (requires user-supplied local snapshot & disk built per [README.md](./README.md)):
   ```bash
   npm run verify:guest
   ```
3. **Strict-CSP Chrome benchmark** (requires the local snapshot and chunked disk, Node.js 22.4+ with built-in `WebSocket`, and Chrome/Chromium. Set `CHROME_BIN` if needed. Install ffmpeg separately for clips or skip recording as shown below):
   ```bash
   npm run bench:browser
   # Without video recording
   npm run bench:browser -- --no-clips
   ```

## Engine Footprint (JavaScript Only)

Each row uses the concatenated file bytes in path order with Node.js gzip level 9 and default Brotli settings. The UI order is HTML, JavaScript, then CSS.

| Component | Raw Bytes | Gzip Bytes | Brotli Bytes |
| :--- | ---: | ---: | ---: |
| Core + Worker JS (`src/core/**`, `src/worker/**`, 22 files) | 456,852 B (446.1 KiB) | 91,544 B (89.4 KiB) | 74,889 B (73.1 KiB) |
| Minimal Browser Demo UI (`browser/index.html`, `main.js`, `styles.css`) | 16,585 B (16.2 KiB) | 4,854 B (4.7 KiB) | 4,176 B (4.1 KiB) |

## Guest Asset Sizes (User-Supplied Local Captures)

| Asset Profile | Free Guest RAM After Boot | Gzip Bytes | Brotli Bytes | Notes |
| :--- | ---: | ---: | ---: | :--- |
| 128 MiB snapshot | 15.3 MiB | 9,992,906 B (9.53 MiB) | 8,514,400 B (8.12 MiB) | Rejected as default: fails `OutMem` on 16 MiB alloc and `Talons.HC.Z` (~34 MiB). |
| **256 MiB snapshot (default)** | **132.8 MiB** | **9,809,233 B (9.35 MiB)** | **8,713,600 B (8.31 MiB)** | Passed 64 MiB alloc, file ops, reset, and all tested games including `Talons`. |
| 512 MiB snapshot (reference) | ~389 MiB | 10,290,193 B (9.81 MiB) | ~8.6 MiB | Full reference profile. |
| Full base disk (`128 MiB` raw) | n/a | 42,979,394 B (40.99 MiB) | n/a | Preloaded in `v1`. |
| **Chunked disk (128 KiB verified chunks)** | n/a | **84,091 B manifest** + 487 nonzero chunks (41.16 MiB total; 537 zero chunks omitted) | n/a | Default in `v2`: 0 chunks needed for prompt/`Dir;`; 7-8 chunks (~562-656 KiB) fetched for `Dir("D:/Demo/Games");` + `Titanium`. |

## Before (`v1` Baseline) vs After (`v2` Optimized)

The repository contains the current harness only. The historical comparison used the `v1` baseline (512 MiB snapshot + preloaded 43.0 MB gzipped disk + uncached interpreter) and `v2` (256 MiB snapshot + demand-loaded SHA-256-verified chunked disk + data-only basic-block cache + paired 32-bit math + dirty-row VGA).

### Desktop Chrome (1280x900, DPR 1, Strict CSP, Loopback)

| Metric | Before (`v1`) | After (`v2`) | Change |
| :--- | ---: | ---: | :--- |
| Cold network transfer through prompt | 53,293,808 B (50.82 MiB) | **9,920,747 B (9.46 MiB)** | **5.37x smaller** |
| Cold transfer through `Dir;` | 53,293,808 B | **9,920,747 B** (0 chunks) | **5.37x smaller** |
| Cold transfer through `Titanium` start | 53,293,808 B | **10,577,059 B (10.09 MiB)** (8 chunks) | **5.04x smaller** |
| Cold startup: first pixels / usable guest | 485.5 ms / 1,156.9 ms | **256.4 ms / 1,023.2 ms** | 1.89x / 1.13x faster |
| Warm reset to usable guest | 783.4 ms | **644.9 ms** | 1.21x faster |
| Typing latency (10 trials, canvas commit p50 / p95) | 645.3 ms / 1,107.8 ms | **340.2 ms / 594.9 ms** | **1.90x / 1.86x faster** |
| `Dir;` Enter -> red listing on canvas | 1,097.1 ms | **406.8 ms** | **2.70x faster** |
| Idle: guest MIPS / Guest FPS / Distinct FPS | 24.87 / 5.74 / 6.73 | **56.84 / 13.04 / 14.96** | **2.29x / 2.27x / 2.22x** |
| Idle: frame-time p50 / p95 / stalls >250ms | 164.7 / 220.8 ms / 0 | **68.6 / 96.3 ms / 0** | 2.40x lower p50 |
| Idle: virtual time / wall time | 0.192x | **0.434x** | 2.26x faster |
| `Titanium`: MIPS / Guest FPS / Distinct FPS | 18.78 / 0.59 / 0.97 | **49.37 / 1.97 / 3.37** | **2.63x / 3.34x / 3.47x** |
| `Titanium`: frame-time p50 / p95 | 1,515.0 / 2,091.3 ms | **441.0 / 566.2 ms** | 3.44x / 3.69x lower |
| `Titanium`: input-to-motion p50 / p95 | 1,326.5 / 1,488.7 ms | **261.9 / 350.2 ms** | **5.06x / 4.25x faster** |
| `Varoom`: MIPS / Guest FPS / Distinct FPS | 19.79 / 0.49 / 0.69 | **45.85 / 0.99 / 1.30** | **2.32x / 2.02x / 1.88x** |
| `Varoom`: frame-time p50 / p95 | 2,281.1 / 2,612.9 ms | **996.8 / 1,087.8 ms** | 2.29x / 2.40x lower |
| `Varoom`: input-to-motion p50 / p95 | 2,192.0 / 2,302.3 ms | **865.7 / 900.2 ms** | **2.53x / 2.56x faster** |
| Largest renderer/worker RSS (steady / after reload) | 1,145.0 MB / 1,155.8 MB | **831.2 MB / 572.6 MB** | **-27.4% / -50.5%** |

### Controlled Slow 4G (Desktop Chrome, 1.6 Mbps down / 750 Kbps up / 150 ms RTT)

| Metric | Measured (`v2`, Chunked 256 MiB) | Estimate for `v1` (53.29 MB at 1.6 Mbps) |
| :--- | ---: | ---: |
| Cold transfer through prompt | 9,920,747 B in 47.19 s (48.38 s first pixels / 49.10 s usable) | ~266 s transfer alone *(estimate, not measured)* |
| Warm reset to usable guest | 630.8 ms (zero network bytes) | n/a |
| `Dir;` latency / network bytes | 429.3 ms / 0 additional bytes | n/a |
| `Dir("D:/Demo/Games");` + `Titanium` start | +8 chunks (+656,312 B) | n/a |
| Idle / `Titanium` / `Varoom` MIPS | 57.75 / 47.46 / 46.18 MIPS | n/a |

### Chrome Emulated Android (448x997, DPR 3, 4x Main-Thread + 25% Worker Duty-Cycle)

*Reminder: Synthetic desktop emulation only, NOT a physical mobile device.*

| Metric | Before (`v1`) | After (`v2`) | Change |
| :--- | ---: | ---: | :--- |
| Cold startup: first pixels / usable guest | 864.4 ms / 3,590.1 ms | **231.8 ms / 3,382.7 ms** | 3.73x / 1.06x faster |
| Warm reset to usable guest | 3,064.6 ms | **2,473.5 ms** | 1.24x faster |
| Typing latency (canvas commit p50 / p95) | 2,589.1 ms / 4,159.2 ms | **1,296.1 ms / 2,399.9 ms** | **2.00x / 1.73x faster** |
| `Dir;` Enter -> red listing | 2,836.2 ms | **1,380.2 ms** | **2.05x faster** |
| Idle: MIPS / Guest FPS / Distinct FPS | 5.97 / 1.33 / 2.46 | **12.40 / 2.69 / 3.23** | 2.08x / 2.02x / 1.31x |
| `Titanium`: MIPS / Guest FPS / Distinct FPS / motion p50 | 5.39 / 0.20 / 0.59 / 4,186.5 ms | **9.64 / 0.30 / 0.68 / 3,191.8 ms** | 1.79x MIPS |
| `Varoom`: MIPS / Guest FPS / Distinct FPS / motion p50 | 5.21 / 0.15 / 0.33 / 8,920.0 ms | **10.08 / 0.25 / 0.28 / 4,824.7 ms** | 1.93x MIPS |

## Memory Lifecycle (Node.js and Chrome)

- **Headless Node.js (3 consecutive Init -> Play -> Reset -> Dispose cycles on 256 MiB + Chunked Disk):**
  - Peak `ArrayBuffers` during restore/reset: 337.6-401.6 MiB (down from 596.6 MiB before in-place `Memory` reuse).
  - Steady-state `Titanium`: 272.1 MiB `ArrayBuffers`, 18.7 MiB V8 `heapUsed`, 144.5 MiB physical RSS (demand-paged untouched guest RAM stays unallocated).
  - After each `dispose()`: `heapUsed` returned to 7.7 MiB and `ArrayBuffers` to 12.4 MiB across all 3 cycles (0.0 MiB retained leak).
- **Desktop Chrome (2 consecutive Dispose -> Reload cycles):**
  - Main-thread JS heap stayed at 0.79-1.45 MB.
  - Largest renderer/worker process RSS dropped from 733.4 MB to 459.5 MB (-273.9 MB released) on dispose, rose to 572.6 MB on reload (vs 1,155.8 MB in `v1`), and returned to 490.0 MB on the second dispose.

## Headless Workload Comparison (Node.js)

| Headless Workload | `v1` MIPS | `v2` MIPS | Speedup |
| :--- | ---: | ---: | ---: |
| Idle desktop (60M instr) | 27.41 | 40.55 | 1.48x |
| `Dir;` (30M instr) | 24.49 | 48.47 | 1.98x |
| Disk `Dir("D:/Demo/Games");` (40M instr) | 24.15 | 55.65 | 2.30x |
| Mouse input (20M instr) | 24.41 | 61.81 | 2.53x |
| HolyC compile + `0xE9` bridge (50M instr) | 22.93 | 56.66 | 2.47x |
| `Titanium` sustained (80M instr) | 22.24 (0.83 FPS) | 52.94 (1.99 FPS) | 2.38x |
| `Varoom` sustained (80M instr) | 22.12 (0.55 FPS) | 47.69 (1.19 FPS) | 2.16x |

## Limiting Bottleneck for 3D Games

Unmodified TempleOS 3D games render purely in software on a single CPU core via per-pixel Z-buffered routines (`GrPlot0`/`GrPlot3`), x87 transforms, and full 640x480 4-plane VGA updates, consuming ~25-45 million guest instructions per rendered frame. At ~46-57 MIPS in a zero-Wasm, zero-JIT pure-JS interpreter, `Titanium` runs at ~2 guest FPS and `Varoom` at ~1 guest FPS. At the same instruction counts, 15 guest FPS would take roughly 375–675 MIPS. These measurements do not establish a ceiling for a pure-JS interpreter.
