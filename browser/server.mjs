import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const port = Number(process.env.PORT || process.argv[2] || 4186);

// Strict Content Security Policy: same-origin external scripts & workers only.
// No unsafe-eval, no wasm-unsafe-eval, no unsafe-inline, no external origins.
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

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.gz': 'application/octet-stream',
  '.tosnap': 'application/octet-stream',
  '.raw': 'application/octet-stream',
  '.png': 'image/png',
};

// Explicit pinned local asset set (refuses any unpinned or arbitrary path)
const PINNED_ASSETS = new Set([
  '/browser/index.html',
  '/browser/main.js',
  '/browser/styles.css',
  '/src/core/machine.js',
  '/src/core/memory.js',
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
  '/src/worker/emulator-worker.js',
  '/snapshots/manifest.json',
  '/snapshots/manifest-128m.json',
  '/snapshots/manifest-256m.json',
  '/snapshots/templeos-v503.tosnap.gz',
  '/snapshots/templeos-v503-128m.tosnap.gz',
  '/snapshots/templeos-v503-256m.tosnap.gz',
  '/snapshots/templeos-base.raw.gz',
  '/snapshots/disk-chunks/manifest.json',
]);

// Pin exact chunk filenames from snapshots/disk-chunks/manifest.json if present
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
  console.log(`longmode browser demo listening on http://127.0.0.1:${port}/ (${PINNED_ASSETS.size} pinned assets)`);
  console.log(`CSP: ${STRICT_CSP}`);
});
