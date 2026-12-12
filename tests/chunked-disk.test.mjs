import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { ChunkedCowDisk, ChunkIntegrityError } from '../src/core/devices/chunked-disk.js';
import { IdeController } from '../src/core/devices/ide.js';

const CHUNK_SIZE = 128 * 1024;
const SECTORS_PER_CHUNK = CHUNK_SIZE / 512;

function makeFixture(chunkCount = 6) {
  const rawChunks = [];
  const gzChunks = [];
  const chunksMeta = [];
  for (let i = 0; i < chunkCount; i++) {
    if (i === 3) {
      rawChunks.push(new Uint8Array(CHUNK_SIZE));
      gzChunks.push(null);
      chunksMeta.push({ index: i, zero: true });
      continue;
    }
    const buf = new Uint8Array(CHUNK_SIZE);
    for (let s = 0; s < SECTORS_PER_CHUNK; s++) {
      const off = s * 512;
      buf[off] = i & 0xff;
      buf[off + 1] = s & 0xff;
      buf[off + 511] = (i ^ s ^ 0xa5) & 0xff;
    }
    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    const gz = new Uint8Array(zlib.gzipSync(buf, { level: 1 }));
    rawChunks.push(buf);
    gzChunks.push(gz);
    chunksMeta.push({
      index: i,
      zero: false,
      file: `c${String(i).padStart(4, '0')}.bin.gz`,
      gzipBytes: gz.byteLength,
      sha256,
    });
  }
  const manifest = {
    formatVersion: 1,
    diskSha256: '0'.repeat(64),
    rawBytes: chunkCount * CHUNK_SIZE,
    sectorSize: 512,
    sectorCount: chunkCount * SECTORS_PER_CHUNK,
    chunkSize: CHUNK_SIZE,
    sectorsPerChunk: SECTORS_PER_CHUNK,
    chunkCount,
    chunks: chunksMeta,
  };
  return { manifest, rawChunks, gzChunks };
}

test('ChunkedCowDisk: zero chunks, SHA-256 verification, LRU eviction, coalescing, and read-ahead', async () => {
  const { manifest, gzChunks } = makeFixture(6);
  const fetches = [];
  let releaseChunk0 = null;

  const disk = new ChunkedCowDisk({
    manifest,
    maxCacheBytes: 2 * CHUNK_SIZE, // bounded to 2 chunks
    readAhead: 1,
    fetchChunk: async (meta) => {
      fetches.push(meta.index);
      if (meta.index === 0 && !releaseChunk0) {
        await new Promise((r) => { releaseChunk0 = r; });
      }
      return gzChunks[meta.index];
    },
  });

  const sec = new Uint8Array(512);

  // 1. All-zero chunk 3 resolves synchronously with zero fetches
  assert.equal(disk.readSector(3 * SECTORS_PER_CHUNK + 5, sec), true);
  assert.equal(sec[0], 0);
  assert.equal(fetches.length, 0);

  // 2. Uncached chunk 0 returns 'pending', and concurrent ensureChunk(0) coalesces to 1 fetch
  assert.equal(disk.readSector(7, sec), 'pending');
  const p1 = disk.ensureChunk(0);
  const p2 = disk.ensureChunk(0);
  assert.equal(p1, p2, 'Concurrent requests for same chunk must coalesce');
  assert.equal(disk.coalescedHits, 1);
  releaseChunk0();
  await p1;

  // Read-ahead after chunk 0 should have started fetching chunk 1 in background
  assert.ok(disk.readAheadStarted >= 1, 'read-ahead should start for chunk 1');
  if (disk.inFlight.has(1)) {
    await disk.inFlight.get(1).promise;
  }
  assert.equal(disk.readSector(7, sec), true);
  assert.equal(sec[0], 0);
  assert.equal(sec[1], 7);
  assert.equal(disk.readSector(1 * SECTORS_PER_CHUNK + 3, sec), true, 'Sequential read-ahead should warm chunk 1');
  assert.equal(sec[0], 1);
  assert.equal(sec[1], 3);

  // 3. Loading chunk 2 + chunk 4 must evict oldest entries to enforce maxCacheBytes (2 chunks)
  await disk.ensureChunk(2);
  await disk.ensureChunk(4);
  assert.ok(disk.cache.size <= 2, `LRU cache exceeded cap: ${disk.cache.size}`);
  assert.ok(disk.evictions >= 2, 'Eviction counter must reflect LRU evictions');
  disk.dispose();
  assert.equal(disk.cachedBytes, 0, 'dispose() must release all cached chunk buffers');
});

