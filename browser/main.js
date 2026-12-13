import { gunzipBytes } from '../src/core/snapshot.js';
import { asciiToKeyEvents } from '../src/core/devices/ps2.js';

const canvas = document.getElementById('screen');
const stageEl = document.getElementById('stage');
const ctx = canvas.getContext('2d', { alpha: false });
const statusEl = document.getElementById('status');
const statsEl = document.getElementById('stats-line');
const speakerEl = document.getElementById('speaker-line');
const bridgeEl = document.getElementById('bridge-line');
const errorEl = document.getElementById('error-box');
const btnToggle = document.getElementById('btn-toggle');
const btnReset = document.getElementById('btn-reset');
const btnDispose = document.getElementById('btn-dispose');
const btnPointer = document.getElementById('btn-pointer');
const btnKbd = document.getElementById('btn-kbd');
const btnTouchMode = document.getElementById('btn-touch-mode');
const btnRClick = document.getElementById('btn-rclick');
const btnZoom = document.getElementById('btn-zoom');
const mobileKbd = document.getElementById('mobile-kbd');
const btnSendEnter = document.getElementById('btn-send-enter');
const vkeyButtons = Array.from(document.querySelectorAll('button.vkey'));
const vmodButtons = Array.from(document.querySelectorAll('button.vmod'));

let worker = null;
let isPaused = false;
let isDisposed = false;
let lastPointerX = null;
let lastPointerY = null;

// Mobile zoom, touch pointer, sticky modifiers & paced soft-keyboard queue
const ZOOM_LEVELS = [
  { id: 'fit', label: 'Zoom: Fit', cls: 'zoom-fit' },
  { id: '100', label: 'Zoom: 1x', cls: 'zoom-100' },
  { id: '150', label: 'Zoom: 1.5x', cls: 'zoom-150' },
  { id: '200', label: 'Zoom: 2x', cls: 'zoom-200' },
];
let zoomIndex = 0;
let touchMode = 'mouse'; // 'mouse' | 'pan'
const latchedMods = new Set();
let keyQueue = [];
let keyQueueTimer = null;
const activeClickTimers = new Set();

// Touch drag/tap tracking
let activeTouchId = null;
let touchStartX = 0;
let touchStartY = 0;
let touchLastX = 0;
let touchLastY = 0;
let touchStartMs = 0;
let touchMoved = false;

// Telemetry state exposed read-only for automated benchmarking
const metrics = {
  ready: false,
  ramProfile: '256',
  pagedMode: false,
  diskMode: 'chunked',
  ramSize: 0,
  fetchSnapshotMs: 0,
  fetchDiskMs: 0,
  decompressDiskMs: 0,
  workerInitMs: 0,
  firstFrameMs: 0,
  snapshotTransferBytes: 0,
  diskManifestBytes: 0,
  diskTransferBytes: 0,
  diskChunksFetched: 0,
  diskCachedBytes: 0,
  ramPagesFetched: 0,
  ramPageBytesLoaded: 0,
  framesReceived: 0,
  latestStats: null,
  statsHistory: [],
  bridgeMessages: [],
  speakerState: { enabled: false, hz: 0 },
  errors: [],
  zoomLevel: 'fit',
  touchMode: 'mouse',
};

function setStatus(text) {
  statusEl.textContent = text;
}

function showError(text) {
  errorEl.textContent = text;
  errorEl.classList.remove('hidden');
}

function clearError() {
  errorEl.textContent = '';
  errorEl.classList.add('hidden');
}

function setInteractiveControlsEnabled(enabled) {
  btnToggle.disabled = !enabled;
  btnReset.disabled = !enabled;
  btnPointer.disabled = !enabled;
  btnKbd.disabled = !enabled;
  btnTouchMode.disabled = !enabled;
  btnRClick.disabled = !enabled;
  mobileKbd.disabled = !enabled;
  btnSendEnter.disabled = !enabled;
  for (const b of vkeyButtons) b.disabled = !enabled;
  for (const b of vmodButtons) b.disabled = !enabled;
}

