import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createInterface } from 'node:readline';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { encodeSnapshot } from '../src/core/snapshot.js';

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'longmode-server-'));
  const root = path.join(base, 'demo');
  const file = rel => path.join(root, rel);
  const put = (rel, data) => {
    fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
    fs.writeFileSync(file(rel), data);
  };
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const done = once(child, 'exit');
      child.kill();
      await done;
    }
    fs.rmSync(base, { recursive: true, force: true });
  });
  for (const name of ['browser/server.mjs', 'src/core/snapshot.js']) {
    put(name, fs.readFileSync(new URL('../' + name, import.meta.url)));
  }
  put('package.json', '{"type":"module"}');
  put('browser/index.html', 'demo');
  put('src/core/cpu/exit.js', 'export {};');
  put('src/worker/emulator-worker.js', 'export {};');
  put('src/wasm/accelerator.js', 'export {};');
  put('src/wasm/layout.js', 'export {};');

  function start(PORT, LONGMODE_WASM) {
    const child = spawn(process.execPath, ['browser/server.mjs'], {
      cwd: root, env: { PORT, LONGMODE_WASM }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    return child;
  }

  async function listen(mode) {
    const child = start('0', mode);
    for await (const output of createInterface({ input: child.stdout })) {
      const match = output.match(/127\.0\.0\.1:(\d+)\//);
      if (!match) continue;
      const port = Number(match[1]);
      return (url, headers = {}, method = 'GET', abort = false) => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port, path: url, method, headers, agent: false }, res => {
          if (abort) {
            res.once('close', () => resolve(res.statusCode));
            res.destroy();
            return;
          }
          const parts = [];
          res.on('data', part => parts.push(part));
          res.on('error', reject);
          res.on('end', () => resolve({
            status: res.statusCode, body: Buffer.concat(parts),
            csp: res.headers['content-security-policy'],
          }));
        }).on('error', reject);
      });
    }
    assert.fail('Server did not listen');
  }
  return { file, put, start, listen };
}

const capabilities = '/browser/capabilities.json';
const worker = '/src/worker/emulator-worker.js';

test('only explicit opt-in pins engines and relaxes the worker entry', async t => {
  const { listen } = fixture(t);
  for (const mode of [undefined, 'true', '1']) {
    const get = await listen(mode);
    const enabled = mode === '1';
    const demo = await get('/');
    assert.equal(demo.body.toString(), 'demo');
    assert.match(demo.csp, /script-src 'self';/);
    assert.doesNotMatch(demo.csp, /eval|unsafe-inline/);
    assert.equal(JSON.parse((await get(capabilities)).body).wasmEnabled, enabled);
    assert.equal((await get('/src/core/cpu/exit.js')).status, 200);
    const entry = await get(worker);
    assert.equal(entry.status, 200);
    assert.equal(entry.csp, enabled
      ? demo.csp.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'")
      : demo.csp);
    for (const name of ['accelerator', 'layout']) {
      const asset = await get('/src/wasm/' + name + '.js', { 'Accept-Encoding': 'br' });
      assert.equal(asset.status, enabled ? 200 : 404);
      assert.equal(asset.csp, demo.csp);
    }
    assert.equal((await get('/src/wasm/other.js')).status, 404);
    assert.equal((await get(worker, { Host: 'other.invalid' })).status, 403);
    assert.equal((await get('/', { Host: 'localhost:1' })).status, 403);
  }
});

test('symlinked files and parents fail closed; demo and v1 still work', async t => {
  const { put, file, listen } = fixture(t);
  put('../outside/main.js', 'synthetic');
  put('../outside/templeos-v503.tosnap.gz', 'synthetic');
  fs.symlinkSync(file('../outside/main.js'), file('browser/main.js'));
  fs.symlinkSync(file('../outside'), file('snapshots'), 'dir');
  const get = await listen();
  assert.equal((await get('/browser/main.js', { 'Accept-Encoding': 'gzip' })).status, 404);
  assert.equal((await get('/snapshots/templeos-v503.tosnap.gz')).status, 404);
  assert.equal(JSON.parse((await get(capabilities)).body).v1_512m, false);
  fs.unlinkSync(file('snapshots'));
  put('snapshots/templeos-v503.tosnap.gz', 'synthetic');
  assert.equal(JSON.parse((await get(capabilities)).body).v1_512m, true);
  assert.equal((await get('/')).status, 200);
});