test('ChunkedCowDisk: rejects SHA-256 corrupted chunk loudly without caching', async () => {
  const { manifest, gzChunks } = makeFixture(4);
  const corrupted = new Uint8Array(gzChunks[0]);
  // Flip a byte inside decompressed chunk 0 and re-gzip
  const raw = new Uint8Array(zlib.gunzipSync(corrupted));
  raw[123] ^= 0xff;
  const badGz = new Uint8Array(zlib.gzipSync(raw, { level: 1 }));

  const disk = new ChunkedCowDisk({
    manifest,
    maxRetries: 2,
    readAhead: 0,
    fetchChunk: async () => badGz,
  });

  await assert.rejects(
    () => disk.ensureChunk(0),
    (err) => err instanceof ChunkIntegrityError && err.chunkIndex === 0,
  );
  assert.equal(disk.cache.size, 0, 'Corrupted chunk must never enter cache');
  assert.equal(disk.retries, 0, 'Integrity mismatch must fail immediately without retrying');
});

test('ChunkedCowDisk: transient retry/backoff, CoW overlay priority, and reset/dispose cancellation races', async () => {
  const { manifest, gzChunks } = makeFixture(5);

  // 1. Transient failure twice, then succeeds on attempt 3
  let attempts = 0;
  const retryDisk = new ChunkedCowDisk({
    manifest,
    maxRetries: 2,
    retryBaseMs: 5,
    readAhead: 0,
    fetchChunk: async (meta) => {
      attempts++;
      if (attempts <= 2) throw new Error('Simulated transient network drop');
      return gzChunks[meta.index];
    },
  });
  await retryDisk.ensureChunk(0);
  assert.equal(attempts, 3);
  assert.equal(retryDisk.retries, 2);

  // 2. CoW overlay priority over uncached base chunk 2
  const sec = new Uint8Array(512);
  const custom = new Uint8Array(512).fill(0x7e);
  const lbaInChunk2 = 2 * SECTORS_PER_CHUNK + 10;
  assert.equal(retryDisk.writeSector(lbaInChunk2, custom), true);
  assert.equal(retryDisk.readSector(lbaInChunk2, sec), true, 'Written sector must hit CoW synchronously without fetching base chunk');
  assert.equal(sec[0], 0x7e);
  assert.equal(retryDisk.cache.has(2), false, 'Writing & reading CoW sector must not force fetching base chunk');
  // Sibling sector still needs base chunk 2
  assert.equal(retryDisk.readSector(lbaInChunk2 + 1, sec), 'pending');
  await retryDisk.ensureChunk(2);
  assert.equal(retryDisk.readSector(lbaInChunk2 + 1, sec), true);
  assert.equal(sec[0], 2);
  // CoW sector remains intact even after base chunk 2 enters cache!
  assert.equal(retryDisk.readSector(lbaInChunk2, sec), true);
  assert.equal(sec[0], 0x7e);

  // 3. Late-arriving fetch racing resetOverlay() MUST be discarded and never pollute cache
  let resolveLate = null;
  let sawAbort = false;
  const raceDisk = new ChunkedCowDisk({
    manifest,
    readAhead: 0,
    fetchChunk: async (meta, signal) => {
      signal.addEventListener('abort', () => { sawAbort = true; });
      return new Promise((resolve) => { resolveLate = () => resolve(gzChunks[meta.index]); });
    },
  });
  const pendingP = raceDisk.ensureChunk(1);
  raceDisk.resetOverlay(); // cancels in-flight fetch & bumps generation
  assert.equal(sawAbort, true, 'resetOverlay() must abort in-flight AbortController');
  resolveLate(); // simulate late-arriving response that ignored AbortSignal!
  await assert.rejects(() => pendingP, /cancelled/i);
  assert.equal(raceDisk.cache.has(1), false, 'Late-arriving chunk after reset must NEVER enter cache');

  // 4. Late-arriving fetch racing dispose() MUST be discarded
  let resolveDisposed = null;
  const dispDisk = new ChunkedCowDisk({
    manifest,
    readAhead: 0,
    fetchChunk: async (meta) => new Promise((resolve) => { resolveDisposed = () => resolve(gzChunks[meta.index]); }),
  });
  const pDisp = dispDisk.ensureChunk(2);
  dispDisk.dispose();
  resolveDisposed();
  await assert.rejects(() => pDisp, /cancelled/i);
  assert.equal(dispDisk.cache.size, 0);
});