function clearPendingInputTimers() {
  keyQueue = [];
  if (keyQueueTimer !== null) {
    clearTimeout(keyQueueTimer);
    keyQueueTimer = null;
  }
  for (const t of activeClickTimers) clearTimeout(t);
  activeClickTimers.clear();
  activeTouchId = null;
}

function releaseLatchedModifiers(sendKeyUp = true) {
  for (const code of latchedMods) {
    if (sendKeyUp && worker && !isDisposed) {
      worker.postMessage({ type: 'keyUp', code });
    }
  }
  latchedMods.clear();
  for (const b of vmodButtons) {
    b.classList.remove('active');
    b.setAttribute('aria-pressed', 'false');
  }
}

function pumpKeyQueue() {
  keyQueueTimer = null;
  if (!worker || isDisposed || isPaused || keyQueue.length === 0) {
    if (!worker || isDisposed) keyQueue = [];
    return;
  }
  const ev = keyQueue.shift();
  if (ev.type === 'releaseMods') {
    releaseLatchedModifiers(true);
  } else {
    worker.postMessage({ type: ev.type === 'down' ? 'keyDown' : 'keyUp', code: ev.code });
  }
  if (keyQueue.length > 0) {
    keyQueueTimer = setTimeout(pumpKeyQueue, 18);
  }
}

function enqueueKeyEvents(events, releaseLatchedAfter = true) {
  if (!worker || isDisposed || isPaused || events.length === 0) return;
  for (const ev of events) {
    // Avoid double-pressing ShiftLeft if user already latched Shift on the touch bar
    if (ev.code === 'ShiftLeft' && latchedMods.has('ShiftLeft')) continue;
    keyQueue.push(ev);
  }
  if (releaseLatchedAfter && latchedMods.size > 0) {
    keyQueue.push({ type: 'releaseMods' });
  }
  if (keyQueueTimer === null) {
    pumpKeyQueue();
  }
}

function sendSingleKeyTap(code) {
  enqueueKeyEvents([
    { type: 'down', code },
    { type: 'up', code },
  ], true);
}

function sendAsciiText(text) {
  if (!text || !worker || isDisposed || isPaused) return;
  const events = [];
  for (const ch of text) {
    if (ch === '\r') continue;
    if (ch === '\b') {
      events.push({ type: 'down', code: 'Backspace' }, { type: 'up', code: 'Backspace' });
      continue;
    }
    try {
      const charEvents = asciiToKeyEvents(ch);
      for (const ev of charEvents) events.push(ev);
    } catch {
      // Ignore non-ASCII characters cleanly without crashing soft keyboard input
    }
  }
  enqueueKeyEvents(events, true);
}

function applyZoomIndex(nextIdx) {
  zoomIndex = ((nextIdx % ZOOM_LEVELS.length) + ZOOM_LEVELS.length) % ZOOM_LEVELS.length;
  const level = ZOOM_LEVELS[zoomIndex];
  for (const z of ZOOM_LEVELS) stageEl.classList.remove(z.cls);
  stageEl.classList.add(level.cls);
  btnZoom.textContent = level.label;
  btnZoom.dataset.zoom = level.id;
  metrics.zoomLevel = level.id;
}

function setTouchMode(mode) {
  touchMode = mode === 'pan' ? 'pan' : 'mouse';
  stageEl.classList.toggle('touch-mouse', touchMode === 'mouse');
  stageEl.classList.toggle('touch-pan', touchMode === 'pan');
  btnTouchMode.dataset.mode = touchMode;
  btnTouchMode.textContent = touchMode === 'mouse' ? 'Touch: Mouse' : 'Touch: Pan';
  btnTouchMode.setAttribute('aria-pressed', touchMode === 'mouse' ? 'true' : 'false');
  btnTouchMode.classList.toggle('active', touchMode === 'mouse');
  metrics.touchMode = touchMode;
}

