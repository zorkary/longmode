/**
 * ES Module Web Worker wrapping TempleMachine.
 *
 * Strict JS by default. Optional Wasm compilation is confined to this worker.
 * Uses a bounded 2-buffer transferable RGBA frame pool so frame transfer is
 * zero-copy and never builds an unbounded queue.
 */

import { sharedPageReader, syncHttpPageReader } from '../core/snapshot-pages.js';
import { TempleMachine } from '../core/machine.js';
import { VGA_WIDTH, VGA_HEIGHT } from '../core/devices/vga.js';
import { ChunkedCowDisk } from '../core/devices/chunked-disk.js';

const FRAME_BYTES = VGA_WIDTH * VGA_HEIGHT * 4;
const MAX_WALL_SLICE_MS = 12; // Keep Worker message queue responsive even during guest busy loops
const MAX_VIRTUAL_CATCHUP_MS = 50;
const STATS_INTERVAL_MS = 500;
const BRIDGE_MAX_MSGS_PER_SEC = 64;
const BRIDGE_MAX_MSG_CHARS = 4096;
const SPEAKER_MAX_MSGS_PER_SEC = 64;

let vm = null;
let running = false;
let disposed = false;
let awaitingDisk = false;
let workerGen = 1;
let loopTimer = null;
let yieldPending = false;
let workerSlowdown = 1; // 1 = unthrottled; >1 = benchmark duty-cycle slowdown (e.g. 4 = 4x slower Worker CPU)
let currentWasmMode = 'off';

// Zero-delay macrotask yield channel avoids HTML5 setTimeout(0) 4ms clamping
// while still yielding to self.onmessage between slices so pause/dispose/keys remain responsive.
const yieldChannel = typeof MessageChannel !== 'undefined' ? new MessageChannel() : null;
if (yieldChannel) {
  yieldChannel.port1.onmessage = () => {
    if (!yieldPending) return;
    yieldPending = false;
    tick();
  };
  yieldChannel.port1.unref?.();
  yieldChannel.port2.unref?.();
}

// Bounded transferable frame buffer pool (2 buffers max)
let framePool = [new ArrayBuffer(FRAME_BYTES), new ArrayBuffer(FRAME_BYTES)];
let lastPostedFrameVersion = -1;
let lastPostedGuestFlushes = -1;
let lastFramePostWallMs = 0;
let framesSentInWindow = 0;
let framesSkippedNoopInWindow = 0;

let ramPagesFetched = 0;
let ramPageBytesLoaded = 0;

// Real-time pacing & performance counters
let lastWallMs = 0;
let virtualCarryNs = 0;
let lastStatsWallMs = 0;
let lastStatsInstr = 0;
let lastStatsGuestFlushes = 0;
let lastStatsVirtualNs = 0;
let lastStatsActiveNs = 0;
let lastStatsHaltedNs = 0;
let wallBusyMsInWindow = 0;

// Keyboard-to-frame latency tracking
let pendingKeySentAt = 0;
let pendingKeyVgaVersion = -1;
let lastKeyLatencyMs = null;

// Bounded worker-to-host message rate limiting (protects UI from runaway guest floods)
let bridgeWindowStartMs = 0;
let bridgeWindowCount = 0;
let bridgeDroppedMessages = 0;
let speakerWindowStartMs = 0;
let speakerWindowCount = 0;
let speakerDroppedMessages = 0;

function resetTrafficBudgets() {
  bridgeWindowStartMs = 0;
  bridgeWindowCount = 0;
  bridgeDroppedMessages = 0;
  speakerWindowStartMs = 0;
  speakerWindowCount = 0;
  speakerDroppedMessages = 0;
}

function emitBoundedBridge(text) {
  const now = performance.now();
  if (now - bridgeWindowStartMs >= 1000) {
    bridgeWindowStartMs = now;
    bridgeWindowCount = 0;
  }
  if (bridgeWindowCount >= BRIDGE_MAX_MSGS_PER_SEC) {
    bridgeDroppedMessages++;
    return;
  }
  bridgeWindowCount++;
  const safe = typeof text === 'string' && text.length > BRIDGE_MAX_MSG_CHARS
    ? text.slice(0, BRIDGE_MAX_MSG_CHARS)
    : String(text ?? '');
  self.postMessage({ type: 'bridge', message: safe });
}

