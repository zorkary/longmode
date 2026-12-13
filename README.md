# longmode

**Experimental · 0.3.0-rc.1** · Source only. No operating system or guest images included.

Run a post-boot TempleOS V5.03 machine in a browser worker. The default engine
is JavaScript. An optional WebAssembly backend compiles hot blocks of x86-64
instructions inside the worker. No third-party packages are needed at runtime.

This is an emulator, not a browser port of the guest applications. It restores
the kernel, compiler and desktop from a snapshot you build locally. It does
not boot a BIOS, emulate a general-purpose PC or supply an operating system.

## Try it without a disk

Use Node.js 24 LTS and npm. From the repository root:

```sh
npm test
npm run example
npm run serve
```

The example assembles and runs a small 64-bit program. It draws a VGA scanline,
checks a fresh host challenge over port `0xE9`, reads a keyboard scancode and
halts. You should see 640 lit pixels and both the keyboard and challenge checks
pass. The second run restores a page on demand. No ISO, QEMU or network needed.
With no guest assets, [the local page](http://127.0.0.1:4186/) runs a separate
VGA test pattern inside the worker, checks its keyboard and bridge response,
then stops. This is not TempleOS. Stop the server before preparing real assets.

## Run TempleOS

Use a fresh, private checkout on macOS or Linux. Install `qemu-system-x86_64`
and `qemu-img` separately. Allow several GiB of local space for intermediate
files. Bring your own original TempleOS V5.03 ISO (2017-12-15, 17,350,656 bytes).
Put it at `images/TempleOS.ISO` without mounting it. Do not commit it.

```sh
npm run verify:iso
npm run qemu:install
npm run qemu:capture:512m
npm run pack:snapshot:512m
npm run qemu:capture:256m
npm run pack:snapshot:256m
npm run pack:chunks
npm run pack:paged:256m
npm run verify:guest
npm run serve
```

Open [the local desktop](http://127.0.0.1:4186/), focus the display and type
`Dir;` followed by Enter. The local demo uses port 4186 unless you set
`PORT`. A phone-sized browser has a touch keyboard, pointer and zoom controls.
The server listens only on loopback, not on your LAN.

- Install checks the ISO and refuses to overwrite `disks/templeos.raw` by
  default. To deliberately reinstall, back up your disk first and run
  `npm run qemu:install -- --replace`. The new image is staged separately.
- Capture the 512 MiB reference first. The smaller profile reuses the base
  disk. Rebuild the packs together if you replace the disk. Restart the
  server after changing assets.
- The disk and RAM page packers require new output paths. Before repacking,
  stop the server and move the previous `snapshots/disk-chunks/`,
  `snapshots/ram-pages/` and `snapshots/templeos-v503-256m-paged.tosnap.gz`
  aside. This also applies to incomplete outputs after an interrupted run.
  Neither packer deletes an existing directory.
- The final paging step is optional. A complete 256 MiB v2 pack loads a small
  working set and fetches verified RAM groups as needed. The standard v1
  snapshot is the fallback. Disk writes live in memory; reset or close loses them.
- Use `npm run run:headless` for a local frame capture. Treat snapshots, captures
  and logs like private machine state. Never upload them with a public bug report.

## Choose an engine

| Mode | Server | Browser |
| --- | --- | --- |
| JavaScript (default) | `npm run serve` | [Open](http://127.0.0.1:4186/) |
| Experimental WebAssembly JIT | `LONGMODE_WASM=1 npm run serve` | [Open JIT](http://127.0.0.1:4186/?wasm=jit) |
| Experimental Wasm interpreter | Same opt-in server | [Open interpreter](http://127.0.0.1:4186/?wasm=interp) |

Stop the previous server before switching configurations. Both the server
and the request must opt in. A normal page stays in JS on either server.
Only the opt-in worker response allows Wasm compilation. The running status
reports the effective engine, including fallback. See [Security](SECURITY.md).

Other options: `?paged=0` forces v1; `?ram=512` selects the reference snapshot;
`?disk=full` preloads the complete disk. Combine options with `&`.
You can also load trusted local buffers using
`window.__longmodeDemo.loadLocalBuffers(snapshotArrayBuffer, diskArrayBuffer)`.

## What to expect

This is a single-core research emulator. The shell is the primary workload.
Games can be slow or stop in the guest. A 30 Hz desktop refresh is not a 30 FPS
game. Physical phones are not yet verified. The default sound output is muted.
See [Compatibility](COMPATIBILITY.md) and [Benchmarks](BENCHMARKS.md) for evidence
and limits. For a local desktop benchmark with Chrome or Chromium installed:

```sh
npm run bench:browser -- --desktop-only --no-clips
```

Use a fresh `--tag` each time. FFmpeg is required only for clip recording.

[Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md) ·
[Provenance](THIRD_PARTY_NOTICES.md) · [MIT license](LICENSE)