function scheduleMouseClick(button) {
  if (!worker || isDisposed || isPaused) return;
  worker.postMessage({ type: 'mouseButton', button, pressed: true });
  const t = setTimeout(() => {
    activeClickTimers.delete(t);
    if (worker && !isDisposed) {
      worker.postMessage({ type: 'mouseButton', button, pressed: false });
    }
  }, 35);
  activeClickTimers.add(t);
}

async function fetchCapabilities() {
  try {
    const resp = await fetch('/browser/capabilities.json');
    if (resp.ok) return await resp.json();
  } catch {}
  return null;
}

async function bootEmulator({ localSnapshotBuffer = null, localDiskBuffer = null } = {}) {
  clearError();
  clearPendingInputTimers();
  releaseLatchedModifiers(false);
  isDisposed = false;
  isPaused = false;
  metrics.ready = false;
  metrics.pagedMode = false;
  metrics.framesReceived = 0;
  metrics.statsHistory = [];
  metrics.bridgeMessages = [];
  metrics.errors = [];
  metrics.diskManifestBytes = 0;
  metrics.diskTransferBytes = 0;
  metrics.diskChunksFetched = 0;
  metrics.diskCachedBytes = 0;
  metrics.ramPagesFetched = 0;
  metrics.ramPageBytesLoaded = 0;

  const params = new URLSearchParams(window.location.search);
  const ramParam = params.get('ram') || '256';
  const ramProfile = (ramParam === '128' || ramParam === '512') ? ramParam : '256';
  const pagedParam = params.get('paged');
  const wasmParam = params.get('wasm') || 'jit';
  const wasmMode = (wasmParam === 'off' || wasmParam === 'interp' || wasmParam === 'jit') ? wasmParam : 'jit';
  const diskMode = localDiskBuffer ? 'local' : (params.get('disk') === 'full' ? 'full' : 'chunked');
  metrics.ramProfile = ramProfile;
  metrics.diskMode = diskMode;
  metrics.wasmMode = wasmMode;

  let usePaged = false;
  if (!localSnapshotBuffer && ramProfile === '256' && pagedParam !== '0') {
    const caps = await fetchCapabilities();
    if (caps?.paged256m || pagedParam === '1') {
      usePaged = true;
    }
  }
  metrics.pagedMode = usePaged;

  const snapUrl = usePaged
    ? '/snapshots/templeos-v503-256m-paged.tosnap.gz'
    : (ramProfile === '512'
      ? '/snapshots/templeos-v503.tosnap.gz'
      : `/snapshots/templeos-v503-${ramProfile}m.tosnap.gz`);

  const tBoot0 = performance.now();
  let snapBuf;
  let diskBuf = null;
  let diskManifest = null;

  if (localSnapshotBuffer) {
    snapBuf = localSnapshotBuffer;
    metrics.fetchSnapshotMs = 0;
    metrics.snapshotTransferBytes = snapBuf.byteLength;
    if (localDiskBuffer) {
      diskBuf = localDiskBuffer;
      metrics.fetchDiskMs = 0;
      metrics.decompressDiskMs = 0;
      metrics.diskTransferBytes = diskBuf.byteLength;
    }
  } else if (diskMode === 'chunked') {
    setStatus(`Fetching ${ramProfile} MiB${usePaged ? ' paged' : ''} snapshot & chunk manifest...`);
    const [snapResp, manifestResp] = await Promise.all([
      fetch(snapUrl),
      fetch('/snapshots/disk-chunks/manifest.json'),
    ]);
    if (!snapResp.ok) throw new Error(`Failed to fetch snapshot: HTTP ${snapResp.status}`);
    if (!manifestResp.ok) throw new Error(`Failed to fetch disk manifest: HTTP ${manifestResp.status}`);

    const tSnap0 = performance.now();
    snapBuf = await snapResp.arrayBuffer();
    metrics.fetchSnapshotMs = performance.now() - tSnap0;
    metrics.snapshotTransferBytes = snapBuf.byteLength;

    const tMan0 = performance.now();
    const manifestText = await manifestResp.text();
    metrics.fetchDiskMs = performance.now() - tMan0;
    metrics.diskManifestBytes = new TextEncoder().encode(manifestText).byteLength;
    metrics.decompressDiskMs = 0;
    diskManifest = JSON.parse(manifestText);
  } else {
    setStatus(`Fetching ${ramProfile} MiB snapshot and full disk...`);
    const [snapResp, diskResp] = await Promise.all([
      fetch(snapUrl),
      fetch('/snapshots/templeos-base.raw.gz'),
    ]);
    if (!snapResp.ok) throw new Error(`Failed to fetch snapshot: HTTP ${snapResp.status}`);
    if (!diskResp.ok) throw new Error(`Failed to fetch disk: HTTP ${diskResp.status}`);

    const tSnap0 = performance.now();
    snapBuf = await snapResp.arrayBuffer();
    metrics.fetchSnapshotMs = performance.now() - tSnap0;
    metrics.snapshotTransferBytes = snapBuf.byteLength;

    const tDisk0 = performance.now();
    const diskGzBuf = await diskResp.arrayBuffer();
    metrics.fetchDiskMs = performance.now() - tDisk0;
    metrics.diskTransferBytes = diskGzBuf.byteLength;

    setStatus('Decompressing disk...');
    const tDecomp0 = performance.now();
    const diskRaw = await gunzipBytes(new Uint8Array(diskGzBuf));
    metrics.decompressDiskMs = performance.now() - tDecomp0;
    diskBuf = diskRaw.buffer;
  }

  setStatus('Starting Web Worker...');
  const tInit0 = performance.now();
  worker = new Worker('/src/worker/emulator-worker.js', { type: 'module' });

  worker.onmessage = (ev) => {
    const msg = ev.data;
    if (!msg) return;

    if (msg.type === 'ready') {
      metrics.ready = true;
      metrics.ramSize = msg.header?.ramSize || 0;
      metrics.workerInitMs = performance.now() - tInit0;
      const ramLabel = metrics.ramSize ? `${Math.round(metrics.ramSize / (1024 * 1024))} MiB` : `${ramProfile} MiB`;
      const modeLabel = usePaged ? 'paged non-isolated' : 'v1';
      setStatus(`Running ${msg.header.guest.os} ${msg.header.guest.version} (${ramLabel} ${modeLabel}, wasm=${wasmMode}, ${diskMode} disk)`);
      setInteractiveControlsEnabled(true);
      btnToggle.textContent = 'Pause';
      btnDispose.disabled = false;
      btnDispose.textContent = 'Dispose';
      canvas.focus();
      return;
    }

    if (msg.type === 'frame') {
      if (metrics.framesReceived === 0) {
        metrics.firstFrameMs = performance.now() - tBoot0;
      }
      metrics.framesReceived++;
      const pixels = new Uint8ClampedArray(msg.buffer);
      const imgData = new ImageData(pixels, msg.width, msg.height);
      ctx.putImageData(imgData, 0, 0);
      // Immediately return buffer to Worker's bounded 2-frame pool
      if (worker && !isDisposed) {
        worker.postMessage({ type: 'returnFrameBuffer', buffer: msg.buffer }, [msg.buffer]);
      }
      return;
    }

    if (msg.type === 'stats') {
      metrics.latestStats = msg;
      if (msg.diskStats && msg.diskStats.mode === 'chunked') {
        metrics.diskTransferBytes = msg.diskStats.bytesFetched;
        metrics.diskChunksFetched = msg.diskStats.chunksFetched;
        metrics.diskCachedBytes = msg.diskStats.cachedBytes;
      }
      if (msg.ramPageStats) {
        metrics.ramPagesFetched = msg.ramPageStats.groupsFetched;
        metrics.ramPageBytesLoaded = msg.ramPageStats.bytesLoaded;
      }
      metrics.statsHistory.push({
        t: performance.now() - tBoot0,
        ips: msg.ips,
        fps: msg.fps,
        canvasFps: msg.canvasFps,
        virtualTimeRatio: msg.virtualTimeRatio,
        workerCpuPct: msg.workerCpuPct,
        instructionsExecuted: msg.instructionsExecuted,
        guestFrameFlushes: msg.guestFrameFlushes,
        vgaWrites: msg.vgaWrites,
        lastKeyLatencyMs: msg.lastKeyLatencyMs,
        diskStats: msg.diskStats || null,
        ramPageStats: msg.ramPageStats || null,
      });
      if (metrics.statsHistory.length > 240) metrics.statsHistory.shift();

      const mips = (msg.ips / 1e6).toFixed(2);
      const fps = msg.fps.toFixed(1);
      const cFps = (msg.canvasFps ?? msg.fps).toFixed(1);
      const ratio = msg.virtualTimeRatio.toFixed(2);
      const cpuPct = msg.workerCpuPct.toFixed(0);
      const diskInfo = msg.diskStats?.mode === 'chunked'
        ? ` | disk ${msg.diskStats.chunksFetched}ch (${(msg.diskStats.bytesFetched / 1024).toFixed(0)} KiB)`
        : '';
      const pageInfo = usePaged && msg.ramPageStats
        ? ` | cold ${msg.ramPageStats.groupsFetched}g`
        : '';
      statsEl.textContent =
        `${mips} MIPS | guest ${fps} FPS (canvas ${cFps}) | vTime/wall ${ratio}x | worker CPU ${cpuPct}%${diskInfo}${pageInfo}`;
      return;
    }

    if (msg.type === 'speaker') {
      metrics.speakerState = { enabled: msg.enabled, hz: msg.hz };
      speakerEl.textContent = msg.enabled
        ? `speaker: ON (${msg.hz} Hz, host audio muted)`
        : 'speaker: off';
      return;
    }

    if (msg.type === 'bridge') {
      metrics.bridgeMessages.push(msg.message);
      bridgeEl.textContent = `bridge rx (${metrics.bridgeMessages.length}): ${msg.message}`;
      return;
    }

    if (msg.type === 'paused') {
      isPaused = true;
      clearPendingInputTimers();
      releaseLatchedModifiers(false);
      btnToggle.textContent = 'Resume';
      setStatus('Paused');
      return;
    }

    if (msg.type === 'resumed') {
      isPaused = false;
      btnToggle.textContent = 'Pause';
      setStatus('Running');
      return;
    }

    if (msg.type === 'resetDone') {
      clearError();
      clearPendingInputTimers();
      releaseLatchedModifiers(false);
      setStatus(isPaused ? 'Reset (Paused)' : 'Running (Reset)');
      return;
    }

    if (msg.type === 'disposed') {
      clearPendingInputTimers();
      releaseLatchedModifiers(false);
      mobileKbd.value = '';
      mobileKbd.blur();
      btnKbd.setAttribute('aria-expanded', 'false');
      if (worker) {
        worker.terminate();
        worker = null;
      }
      isDisposed = true;
      metrics.ready = false;
      setStatus('Disposed (memory released)');
      setInteractiveControlsEnabled(false);
      btnDispose.disabled = false;
      btnDispose.textContent = 'Reload';
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return;
    }

    if (msg.type === 'error') {
      metrics.errors.push(msg);
      setStatus('Guest halted on error');
      showError(`${msg.message}\n${msg.diagnostic ? JSON.stringify(msg.diagnostic, null, 2) : ''}`);
    }
  };

  worker.onerror = (ev) => {
    const errText = `Worker error: ${ev.message || 'unknown'}`;
    metrics.errors.push({ message: errText });
    setStatus('Worker error');
    showError(errText);
  };

  const reqSlowdown = Number(params.get('workerSlowdown') || '1');
  const workerSlowdown = Number.isFinite(reqSlowdown) && reqSlowdown >= 1 && reqSlowdown <= 16 ? reqSlowdown : 1;
  const pageBaseUrl = usePaged ? '/snapshots/ram-pages' : null;

  if (diskManifest) {
    worker.postMessage(
      {
        type: 'init',
        snapshot: snapBuf,
        diskManifest,
        diskBaseUrl: '/snapshots/disk-chunks',
        pageBaseUrl,
        deterministic: false,
        workerSlowdown,
        wasmMode,
      },
      [snapBuf],
    );
  } else {
    const transfers = diskBuf ? [snapBuf, diskBuf] : [snapBuf];
    worker.postMessage(
      { type: 'init', snapshot: snapBuf, disk: diskBuf, pageBaseUrl, deterministic: false, workerSlowdown, wasmMode },
      transfers,
    );
  }
}