test('interrupted binary streams leave the server responsive', async t => {
  const { put, listen } = fixture(t);
  const url = '/snapshots/templeos-base.raw.gz';
  put(url, Buffer.alloc(4 * 1024 * 1024));
  const get = await listen();
  assert.equal(await get(url, {}, 'GET', true), 200);
  assert.equal((await get(url, {}, 'HEAD')).status, 200);
  assert.equal((await get('/')).status, 200);
});

test('startup errors exit nonzero without a stack trace', async t => {
  const { start } = fixture(t);
  const child = start('65536');
  let error = '';
  child.stderr.on('data', data => { error += data; });
  assert.equal((await once(child, 'close'))[0], 1);
  assert.match(error, /^Invalid browser server port\s*$/);
});

test('paged and chunk packs require complete canonical files, independently', async t => {
  const { file, put, listen } = fixture(t);
  const ram = '/snapshots/ram-pages/';
  const disk = '/snapshots/disk-chunks/';
  const raw = Buffer.alloc(128 * 1024, 1);
  const gz = gzipSync(raw);
  const hash = createHash('sha256').update(raw).digest('hex');
  const ramSize = 256 * 1024 * 1024;
  const { bytes } = await encodeSnapshot({
    ramSize, cpu: { gpr: [], segments: {} },
    coldGroups: [{ index: 3, mask: 1, hash }],
  }, new Uint8Array(), new Uint32Array());
  const hot = gzipSync(bytes);
  put('/snapshots/templeos-v503-256m-paged.tosnap.gz', hot);
  const part = { gzipBytes: gz.length, sha256: hash };
  const pages = {
    formatVersion: 1, ramSize, groupBytes: raw.length, coldGroupCount: 1,
    hotSnapshotGzipBytes: hot.length, totalColdGzipBytes: gz.length,
    groups: [{ ...part, index: 3, file: 'g0003.bin.gz' }],
  };
  const chunks = {
    formatVersion: 1, chunkSize: raw.length, sectorCount: 2 * raw.length / 512,
    chunkCount: 2, zeroChunkCount: 1, nonzeroChunkCount: 1, totalGzipBytes: gz.length,
    chunks: [{ index: 0, zero: true }, { ...part, index: 1, zero: false, file: 'c0001.bin.gz' }],
  };
  put(ram + 'manifest.json', JSON.stringify(pages));
  put(disk + 'manifest.json', JSON.stringify(chunks));
  const missing = await listen();
  const caps = async get => JSON.parse((await get(capabilities)).body);
  assert.equal((await caps(missing)).paged256m, false);
  assert.equal((await caps(missing)).diskChunks, false);

  put(ram + 'g0003.bin.gz', gz);
  put(disk + 'c0001.bin.gz', gz);
  const get = await listen();
  assert.equal((await caps(get)).paged256m, true);
  assert.equal((await caps(get)).diskChunks, true);
  assert.deepEqual((await get(ram + 'g0003.bin')).body, raw);
  assert.equal((await get(ram + 'g0003.bin.gz')).status, 404);
  assert.deepEqual((await get(disk + 'c0001.bin.gz')).body, gz);
  fs.unlinkSync(file(ram + 'g0003.bin.gz'));
  assert.equal((await caps(get)).paged256m, false);
  assert.equal((await caps(get)).diskChunks, true);

  pages.groups[0].file = 'g0002.bin.gz';
  chunks.chunks[1].file = 'c0002.bin.gz';
  put(ram + 'g0002.bin.gz', gz);
  put(disk + 'c0002.bin.gz', gz);
  put(ram + 'manifest.json', JSON.stringify(pages));
  put(disk + 'manifest.json', JSON.stringify(chunks));
  const mismatch = await listen();
  assert.equal((await caps(mismatch)).paged256m, false);
  assert.equal((await caps(mismatch)).diskChunks, false);
  assert.equal((await mismatch(disk + 'c0002.bin.gz')).status, 404);
});
