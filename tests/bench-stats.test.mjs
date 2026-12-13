import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkEngine, parseBenchArgs, scenarioTarget, writeArtifact } from '../tools/bench-browser.mjs';
import { summarizeWindowStats } from '../tools/bench-stats.mjs';

test('browser benchmark preserves npm flags and keeps the scenario origin and slowdown explicit', () => {
  const options = parseBenchArgs([
    '--tag', 'local', '--bridge', '--tag', 'rc.1', '--desktop-only', '--no-clips', '--slow-4g',
    '--query', '?wasm=jit&ram=256&disk=chunked&paged=1&workerSlowdown=2.5',
  ]);
  assert.equal(options.tag, 'rc.1');
  assert.equal(options.bridge, true);
  assert.equal(options.desktopOnly, true);
  assert.equal(options.recordClips, false);
  assert.equal(options.slow4g, true);
  const base = 'http://127.0.0.1:12345/';
  const mobile = scenarioTarget(base, options.params, 4);
  const desktop = scenarioTarget(base, options.params, 1);
  assert.equal(desktop.requestedWasmMode, 'jit');
  assert.equal(desktop.workerSlowdown, 2.5);
  assert.equal(mobile.workerSlowdown, 4);
  for (const target of [desktop, mobile]) {
    const url = new URL(target.navUrl);
    assert.equal(url.origin, new URL(base).origin);
    assert.equal(url.pathname, '/');
    assert.deepEqual(url.searchParams.getAll('workerSlowdown'), [String(target.workerSlowdown)]);
  }
  assert.deepEqual(scenarioTarget(base, parseBenchArgs([]).params, 1), {
    navUrl: base, requestedWasmMode: 'off', workerSlowdown: 1,
  });
});

test('browser benchmark rejects unsafe tags, ambiguous flags and non-demo queries', () => {
  for (const tag of ['', '.', '..', '../abc', 'a/b', 'a\\b', 'x'.repeat(65)]) {
    assert.throws(() => parseBenchArgs(['--tag', tag]), /--tag/);
  }
  for (const query of [
    '', '//other.invalid', 'https://other.invalid/', 'wasm=jit#fragment', 'wasm=jit&wasm=off',
    'disk=%2F%2Fother.invalid', 'wasm=auto', 'workerSlowdown=0', 'workerSlowdown=17', 'workerSlowdown=NaN',
  ]) {
    assert.throws(() => parseBenchArgs(['--query', query]), /--query/);
  }
  for (const args of [['--tag'], ['--query'], ['--typo'], ['--query=wasm=jit', '--query=wasm=off']]) {
    assert.throws(() => parseBenchArgs(args));
  }
});

test('browser engine selection requires both matching mode and accelerated execution', () => {
  checkEngine('off', 'off', null);
  checkEngine('interp', 'interp', { wasmMode: 'interp', wasmStats: { interpInstr: 42 } });
  checkEngine('jit', 'jit', { wasmMode: 'jit', wasmStats: { jitInstr: 42 } });
  for (const mode of ['off', 'interp', undefined]) {
    assert.throws(() => checkEngine('jit', mode), /Requested wasm=jit/);
    assert.throws(() => checkEngine('jit', 'jit', { wasmMode: mode }), /Requested wasm=jit/);
  }
  for (const stats of [null, { wasmMode: 'jit' }, { wasmMode: 'jit', wasmStats: { jitInstr: 0, interpInstr: 42 } }]) {
    assert.throws(() => checkEngine('jit', 'jit', stats), /No execution evidence/);
  }
});

test('benchmark artifacts never replace existing files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bench-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'sample.json');
  writeArtifact(file, 'original');
  assert.throws(() => writeArtifact(file, 'replacement'), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
});