// ---- Desktop Keyboard & Mouse Interaction ----

canvas.addEventListener('keydown', (e) => {
  if (!worker || isDisposed || isPaused) return;
  if (e.code === 'F5' || e.code === 'F12' || (e.metaKey && e.code === 'KeyR')) return;
  e.preventDefault();
  worker.postMessage({ type: 'keyDown', code: e.code });
});

canvas.addEventListener('keyup', (e) => {
  if (!worker || isDisposed || isPaused) return;
  e.preventDefault();
  worker.postMessage({ type: 'keyUp', code: e.code });
});

canvas.addEventListener('mousedown', (e) => {
  canvas.focus();
  if (!worker || isDisposed || isPaused) return;
  e.preventDefault();
  worker.postMessage({ type: 'mouseButton', button: e.button, pressed: true });
});

canvas.addEventListener('mouseup', (e) => {
  if (!worker || isDisposed || isPaused) return;
  e.preventDefault();
  worker.postMessage({ type: 'mouseButton', button: e.button, pressed: false });
});

canvas.addEventListener('contextmenu', (e) => e.preventDefault());

canvas.addEventListener('mousemove', (e) => {
  if (!worker || isDisposed || isPaused) return;
  let dx = 0;
  let dy = 0;
  if (document.pointerLockElement === canvas) {
    dx = e.movementX;
    dy = e.movementY;
  } else {
    if (lastPointerX !== null && lastPointerY !== null) {
      dx = e.clientX - lastPointerX;
      dy = e.clientY - lastPointerY;
    }
    lastPointerX = e.clientX;
    lastPointerY = e.clientY;
  }
  if (dx !== 0 || dy !== 0) {
    worker.postMessage({ type: 'mouseMove', dx, dy, wheel: 0 });
  }
});

