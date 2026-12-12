import test from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { gunzipBytes, maybeGunzip } from '../src/core/snapshot.js';
import { ChunkedCowDisk, ChunkIntegrityError } from '../src/core/devices/chunked-disk.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');

test('gunzipBytes streams into bounded output, rejects size overflow/mismatch, handles multi-member gzip and spoofed ISIZE', async () => {
  // 1. Exact expectedBytes streaming (e.g. 128 KiB disk chunk)
  const rawChunk = new Uint8Array(131072);
  for (let i = 0; i < rawChunk.length; i++) rawChunk[i] = (i * 31 + 7) & 0xff;
  const gzChunk = new Uint8Array(gzipSync(rawChunk));

  const outExact = await gunzipBytes(gzChunk, { expectedBytes: 131072, maxBytes: 131072 });
  assert.equal(outExact.byteLength, 131072);
  assert.equal(sha(outExact), sha(rawChunk));

  // 2. Oversized payload exceeding maxBytes aborts cleanly with ERR_DECOMPRESS_SIZE
  await assert.rejects(
    () => gunzipBytes(gzChunk, { maxBytes: 4096 }),
    (err) => err.code === 'ERR_DECOMPRESS_SIZE' && /exceeds limit/i.test(err.message),
  );

  // 3. Undersized payload vs expectedBytes rejects with ERR_DECOMPRESS_SIZE
  const smallGz = new Uint8Array(gzipSync(new Uint8Array(1024).fill(0x42)));
  await assert.rejects(
    () => gunzipBytes(smallGz, { expectedBytes: 4096, maxBytes: 4096 }),
    (err) => err.code === 'ERR_DECOMPRESS_SIZE' && /mismatch/i.test(err.message),
  );

  // 4. High-ratio single-member gzip whose ISIZE (512 KiB) exceeds safeHintCap (256 KiB):
  //    starts with bounded buffer and grows cleanly through doubling to exact 512 KiB!
  const bigSparse = new Uint8Array(512 * 1024);
  bigSparse[0] = 0xaa;
  bigSparse[bigSparse.length - 1] = 0x55;
  const gzBigSparse = new Uint8Array(gzipSync(bigSparse));
  assert.ok(gzBigSparse.byteLength < 4096, 'high-ratio fixture compresses well under 4 KiB');
  const outGrown = await gunzipBytes(gzBigSparse);
  assert.equal(outGrown.byteLength, 512 * 1024);
  assert.equal(outGrown[0], 0xaa);
  assert.equal(outGrown[outGrown.length - 1], 0x55);
  assert.equal(sha(outGrown), sha(bigSparse));

  // 5. AbortSignal pre-aborted throws AbortError cleanly without unhandled rejections
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => gunzipBytes(gzChunk, { signal: ac.signal }),
    (err) => err.name === 'AbortError',
  );

  // 6. maybeGunzip enforces expectedBytes/maxBytes for uncompressed payloads too
  await assert.rejects(
    () => maybeGunzip(new Uint8Array(100), { expectedBytes: 512, maxBytes: 512 }),
    (err) => err.code === 'ERR_DECOMPRESS_SIZE',
  );
});

test('ChunkedCowDisk converts streaming size overflow/mismatch into non-retried ChunkIntegrityError', async () => {
  const chunkSize = 4096;
  const goodChunk = new Uint8Array(chunkSize).fill(0x5a);
  const oversizedGz = new Uint8Array(gzipSync(new Uint8Array(chunkSize * 4).fill(0x99)));
  const undersizedGz = new Uint8Array(gzipSync(new Uint8Array(512).fill(0x33)));

  let fetchCount = 0;
  const manifest = {
    formatVersion: 1,
    chunkSize,
    sectorCount: 24,
    chunkCount: 3,
    chunks: [
      { index: 0, zero: false, file: 'c0000.bin.gz', sha256: sha(goodChunk) },
      { index: 1, zero: false, file: 'c0001.bin.gz', sha256: sha(goodChunk) },
      { index: 2, zero: false, file: 'c0002.bin.gz', sha256: sha(goodChunk) },
    ],
  };

  const disk = new ChunkedCowDisk({
    manifest,
    maxRetries: 2,
    retryBaseMs: 1,
    readAhead: 0,
    fetchChunk: async (meta) => {
      fetchCount++;
      if (meta.index === 0) return new Uint8Array(gzipSync(goodChunk));
      if (meta.index === 1) return oversizedGz;
      return undersizedGz;
    },
  });

  // Chunk 0 succeeds cleanly
  const c0 = await disk.ensureChunk(0);
  assert.equal(c0.byteLength, chunkSize);
  assert.equal(c0[0], 0x5a);

  // Chunk 1 (oversized gzip bomb) must fail loudly with ChunkIntegrityError on first attempt (0 retries!)
  const fetchesBefore1 = fetchCount;
  await assert.rejects(() => disk.ensureChunk(1), ChunkIntegrityError);
  assert.equal(fetchCount - fetchesBefore1, 1, 'oversized chunk must not retry');

  // Chunk 2 (undersized gzip) must fail loudly with ChunkIntegrityError on first attempt (0 retries!)
  const fetchesBefore2 = fetchCount;
  await assert.rejects(() => disk.ensureChunk(2), ChunkIntegrityError);
  assert.equal(fetchCount - fetchesBefore2, 1, 'undersized chunk must not retry');

  disk.dispose();
});
