/**
 * Pure benchmark window statistics helpers for longmode.
 *
 * Explicitly separates:
 * - Guest 4-plane VGA flushes/sec (`avgGuestFlushFps`)
 * - Sustained visually distinct scene changes over the full wall window (`sustainedDistinctSceneFps`)
 * - Active-span inter-change rate between first and last change (`interChangeBurstFps`, NOT sustained FPS)
 * - Canvas presentation uploads/sec (`avgCanvasRefreshFps`)
 * - Boundary stalls (leading/trailing quiet gaps) as well as inter-change intervals
 */

export function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

export function statsOf(values) {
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

export function summarizeWindowStats({
  samples = [],
  sceneCommitTimes = [],
  windowStartMs = 0,
  windowEndMs = 0,
  canvasCommits = null,
} = {}) {
  const startMs = Number.isFinite(windowStartMs) ? windowStartMs : 0;
  const endMs = Number.isFinite(windowEndMs) ? Math.max(startMs, windowEndMs) : startMs;
  const windowDurationMs = Math.max(0, endMs - startMs);
  const windowDurationSec = windowDurationMs / 1000;

  const validTimes = sceneCommitTimes
    .filter((t) => Number.isFinite(t) && t >= startMs && t <= endMs)
    .sort((a, b) => a - b);

  const distinctSceneFrames = validTimes.length;
  const interChangeIntervals = [];
  for (let i = 1; i < distinctSceneFrames; i++) {
    interChangeIntervals.push(validTimes[i] - validTimes[i - 1]);
  }

  let leadingQuietMs;
  let trailingQuietMs;
  let windowGaps;
  if (distinctSceneFrames === 0) {
    leadingQuietMs = windowDurationMs;
    trailingQuietMs = windowDurationMs;
    windowGaps = windowDurationMs > 0 ? [windowDurationMs] : [];
  } else {
    leadingQuietMs = Math.max(0, validTimes[0] - startMs);
    trailingQuietMs = Math.max(0, endMs - validTimes[distinctSceneFrames - 1]);
    windowGaps = [leadingQuietMs, ...interChangeIntervals, trailingQuietMs];
  }

  const activeSpanMs = distinctSceneFrames >= 2
    ? Math.max(0, validTimes[distinctSceneFrames - 1] - validTimes[0])
    : 0;

  const sustainedDistinctSceneFps = windowDurationSec > 0
    ? Number((distinctSceneFrames / windowDurationSec).toFixed(2))
    : 0;

  const interChangeBurstFps = (distinctSceneFrames >= 2 && activeSpanMs > 0)
    ? Number(((distinctSceneFrames - 1) / (activeSpanMs / 1000)).toFixed(2))
    : 0;

  const avg = (fn) => (samples.length ? samples.reduce((s, x) => s + fn(x), 0) / samples.length : 0);
  const max = (fn) => (samples.length ? Math.max(...samples.map(fn)) : 0);

  const avgCanvasRefreshFps = (canvasCommits !== null && windowDurationSec > 0)
    ? Number((canvasCommits / windowDurationSec).toFixed(2))
    : Number(avg((x) => x.canvasFps ?? x.fps).toFixed(2));

  const maxGapMs = windowGaps.length ? Number(Math.max(...windowGaps).toFixed(1)) : 0;

  return {
    sampleCount: samples.length,
    windowDurationMs: Number(windowDurationMs.toFixed(1)),
    activeSpanMs: Number(activeSpanMs.toFixed(1)),
    avgIps: Math.round(avg((x) => x.ips)),
    avgMips: Number((avg((x) => x.ips) / 1e6).toFixed(2)),
    avgGuestFlushFps: Number(avg((x) => x.fps).toFixed(2)),
    avgCanvasRefreshFps,
    canvasCommits: canvasCommits !== null ? canvasCommits : null,
    distinctSceneFrames,
    sustainedDistinctSceneFps,
    interChangeBurstFps,
    frameTimeMs: statsOf(interChangeIntervals),
    boundaryStallsMs: {
      leadingMs: Number(leadingQuietMs.toFixed(1)),
      trailingMs: Number(trailingQuietMs.toFixed(1)),
      maxGapMs,
    },
    longStalls: {
      over250ms: windowGaps.filter((dt) => dt > 250).length,
      over500ms: windowGaps.filter((dt) => dt > 500).length,
      over1000ms: windowGaps.filter((dt) => dt > 1000).length,
    },
    interChangeLongStalls: {
      over250ms: interChangeIntervals.filter((dt) => dt > 250).length,
      over500ms: interChangeIntervals.filter((dt) => dt > 500).length,
      over1000ms: interChangeIntervals.filter((dt) => dt > 1000).length,
    },
    avgVirtualTimeRatio: Number(avg((x) => x.virtualTimeRatio).toFixed(3)),
    avgWorkerCpuPct: Number(avg((x) => x.workerCpuPct).toFixed(1)),
    maxWorkerCpuPct: Number(max((x) => x.workerCpuPct).toFixed(1)),
  };
}