test('IdeController async ATA BSY -> DRQ multi-sector read across chunk boundary and permanent error handling', async () => {
  const { manifest, gzChunks } = makeFixture(4);
  let failChunk2 = false;
  const disk = new ChunkedCowDisk({
    manifest,
    maxRetries: 0,
    readAhead: 0,
    fetchChunk: async (meta) => {
      if (failChunk2 && meta.index === 2) throw new Error('Simulated 503');
      return gzChunks[meta.index];
    },
  });
  let irqs = 0;
  const ide = new IdeController({
    primaryDisk: disk,
    onIrq: (irq, lvl) => { if (irq === 14 && lvl) irqs++; },
  });

  // Issue LBA28 READ SECTORS at lba = 255 (last sector of chunk 0), count = 2 (crosses into chunk 1!)
  ide.ioWrite(0x1f6, 1, 0xe0);
  ide.ioWrite(0x1f2, 1, 2);   // 2 sectors
  ide.ioWrite(0x1f3, 1, 255); // lba = 255
  ide.ioWrite(0x1f4, 1, 0);
  ide.ioWrite(0x1f5, 1, 0);
  ide.ioWrite(0x1f7, 1, 0x20); // READ SECTORS

  assert.equal(ide.hasPendingRead(), true);
  assert.equal(ide.getPendingChunkIndex(), 0);
  assert.equal(ide.ioRead(0x3f6, 1), 0x80, 'Alt status must report SR_BSY while chunk 0 is loading');
  assert.equal(irqs, 0, 'IRQ14 must not fire while BSY');

  // Fulfill chunk 0
  await disk.ensureChunk(0);
  assert.equal(ide.completePendingRead(), true);
  assert.equal(ide.hasPendingRead(), false);
  assert.equal(irqs, 1, 'IRQ14 must fire once chunk 0 sector 255 is ready');
  assert.equal(ide.ioRead(0x1f7, 1), 0x58, 'Status must be SR_DRDY | SR_DSC | SR_DRQ');

  // Read all 512 bytes of sector 255 (256 x 16-bit PIO words)
  const s0 = new Uint8Array(512);
  for (let i = 0; i < 256; i++) {
    const w = ide.ioRead(0x1f0, 2);
    s0[i * 2] = w & 0xff;
    s0[i * 2 + 1] = (w >>> 8) & 0xff;
  }
  assert.equal(s0[0], 0);
  assert.equal(s0[1], 255);

  // Immediately after last byte of sector 255, IDE automatically advanced to LBA 256 (chunk 1) and entered SR_BSY!
  assert.equal(ide.hasPendingRead(), true);
  assert.equal(ide.getPendingChunkIndex(), 1);
  assert.equal(ide.ioRead(0x3f6, 1), 0x80, 'Alt status must report SR_BSY when crossing into uncached chunk 1');

  // Fulfill chunk 1
  await disk.ensureChunk(1);
  assert.equal(ide.completePendingRead(), true);
  assert.equal(irqs, 2);
  assert.equal(ide.ioRead(0x1f7, 1), 0x58);

  // Read all 512 bytes of sector 256 (first sector of chunk 1)
  const s1 = new Uint8Array(512);
  for (let i = 0; i < 256; i++) {
    const w = ide.ioRead(0x1f0, 2);
    s1[i * 2] = w & 0xff;
    s1[i * 2 + 1] = (w >>> 8) & 0xff;
  }
  assert.equal(s1[0], 1);
  assert.equal(s1[1], 0);
  assert.equal(ide.ioRead(0x3f6, 1), 0x50, 'After final sector, status returns to SR_DRDY | SR_DSC');

  // Verify permanent failure sets ATA SR_DRDY | SR_ERR + UNC (0x40) cleanly
  failChunk2 = true;
  ide.ioWrite(0x1f6, 1, 0xe0);
  ide.ioWrite(0x1f2, 1, 1);
  ide.ioWrite(0x1f3, 1, 0);
  ide.ioWrite(0x1f4, 1, 2); // lba = 512 (chunk 2)
  ide.ioWrite(0x1f5, 1, 0);
  ide.ioWrite(0x1f7, 1, 0x20);
  assert.equal(ide.getPendingChunkIndex(), 2);
  await assert.rejects(() => disk.ensureChunk(2), /Simulated 503/);
  ide.failPendingRead(0x40);
  assert.equal(ide.ioRead(0x1f7, 1), 0x41, 'Failed chunk read must report SR_DRDY | SR_ERR');
  assert.equal(ide.ioRead(0x1f1, 1), 0x40, 'Error register must report UNC (0x40)');
});
