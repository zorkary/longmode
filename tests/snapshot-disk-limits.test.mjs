import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { encodeSnapshot, parseSnapshot, gunzipBytes, maybeGunzip } from '../src/core/snapshot.js';
import { ChunkedCowDisk, ChunkIntegrityError } from '../src/core/devices/chunked-disk.js';

const maxRam = 512 * 1024 * 1024;
const header = { ramSize: maxRam, cpu: { gpr: {}, segments: {} } };

function replaceHeader(bytes, fields) {
  const payloadOffset = 12 + new DataView(bytes.buffer).getUint32(8, true);
  const json = new TextEncoder().encode(JSON.stringify(fields));
  const result = new Uint8Array(12 + json.length + bytes.length - payloadOffset);
  result.set(bytes.subarray(0, 8));
  new DataView(result.buffer).setUint32(8, json.length, true);
  result.set(json, 12);
  result.set(bytes.subarray(payloadOffset), 12 + json.length);
  return result;
}

test('snapshot requires an explicit payload digest unless verification is disabled', async () => {
  const snap = await encodeSnapshot(header, new Uint8Array(), new Uint32Array());
  assert.equal((await parseSnapshot(snap.bytes)).header.ramSize, maxRam);
  for (const payloadSha256 of [undefined, null, '', false, 'z'.repeat(64), [snap.header.payloadSha256]]) {
    const bytes = replaceHeader(snap.bytes, { ...snap.header, payloadSha256 });
    await assert.rejects(parseSnapshot(bytes), /payloadSha256/);
    await assert.rejects(parseSnapshot(bytes, { verifyHash: 0 }), /payloadSha256/);
    await parseSnapshot(bytes, { verifyHash: false });
  }
});

test('snapshot bounds RAM and JSON header even with verification disabled', async () => {
  const snap = await encodeSnapshot(header, new Uint8Array(), new Uint32Array());
  for (const ramSize of [maxRam + 4096, 2 ** 53]) {
    const bytes = replaceHeader(snap.bytes, { ...snap.header, ramSize });
    await assert.rejects(parseSnapshot(bytes, { verifyHash: false }), /RAM size/);
    await assert.rejects(encodeSnapshot({ ...header, ramSize }, new Uint8Array(), new Uint32Array()), /RAM size/);
  }
  const large = replaceHeader(snap.bytes, { ...snap.header, padding: 'x'.repeat(2 * 1024 * 1024) });
  await assert.rejects(parseSnapshot(large), /header length/);
});

test('raw and gzip limits reject unsafe or contradictory options before allocation', async () => {
  const raw = new Uint8Array(1);
  const gzip = gzipSync(raw);
  for (const opts of [
    { expectedBytes: 2 ** 53, maxBytes: 1 },
    { expectedBytes: 2, maxBytes: 1 },
    { expectedBytes: '1' },
    { expectedBytes: 1, maxBytes: Infinity },
    { maxBytes: 2 ** 30 },
    { maxBytes: 1.5 },
  ]) {
    await assert.rejects(gunzipBytes(gzip, opts), { code: 'ERR_DECOMPRESS_SIZE' });
    await assert.rejects(maybeGunzip(raw, opts), { code: 'ERR_DECOMPRESS_SIZE' });
  }
});

const raw = new Uint8Array(512).fill(42);
const gzip = gzipSync(raw);
const chunk = {
  index: 0, zero: false, file: 'c0000.bin.gz',
  sha256: createHash('sha256').update(raw).digest('hex'),
};
const manifest = { formatVersion: 1, chunkSize: 512, sectorCount: 1, chunkCount: 1, chunks: [chunk] };

test('disk rejects inconsistent geometry and chunk descriptors at construction', () => {
  for (const fields of [
    { chunkSize: 2 ** 53 }, { chunkSize: 2 ** 20, sectorCount: 2048 },
    { chunkCount: 2 }, { sectorCount: 1.5 }, { rawBytes: 513 }, { sectorsPerChunk: 2 },
    { zeroChunkCount: 1 }, { totalGzipBytes: gzip.length },
  ]) {
    assert.throws(() => new ChunkedCowDisk({ manifest: { ...manifest, ...fields } }), /manifest/);
  }
  for (const fields of [
    { index: 1 }, { file: 'c0001.bin.gz' }, { zero: true }, { sha256: '' },
    { gzipBytes: 2 ** 53 }, { gzipBytes: 1025 }, { gzipBytes: 18.5 }, { rawBytes: 511 },
  ]) {
    const chunks = [{ ...chunk, ...fields }];
    assert.throws(() => new ChunkedCowDisk({ manifest: { ...manifest, chunks } }), /chunk|manifest/);
  }
});

test('custom fetch accepts raw chunks but rejects oversized or wrongly sized gzip without retries', async () => {
  const disk = new ChunkedCowDisk({ manifest, fetchChunk: async () => raw });
  assert.deepEqual(await disk.ensureChunk(0), raw);
  for (const bytes of [gzip, new Uint8Array(1025), 2 ** 53]) {
    const invalid = new ChunkedCowDisk({
      manifest: { ...manifest, chunks: [{ ...chunk, gzipBytes: gzip.length + 1 }] },
      fetchChunk: async () => bytes,
    });
    await assert.rejects(invalid.ensureChunk(0), ChunkIntegrityError);
    assert.equal(invalid.retries, 0);
    assert.equal(invalid.cachedBytes, 0);
  }
});

test('disk bounds response streams and cancels on overflow regardless of Content-Length', async () => {
  const original = globalThis.fetch;
  try {
    for (const [length, expectedReads] of [[null, 2], ['1', 2], ['9007199254740992', 0]]) {
      let cancelled = false;
      let reads = 0;
      globalThis.fetch = async () => new Response(new ReadableStream({
        pull(controller) {
          if (++reads > 3) return controller.close();
          controller.enqueue(new Uint8Array(513));
        },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }), { headers: length === null ? {} : { 'Content-Length': length } });
      const disk = new ChunkedCowDisk({ manifest });
      await assert.rejects(disk.ensureChunk(0), ChunkIntegrityError);
      assert.equal(cancelled, true);
      assert.equal(reads, expectedReads);
      assert.equal(disk.retries, 0);
      assert.equal(disk.cachedBytes, 0);
    }
    globalThis.fetch = async () => new Response(gzip);
    const disk = new ChunkedCowDisk({
      manifest: { ...manifest, chunks: [{ ...chunk, gzipBytes: gzip.length }] },
    });
    assert.deepEqual(await disk.ensureChunk(0), raw);
  } finally {
    globalThis.fetch = original;
  }
});