canvas.addEventListener('mouseleave', () => {
  lastPointerX = null;
  lastPointerY = null;
});

canvas.addEventListener('wheel', (e) => {
  if (!worker || isDisposed || isPaused) return;
  e.preventDefault();
  const wheel = e.deltaY > 0 ? 1 : (e.deltaY < 0 ? -1 : 0);
  if (wheel !== 0) worker.postMessage({ type: 'mouseMove', dx: 0, dy: 0, wheel });
}, { passive: false });

// ---- Touch Pointer (Mouse drag + tap-click, or Pan when zoomed) ----

canvas.addEventListener('touchstart', (e) => {
  if (touchMode !== 'mouse' || !worker || isDisposed || isPaused) return;
  if (e.touches.length !== 1) {
    activeTouchId = null;
    return;
  }
  e.preventDefault();
  const t = e.changedTouches[0];
  activeTouchId = t.identifier;
  touchStartX = touchLastX = t.clientX;
  touchStartY = touchLastY = t.clientY;
  touchStartMs = performance.now();
  touchMoved = false;
}, { passive: false });

canvas.addEventListener('touchmove', (e) => {
  if (touchMode !== 'mouse' || activeTouchId === null || !worker || isDisposed || isPaused) return;
  let touch = null;
  for (const t of e.changedTouches) {
    if (t.identifier === activeTouchId) { touch = t; break; }
  }
  if (!touch) return;
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const scaleX = rect.width > 0 ? (canvas.width / rect.width) : 1;
  const scaleY = rect.height > 0 ? (canvas.height / rect.height) : 1;
  const rawDx = touch.clientX - touchLastX;
  const rawDy = touch.clientY - touchLastY;
  touchLastX = touch.clientX;
  touchLastY = touch.clientY;
  if (Math.hypot(touch.clientX - touchStartX, touch.clientY - touchStartY) > 8) {
    touchMoved = true;
  }
  const dx = Math.round(rawDx * scaleX);
  const dy = Math.round(rawDy * scaleY);
  if (dx !== 0 || dy !== 0) {
    worker.postMessage({ type: 'mouseMove', dx, dy, wheel: 0 });
  }
}, { passive: false });

