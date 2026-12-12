# Security Policy

## Threat Model and Isolation Boundaries

`longmode` executes arbitrary x86-64 guest code (including runtime-compiled HolyC) inside a browser Web Worker. All guest memory, disk reads/writes, VGA output, and `0xE9` bridge messages are treated as **untrusted data**.

The emulator enforces the following isolation boundaries:

1. **Strict Content Security Policy (`browser/server.mjs`):**
   ```http
   Content-Security-Policy: default-src 'self'; script-src 'self'; worker-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'
   ```
   No `unsafe-eval`, no `wasm-unsafe-eval`, no `unsafe-inline`, and no third-party origins are required or permitted.
2. **Zero host execution primitives:** The emulator core and Worker never call `eval()`, `new Function()`, `WebAssembly`, `import()` of guest-supplied data, or DOM APIs from guest state.
3. **Bounded `0xE9` host-guest bridge and Worker traffic (`src/core/devices/bridge.js`, `src/worker/emulator-worker.js`):**
   - Text/bytes only (UTF-8 decoded with `{ fatal: false }`).
   - Guest-to-host lines are strictly bounded to `BRIDGE_MAX_LINE_BYTES` (4,096 bytes); oversized lines are discarded until the next newline.
   - Host-to-guest input queue is strictly bounded to `BRIDGE_MAX_RX_QUEUE_BYTES` (8,192 bytes); excess bytes are dropped cleanly.
   - Worker-to-host `bridge` and `speaker` messages are rate-limited to 64 messages/second each before reaching the UI, with drop counts exposed in `stats` telemetry.
   - The host UI renders bridge text strictly via `textContent`, never `innerHTML`, and never executes or navigates to guest-supplied strings.
4. **Immutable base disk, strict fetch policy, and disposable CoW overlay:**
   - Guest IDE writes never touch the host filesystem or modify the base disk image; they live solely in an in-memory `Map` cleared on `reset()` or `dispose()`.
   - When using demand-loaded chunks (`src/core/devices/chunked-disk.js`), every chunk filename is validated against `/^c\d{4}\.bin\.gz$/`, fetched with `{ credentials: 'omit', mode: 'same-origin', redirect: 'error' }`, decompressed via `DecompressionStream`, and verified against its pinned SHA-256 hash in `manifest.json` before entering the cache (`ChunkIntegrityError` halts execution on mismatch).
5. **Snapshot integrity, bounded streaming decompression, and optional TOSNAP v2 paging (`src/core/snapshot.js`, `src/core/snapshot-pages.js`):**
   - `gunzipBytes()` streams into bounded output buffers with mid-stream `maxBytes`/`expectedBytes` enforcement (aborting oversized payloads before allocation) and `AbortSignal` cancellation.
   - Snapshots are SHA-256 verified over their payload and rejected on duplicate, out-of-range, or overlapping hot/cold page mappings.
   - Paged snapshots use `formatVersion = 2` so v1-only readers reject incomplete RAM loudly.
   - Using `sharedPageReader()` in a browser requires cross-origin isolation (`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`) and host-side SHA-256 verification before copying any cold group into the `SharedArrayBuffer`.
6. **Pinned local asset allowlist (`browser/server.mjs`):**
   - The local demo server binds exclusively to `127.0.0.1`, accepts only `GET`/`HEAD`, rejects path traversal, and serves only an explicit pinned set of source modules and manifest-listed chunk filenames.
7. **Isolated offline snapshot capture (`tools/qemu-*.mjs`):**
   - QEMU is invoked strictly with `-nic none -smp 1` and private local Unix-domain QMP sockets inside the project directory. No virtual networking, host folder sharing, clipboard passthrough, USB passthrough, or host mounting of guest filesystems is ever used.

## Reporting a Vulnerability

If you discover a security issue (such as a CSP bypass, sandbox/bridge escape, integrity-check bypass, or server path traversal), please report it privately to the repository maintainer before public disclosure. *(Contact instructions to be added when a public repository home is established.)*
