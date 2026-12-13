import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const port = Number(process.env.PORT || process.argv[2] || 4186);

// Isolated Wasm experiment CSP: same-origin external scripts & workers only,
// with the minimal 'wasm-unsafe-eval' exception required by WebAssembly.Module.
// Still zero unsafe-eval, zero unsafe-inline, zero external origins, zero COOP/COEP changes.
const STRICT_CSP =
  "default-src 'self'; " +
  "script-src 'self' 'wasm-unsafe-eval'; " +
  "worker-src 'self'; " +
  "style-src 'self'; " +
  "img-src 'self' data:; " +
  "connect-src 'self'; " +
  "object-src 'none'; " +
  "base-uri 'none'; " +
  "frame-ancestors 'none'";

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
  '/src/wasm/layout.js',
  '/src/wasm/wasm-asm.js',
  '/src/wasm/wasm-flags.js',
  '/src/wasm/wasm-state.js',
  '/src/wasm/wasm-interp.js',
  '/src/wasm/wasm-jit.js',
  '/src/worker/emulator-worker.js',
  '/snapshots/manifest.json',
  '/snapshots/manifest-128m.json',
  '/snapshots/manifest-256m.json',
  '/snapshots/templeos-v503.tosnap.gz',
  '/snapshots/templeos-v503-128m.tosnap.gz',
  '/snapshots/templeos-v503-256m.tosnap.gz',
  '/snapshots/templeos-v503-256m-paged.tosnap.gz',
  '/snapshots/templeos-base.raw.gz',
  '/snapshots/disk-chunks/manifest.json',
  '/snapshots/ram-pages/manifest.json',
]);

// Pin exact disk chunk filenames from snapshots/disk-chunks/manifest.json if present
const chunkManifestPath = path.join(rootDir, 'snapshots', 'disk-chunks', 'manifest.json');
if (fs.existsSync(chunkManifestPath)) {
  try {
    const manifest = JSON.parse(fs.readFileSync(chunkManifestPath, 'utf8'));
    if (Array.isArray(manifest.chunks)) {
      for (const c of manifest.chunks) {
        if (!c.zero && typeof c.file === 'string' && /^c\d{4}\.bin\.gz$/.test(c.file)) {
          PINNED_ASSETS.add(`/snapshots/disk-chunks/${c.file}`);
        }
      }
    }
  } catch (err) {
    console.warn(`Warning: failed to load chunk manifest: ${err.message}`);
  }
}

// Pin exact demand-paged cold RAM group URLs (/snapshots/ram-pages/gXXXX.bin -> gXXXX.bin.gz)
const PINNED_RAM_PAGES = new Map();
const ramPagesManifestPath = path.join(rootDir, 'snapshots', 'ram-pages', 'manifest.json');
if (fs.existsSync(ramPagesManifestPath)) {
  try {
    const manifest = JSON.parse(fs.readFileSync(ramPagesManifestPath, 'utf8'));
    if (Array.isArray(manifest.groups)) {
      for (const g of manifest.groups) {
        if (typeof g.file === 'string' && /^g\d{4}\.bin\.gz$/.test(g.file)) {
          const urlPath = `/snapshots/ram-pages/${g.file.slice(0, -3)}`; // gXXXX.bin
          PINNED_RAM_PAGES.set(urlPath, path.join(rootDir, 'snapshots', 'ram-pages', g.file));
        }
      }
    }
  } catch (err) {
    console.warn(`Warning: failed to load RAM page manifest: ${err.message}`);
  }
}

// Small in-memory cache of pre-compressed static text/JS/CSS/JSON responses
const compressedCache = new Map();

function getCompressedStatic(fullPath, encoding) {
  const stat = fs.statSync(fullPath);
  const cacheKey = `${fullPath}:${encoding}:${stat.mtimeMs}:${stat.size}`;
  const cached = compressedCache.get(cacheKey);
  if (cached) return cached;
  const raw = fs.readFileSync(fullPath);
  let out;
  if (encoding === 'br') {
    out = zlib.brotliCompressSync(raw, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 },
    });
  } else {
    out = zlib.gzipSync(raw, { level: 6 });
  }
  compressedCache.set(cacheKey, out);
  return out;
}

