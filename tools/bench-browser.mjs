/**
 * Browser benchmark harness for longmode.
 *
 * Measures:
 * - Cold & warm startup through a USABLE guest (not just first pixels),
 *   separating transfer, decompression, restore, guest work, and display commit.
 * - True end-to-end input-to-visible-pixel latency across repeated trials
 *   (median, p95, min, max): counts green typed glyph pixels on C:/Home>
 *   and red filename output pixels on Dir; so clock ticks & cursor blink
 *   NEVER cause false triggers. Explicitly separates canvasCommitMs and
 *   rafPresentedMs display proxies (physical panel scanout not measured).
 * - Real guest frames vs distinct presented scene frames (bodyHash excluding
 *   top status clock bar), frame-time p50/p95/max, long stalls (>250/500/1000ms).
 * - Unmodified 3D games (Titanium & Varoom): startup-to-controllable-play,
 *   distinct scene updates, input-to-motion latency, sustained gameplay FPS,
 *   and comparable repeatable MP4 clips.
 * - Live browser 0xE9 bridge verification: fresh random challenge pushed
 *   through the Worker, computed by guest HolyC, and independently checked.
 * - Peak, steady, retained, and post-dispose Chrome RSS + main-thread heap
 *   across repeated load/play/reset/dispose cycles.
 * - Optional slow 4G network emulation (--slow-4g) to measure demand-loaded bytes.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const capDir = path.join(rootDir, 'captures');
const tmpDir = path.join(rootDir, 'tmp');
fs.mkdirSync(capDir, { recursive: true });
fs.mkdirSync(tmpDir, { recursive: true });

const argTagIdx = process.argv.indexOf('--tag');
const TAG = argTagIdx >= 0 ? process.argv[argTagIdx + 1] : 'bench';
const SKIP_MOBILE = process.argv.includes('--desktop-only');
const SLOW_4G = process.argv.includes('--slow-4g');
const RECORD_CLIPS = !process.argv.includes('--no-clips');
const RUN_BRIDGE = process.argv.includes('--bridge');
const EXTRA_QUERY_IDX = process.argv.indexOf('--query');
const EXTRA_QUERY = EXTRA_QUERY_IDX >= 0 ? process.argv[EXTRA_QUERY_IDX + 1] : '';

function findChromeBin() {
  if (process.env.CHROME_BIN && fs.existsSync(process.env.CHROME_BIN)) return process.env.CHROME_BIN;
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    path.join('/', 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Chrome/Chromium binary not found; set CHROME_BIN=/path/to/chrome');
}
const CHROME_BIN = findChromeBin();
const SERVER_PORT = 4188;
const CDP_PORT = 9238;
const BASE_URL = `http://127.0.0.1:${SERVER_PORT}/`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

function statsOf(values) {
  if (!values.length) return { count: 0, median: null, p95: null, min: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    median: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    min: Number(sorted[0].toFixed(1)),
    max: Number(sorted[sorted.length - 1].toFixed(1)),
  };
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.consoleErrors = [];
    this.transferBytesByUrl = new Map();
    this.requestUrlById = new Map();
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', reject);
      ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id !== undefined) {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(`CDP ${msg.error.message}`));
            else p.resolve(msg.result);
          }
        } else if (msg.method) {
          if (msg.method === 'Network.requestWillBeSent') {
            this.requestUrlById.set(msg.params.requestId, msg.params.request?.url || '');
          } else if (msg.method === 'Network.loadingFinished') {
            const url = this.requestUrlById.get(msg.params.requestId) || 'unknown';
            const prev = this.transferBytesByUrl.get(url) || 0;
            this.transferBytesByUrl.set(url, prev + (msg.params.encodedDataLength || 0));
          } else if (msg.method === 'Runtime.exceptionThrown') {
            this.consoleErrors.push(`Exception: ${msg.params?.exceptionDetails?.text}`);
          } else if (msg.method === 'Log.entryAdded' && msg.params?.entry?.level === 'error') {
            this.consoleErrors.push(`Log[${msg.params.entry.source}]: ${msg.params.entry.text}`);
          } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
            const text = (msg.params.args || []).map((a) => a.value ?? a.description).join(' ');
            this.consoleErrors.push(`Console: ${text}`);
          }
        }
      });
    });
  }

  resetNetworkTotals() {
    this.transferBytesByUrl.clear();
    this.requestUrlById.clear();
  }

  getTotalTransferBytes() {
    let sum = 0;
    for (const v of this.transferBytesByUrl.values()) sum += v;
    return sum;
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evalJs(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.text}`);
    }
    return res.result?.value;
  }

  async screenshot(outPath) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(outPath, Buffer.from(data, 'base64'));
  }

  async sendKey(code, key, delayMs = 35) {
    await this.send('Input.dispatchKeyEvent', { type: 'keyDown', code, key });
    await sleep(delayMs);
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', code, key });
    await sleep(delayMs);
  }

  async typeAscii(str, delayMs = 40) {
    const SHIFT_CHARS = {
      ':': 'Semicolon', '"': 'Quote', '#': 'Digit3', '(': 'Digit9', ')': 'Digit0',
      '{': 'BracketLeft', '}': 'BracketRight', '!': 'Digit1', '_': 'Minus',
      '+': 'Equal', '<': 'Comma', '>': 'Period', '?': 'Slash', '*': 'Digit8',
      '&': 'Digit7', '%': 'Digit5', '$': 'Digit4', '@': 'Digit2', '^': 'Digit6',
      '|': 'Backslash', '~': 'Backquote',
    };
    const PLAIN_CHARS = {
      ' ': 'Space', '\n': 'Enter', ';': 'Semicolon', '.': 'Period', '/': 'Slash',
      '-': 'Minus', '=': 'Equal', ',': 'Comma', "'": 'Quote', '[': 'BracketLeft',
      ']': 'BracketRight', '\\': 'Backslash',
    };

    for (const ch of str) {
      let code = null;
      let shift = false;
      let key = ch === '\n' ? 'Enter' : ch;
      if (ch >= 'a' && ch <= 'z') code = `Key${ch.toUpperCase()}`;
      else if (ch >= 'A' && ch <= 'Z') { code = `Key${ch}`; shift = true; }
      else if (ch >= '0' && ch <= '9') code = `Digit${ch}`;
      else if (SHIFT_CHARS[ch]) { code = SHIFT_CHARS[ch]; shift = true; }
      else if (PLAIN_CHARS[ch]) code = PLAIN_CHARS[ch];
      else throw new Error(`Unsupported char in CDP typeAscii: ${JSON.stringify(ch)}`);

      if (shift) {
        await this.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'ShiftLeft', key: 'Shift' });
        await sleep(12);
      }
      await this.send('Input.dispatchKeyEvent', { type: 'keyDown', code, key });
      await sleep(delayMs);
      await this.send('Input.dispatchKeyEvent', { type: 'keyUp', code, key });
      if (shift) {
        await sleep(12);
        await this.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'ShiftLeft', key: 'Shift' });
      }
      await sleep(delayMs);
    }
  }

  close() {
    if (this.ws) this.ws.close();
  }
}

async function getCdpWsUrl(port) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
      const targets = await resp.json();
      const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      if (page) return page.webSocketDebuggerUrl;
    } catch {}
    await sleep(200);
  }
  throw new Error('Timed out waiting for Chrome CDP endpoint');
}

function getProcessTreeRssMb(rootPid) {
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,ppid=,rss='], { encoding: 'utf8' });
    const procs = [];
    for (const line of out.trim().split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)$/);
      if (m) procs.push({ pid: Number(m[1]), ppid: Number(m[2]), rssKb: Number(m[3]) });
    }
    const tree = new Set([rootPid]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const p of procs) {
        if (tree.has(p.ppid) && !tree.has(p.pid)) { tree.add(p.pid); changed = true; }
      }
    }
    let totalKb = 0;
    let maxChildKb = 0;
    for (const p of procs) {
      if (tree.has(p.pid)) {
        totalKb += p.rssKb;
        if (p.pid !== rootPid && p.rssKb > maxChildKb) maxChildKb = p.rssKb;
      }
    }
    return {
      processCount: tree.size,
      totalRssMb: Number((totalKb / 1024).toFixed(1)),
      largestRendererOrWorkerRssMb: Number((maxChildKb / 1024).toFixed(1)),
    };
  } catch {
    return null;
  }
}

async function getPerfMemMb(cdp) {
  const { metrics } = await cdp.send('Performance.getMetrics');
  const map = Object.fromEntries(metrics.map((m) => [m.name, m.value]));
  return {
    jsHeapUsedMb: Number(((map.JSHeapUsedSize || 0) / 1048576).toFixed(2)),
    jsHeapTotalMb: Number(((map.JSHeapTotalSize || 0) / 1048576).toFixed(2)),
  };
}

// Page-side visual probe injected via CDP Runtime.evaluate ONLY during benchmarks.
// Wraps CanvasRenderingContext2D.prototype.putImageData to measure:
//  1) distinct presented scene frames (bodyHash over y=12..472, immune to top clock bar)
//  2) green command-line glyph pixels (left pane x=8..310, y=220..465, immune to cursor blink)
//  3) red Dir; listing filename pixels (left pane x=8..310, y=280..465)
//  4) exact canvasCommitMs + rafPresentedMs display proxies
const INSTALL_PROBE_JS = `(() => {
  if (window.__probe) return true;
  const origPut = CanvasRenderingContext2D.prototype.putImageData;
  const probe = {
    commits: 0,
    distinctSceneFrames: 0,
    lastBodyHash: 0,
    sceneCommitTimes: [],
    lastGreenCount: 0,
    lastRedCount: 0,
    waiters: [],
    resetWindow() {
      this.commits = 0;
      this.distinctSceneFrames = 0;
      this.sceneCommitTimes = [];
    },
    waitFor(predicate, timeoutMs = 15000) {
      return new Promise((resolve, reject) => {
        const start = performance.now();
        const timer = setTimeout(() => {
          const idx = this.waiters.indexOf(entry);
          if (idx >= 0) this.waiters.splice(idx, 1);
          reject(new Error('Visual probe timed out'));
        }, timeoutMs);
        const entry = { predicate, start, timer, resolve };
        this.waiters.push(entry);
      });
    },
  };

  function inspectPixels(data, w, h) {
    let bodyHash = 2166136261;
    let green = 0;
    let red = 0;
    // Hash body (y = 12..472, stride 8px) - excludes top clock bar y < 12
    for (let y = 12; y < h - 8; y += 2) {
      const row = y * w * 4;
      for (let x = 0; x < w; x += 4) {
        const i = row + x * 4;
        bodyHash ^= data[i] ^ (data[i + 1] << 8) ^ (data[i + 2] << 16);
        bodyHash = Math.imul(bodyHash, 16777619);
      }
    }
    // Count green prompt glyphs & red filename pixels in left terminal pane
    for (let y = 220; y < h - 12; y++) {
      const row = y * w * 4;
      for (let x = 8; x < 312; x++) {
        const i = row + x * 4;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        if (g > 120 && r < 40 && b < 40) green++;
        else if (y >= 280 && r > 120 && g < 40 && b < 40) red++;
      }
    }
    return { bodyHash: bodyHash >>> 0, green, red };
  }

  CanvasRenderingContext2D.prototype.putImageData = function(imgData, dx, dy) {
    const res = origPut.apply(this, arguments);
    if (this.canvas && this.canvas.id === 'screen' && imgData && imgData.width === 640 && imgData.height === 480) {
      const now = performance.now();
      probe.commits++;
      const info = inspectPixels(imgData.data, 640, 480);
      const sceneChanged = info.bodyHash !== probe.lastBodyHash;
      if (sceneChanged) {
        probe.lastBodyHash = info.bodyHash;
        probe.distinctSceneFrames++;
        probe.sceneCommitTimes.push(now);
      }
      probe.lastGreenCount = info.green;
      probe.lastRedCount = info.red;

      for (let i = probe.waiters.length - 1; i >= 0; i--) {
        const w = probe.waiters[i];
        if (w.predicate(info, sceneChanged)) {
          probe.waiters.splice(i, 1);
          clearTimeout(w.timer);
          const commitMs = now - w.start;
          requestAnimationFrame((rafTs) => {
            const rafMs = Math.max(commitMs, performance.now() - w.start);
            w.resolve({ commitMs, rafMs, info });
          });
        }
      }
    }
    return res;
  };
  window.__probe = probe;
  return true;
})()`;

function summarizeStatsHistory(samples, sceneCommitTimes) {
  if (!samples.length) return null;
  const avg = (fn) => samples.reduce((s, x) => s + fn(x), 0) / samples.length;
  const max = (fn) => Math.max(...samples.map(fn));
  const frameIntervals = [];
  for (let i = 1; i < sceneCommitTimes.length; i++) {
    frameIntervals.push(sceneCommitTimes[i] - sceneCommitTimes[i - 1]);
  }
  const longStallsOver250 = frameIntervals.filter((dt) => dt > 250).length;
  const longStallsOver500 = frameIntervals.filter((dt) => dt > 500).length;
  const longStallsOver1000 = frameIntervals.filter((dt) => dt > 1000).length;
  const totalWindowSec = sceneCommitTimes.length >= 2
    ? (sceneCommitTimes[sceneCommitTimes.length - 1] - sceneCommitTimes[0]) / 1000
    : (samples.length * 0.5);

  return {
    sampleCount: samples.length,
    avgIps: Math.round(avg((x) => x.ips)),
    avgMips: Number((avg((x) => x.ips) / 1e6).toFixed(2)),
    avgGuestFps: Number(avg((x) => x.fps).toFixed(2)),
    avgCanvasFps: Number(avg((x) => x.canvasFps ?? x.fps).toFixed(2)),
    distinctSceneFrames: sceneCommitTimes.length,
    distinctSceneFps: Number((sceneCommitTimes.length > 1 ? (sceneCommitTimes.length - 1) / Math.max(totalWindowSec, 0.001) : 0).toFixed(2)),
    frameTimeMs: statsOf(frameIntervals),
    longStalls: { over250ms: longStallsOver250, over500ms: longStallsOver500, over1000ms: longStallsOver1000 },
    avgVirtualTimeRatio: Number(avg((x) => x.virtualTimeRatio).toFixed(3)),
    avgWorkerCpuPct: Number(avg((x) => x.workerCpuPct).toFixed(1)),
    maxWorkerCpuPct: Number(max((x) => x.workerCpuPct).toFixed(1)),
  };
}

async function waitReady(cdp, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await cdp.evalJs('Boolean(window.__longmodeDemo?.getMetrics()?.ready && window.__longmodeDemo?.getMetrics()?.framesReceived > 0)');
    if (ready) return;
    await sleep(100);
  }
  throw new Error('Timed out waiting for ready + first frame');
}

async function buildUrl(cpuRate) {
  const params = new URLSearchParams(EXTRA_QUERY);
  if (cpuRate > 1) params.set('workerSlowdown', String(cpuRate));
  const qs = params.toString();
  return qs ? `${BASE_URL}?${qs}` : BASE_URL;
}

async function runScenario(cdp, chromePid, { name, width, height, dpr, mobile, cpuRate, recordClips = false }) {
  console.log(`\n================ BENCH SCENARIO [${TAG}]: ${name} ================`);
  cdp.consoleErrors.length = 0;

  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile });
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  if (SLOW_4G) {
    // Controlled Slow 4G: 1.6 Mbps down, 750 Kbps up, 150 ms RTT
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 150,
      downloadThroughput: (1.6 * 1024 * 1024) / 8,
      uploadThroughput: (750 * 1024) / 8,
    });
  } else {
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
    });
  }

  // Install probe BEFORE script runs on navigation so frame 0 is also observed
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INSTALL_PROBE_JS });

  // ---- COLD STARTUP THROUGH USABLE GUEST ----
  cdp.resetNetworkTotals();
  const navUrl = await buildUrl(cpuRate);
  const tCold0 = performance.now();
  await cdp.send('Page.navigate', { url: navUrl });
  await waitReady(cdp, SLOW_4G ? 240000 : (cpuRate > 1 ? 120000 : 60000));
  const firstPixelsWallMs = performance.now() - tCold0;

  // Focus canvas and send a real probe keystroke to prove the guest is ACTUALLY USABLE
  await cdp.evalJs('document.getElementById("screen").focus()');
  const baseGreenCold = await cdp.evalJs('window.__probe.lastGreenCount');
  const coldWaitPromise = cdp.evalJs(`window.__probe.waitFor((info) => info.green >= ${baseGreenCold + 8}, ${cpuRate > 1 ? 30000 : 12000})`);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'KeyA', key: 'a' });
  await sleep(30);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'KeyA', key: 'a' });
  const coldProbeResult = await coldWaitPromise;
  const coldUsableWallMs = performance.now() - tCold0;
  const coldTransferBytes = cdp.getTotalTransferBytes();

  const coldStartupMetrics = await cdp.evalJs(`(() => {
    const m = window.__longmodeDemo.getMetrics();
    return {
      ramProfile: m.ramProfile || '512',
      ramSize: m.ramSize || 0,
      fetchSnapshotMs: Number(m.fetchSnapshotMs.toFixed(1)),
      fetchDiskMs: Number(m.fetchDiskMs.toFixed(1)),
      decompressDiskMs: Number(m.decompressDiskMs.toFixed(1)),
      workerInitMs: Number(m.workerInitMs.toFixed(1)),
      firstFrameMs: Number(m.firstFrameMs.toFixed(1)),
      snapshotTransferBytes: m.snapshotTransferBytes,
      diskManifestBytes: m.diskManifestBytes || 0,
      diskTransferBytes: m.diskTransferBytes,
      diskChunksFetched: m.diskChunksFetched || 0,
      diskMode: m.diskMode || 'preload',
    };
  })()`);
  const coldStartup = {
    ...coldStartupMetrics,
    firstPixelsWallMs: Number(firstPixelsWallMs.toFixed(1)),
    usableGuestWallMs: Number(coldUsableWallMs.toFixed(1)),
    probeKeyCommitMs: Number(coldProbeResult.commitMs.toFixed(1)),
    probeKeyRafMs: Number(coldProbeResult.rafMs.toFixed(1)),
    networkTransferBytesThroughPrompt: coldTransferBytes + (coldStartupMetrics.diskMode === 'chunked' ? coldStartupMetrics.diskTransferBytes : 0),
  };
  console.log('Cold startup:', JSON.stringify(coldStartup));

  // ---- WARM RESET THROUGH USABLE GUEST ----
  const tWarm0 = performance.now();
  await cdp.evalJs('document.getElementById("btn-reset").click()');
  // Wait for async resetDone status update cleanly
  for (let i = 0; i < 100; i++) {
    const st = await cdp.evalJs('document.getElementById("status").textContent');
    if (st && st.includes('Reset')) break;
    await sleep(25);
  }
  await cdp.evalJs('document.getElementById("screen").focus()');
  const baseGreenWarm = await cdp.evalJs('window.__probe.lastGreenCount');
  const warmWaitPromise = cdp.evalJs(`window.__probe.waitFor((info) => info.green >= ${baseGreenWarm + 8}, ${cpuRate > 1 ? 30000 : 12000})`);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'KeyB', key: 'b' });
  await sleep(30);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'KeyB', key: 'b' });
  const warmProbeResult = await warmWaitPromise;
  const warmUsableWallMs = performance.now() - tWarm0;
  const warmReset = {
    usableGuestWallMs: Number(warmUsableWallMs.toFixed(1)),
    probeKeyCommitMs: Number(warmProbeResult.commitMs.toFixed(1)),
    probeKeyRafMs: Number(warmProbeResult.rafMs.toFixed(1)),
  };
  console.log('Warm reset:', JSON.stringify(warmReset));

  // Reset cleanly before repeated typing trials
  await cdp.evalJs('document.getElementById("btn-reset").click()');
  await sleep(cpuRate > 1 ? 1500 : 500);
  await cdp.evalJs('document.getElementById("screen").focus()');

  // ---- TRUE END-TO-END INPUT LATENCY (10 REPEATED CHARACTER TRIALS) ----
  const trialLetters = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'];
  const keyCommitLatencies = [];
  const keyRafLatencies = [];
  for (const ch of trialLetters) {
    const prevGreen = await cdp.evalJs('window.__probe.lastGreenCount');
    const waitP = cdp.evalJs(`window.__probe.waitFor((info) => info.green >= ${prevGreen + 8}, ${cpuRate > 1 ? 15000 : 8000})`);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', code: `Key${ch.toUpperCase()}`, key: ch });
    await sleep(25);
    await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', code: `Key${ch.toUpperCase()}`, key: ch });
    const res = await waitP;
    keyCommitLatencies.push(res.commitMs);
    keyRafLatencies.push(res.rafMs);
    await sleep(cpuRate > 1 ? 200 : 80);
  }
  const typingLatency = {
    trials: trialLetters.length,
    note: 'End-to-end from CDP keyDown dispatch to green prompt glyph pixels appearing in canvas putImageData (canvasCommitMs) and subsequent requestAnimationFrame (rafPresentedMs). Physical monitor scanout not measured.',
    canvasCommitMs: statsOf(keyCommitLatencies),
    rafPresentedMs: statsOf(keyRafLatencies),
  };
  console.log('Typing latency (10 trials):', JSON.stringify(typingLatency.canvasCommitMs), 'RAF:', JSON.stringify(typingLatency.rafPresentedMs));

  // ---- IDLE MEASUREMENT (5 SECONDS) ----
  await cdp.evalJs('document.getElementById("btn-reset").click()');
  await sleep(cpuRate > 1 ? 1500 : 600);
  await cdp.evalJs('window.__longmodeDemo.getMetrics().statsHistory.length = 0; window.__probe.resetWindow();');
  await sleep(5000);
  const idleSamples = await cdp.evalJs('window.__longmodeDemo.getMetrics().statsHistory.slice()');
  const idleSceneTimes = await cdp.evalJs('window.__probe.sceneCommitTimes.slice()');
  const idleSummary = summarizeStatsHistory(idleSamples, idleSceneTimes);
  const memSteady = await getPerfMemMb(cdp);
  const rssSteady = getProcessTreeRssMb(chromePid);
  console.log('Idle:', JSON.stringify(idleSummary), 'RSS:', JSON.stringify(rssSteady));

  // ---- DIR; COMMAND-TO-VISIBLE-OUTPUT LATENCY ----
  await cdp.evalJs('document.getElementById("screen").focus()');
  await cdp.typeAscii('Dir;', cpuRate > 1 ? 100 : 35);
  await sleep(cpuRate > 1 ? 600 : 200);
  const redBeforeDir = await cdp.evalJs('window.__probe.lastRedCount');
  const dirWaitP = cdp.evalJs(`window.__probe.waitFor((info) => info.red >= ${redBeforeDir + 150}, ${cpuRate > 1 ? 20000 : 8000})`);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', code: 'Enter', key: 'Enter' });
  await sleep(30);
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', code: 'Enter', key: 'Enter' });
  const dirVisRes = await dirWaitP;
  const bytesAfterDir = cdp.getTotalTransferBytes();
  const dirDiskInfo = await cdp.evalJs(`(() => { const m = window.__longmodeDemo.getMetrics(); return { diskMode: m.diskMode, diskChunksFetched: m.diskChunksFetched || 0, diskTransferBytes: m.diskTransferBytes || 0 }; })()`);
  const dirLatency = {
    canvasCommitMs: Number(dirVisRes.commitMs.toFixed(1)),
    rafPresentedMs: Number(dirVisRes.rafMs.toFixed(1)),
    networkTransferBytesThroughDir: bytesAfterDir + (dirDiskInfo.diskMode === 'chunked' ? dirDiskInfo.diskTransferBytes : 0),
    diskChunksFetched: dirDiskInfo.diskChunksFetched,
    diskBytesFetched: dirDiskInfo.diskTransferBytes,
  };
  await cdp.screenshot(path.join(capDir, `${TAG}-${name}-dir.png`));
  console.log('Dir; Enter->visible listing:', JSON.stringify(dirLatency));

  // ---- LIVE BROWSER 0xE9 BRIDGE + DISK CHUNKS/RESET + CONTROLS PROOF (DESKTOP WHEN --bridge) ----
  let bridgeProof = null;
  let browserControlsProof = null;
  if (RUN_BRIDGE && name === 'desktop') {
    await cdp.evalJs('document.getElementById("btn-reset").click()');
    await sleep(600);
    await cdp.evalJs('document.getElementById("screen").focus()');
    const a = 100 + Math.floor(Math.random() * 800);
    const b = 100 + Math.floor(Math.random() * 800);
    const nonce = crypto.randomBytes(4).toString('hex');
    const expectedSum = a * 17 + b;
    const payload = `${a},${b},${nonce}\n`;
    await cdp.evalJs(`window.__longmodeDemo.pushBridgeData(${JSON.stringify(payload)})`);
    const hc =
      'U0 T(){U8 bf[64];I64 c,i=0;while(c=InU8(0xE9)){if(c==10)break;if(i<60)bf[i++]=c;}bf[i]=0;' +
      'I64 a=0,b=0,k=0;while(bf[k]>=48&&bf[k]<=57)a=a*10+(bf[k++]-48);k++;' +
      'while(bf[k]>=48&&bf[k]<=57)b=b*10+(bf[k++]-48);k++;' +
      'FileWrite("C:/Tmp/BRW.TXT","BRW_OK",6);U8 *r=FileRead("C:/Tmp/BRW.TXT");' +
      'U8 out[96];StrPrint(out,"RES=%d:%s:%s\\n",a*17+b,bf+k,r);' +
      'U8 *p=out;while(*p)OutU8(0xE9,*p++);Free(r);Snd(44);Sleep(60);Snd(0);}T;\n';
    await cdp.typeAscii(hc, 25);
    const deadline = Date.now() + 12000;
    let msgs = [];
    let sawSpeakerOn = false;
    while (Date.now() < deadline) {
      const snapSt = await cdp.evalJs('({ msgs: window.__longmodeDemo.getMetrics().bridgeMessages.slice(), spk: window.__longmodeDemo.getMetrics().speakerState })');
      msgs = snapSt.msgs;
      if (snapSt.spk?.enabled) sawSpeakerOn = true;
      if (msgs.length > 0 && !snapSt.spk?.enabled) break;
      await sleep(100);
    }
    const expectedMsg = `RES=${expectedSum}:${nonce}:BRW_OK`;
    bridgeProof = {
      sentPayload: payload.trim(),
      expectedMsg,
      receivedMsgs: msgs,
      verified: msgs.includes(expectedMsg),
    };
    console.log('Browser 0xE9 bridge proof:', JSON.stringify(bridgeProof));
    if (!bridgeProof.verified) {
      throw new Error(`Browser 0xE9 bridge proof failed: expected ${expectedMsg}, got ${JSON.stringify(msgs)}`);
    }

    // Exercise real demand-loaded chunk reads via Dir("D:/Demo/Games");
    await cdp.typeAscii('Dir("D:/Demo/Games");\n', 25);
    await sleep(1800);
    const afterDiskDirMetrics = await cdp.evalJs('({ chunks: window.__longmodeDemo.getMetrics().diskChunksFetched, bytes: window.__longmodeDemo.getMetrics().diskTransferBytes, reads: window.__longmodeDemo.getMetrics().latestStats?.diskReads || 0 })');

    // Exercise mouse move over actual canvas center + pause/resume + blur focus-loss release + disk reset verification
    const rect = await cdp.evalJs('(() => { const r = document.getElementById("screen").getBoundingClientRect(); return { cx: Math.round(r.left + r.width / 2), cy: Math.round(r.top + r.height / 2) }; })()');
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.cx, y: rect.cy });
    await sleep(60);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.cx + 40, y: rect.cy + 20 });
    await sleep(60);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect.cx + 75, y: rect.cy - 15 });
    await sleep(400);
    const irq12AfterMouse = await cdp.evalJs('window.__longmodeDemo.getMetrics().latestStats?.irq12Count || 0');

    await cdp.evalJs('window.dispatchEvent(new Event("blur"))');
    await cdp.evalJs('document.getElementById("btn-toggle").click()'); // Pause
    await sleep(300);
    const pausedStatus = await cdp.evalJs('document.getElementById("status").textContent');
    await cdp.evalJs('document.getElementById("btn-toggle").click()'); // Resume
    await sleep(300);
    const resumedStatus = await cdp.evalJs('document.getElementById("status").textContent');

    // Reset and confirm C:/Tmp/BRW.TXT is gone!
    await cdp.evalJs('window.__longmodeDemo.getMetrics().bridgeMessages.length = 0; document.getElementById("btn-reset").click();');
    await sleep(800);
    await cdp.evalJs('document.getElementById("screen").focus()');
    await cdp.typeAscii('OutU8(0xE9,48+(FileFind("C:/Tmp/BRW.TXT")!=NULL));OutU8(0xE9,10);\n', 25);
    let postResetMsgs = [];
    for (let i = 0; i < 40; i++) {
      postResetMsgs = await cdp.evalJs('window.__longmodeDemo.getMetrics().bridgeMessages.slice()');
      if (postResetMsgs.length > 0) break;
      await sleep(150);
    }
    browserControlsProof = {
      sawSpeakerOn,
      afterDiskDirMetrics,
      irq12AfterMouse,
      pausedStatus,
      resumedStatus,
      postResetFileFindMsgs: postResetMsgs,
      diskResetVerified: postResetMsgs.includes('0'),
    };
    console.log('Browser controls & disk reset proof:', JSON.stringify(browserControlsProof));
    if (!browserControlsProof.diskResetVerified) {
      throw new Error(`Browser disk reset proof failed: got ${JSON.stringify(postResetMsgs)}`);
    }
  }

  // ---- 3D GAME WORKLOAD RUNNER (TITANIUM & VAROOM) ----
  async function runGame(gameTag, includeCmd, { waitAfterIncludeMs, dismissKeys, durationMs, record }) {
    console.log(`Launching unmodified ${gameTag} on ${name}...`);
    await cdp.evalJs('document.getElementById("btn-reset").click()');
    await sleep(cpuRate > 1 ? 2200 : 600);
    await cdp.evalJs('document.getElementById("screen").focus()');
    await sleep(150);

    const tLaunch0 = performance.now();
    await cdp.typeAscii(includeCmd, cpuRate > 1 ? 90 : 30);
    await sleep(waitAfterIncludeMs);
    for (const [kCode, kKey] of dismissKeys) {
      await cdp.sendKey(kCode, kKey, cpuRate > 1 ? 110 : 50);
      await sleep(cpuRate > 1 ? 3000 : 900);
    }
    const startupToControllableMs = performance.now() - tLaunch0;
    const gDiskStart = await cdp.evalJs('({ diskMode: window.__longmodeDemo.getMetrics().diskMode, chunks: window.__longmodeDemo.getMetrics().diskChunksFetched || 0, bytes: window.__longmodeDemo.getMetrics().diskTransferBytes || 0 })');
    const bytesThroughGameStart = cdp.getTotalTransferBytes() + (gDiskStart.diskMode === 'chunked' ? gDiskStart.bytes : 0);

    // Measure input-to-motion latency (3 steering probes)
    const motionCommitLatencies = [];
    const motionRafLatencies = [];
    const probeKeys = ['ArrowRight', 'ArrowLeft', 'Space'];
    for (const pk of probeKeys) {
      try {
        const waitP = cdp.evalJs(`window.__probe.waitFor((info, changed) => changed, ${cpuRate > 1 ? 15000 : 6000})`);
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', code: pk, key: pk === 'Space' ? ' ' : pk });
        const res = await waitP;
        motionCommitLatencies.push(res.commitMs);
        motionRafLatencies.push(res.rafMs);
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', code: pk, key: pk === 'Space' ? ' ' : pk });
        await sleep(150);
      } catch {
        await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', code: pk, key: pk === 'Space' ? ' ' : pk });
      }
    }

    // Sustained gameplay window with repeatable steering + optional MP4 clip
    await cdp.evalJs('window.__longmodeDemo.getMetrics().statsHistory.length = 0; window.__probe.resetWindow();');
    const recDir = path.join(tmpDir, `clip-${TAG}-${name}-${gameTag}`);
    if (record) {
      fs.rmSync(recDir, { recursive: true, force: true });
      fs.mkdirSync(recDir, { recursive: true });
    }

    const tPlay0 = performance.now();
    const steerKeys = ['ArrowUp', 'ArrowRight', 'ArrowLeft', 'Space'];
    let step = 0;
    let recIdx = 0;
    while (performance.now() - tPlay0 < durationMs) {
      const k = steerKeys[step++ % steerKeys.length];
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', code: k, key: k === 'Space' ? ' ' : k });
      await sleep(160);
      if (record && recIdx < 60) {
        await cdp.screenshot(path.join(recDir, `f-${String(recIdx++).padStart(3, '0')}.png`));
      }
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', code: k, key: k === 'Space' ? ' ' : k });
      await sleep(60);
    }

    const gSamples = await cdp.evalJs('window.__longmodeDemo.getMetrics().statsHistory.slice()');
    const gSceneTimes = await cdp.evalJs('window.__probe.sceneCommitTimes.slice()');
    const gSummary = summarizeStatsHistory(gSamples, gSceneTimes);
    const rssGame = getProcessTreeRssMb(chromePid);
    await cdp.screenshot(path.join(capDir, `${TAG}-${name}-${gameTag}.png`));

    let clipPath = null;
    if (record && recIdx >= 10) {
      clipPath = path.join(capDir, `${TAG}-${gameTag}.mp4`);
      execFileSync('ffmpeg', [
        '-y', '-framerate', '5',
        '-i', path.join(recDir, 'f-%03d.png'),
        '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '22',
        clipPath,
      ], { stdio: 'ignore' });
      console.log(`Saved clip ${clipPath} (${fs.statSync(clipPath).size} bytes)`);
    }

    const out = {
      startupToControllableMs: Number(startupToControllableMs.toFixed(1)),
      networkTransferBytesThroughGameStart: bytesThroughGameStart,
      inputToMotionCanvasCommitMs: statsOf(motionCommitLatencies),
      inputToMotionRafMs: statsOf(motionRafLatencies),
      ...gSummary,
      chromeRssMb: rssGame,
      clipPath,
    };
    console.log(`3D Game ${gameTag} (${name}):`, JSON.stringify({
      mips: out.avgMips, guestFps: out.avgGuestFps, distinctFps: out.distinctSceneFps,
      frameP50: out.frameTimeMs.median, frameP95: out.frameTimeMs.p95,
      motionP50: out.inputToMotionCanvasCommitMs.median,
    }));
    return out;
  }

  const titanium = await runGame('titanium', '#include "C:/Apps/Titanium/Run.HC.Z";\n', {
    waitAfterIncludeMs: cpuRate > 1 ? 16000 : 3500,
    dismissKeys: [['Space', ' '], ['Enter', 'Enter']],
    durationMs: cpuRate > 1 ? 20000 : 10000,
    record: recordClips,
  });

  const varoom = await runGame('varoom', '#include "C:/Demo/Games/Varoom.HC.Z";\n', {
    waitAfterIncludeMs: cpuRate > 1 ? 16000 : 3500,
    dismissKeys: [['Space', ' ']],
    durationMs: cpuRate > 1 ? 20000 : 10000,
    record: recordClips,
  });

  // ---- REPEATED LOAD/RESET/DISPOSE MEMORY CYCLES (DESKTOP) ----
  let lifecycleCycles = null;
  if (name === 'desktop') {
    lifecycleCycles = [];
    for (let cycle = 1; cycle <= 2; cycle++) {
      const beforeDisposeRss = getProcessTreeRssMb(chromePid);
      await cdp.evalJs('document.getElementById("btn-dispose").click()');
      await sleep(1000);
      const afterDisposeRss = getProcessTreeRssMb(chromePid);
      const afterDisposeHeap = await getPerfMemMb(cdp);
      if (cycle === 1) {
        // Reload from disposed state to test repeated cycle!
        await cdp.evalJs('document.getElementById("btn-dispose").click()');
        await waitReady(cdp, 60000);
        await sleep(800);
      }
      const afterReloadRss = cycle === 1 ? getProcessTreeRssMb(chromePid) : null;
      lifecycleCycles.push({ cycle, beforeDisposeRss, afterDisposeRss, afterDisposeHeap, afterReloadRss });
    }
    console.log('Repeated dispose/reload cycles:', JSON.stringify(lifecycleCycles));
  }

  const workerErrors = await cdp.evalJs('window.__longmodeDemo.getMetrics().errors');
  return {
    name,
    viewport: { width, height, dpr, mobile, cpuThrottleRate: cpuRate, slow4g: SLOW_4G },
    coldStartup,
    warmReset,
    typingLatency,
    idle: idleSummary,
    dirLatency,
    bridgeProof,
    browserControlsProof,
    titanium,
    varoom,
    mainThreadHeapMb: memSteady,
    chromeRssSteadyMb: rssSteady,
    lifecycleCycles,
    cspAndConsoleErrors: [...cdp.consoleErrors],
    workerErrors,
  };
}

const server = spawn('node', [path.join(rootDir, 'browser', 'server.mjs'), String(SERVER_PORT)], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
await sleep(700);

const profDir = path.join(tmpDir, `chrome-bench-v2-${TAG}`);
fs.rmSync(profDir, { recursive: true, force: true });
fs.mkdirSync(profDir, { recursive: true });

const chrome = spawn(CHROME_BIN, [
  '--headless=new',
  `--remote-debugging-port=${CDP_PORT}`,
  '--remote-debugging-address=127.0.0.1',
  `--user-data-dir=${profDir}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-background-timer-throttling',
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

let cdp = null;
try {
  const wsUrl = await getCdpWsUrl(CDP_PORT);
  cdp = new CdpClient(wsUrl);
  await cdp.connect();
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Log.enable');
  await cdp.send('Network.enable');
  await cdp.send('Performance.enable');

  const baselineRssMb = getProcessTreeRssMb(chrome.pid);
  const desktop = await runScenario(cdp, chrome.pid, {
    name: 'desktop',
    width: 1280,
    height: 900,
    dpr: 1,
    mobile: false,
    cpuRate: 1,
    recordClips: RECORD_CLIPS,
  });

  let mobile = null;
  if (!SKIP_MOBILE) {
    mobile = await runScenario(cdp, chrome.pid, {
      name: 'mobile-448x997-4x',
      width: 448,
      height: 997,
      dpr: 3,
      mobile: true,
      cpuRate: 4,
      recordClips: false,
    });
  }

  const out = {
    tag: TAG,
    measuredAt: new Date().toISOString(),
    environment: 'Local macOS Apple Silicon host running headless Google Chrome. Mobile 448x997 DPR 3 is Chrome DevTools emulation + 25% Worker duty-cycle slowdown (Chromium CDP rejects throttling Dedicated Workers). Physical handset NOT measured.',
    baselineChromeRssMb: baselineRssMb,
    desktop,
    mobileEmulated: mobile,
  };

  const outFile = path.join(tmpDir, `browser-bench-${TAG}.json`);
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n');
  console.log(`\nSaved benchmark results to ${outFile}`);

  if (desktop.cspAndConsoleErrors.length || desktop.workerErrors.length) {
    throw new Error(`Desktop errors: ${JSON.stringify({ csp: desktop.cspAndConsoleErrors, worker: desktop.workerErrors })}`);
  }
  if (mobile && (mobile.cspAndConsoleErrors.length || mobile.workerErrors.length)) {
    throw new Error(`Mobile errors: ${JSON.stringify({ csp: mobile.cspAndConsoleErrors, worker: mobile.workerErrors })}`);
  }
} finally {
  if (cdp) cdp.close();
  chrome.kill('SIGTERM');
  server.kill('SIGTERM');
  await sleep(400);
}