canvas.addEventListener('touchend', (e) => {
  if (touchMode !== 'mouse' || activeTouchId === null) return;
  let ended = false;
  for (const t of e.changedTouches) {
    if (t.identifier === activeTouchId) { ended = true; break; }
  }
  if (!ended) return;
  e.preventDefault();
  activeTouchId = null;
  const elapsed = performance.now() - touchStartMs;
  if (!touchMoved && elapsed < 350 && worker && !isDisposed && !isPaused) {
    scheduleMouseClick(0);
  }
}, { passive: false });

canvas.addEventListener('touchcancel', () => {
  activeTouchId = null;
});

// ---- Soft Keyboard Input & Virtual Modifier Strip ----

mobileKbd.addEventListener('focus', () => {
  btnKbd.setAttribute('aria-expanded', 'true');
  btnKbd.classList.add('active');
});

mobileKbd.addEventListener('blur', () => {
  btnKbd.setAttribute('aria-expanded', 'false');
  btnKbd.classList.remove('active');
});

mobileKbd.addEventListener('keydown', (e) => {
  if (!worker || isDisposed || isPaused) return;
  if (e.key === 'Enter') {
    e.preventDefault();
    if (mobileKbd.value.length > 0) {
      const pending = mobileKbd.value;
      mobileKbd.value = '';
      sendAsciiText(pending + '\n');
    } else {
      sendSingleKeyTap('Enter');
    }
    return;
  }
  if (e.key === 'Backspace' && mobileKbd.value.length === 0) {
    e.preventDefault();
    sendSingleKeyTap('Backspace');
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    sendSingleKeyTap('Escape');
    return;
  }
  if (e.key === 'Tab') {
    e.preventDefault();
    sendSingleKeyTap('Tab');
    return;
  }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
    e.preventDefault();
    sendSingleKeyTap(e.key);
  }
});