function emitBoundedSpeaker(st) {
  const now = performance.now();
  if (now - speakerWindowStartMs >= 1000) {
    speakerWindowStartMs = now;
    speakerWindowCount = 0;
  }
  if (speakerWindowCount >= SPEAKER_MAX_MSGS_PER_SEC) {
    speakerDroppedMessages++;
    return;
  }
  speakerWindowCount++;
  self.postMessage({ type: 'speaker', enabled: Boolean(st.enabled), hz: Number(st.hz) || 0 });
}

function postError(err) {
  stopLoop();
  self.postMessage({
    type: 'error',
    message: err?.message || String(err),
    diagnostic: err?.diagnostic || null,
  });
}

function maybeSendFrame(force = false) {
  if (!vm || disposed) return false;
  const vga = vm.vga;
  const guestFlushed = vga.guestFrameFlushes !== lastPostedGuestFlushes;
  const versionChanged = vga.frameVersion !== lastPostedFrameVersion;
  if (!force && !versionChanged) {
    if (guestFlushed) {
      lastPostedGuestFlushes = vga.guestFrameFlushes;
      framesSkippedNoopInWindow++;
    }
    return false;
  }
  const now = performance.now();
  // Immediately ship newly completed guest frame flushes (eliminates up to 16ms presentation lag);
  // keep 60 Hz pacing for intermediate partial writes / register-only updates.
  if (!force && !guestFlushed && (now - lastFramePostWallMs) < 16) return false;
  if (framePool.length === 0) return false; // bounded backpressure: wait for host to return a buffer

  const pixelsChanged = vga.syncRgba();
  lastPostedFrameVersion = vga.frameVersion;
  lastPostedGuestFlushes = vga.guestFrameFlushes;
  if (!force && !pixelsChanged) {
    framesSkippedNoopInWindow++;
    return false;
  }

  const buf = framePool.pop();
  new Uint32Array(buf).set(vga._masterRgba32);
  lastFramePostWallMs = now;
  framesSentInWindow++;

  let keyLatencyMs = null;
  if (pendingKeySentAt > 0 && vga.frameVersion > pendingKeyVgaVersion) {
    keyLatencyMs = Math.max(0, performance.now() - pendingKeySentAt);
    lastKeyLatencyMs = keyLatencyMs;
    pendingKeySentAt = 0;
  }

  self.postMessage(
    {
      type: 'frame',
      buffer: buf,
      width: VGA_WIDTH,
      height: VGA_HEIGHT,
      frameVersion: vga.frameVersion,
      vgaWrites: vga.writeCount,
      keyLatencyMs,
    },
    [buf],
  );
  return true;
}

function maybeSendStats(nowMs) {
  if (!vm || disposed) return;
  const dtMs = nowMs - lastStatsWallMs;
  if (dtMs < STATS_INTERVAL_MS) return;

  const st = vm.getStats();
  const dtSec = dtMs / 1000;
  const dInstr = st.instructionsExecuted - lastStatsInstr;
  const dGuestFlushes = st.guestFrameFlushes - lastStatsGuestFlushes;
  const dVirtMs = (vm.virtualTimeNs - lastStatsVirtualNs) / 1e6;
  const dActiveMs = (vm.activeTimeNs - lastStatsActiveNs) / 1e6;
  const dHaltedMs = (vm.haltedTimeNs - lastStatsHaltedNs) / 1e6;
  const canvasFps = framesSentInWindow / dtSec;
  const guestFps = dGuestFlushes / dtSec;
  const workerCpuPct = Math.min(100, (wallBusyMsInWindow / dtMs) * 100);

  self.postMessage({
    type: 'stats',
    ips: dInstr / dtSec,
    fps: guestFps,
    canvasFps,
    framesSkippedNoop: framesSkippedNoopInWindow,
    virtualTimeRatio: dVirtMs / dtMs,
    workerCpuPct,
    activeMsInWindow: dActiveMs,
    haltedMsInWindow: dHaltedMs,
    lastKeyLatencyMs,
    bridgeDroppedMessages,
    speakerDroppedMessages,
    ramPageStats: { groupsFetched: ramPagesFetched, bytesLoaded: ramPageBytesLoaded },
    wasmMode: currentWasmMode,
    wasmStats: vm?.cpu?.wasmStats ? { ...vm.cpu.wasmStats } : null,
    jitStats: vm?.cpu?.wasmJit ? vm.cpu.wasmJit.getStats() : null,
    ...st,
  });

  lastStatsWallMs = nowMs;
  lastStatsInstr = st.instructionsExecuted;
  lastStatsGuestFlushes = st.guestFrameFlushes;
  lastStatsVirtualNs = vm.virtualTimeNs;
  lastStatsActiveNs = vm.activeTimeNs;
  lastStatsHaltedNs = vm.haltedTimeNs;
  framesSentInWindow = 0;
  framesSkippedNoopInWindow = 0;
  wallBusyMsInWindow = 0;
}

