/**
 * Pack disks/templeos-base.raw into independently SHA-256-verified,
 * gzip-compressed 128 KiB chunks for demand-loaded browser streaming.
 *
 * All-zero chunks are omitted from disk storage and marked `zero: true`
 * in snapshots/disk-chunks/manifest.json so zero bytes are ever transferred
 * for unallocated disk space.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createPackDirectory, requireUnused, writePackFile } from './pack-output.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const diskPath = process.argv[2] || path.join(rootDir, 'disks', 'templeos-base.raw');
const outDir = path.resolve(process.argv[3] ?? path.join(rootDir, 'snapshots', 'disk-chunks'));
const CHUNK_SIZE = 128 * 1024; // 128 KiB = 256 sectors per chunk
const SECTOR_SIZE = 512;

requireUnused(outDir);
const diskBuf = fs.readFileSync(diskPath);
if (!diskBuf.byteLength || diskBuf.byteLength % CHUNK_SIZE !== 0) {
  throw new Error(`Disk size ${diskBuf.byteLength} must be a positive multiple of ${CHUNK_SIZE}`);
}

createPackDirectory(outDir);

const diskSha256 = crypto.createHash('sha256').update(diskBuf).digest('hex');
const chunkCount = diskBuf.byteLength / CHUNK_SIZE;
const chunks = [];
let nonzeroChunkCount = 0;
let totalGzipBytes = 0;

for (let i = 0; i < chunkCount; i++) {
  const off = i * CHUNK_SIZE;
  const slice = diskBuf.subarray(off, off + CHUNK_SIZE);
  let anyNonZero = false;
  for (let j = 0; j < slice.length; j++) {
    if (slice[j] !== 0) {
      anyNonZero = true;
      break;
    }
  }
  if (!anyNonZero) {
    chunks.push({ index: i, zero: true });
    continue;
  }

  nonzeroChunkCount++;
  const sha256 = crypto.createHash('sha256').update(slice).digest('hex');
  const gz = zlib.gzipSync(slice, { level: 9 });
  const file = `c${String(i).padStart(4, '0')}.bin.gz`;
  writePackFile(path.join(outDir, file), gz);
  totalGzipBytes += gz.byteLength;
  chunks.push({
    index: i,
    zero: false,
    file,
    gzipBytes: gz.byteLength,
    sha256,
  });
}

// Round-trip integrity verification against original disk image
const reconstructed = Buffer.alloc(diskBuf.byteLength);
for (const c of chunks) {
  if (c.zero) continue;
  const gz = fs.readFileSync(path.join(outDir, c.file));
  const raw = zlib.gunzipSync(gz);
  if (raw.byteLength !== CHUNK_SIZE) {
    throw new Error(`Chunk ${c.index} length mismatch: ${raw.byteLength}`);
  }
  const actualSha = crypto.createHash('sha256').update(raw).digest('hex');
  if (actualSha !== c.sha256) {
    throw new Error(`Chunk ${c.index} SHA-256 mismatch`);
  }
  raw.copy(reconstructed, c.index * CHUNK_SIZE);
}
if (Buffer.compare(diskBuf, reconstructed) !== 0) {
  throw new Error('Chunked disk round-trip reconstruction failed!');
}

const manifest = {
  formatVersion: 1,
  createdAt: new Date().toISOString(),
  diskSha256,
  rawBytes: diskBuf.byteLength,
  sectorSize: SECTOR_SIZE,
  sectorCount: diskBuf.byteLength / SECTOR_SIZE,
  chunkSize: CHUNK_SIZE,
  sectorsPerChunk: CHUNK_SIZE / SECTOR_SIZE,
  chunkCount,
  nonzeroChunkCount,
  zeroChunkCount: chunkCount - nonzeroChunkCount,
  totalGzipBytes,
  chunks,
};

const manifestJson = JSON.stringify(manifest);
writePackFile(path.join(outDir, 'manifest.json'), manifestJson + '\n');

console.log(
  `Packed ${chunkCount} x ${CHUNK_SIZE / 1024} KiB chunks (${nonzeroChunkCount} nonzero, ${chunkCount - nonzeroChunkCount} zero-omitted)\n` +
  `Total chunked gzip size: ${(totalGzipBytes / 1024 / 1024).toFixed(2)} MiB (${totalGzipBytes} B), manifest: ${Buffer.byteLength(manifestJson)} B\n` +
  `Bit-for-bit round-trip verified against disk SHA-256 ${diskSha256}`,
);