mobileKbd.addEventListener('input', (e) => {
  if (!worker || isDisposed || isPaused) {
    mobileKbd.value = '';
    return;
  }
  if (e.isComposing) return;
  if (e.inputType === 'deleteContentBackward' && mobileKbd.value.length === 0) {
    sendSingleKeyTap('Backspace');
    return;
  }
  const text = mobileKbd.value;
  if (text.length > 0) {
    mobileKbd.value = '';
    sendAsciiText(text);
  }
});

mobileKbd.addEventListener('compositionend', () => {
  if (!worker || isDisposed || isPaused) {
    mobileKbd.value = '';
    return;
  }
  const text = mobileKbd.value;
  if (text.length > 0) {
    mobileKbd.value = '';
    sendAsciiText(text);
  }
});

btnKbd.addEventListener('click', () => {
  if (mobileKbd.disabled) return;
  if (document.activeElement === mobileKbd) {
    mobileKbd.blur();
  } else {
    mobileKbd.focus();
  }
});

btnSendEnter.addEventListener('click', () => {
  if (!worker || isDisposed || isPaused) return;
  if (mobileKbd.value.length > 0) {
    const pending = mobileKbd.value;
    mobileKbd.value = '';
    sendAsciiText(pending + '\n');
  } else {
    sendSingleKeyTap('Enter');
  }
});

