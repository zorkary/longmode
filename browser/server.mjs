import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const wasmEnabled = process.env.LONGMODE_WASM === '1';
const workerEntry = '/src/worker/emulator-worker.js';

const STRICT_CSP =
  "default-src 'self'; " +
  "script-src 'self'; " +
  "worker-src 'self'; " +
  "style-src 'self'; " +
  "img-src 'self' data:; " +
  "connect-src 'self'; " +
  "object-src 'none'; " +
  "base-uri 'none'; " +
  "frame-ancestors 'none'";

const WORKER_CSP = STRICT_CSP.replace("script-src 'self'", "script-src 'self' 'wasm-unsafe-eval'");

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.gz': 'application/octet-stream',
  '.tosnap': 'application/octet-stream',
  '.raw': 'application/octet-stream',
  '.bin': 'application/octet-stream',
  '.png': 'image/png',
};

const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json']);

// Explicit pinned local asset set (refuses any unpinned or arbitrary path)
const PINNED_ASSETS = new Set([
  '/browser/index.html',
  '/browser/main.js',
  '/browser/styles.css',
  '/src/core/machine.js',
  '/src/core/memory.js',
  '/src/core/sha256.js',
  '/src/core/snapshot.js',
  '/src/core/snapshot-pages.js',
  '/src/core/cpu/cpu.js',
  '/src/core/cpu/decode-cache.js',
  '/src/core/cpu/exit.js',
  '/src/core/cpu/flags.js',
  '/src/core/cpu/math64.js',
  '/src/core/cpu/x87.js',
  '/src/core/cpu/x87-exec.js',
  '/src/core/devices/apic.js',
  '/src/core/devices/bridge.js',
  '/src/core/devices/chunked-disk.js',
  '/src/core/devices/hpet.js',
  '/src/core/devices/ide.js',
  '/src/core/devices/io-bus.js',
  '/src/core/devices/pci.js',
  '/src/core/devices/pic.js',
  '/src/core/devices/pit.js',
  '/src/core/devices/ps2.js',
  '/src/core/devices/rtc.js',
  '/src/core/devices/vga.js',
  workerEntry,
  '/snapshots/manifest.json',
  '/snapshots/manifest-128m.json',
  '/snapshots/manifest-256m.json',
  '/snapshots/templeos-v503.tosnap.gz',
  '/snapshots/templeos-v503-128m.tosnap.gz',
  '/snapshots/templeos-v503-256m.tosnap.gz',
  '/snapshots/templeos-base.raw.gz',
]);

if (wasmEnabled) {
  for (const file of [
    'accelerator.js', 'layout.js', 'wasm-asm.js', 'wasm-flags.js',
    'wasm-state.js', 'wasm-interp.js', 'wasm-jit.js',
  ]) PINNED_ASSETS.add('/src/wasm/' + file);
}

const pagedSnapshot = '/snapshots/templeos-v503-256m-paged.tosnap.gz';
const ramManifest = '/snapshots/ram-pages/manifest.json';
const chunkManifest = '/snapshots/disk-chunks/manifest.json';
const groupBytes = 128 * 1024;
const sha256 = /^[0-9a-f]{64}$/;

// Only literal pins and locally constructed canonical names reach here. Check
// parents too, then read/stream the checked descriptor, never reopen by path.
function openAsset(rel) {
  const file = path.join(rootDir, rel);
  if (fs.realpathSync.native(file) !== file) throw Error('Noncanonical asset');
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || !stat.size || fs.realpathSync.native(file) !== file) {
      throw Error('Invalid asset');
    }
    const current = fs.lstatSync(file);
    if (stat.dev !== current.dev || stat.ino !== current.ino) throw Error('Changed asset');
    return { fd, size: stat.size, id: [stat.dev, stat.ino, stat.size, stat.ctimeMs].join(':') };
  } catch (err) {
    fs.closeSync(fd);
    throw err;
  }
}

function inspect(rel, pins, limit) {
  const asset = openAsset(rel);
  try {
    pins?.set(rel, asset.id);
    if (!limit) return asset;
    if (asset.size > limit) throw Error('Oversized asset');
    return fs.readFileSync(asset.fd);
  } finally {
    fs.closeSync(asset.fd);
  }
}

function requireValid(ok) {
  if (!ok) throw Error('Invalid asset set');
}

function checkPart(pins, dir, prefix, part, rawSize) {
  const name = prefix + String(part.index).padStart(4, '0') + '.bin.gz';
  requireValid(part.file === name && typeof part.sha256 === 'string' && sha256.test(part.sha256));
  const { size } = inspect('/snapshots/' + dir + '/' + name, pins);
  requireValid(size >= 18 && size <= rawSize * 2 &&
    (part.gzipBytes === undefined || size === part.gzipBytes));
  return size;
}