function scheduleNext(delayMs) {
  if (!running || disposed) return;
  if (delayMs === 0 && yieldChannel) {
    if (!yieldPending) {
      yieldPending = true;
      yieldChannel.port2.postMessage(null);
    }
    return;
  }
  loopTimer = setTimeout(tick, delayMs);
}

function wakeOnInput() {
  if (!running || disposed || awaitingDisk || workerSlowdown > 1) return;
  if (loopTimer !== null) {
    clearTimeout(loopTimer);
    loopTimer = null;
    scheduleNext(0);
  }
}

function tick() {
  loopTimer = null;
  if (!running || !vm || disposed || awaitingDisk) return;

  const sliceStart = performance.now();
  const wallDeltaMs = Math.min(MAX_VIRTUAL_CATCHUP_MS, Math.max(0, sliceStart - lastWallMs));
  lastWallMs = sliceStart;
  virtualCarryNs = Math.min(MAX_VIRTUAL_CATCHUP_MS * 1e6, virtualCarryNs + wallDeltaMs * 1e6);
  const sliceBudgetMs = workerSlowdown > 1 ? 8 : MAX_WALL_SLICE_MS;

  try {
    let pendingChunk = -1;
    while (virtualCarryNs >= 1000 && (performance.now() - sliceStart) < sliceBudgetMs) {
      const beforeVirt = vm.virtualTimeNs;
      const res = vm.run({
        maxInstructions: workerSlowdown > 1 ? 40_000 : (currentWasmMode === 'jit' ? 400_000 : 150_000),
        maxVirtualNs: virtualCarryNs,
        stopOnUnwakeableHlt: false,
      });
      const consumed = vm.virtualTimeNs - beforeVirt;
      virtualCarryNs = Math.max(0, virtualCarryNs - consumed);
      if (res.pendingDiskChunk >= 0) {
        pendingChunk = res.pendingDiskChunk;
        break;
      }
      if (consumed === 0) break;
    }

    maybeSendFrame(false);
    const sliceEnd = performance.now();
    const busyMs = sliceEnd - sliceStart;
    wallBusyMsInWindow += busyMs;
    maybeSendStats(sliceEnd);

    if (pendingChunk >= 0) {
      awaitingDisk = true;
      const gen = workerGen;
      const localVm = vm;
      localVm.fulfillPendingDiskRead().then(
        () => {
          if (disposed || gen !== workerGen || vm !== localVm) return;
          awaitingDisk = false;
          if (running && !disposed) {
            lastWallMs = performance.now();
            scheduleNext(0);
          }
        },
        (err) => {
          if (disposed || gen !== workerGen || vm !== localVm) return;
          awaitingDisk = false;
          postError(err);
        },
      );
      return;
    }

    // If virtual time caught up, sleep politely without slowing the guest clock or missing wakeups.
    // Input events cancel this timer immediately via wakeOnInput(), so a 10 ms halted sleep
    // keeps active idle CPU low while delivering full 1000 Hz IRQ0 ticks at 1.0x real-time.
    // If benchmark workerSlowdown > 1 is enabled (because Chromium CDP CPU throttling does not
    // throttle Dedicated Web Workers), sleep (workerSlowdown - 1) * busyMs for a true 1/N duty cycle.
    let delay = 0;
    if (virtualCarryNs < 1_000_000) {
      delay = vm.cpu.halted ? 10 : 4;
    }
    if (workerSlowdown > 1) {
      const throttleSleepMs = Math.max(1, Math.round(busyMs * (workerSlowdown - 1)));
      delay = Math.max(delay, throttleSleepMs);
    }
    scheduleNext(delay);
  } catch (err) {
    postError(err);
  }
}

