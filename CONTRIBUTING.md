# Contributing

Thank you for your interest in contributing to `longmode`. Because this project is built under strict clean-room, security, and CSP constraints, every contribution must adhere to the rules below.

## Non-Negotiable Engineering Rules

1. **Clean-room implementation only.** Do not read, inspect, copy, translate, or adapt source code from QEMU, Bochs, v86, HEMU, or any other emulator. Consult only public architecture specifications (Intel SDM, AMD64 manuals, ATA/VGA/PIC/PIT/PS2/RTC datasheets) and black-box behavioral observations.
2. **JavaScript first.** The default engine must boot without a WebAssembly API or any module in `src/wasm/`.
   - No `eval()`, `new Function()`, generated JavaScript, external runtime dependencies or third-party requests.
   - Keep Wasm compilation in the optional accelerator. Ship source, not precompiled binaries.
   - Preserve the default CSP. Test both opt-in execution and fallback without Wasm.
3. **Never fake guest execution.** Never add game-specific hacks, guest binary patches, silent opcode stubs, or fabricated return values. If an instruction or device register is not implemented, throw a structured diagnostic error rather than silently continuing.
4. **No guest assets or private data in commits.** Never commit TempleOS ISOs, disk images, snapshots, RAM dumps, guest source files, screenshots of guest software, local absolute paths, or personal credentials.

## Verification Requirements

Every pull request that changes CPU, memory, device, or Worker code must include:

- Focused unit tests in `tests/` that run offline with `npm test` (no guest images required).
- For any decoded-cache, paging, or flag optimization:
  - Differential comparison against the single-instruction `step()` reference path across edge cases and randomized instruction streams (`tests/cpu-opt-smc.test.mjs`).
  - Proof that self-modifying code (in-place writes, virtual alias writes, cross-page instructions), `CR3`/`INVLPG` remapping, `TF` single-stepping, hardware faults, interrupts, and VM resets remain exact.
- For any disk or Worker lifecycle change:
  - Tests covering cache eviction, request coalescing, corruption rejection, retries, CoW overlay precedence, and reset/dispose race cancellation (`tests/chunked-disk.test.mjs`).
- If you have a locally built TempleOS V5.03 snapshot, also run `npm run verify:guest` and verify zero CSP or console errors in the browser demo (`npm run serve`).