function chooseEncoding(req) {
  const ae = String(req.headers['accept-encoding'] || '').toLowerCase();
  if (ae.includes('br')) return 'br';
  if (ae.includes('gzip')) return 'gzip';
  return null;
}

function getCapabilitiesJson() {
  const exists = (rel) => fs.existsSync(path.join(rootDir, rel));
  return JSON.stringify({
    paged256m: exists('snapshots/templeos-v503-256m-paged.tosnap.gz') && PINNED_RAM_PAGES.size > 0,
    v1_256m: exists('snapshots/templeos-v503-256m.tosnap.gz'),
    v1_512m: exists('snapshots/templeos-v503.tosnap.gz'),
    v1_128m: exists('snapshots/templeos-v503-128m.tosnap.gz'),
    diskChunks: exists('snapshots/disk-chunks/manifest.json'),
    ramPageGroups: PINNED_RAM_PAGES.size,
  });
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain', 'Content-Security-Policy': STRICT_CSP });
    res.end('Method not allowed');
    return;
  }

  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/favicon.ico') {
    res.writeHead(204, { 'Content-Security-Policy': STRICT_CSP, 'Cache-Control': 'no-store' });
    res.end();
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

  // Non-isolated demand-paged cold RAM group endpoint: serves pre-gzipped 128 KiB group
  // with transparent Content-Encoding: gzip when accepted, so browser decodes in C++!
  if (PINNED_RAM_PAGES.has(urlPath)) {
    const gzPath = PINNED_RAM_PAGES.get(urlPath);
    if (!fs.existsSync(gzPath)) {
      res.writeHead(404, { 'Content-Type': 'text/plain', 'Content-Security-Policy': STRICT_CSP });
      res.end('Not found');
      return;
    }
    const ae = String(req.headers['accept-encoding'] || '').toLowerCase();
    const gzBytes = fs.readFileSync(gzPath);
    if (ae.includes('gzip')) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Encoding': 'gzip',
        'Vary': 'Accept-Encoding',
        'Content-Length': gzBytes.byteLength,
        'Content-Security-Policy': STRICT_CSP,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') res.end();
      else res.end(gzBytes);
    } else {
      const rawBytes = zlib.gunzipSync(gzBytes);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Vary': 'Accept-Encoding',
        'Content-Length': rawBytes.byteLength,
        'Content-Security-Policy': STRICT_CSP,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') res.end();
      else res.end(rawBytes);
    }
    return;
  }

  const rel = urlPath === '/' ? '/browser/index.html' : urlPath;

  if (!PINNED_ASSETS.has(rel)) {
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Content-Security-Policy': STRICT_CSP });
    res.end('Not found');
    return;
  }

  const fullPath = path.resolve(rootDir, '.' + rel);
  if (!fullPath.startsWith(rootDir + path.sep) || !fs.existsSync(fullPath)) {
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Content-Security-Policy': STRICT_CSP });
    res.end('Not found');
    return;
  }

  const stat = fs.statSync(fullPath);
  if (!stat.isFile()) {
    res.writeHead(403, { 'Content-Type': 'text/plain', 'Content-Security-Policy': STRICT_CSP });
    res.end('Forbidden');
    return;
  }

  const ext = path.extname(fullPath);
  const enc = COMPRESSIBLE_EXTS.has(ext) ? chooseEncoding(req) : null;
  if (enc) {
    const body = getCompressedStatic(fullPath, enc);
    res.writeHead(200, {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Encoding': enc,
      'Vary': 'Accept-Encoding',
      'Content-Length': body.byteLength,
      'Content-Security-Policy': STRICT_CSP,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    res.end(body);
    return;
  }

  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Content-Security-Policy': STRICT_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  fs.createReadStream(fullPath).pipe(res);
});

server.listen(port, '127.0.0.1', () => {
  console.log(
    `longmode browser demo listening on http://127.0.0.1:${port}/ ` +
    `(${PINNED_ASSETS.size} pinned assets, ${PINNED_RAM_PAGES.size} pinned RAM page groups)`,
  );
  console.log(`CSP: ${STRICT_CSP}`);
});
