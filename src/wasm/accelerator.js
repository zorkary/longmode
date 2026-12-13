// This is the only entry point loaded by an opt-in machine. The normal
// interpreter works even when this entire directory is omitted.
import { computeWasmLayout } from './layout.js';
import { WasmStateBridge } from './wasm-state.js';
import { createWasmInterpreter } from './wasm-interp.js';
import { WasmRegionJit } from './wasm-jit.js';

export const accelerator = Object.freeze({
  WasmStateBridge, createWasmInterpreter, WasmRegionJit,
  allocate(ramSize) {
    const layout = computeWasmLayout(ramSize);
    const memory = new WebAssembly.Memory({ initial: layout.totalPages, maximum: layout.totalPages });
    return { layout, memory };
  },
});