test('summarizeWindowStats computes honest sustained distinct FPS over full wall window and exposes boundary stalls', () => {
  // 10-second window [1000, 11000] with 20 distinct changes bunched inside a 4.3s span [2000, 6300]
  // Inter-change span rate is (20 - 1) / 4.3 = 4.42 FPS, but sustained FPS over 10s is 20 / 10 = 2.00 FPS!
  const commitTimes = [];
  for (let i = 0; i < 20; i++) {
    commitTimes.push(2000 + (i * 4300) / 19);
  }
  const samples = [
    { ips: 52_000_000, fps: 1.8, canvasFps: 12.0, virtualTimeRatio: 0.11, workerCpuPct: 99.5 },
    { ips: 54_000_000, fps: 2.0, canvasFps: 14.0, virtualTimeRatio: 0.12, workerCpuPct: 99.9 },
  ];

  const s = summarizeWindowStats({
    samples,
    sceneCommitTimes: commitTimes,
    windowStartMs: 1000,
    windowEndMs: 11000,
    canvasCommits: 130,
  });

  assert.equal(s.windowDurationMs, 10000);
  assert.equal(s.activeSpanMs, 4300);
  assert.equal(s.distinctSceneFrames, 20);
  assert.equal(s.sustainedDistinctSceneFps, 2.0);
  assert.equal(s.interChangeBurstFps, 4.42);
  assert.equal(s.avgGuestFlushFps, 1.9);
  assert.equal(s.avgCanvasRefreshFps, 13.0);
  // Boundary stalls: 1000 ms leading + 4700 ms trailing must be counted in longStalls!
  assert.deepEqual(s.boundaryStallsMs, { leadingMs: 1000, trailingMs: 4700, maxGapMs: 4700 });
  assert.equal(s.longStalls.over1000ms, 1, '4700 ms trailing stall must be counted in longStalls.over1000ms');
  assert.equal(s.longStalls.over500ms, 2, '1000 ms leading + 4700 ms trailing stalls must be counted');
  assert.equal(s.interChangeLongStalls.over1000ms, 0, 'inter-change intervals alone were ~226 ms');
});

test('summarizeWindowStats handles 0 changes, 1 change, and long boundary stalls cleanly', () => {
  // Case A: 0 distinct changes across a 10-second window
  const s0 = summarizeWindowStats({
    samples: [{ ips: 10_000_000, fps: 30.0, canvasFps: 30.0, virtualTimeRatio: 1.0, workerCpuPct: 50.0 }],
    sceneCommitTimes: [],
    windowStartMs: 500,
    windowEndMs: 10500,
    canvasCommits: 300,
  });
  assert.equal(s0.distinctSceneFrames, 0);
  assert.equal(s0.sustainedDistinctSceneFps, 0);
  assert.equal(s0.interChangeBurstFps, 0);
  assert.equal(s0.activeSpanMs, 0);
  assert.equal(s0.frameTimeMs.count, 0);
  assert.deepEqual(s0.boundaryStallsMs, { leadingMs: 10000, trailingMs: 10000, maxGapMs: 10000 });
  assert.deepEqual(s0.longStalls, { over250ms: 1, over500ms: 1, over1000ms: 1 });
  assert.equal(s0.avgGuestFlushFps, 30.0);
  assert.equal(s0.avgCanvasRefreshFps, 30.0);

  // Case B: 1 distinct change at t = 2500 inside [500, 10500] (2000 ms leading, 8000 ms trailing)
  const s1 = summarizeWindowStats({
    samples: [{ ips: 20_000_000, fps: 5.0, canvasFps: 5.0, virtualTimeRatio: 0.5, workerCpuPct: 80.0 }],
    sceneCommitTimes: [2500],
    windowStartMs: 500,
    windowEndMs: 10500,
    canvasCommits: 50,
  });
  assert.equal(s1.distinctSceneFrames, 1);
  assert.equal(s1.sustainedDistinctSceneFps, 0.1);
  assert.equal(s1.interChangeBurstFps, 0);
  assert.equal(s1.activeSpanMs, 0);
  assert.equal(s1.frameTimeMs.count, 0);
  assert.deepEqual(s1.boundaryStallsMs, { leadingMs: 2000, trailingMs: 8000, maxGapMs: 8000 });
  assert.deepEqual(s1.longStalls, { over250ms: 2, over500ms: 2, over1000ms: 2 });
});
