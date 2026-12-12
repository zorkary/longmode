import { gunzipBytes } from '../src/core/snapshot.js';

const canvas = document.getElementById('screen');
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

let worker = null;
let isPaused = false;
let isDisposed = false;
let lastPointerX = null;
let lastPointerY = null;

// Telemetry state exposed read-only for automated benchmarking
const metrics = {
  ready: false,
  ramProfile: '256',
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
  framesReceived: 0,
  latestStats: null,
  statsHistory: [],
  bridgeMessages: [],
  speakerState: { enabled: false, hz: 0 },
  errors: [],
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

async function bootEmulator({ localSnapshotBuffer = null, localDiskBuffer = null } = {}) {
  clearError();
  isDisposed = false;
  isPaused = false;
  metrics.ready = false;
  metrics.framesReceived = 0;
  metrics.statsHistory = [];
  metrics.bridgeMessages = [];
  metrics.errors = [];
  metrics.diskManifestBytes = 0;
  metrics.diskTransferBytes = 0;
  metrics.diskChunksFetched = 0;
  metrics.diskCachedBytes = 0;

  const params = new URLSearchParams(window.location.search);
  const ramParam = params.get('ram') || '256';
  const ramProfile = (ramParam === '128' || ramParam === '512') ? ramParam : '256';
  const diskMode = localDiskBuffer ? 'local' : (params.get('disk') === 'full' ? 'full' : 'chunked');
  metrics.ramProfile = ramProfile;
  metrics.diskMode = diskMode;

  const snapUrl = ramProfile === '512'
    ? '/snapshots/templeos-v503.tosnap.gz'
    : `/snapshots/templeos-v503-${ramProfile}m.tosnap.gz`;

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
    setStatus(`Fetching ${ramProfile} MiB snapshot & chunk manifest...`);
    const tFetch0 = performance.now();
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
    void tFetch0;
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
      setStatus(`Running ${msg.header.guest.os} ${msg.header.guest.version} (${ramLabel}, ${diskMode} disk)`);
      btnToggle.disabled = false;
      btnToggle.textContent = 'Pause';
      btnReset.disabled = false;
      btnDispose.disabled = false;
      btnDispose.textContent = 'Dispose';
      btnPointer.disabled = false;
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
      statsEl.textContent =
        `${mips} MIPS | guest ${fps} FPS (canvas ${cFps}) | vTime/wall ${ratio}x | worker CPU ${cpuPct}%${diskInfo}`;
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
      setStatus(isPaused ? 'Reset (Paused)' : 'Running (Reset)');
      return;
    }

    if (msg.type === 'disposed') {
      if (worker) {
        worker.terminate();
        worker = null;
      }
      isDisposed = true;
      metrics.ready = false;
      setStatus('Disposed (memory released)');
      btnToggle.disabled = true;
      btnReset.disabled = true;
      btnPointer.disabled = true;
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

  if (diskManifest) {
    worker.postMessage(
      {
        type: 'init',
        snapshot: snapBuf,
        diskManifest,
        diskBaseUrl: '/snapshots/disk-chunks',
        deterministic: false,
        workerSlowdown,
      },
      [snapBuf],
    );
  } else {
    const transfers = diskBuf ? [snapBuf, diskBuf] : [snapBuf];
    worker.postMessage(
      { type: 'init', snapshot: snapBuf, disk: diskBuf, deterministic: false, workerSlowdown },
      transfers,
    );
  }
}

// ---- Keyboard & Mouse Interaction ----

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

window.addEventListener('blur', () => {
  if (worker && !isDisposed) worker.postMessage({ type: 'releaseAllKeys' });
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden && worker && !isDisposed) {
    worker.postMessage({ type: 'releaseAllKeys' });
  }
});

// ---- Controls ----

btnToggle.addEventListener('click', () => {
  if (!worker || isDisposed) return;
  worker.postMessage({ type: isPaused ? 'resume' : 'pause' });
});

btnReset.addEventListener('click', () => {
  if (!worker || isDisposed) return;
  worker.postMessage({ type: 'reset' });
});

btnDispose.addEventListener('click', () => {
  if (isDisposed) {
    bootEmulator().catch((err) => showError(err.message));
    return;
  }
  if (worker) {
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

// Expose minimal read-only telemetry, bridge push, & offline local buffer loader
window.__longmodeDemo = {
  getMetrics: () => metrics,
  pushBridgeData: (text) => {
    if (worker && !isDisposed) worker.postMessage({ type: 'pushBridgeData', text });
  },
  loadLocalBuffers: (snapBuf, diskBuf) => bootEmulator({ localSnapshotBuffer: snapBuf, localDiskBuffer: diskBuf }),
};

bootEmulator().catch((err) => {
  setStatus('Startup failed');
  showError(err.stack || err.message);
});