function loadChunks() {
  const pins = new Map();
  const m = JSON.parse(inspect(chunkManifest, pins, 8 * 1024 * 1024));
  requireValid(m.formatVersion === 1 && Array.isArray(m.chunks) &&
    m.chunks.length === m.chunkCount && m.chunkCount > 0 && m.chunkCount <= 10000 &&
    Number.isSafeInteger(m.chunkSize) && m.chunkSize > 0 && m.chunkSize <= 128 * 1024 &&
    m.chunkSize % 512 === 0 &&
    Number.isSafeInteger(m.sectorCount) && m.sectorCount === m.chunkCount * (m.chunkSize / 512));
  let bytes = 0;
  for (const [index, chunk] of m.chunks.entries()) {
    requireValid(chunk.index === index && typeof chunk.zero === 'boolean');
    requireValid(chunk.rawBytes === undefined || chunk.rawBytes === m.chunkSize);
    if (chunk.zero) {
      requireValid(chunk.file === undefined && chunk.sha256 === undefined && chunk.gzipBytes === undefined);
    } else {
      requireValid(m.totalGzipBytes === undefined || chunk.gzipBytes !== undefined);
      bytes += checkPart(pins, 'disk-chunks', 'c', chunk, m.chunkSize);
    }
  }
  const summary = {
    totalGzipBytes: bytes, nonzeroChunkCount: pins.size - 1, zeroChunkCount: m.chunkCount - pins.size + 1,
    sectorSize: 512, sectorsPerChunk: m.chunkSize / 512, rawBytes: m.chunkCount * m.chunkSize,
  };
  for (const [key, value] of Object.entries(summary)) {
    requireValid(m[key] === undefined || m[key] === value);
  }
  return pins;
}

async function loadPages() {
  const pins = new Map();
  const m = JSON.parse(inspect(ramManifest, pins, 1024 * 1024));
  requireValid(m.formatVersion === 1 && m.ramSize === 256 * 1024 * 1024 &&
    m.groupBytes === groupBytes && Array.isArray(m.groups) && m.groups.length > 0 &&
    m.groups.length === m.coldGroupCount && m.groups.length <= m.ramSize / groupBytes);
  const gz = inspect(pagedSnapshot, pins, m.ramSize + 8 * 1024 * 1024);
  requireValid(gz.length === m.hotSnapshotGzipBytes);
  inspect('/src/core/snapshot.js');
  const { parseSnapshot } = await import('../src/core/snapshot.js');
  const { header } = await parseSnapshot(zlib.gunzipSync(gz, { maxOutputLength: m.ramSize + 8 * 1024 * 1024 }));
  requireValid(header.formatVersion === 2 && header.ramSize === m.ramSize &&
    header.coldGroups.length === m.groups.length);
  const expected = new Map(header.coldGroups.map(g => [g.index, g.hash]));
  let bytes = 0;
  for (const group of m.groups) {
    requireValid(expected.has(group.index) && expected.get(group.index) === group.sha256);
    expected.delete(group.index);
    requireValid(group.gzipBytes !== undefined);
    bytes += checkPart(pins, 'ram-pages', 'g', group, groupBytes);
  }
  requireValid(!expected.size && bytes === m.totalColdGzipBytes);
  return pins;
}

// Publish only complete sets. Optional missing/broken packs must not prevent
// serving the demo. Replacement packs require a restart.
async function optionalPack(load) {
  try {
    return await load();
  } catch {
    return new Map();
  }
}

const chunks = await optionalPack(loadChunks);
const pages = await optionalPack(loadPages);

function available(rel, id) {
  try {
    const asset = inspect(rel);
    return !id || asset.id === id;
  } catch {
    return false;
  }
}

function complete(pins) {
  if (!pins.size) return false;
  for (const [rel, id] of pins) {
    if (!available(rel, id)) return false;
  }
  return true;
}

// Small in-memory cache of pre-compressed static text/JS/CSS/JSON responses
const compressedCache = new Map();

function getCompressedStatic(rel, asset, encoding) {
  const cacheKey = rel + ':' + encoding;
  const cached = compressedCache.get(cacheKey);
  if (cached?.id === asset.id) return cached.out;
  const raw = fs.readFileSync(asset.fd);
  let out;
  if (encoding === 'br') {
    out = zlib.brotliCompressSync(raw, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 },
    });
  } else {
    out = zlib.gzipSync(raw, { level: 6 });
  }
  compressedCache.set(cacheKey, { id: asset.id, out });
  return out;
}

function chooseEncoding(req) {
  const ae = String(req.headers['accept-encoding'] || '').toLowerCase();
  if (ae.includes('br')) return 'br';
  if (ae.includes('gzip')) return 'gzip';
  return null;
}

