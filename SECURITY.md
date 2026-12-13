# Security policy

## Reporting

Report security issues privately to the maintainer. When private vulnerability
reporting is available, use the [private report form](https://github.com/zorkary/longmode/security/advisories/new).
During private review, use the maintainer's existing private review channel if
the form is unavailable. Do not put sensitive details in public issues.

Include the commit, operating system, browser or Node version, active engine
and a minimal synthetic test where possible. Do not send guest disk images,
snapshots, private files, secrets or dumps of a live machine.

## Trust boundaries

The guest can run arbitrary guest code. Treat all of its output, including
framebuffer pixels, filenames and port messages, as untrusted. A worker keeps
CPU work off the main thread; it is not a security boundary against malicious
JavaScript. Do not rely on this research emulator to contain hostile software.

Use trusted local assets and keep the checkout and generated files private.
The default server is for local testing, not production hosting. Do not expose it
through a tunnel or on a public interface. A process with access to your machine
can request assets on its loopback port. Never put credentials in the guest.

- **Browser policy.** By default the page and worker are same-origin only, with
  no inline script, JavaScript evaluation or Wasm compilation. The page does
  not request acceleration unless the host opts in with `LONGMODE_WASM=1` and
  the URL explicitly selects `wasm=interp` or `wasm=jit`. The optional server
  adds `'wasm-unsafe-eval'` only to the dedicated worker entry response. It does
  not add `'unsafe-eval'`. Do not enable acceleration on an origin that requires
  a strict no-Wasm policy. An unsupported engine can fall back before execution.
  Guest faults do not trigger replay in another engine.
- **Local server.** The demo binds to 127.0.0.1. It checks the Host header, permits
  GET and HEAD only, and limits responses to pinned modules and local assets.
  A complete page pack is needed to advertise automatic v2 paging. Stop the
  server before rebuilding or replacing a pack.
- **Integrity.** The installer checks the pinned SHA-256 and legacy ISO checksums.
  Snapshot restore checks the payload digest by default. Chunk and page readers
  verify nonzero data against the manifest or index. These checks detect damage,
  not malicious replacement of both data and metadata. They do not authenticate
  the header, the source of the disk, or a third-party pack. Embedders must
  independently pin the complete container, manifest and disk. Do not turn off
  verification for externally supplied input.
- **Resources.** Supported RAM is bounded at 512 MiB. The parser limits the
  header, decompression and mapping sizes. The worker limits outbound bridge
  and speaker messages; the UI retains a bounded recent history and renders
  received text with `textContent`. These limits do not guarantee a memory or
  CPU budget: a guest can run indefinitely and dirty disk sectors. Stop an
  unresponsive guest by terminating its worker.
- **Storage.** Browser disk changes use a temporary copy-on-write overlay.
  Installation and capture are different: these local tools intentionally
  write files. Run them in a private checkout with a current, trusted QEMU.
  The VM has no virtual network or shared host folders. Host-generated snapshots,
  disks, logs and screenshots may contain guest data and must stay out of Git.

Security fixes target the latest reviewed source. No long-term support branch
or independent security certification is claimed.
