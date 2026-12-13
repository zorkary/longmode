# Architecture

Longmode resumes a user-supplied TempleOS V5.03 snapshot in x86-64 long
mode. `TempleMachine` in `src/core/machine.js` owns the CPU, RAM, devices,
virtual clock and restore lifecycle. Node can drive it directly. The browser
demo keeps execution in a dedicated module worker and renders on the host.

## Execution modes

**Strict JavaScript is the default.** The interpreter uses decoded data,
not generated JavaScript. The demo server and page have separate opt-ins:

1. Start the server with `LONGMODE_WASM=1` to serve the optional modules and
   allow `'wasm-unsafe-eval'` on the worker entry response. The page keeps
   its strict policy.
2. Request `?wasm=interp` for the Wasm interpreter or `?wasm=jit` for the
   region compiler. The demo checks server capabilities before requesting
   either mode. The browser and effective policy must permit compilation.

The machine loads `src/wasm/accelerator.js` on demand. Check the worker's
`ready.wasmMode` for the initialized mode (`off`, `interp` or `jit`).
Initialization can fall back to JS. Accelerated execution can also exit to
JS for individual operations; mode alone does not measure coverage.

## CPU and memory

- `src/core/cpu/cpu.js` stores general registers as paired low/high 32-bit
  halves. `math64.js` handles wide arithmetic, `flags.js` tracks deferred
  flags, and the x87 model uses Float64 internally.
- `decode-cache.js` caches instruction descriptors in bounded typed arrays.
  Branch links use slot versions to detect replacement. Selected compare
  and branch pairs can fuse. Guarded scan, skip and copy loops check runtime
  conditions such as RAM mappings, page boundaries and instruction budgets.
- `src/core/memory.js` walks four-level page tables and caches translations.
  Physical page epochs track writes to decoded code, including through
  aliases. Mapping changes invalidate translations. These checks matter
  when the guest compiles HolyC into RAM. The region JIT also receives
  code-page and mapping invalidations.
- The machine advances virtual time using instruction budgets and timer
  deadlines. A halted CPU waiting for interrupts can advance to a timer
  event. Interactive pacing is not a cycle-accurate hardware clock.

## Restore and storage

`src/core/snapshot.js` parses TOSNAP metadata and sparse RAM, bounds gzip
output and checks the page payload digest. The machine retains compressed
snapshot bytes for reset. Hashes check consistency against supplied metadata;
they do not authenticate its source.

| Format | Restore path |
| :--- | :--- |
| v1 | All populated RAM pages travel in the snapshot. No cold reader required. |
| v2 | Hot pages load at restore. Cold descriptors specify a group index, page mask and SHA-256 digest. Validation rejects duplicate and overlapping mappings. |

For served 256 MiB snapshots the demo selects v2 when advertised, or when
explicitly requested with `?paged=1`. Use `?paged=0` for v1. A missing or
invalid cold group is an error, not a zero page.

`src/core/snapshot-pages.js` resolves cold misses **synchronously**. The
demo supplies `pageBaseUrl`: the worker requests a same-origin 128 KiB group
via synchronous XHR, checks length and SHA-256, and copies only masked
4 KiB pages. A miss blocks execution and worker message handling. This
path does not need cross-origin isolation. A custom host can instead supply
`pageChannel` and service `page` requests using a shared buffer, verifying
the requested digest before signaling completion. That browser path needs
cross-origin isolation. Node embedders can supply `readSnapshotPage` directly.

Disk reads are different: `src/core/devices/ide.js` exposes ATA PIO over a
full base image or `ChunkedCowDisk`. On an uncached chunk the controller
stays busy and execution yields while the worker fetches, decompresses and
checks the chunk against the manifest. The chunk cache is bounded; guest
sector writes live in a separate in-memory overlay. Reset discards those
writes. Lifecycle generation checks guard against stale async completions.

## Worker integration

Use `postMessage` with `src/worker/emulator-worker.js`. Each message has
a `type`. Transfer ownership of snapshot, disk and frame buffers where
applicable.

| Host request | Fields and response |
| :--- | :--- |
| `init` | Send `snapshot` plus `disk` or `diskManifest` and `diskBaseUrl`. For v2 include `pageBaseUrl` or `pageChannel`. Options include `wasmMode`, `deterministic` and `autoStart`. Wait for `ready` with `header`, `initTiming` and `wasmMode`. |
| `pause`, `resume`, `reset`, `dispose` | Acknowledged by `paused`, `resumed`, `resetDone`, `disposed`. Terminate the worker after disposal. |
| `keyDown`, `keyUp`, `releaseAllKeys` | Use DOM `code` for individual keys. Release held keys on focus loss. |
| `mouseMove`, `mouseButton` | Send relative `dx`, `dy` and optional `wheel`, or `button` and `pressed`. |
| `pushBridgeData` | Send `text`; `bridgeQueued` reports accepted, dropped and queued bytes. |
| `returnFrameBuffer` | Transfer `buffer` back after drawing each `frame` to replenish the bounded pool. |

The VGA device converts dirty planar rows to 640x480 RGBA. Unchanged pixels
can skip a frame transfer. Worker `stats` distinguish guest flushes from
frame delivery; neither measures [distinct scene changes](./BENCHMARKS.md).
The worker also emits rate-limited `speaker` and `bridge` events. Treat guest
text as untrusted data. Handle `error` messages and worker failures, and
do not assume a stalled guest will generate a diagnostic.

See [Compatibility](./COMPATIBILITY.md) for device and execution limits.