for (const btn of vkeyButtons) {
  btn.addEventListener('click', () => {
    const code = btn.dataset.code;
    if (code) sendSingleKeyTap(code);
  });
}

for (const btn of vmodButtons) {
  btn.addEventListener('click', () => {
    if (!worker || isDisposed || isPaused) return;
    const mod = btn.dataset.mod;
    if (!mod) return;
    if (latchedMods.has(mod)) {
      latchedMods.delete(mod);
      btn.classList.remove('active');
      btn.setAttribute('aria-pressed', 'false');
      worker.postMessage({ type: 'keyUp', code: mod });
    } else {
      latchedMods.add(mod);
      btn.classList.add('active');
      btn.setAttribute('aria-pressed', 'true');
      worker.postMessage({ type: 'keyDown', code: mod });
    }
  });
}

btnTouchMode.addEventListener('click', () => {
  setTouchMode(touchMode === 'mouse' ? 'pan' : 'mouse');
});

btnRClick.addEventListener('click', () => {
  scheduleMouseClick(2);
});

btnZoom.addEventListener('click', () => {
  applyZoomIndex(zoomIndex + 1);
});

window.addEventListener('blur', () => {
  releaseLatchedModifiers(false);
  if (worker && !isDisposed) worker.postMessage({ type: 'releaseAllKeys' });
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    releaseLatchedModifiers(false);
    if (worker && !isDisposed) worker.postMessage({ type: 'releaseAllKeys' });
  }
});

window.addEventListener('pagehide', () => {
  clearPendingInputTimers();
  if (worker && !isDisposed) {
    worker.postMessage({ type: 'dispose' });
  }
});

// ---- Controls ----

btnToggle.addEventListener('click', () => {
  if (!worker || isDisposed) return;
  worker.postMessage({ type: isPaused ? 'resume' : 'pause' });
});

btnReset.addEventListener('click', () => {
  if (!worker || isDisposed) return;
  clearPendingInputTimers();
  releaseLatchedModifiers(false);
  worker.postMessage({ type: 'reset' });
});

btnDispose.addEventListener('click', () => {
  if (isDisposed) {
    bootEmulator().catch((err) => showError(err.message));
    return;
  }
  if (worker) {
    clearPendingInputTimers();
    releaseLatchedModifiers(false);
    btnDispose.disabled = true;
    worker.postMessage({ type: 'dispose' });
  }
});

btnPointer.addEventListener('click', () => {
  if (document.pointerLockElement === canvas) {
    document.exitPointerLock();
  } else if (canvas.requestPointerLock) {
    canvas.requestPointerLock();
  }
});

document.addEventListener('pointerlockchange', () => {
  btnPointer.textContent = document.pointerLockElement === canvas ? 'Unlock Mouse' : 'Lock Mouse';
});

setTouchMode('mouse');
applyZoomIndex(0);

// Expose minimal read-only telemetry, bridge push, & offline local buffer loader
window.__longmodeDemo = {
  getMetrics: () => metrics,
  pushBridgeData: (text) => {
    if (worker && !isDisposed) worker.postMessage({ type: 'pushBridgeData', text });
  },
  loadLocalBuffers: (snapBuf, diskBuf) => bootEmulator({ localSnapshotBuffer: snapBuf, localDiskBuffer: diskBuf }),
  setZoom: (id) => {
    const idx = ZOOM_LEVELS.findIndex((z) => z.id === id);
    if (idx >= 0) applyZoomIndex(idx);
  },
  setTouchMode,
};

bootEmulator().catch((err) => {
  setStatus('Startup failed');
  showError(err.stack || err.message);
});
