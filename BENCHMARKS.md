# Benchmarks

## Release candidate check

One local smoke comparison on ARM64 Linux, headless Chromium, two CPU cores
and a network-isolated, memory-limited container. The guest was restored from
the same 256 MiB snapshot with a 1,150,839-byte compressed v2 boot file.
Varoom ran inside TempleOS. We sampled changes in the canvas body excluding
the clock, not browser repaint rate. Both windows included all stalls.

| Engine | Distinct frames | Wall time | Rate | Longest gap |
| --- | ---: | ---: | ---: | ---: |
| JavaScript | 38 | 30.12 s | 1.26 FPS | 1,212 ms |
| Optional Wasm JIT | 244 | 30.09 s | 8.11 FPS | 364 ms |

These are one-off checks with repeated steering input, not a handset result
or a comparison against another emulator. Both started with the same local
assets; warm-up was longer for JS. For repeated measurements, use the
repository harness below; its default sample periods are different.

## Historical game results

These are prior experimental runs at `d1ccde96`, not the candidate above.

| Workload | Experiment | Sustained scene changes |
| :--- | :--- | ---: |
| Varoom | Desktop, three 30-second runs | 11.19 FPS |
| Varoom | Emulated mobile, 4x slowdown | 3.02 FPS |
| Titanium | Desktop, median | 2.58 FPS |

Titanium reached **12.55 to 20.37 FPS before freezing**. Those rates exclude
the subsequent stall and are not sustained results. The guest hang also
reproduced in QEMU. That observation does not establish the cause or rule
out emulator bugs. Keep frozen time in the measurement window.

Mobile emulation changes browser settings and throttles the worker's duty
cycle. It does not measure handset performance, memory pressure, thermal
behavior or touch usability.

## Measuring a new build

- Asset-free checks: `npm test` and `npm run example`. Neither measures guest performance.
- For `npm run verify:guest` and browser runs, prepare local inputs as described
  in the [README](./README.md). The browser harness needs Chrome or Chromium
  (`CHROME_BIN` if needed), Node with built-in `WebSocket`, a snapshot and
  the matching chunked disk. It starts its own server.
- Run the strict JavaScript baseline with `LONGMODE_WASM` unset:

  ```sh
  npm run bench:browser -- --tag js-v1 --desktop-only --no-clips --query paged=0
  ```

- For an optional worker run, use the same inputs and change only the mode:

  ```sh
  LONGMODE_WASM=1 npm run bench:browser -- --tag jit-v1 --desktop-only --no-clips --query 'paged=0&wasm=jit'
  ```

  Use a fresh `--tag` for every run; existing scorecards are not overwritten.
  Substitute `wasm=interp` for the Wasm interpreter. Record the effective
  `ready.wasmMode`, not just the requested mode. Use `paged=1` only with the
  v2 snapshot and cold groups available. Measure paging separately.
- Omit `--desktop-only` to add the emulated profile (448x997, DPR 3, 4x);
  desktop uses 1280x900, DPR 1. Use `--slow-4g` separately for network
  emulation. Keep screenshots and output private even with `--no-clips`.

The harness targets **10 seconds desktop and 20 seconds emulated** per game.
It does not reproduce the historical three 30-second windows by default.
Record revision, runtime versions, profile, actual window duration, repeated
runs, errors and stalls. Verify the game reached gameplay: the harness uses
scripted launch delays, not a detector for controllability.

## Reading the output

[The browser probe](./tools/bench-browser.mjs) samples canvas pixels below
the clock bar. A changed hash is a proxy for a scene change; it can miss
small changes or count partial redraws. [Window statistics](./tools/bench-stats.mjs)
distinguish:

- **Sustained distinct FPS:** changed samples divided by full elapsed seconds,
  including leading and trailing quiet time. Report boundary gaps and counts
  of stalls over 250, 500 and 1000 ms alongside this rate.
- **Inter-change burst FPS:** intervals divided by the first-to-last change
  span. This omits quiet boundaries. Guest VGA flushes and canvas uploads
  are separate counters; neither establishes distinct gameplay frames.
- **Latency:** keydown to the next changed image does not prove a steering
  response. Check input effects separately with matched steered and unsteered
  runs. Shell glyph detection, canvas commits and animation callbacks do not
  measure physical display scanout.

Report virtual time versus wall time and worker activity alongside throughput.
Keep active shell idle separate from pause or suspension.