function getCapabilitiesJson() {
  const paged256m = complete(pages);
  return JSON.stringify({
    wasmEnabled,
    paged256m,
    v1_256m: available('/snapshots/templeos-v503-256m.tosnap.gz'),
    v1_512m: available('/snapshots/templeos-v503.tosnap.gz'),
    v1_128m: available('/snapshots/templeos-v503-128m.tosnap.gz'),
    diskChunks: complete(chunks),
    ramPageGroups: paged256m ? pages.size - 2 : 0,
  });
}

function validHost(req) {
  const hosts = req.headersDistinct.host;
  if (hosts?.length !== 1) return false;
  const host = hosts[0].toLowerCase();
  const port = req.socket.localPort;
  return ['127.0.0.1', 'localhost'].some(name =>
    host === name + ':' + port || (port === 80 && host === name));
}

function fail(res, status, message) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'Content-Type': 'text/plain', 'Content-Security-Policy': STRICT_CSP });
  res.end(message);
}

// The diagnostic is assembled locally, never read from a user-supplied image.
let diagnostic;
async function serve(req, res) {
  if (!validHost(req)) return fail(res, 403, 'Forbidden');
  if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Method not allowed');

  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/favicon.ico') {
    res.writeHead(204, { 'Content-Security-Policy': STRICT_CSP, 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  if (urlPath === '/browser/diagnostic.tosnap.gz') {
    diagnostic ??= import('../examples/synthetic-guest.mjs')
      .then(({ buildSyntheticGuestSnapshot }) => buildSyntheticGuestSnapshot({ displayTest: true }))
      .then(({ snapshotGz }) => snapshotGz);
    const bytes = await diagnostic;
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': bytes.byteLength,
      'Content-Security-Policy': STRICT_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(req.method === 'HEAD' ? undefined : bytes);
    return;
  }

  if (urlPath === '/browser/capabilities.json') {
    const payload = Buffer.from(getCapabilitiesJson(), 'utf8');
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': payload.byteLength,
      'Content-Security-Policy': STRICT_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') res.end();
    else res.end(payload);
    return;
  }

  const isPage = /^\/snapshots\/ram-pages\/g\d{4}\.bin$/.test(urlPath);
  const rel = isPage ? urlPath + '.gz' : urlPath === '/' ? '/browser/index.html' : urlPath;
  const id = chunks.get(rel) || pages.get(rel);
  if ((!id && !PINNED_ASSETS.has(rel)) || (!isPage && rel.startsWith('/snapshots/ram-pages/g'))) {
    return fail(res, 404, 'Not found');
  }

  const asset = openAsset(rel);
  let streaming = false;
  try {
    if (id && id !== asset.id) return fail(res, 404, 'Not found');
    const ext = path.extname(rel);
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': asset.size,
      'Content-Security-Policy': wasmEnabled && rel === workerEntry ? WORKER_CSP : STRICT_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    };
    let body;
    if (isPage) {
      headers.Vary = 'Accept-Encoding';
      if (/\bgzip\b/i.test(req.headers['accept-encoding'] || '')) {
        headers['Content-Encoding'] = 'gzip';
      } else {
        body = zlib.gunzipSync(fs.readFileSync(asset.fd), { maxOutputLength: groupBytes });
        requireValid(body.length === groupBytes);
      }
    } else if (COMPRESSIBLE_EXTS.has(ext)) {
      const enc = chooseEncoding(req);
      if (enc) {
        headers.Vary = 'Accept-Encoding';
        headers['Content-Encoding'] = enc;
        body = getCompressedStatic(rel, asset, enc);
      }
    }
    if (body) headers['Content-Length'] = body.length;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return res.end();
    if (body) return res.end(body);

    const source = fs.createReadStream(null, { fd: asset.fd, end: asset.size - 1 });
    streaming = true;
    pipeline(source, res, err => {
      if (err) res.destroy();
    });
  } finally {
    if (!streaming) fs.closeSync(asset.fd);
  }
}

const server = http.createServer((req, res) => {
  serve(req, res).catch(() => fail(res, 404, 'Not found'));
});

const portText = process.env.PORT ?? process.argv[2] ?? '4186';
server.on('error', err => {
  console.error('Unable to start browser server:', err.code);
  process.exitCode = 1;
});
if (!/^\d{1,5}$/.test(portText) || Number(portText) > 65535) {
  console.error('Invalid browser server port');
  process.exitCode = 1;
} else {
  server.listen(Number(portText), '127.0.0.1', () => {
    console.log(`longmode browser demo listening on http://127.0.0.1:${server.address().port}/`);
    console.log(`CSP: ${STRICT_CSP}`);
  });
}