function startLoop() {
  if (!vm || disposed || running) return;
  running = true;
  const now = performance.now();
  lastWallMs = now;
  lastStatsWallMs = now;
  lastStatsInstr = vm.cpu.instructionsExecuted;
  lastStatsGuestFlushes = vm.vga.guestFrameFlushes;
  lastStatsVirtualNs = vm.virtualTimeNs;
  lastStatsActiveNs = vm.activeTimeNs;
  lastStatsHaltedNs = vm.haltedTimeNs;
  framesSentInWindow = 0;
  framesSkippedNoopInWindow = 0;
  wallBusyMsInWindow = 0;
  scheduleNext(0);
}

function stopLoop() {
  running = false;
  yieldPending = false;
  if (loopTimer !== null) {
    clearTimeout(loopTimer);
    loopTimer = null;
  }
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg.type !== 'string') return;

  try {
    switch (msg.type) {
      case 'init': {
        workerGen = ((workerGen + 1) >>> 0) || 1;
        const gen = workerGen;
        awaitingDisk = false;
        stopLoop();
        if (vm) {
          vm.dispose();
          vm = null;
        }
        disposed = false;
        resetTrafficBudgets();
        ramPagesFetched = 0;
        ramPageBytesLoaded = 0;
        const reqSlowdown = Number(msg.workerSlowdown);
        workerSlowdown = Number.isFinite(reqSlowdown) && reqSlowdown >= 1 && reqSlowdown <= 16 ? reqSlowdown : 1;
        const reqWasm = msg.wasmMode;
        currentWasmMode = reqWasm === 'interp' || reqWasm === 'jit' ? reqWasm : 'off';
        if (framePool.length === 0) {
          framePool = [new ArrayBuffer(FRAME_BYTES), new ArrayBuffer(FRAME_BYTES)];
        }
        let localVm = null;
        let pageReader = null;
        if (msg.pageChannel) {
          pageReader = sharedPageReader(msg.pageChannel, request => {
            if (!disposed && vm === localVm) self.postMessage(request);
          });
        } else if (typeof msg.pageBaseUrl === 'string' && msg.pageBaseUrl.length > 0) {
          pageReader = syncHttpPageReader(msg.pageBaseUrl, {
            onFetch: (_idx, bytes) => {
              ramPagesFetched++;
              ramPageBytesLoaded += bytes;
            },
          });
        }
        localVm = new TempleMachine({
          deterministic: Boolean(msg.deterministic),
          wasmMode: currentWasmMode,
          readSnapshotPage: pageReader,
          onBridgeMessage: (text) => {
            if (disposed || vm !== localVm) return;
            emitBoundedBridge(text);
          },
          onSpeakerChange: (st) => {
            if (disposed || vm !== localVm) return;
            emitBoundedSpeaker(st);
          },
          onSystemReset: () => {
            if (disposed || vm !== localVm) return;
            const wasRunning = running;
            workerGen = ((workerGen + 1) >>> 0) || 1;
            const resetGen = workerGen;
            awaitingDisk = false;
            stopLoop();
            localVm.restoreFromLoadedSnapshot().then((applied) => {
              if (disposed || resetGen !== workerGen || vm !== localVm || !applied) return;
              resetTrafficBudgets();
              virtualCarryNs = 0;
              lastPostedFrameVersion = -1;
              lastPostedGuestFlushes = -1;
              maybeSendFrame(true);
              if (wasRunning) startLoop();
            }, (err) => {
              if (disposed || resetGen !== workerGen || vm !== localVm) return;
              postError(err);
            });
          },
        });
        vm = localVm;
        try {
          const snapBytes = new Uint8Array(msg.snapshot);
          let diskBackend = null;
          if (msg.diskManifest) {
            diskBackend = new ChunkedCowDisk({
              manifest: msg.diskManifest,
              baseUrl: msg.diskBaseUrl || '/snapshots/disk-chunks',
              maxCacheBytes: msg.maxDiskCacheBytes || (16 * 1024 * 1024),
              readAhead: msg.diskReadAhead ?? 1,
            });
          } else if (msg.disk) {
            diskBackend = new Uint8Array(msg.disk);
          }
          const initInfo = await localVm.init(snapBytes, diskBackend, { verifyHash: true });
          if (disposed || gen !== workerGen || vm !== localVm || !initInfo) {
            localVm.dispose();
            break;
          }
          lastPostedFrameVersion = -1;
          lastPostedGuestFlushes = -1;
          currentWasmMode = localVm.wasmMode;
          self.postMessage({
            type: 'ready',
            wasmMode: currentWasmMode,
            header: {
              guest: initInfo.header.guest,
              ramSize: initInfo.header.ramSize,
              formatVersion: initInfo.header.formatVersion,
            },
            initTiming: {
              parseMs: initInfo.parseMs,
              restoreMs: initInfo.restoreMs,
              totalMs: initInfo.totalMs,
            },
          });
          maybeSendFrame(true);
          if (msg.autoStart !== false) startLoop();
        } catch (err) {
          if (disposed || gen !== workerGen || vm !== localVm) {
            localVm.dispose();
            break;
          }
          postError(err);
        }
        break;
      }

      case 'pause':
        if (disposed) break;
        stopLoop();
        vm?.releaseAllKeys();
        if (msg.finalFrame) maybeSendFrame(true);
        self.postMessage({ type: 'paused' });
        break;

      case 'resume':
        if (disposed || !vm) break;
        startLoop();
        self.postMessage({ type: 'resumed' });
        break;

      case 'reset': {
        const localVm = vm;
        if (localVm && !disposed) {
          const wasRunning = running;
          workerGen = ((workerGen + 1) >>> 0) || 1;
          const gen = workerGen;
          awaitingDisk = false;
          stopLoop();
          try {
            const applied = await localVm.restoreFromLoadedSnapshot();
            if (disposed || gen !== workerGen || vm !== localVm || !applied) break;
            resetTrafficBudgets();
            virtualCarryNs = 0;
            lastPostedFrameVersion = -1;
            lastPostedGuestFlushes = -1;
            maybeSendFrame(true);
            if (wasRunning) startLoop();
            self.postMessage({ type: 'resetDone' });
          } catch (err) {
            if (disposed || gen !== workerGen || vm !== localVm) break;
            postError(err);
          }
        }
        break;
      }

      case 'keyDown':
        if (vm) {
          pendingKeySentAt = performance.now();
          pendingKeyVgaVersion = vm.vga.frameVersion;
          vm.keyDown(msg.code);
          wakeOnInput();
        }
        break;

      case 'keyUp':
        if (vm) { vm.keyUp(msg.code); wakeOnInput(); }
        break;

      case 'releaseAllKeys':
        if (vm) { vm.releaseAllKeys(); wakeOnInput(); }
        break;

      case 'mouseMove':
        if (vm) { vm.mouseMove(msg.dx | 0, msg.dy | 0, (msg.wheel || 0) | 0); wakeOnInput(); }
        break;

      case 'mouseButton':
        if (vm) { vm.mouseButton(msg.button | 0, Boolean(msg.pressed)); wakeOnInput(); }
        break;

      case 'pushBridgeData':
        if (vm) {
          const res = vm.pushBridgeData(String(msg.text ?? ''));
          self.postMessage({ type: 'bridgeQueued', ...res });
        }
        break;

      case 'returnFrameBuffer':
        if (!disposed && msg.buffer instanceof ArrayBuffer && msg.buffer.byteLength === FRAME_BYTES && framePool.length < 2) {
          framePool.push(msg.buffer);
        }
        break;

      case 'dispose':
        workerGen = ((workerGen + 1) >>> 0) || 1;
        awaitingDisk = false;
        stopLoop();
        disposed = true;
        if (vm) {
          vm.dispose();
          vm = null;
        }
        framePool = [];
        self.postMessage({ type: 'disposed' });
        break;

      default:
        break;
    }
  } catch (err) {
    if (!disposed) postError(err);
  }
};
